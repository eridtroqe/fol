/*
 * fol: read captions the platform already shows, translate them, and draw
 * translated subtitles over the video.
 *
 * Content script (classic). Load order in manifest.json:
 *   src/languages.js, captions/sites.js, captions/content.js
 *
 * Two caption sources per <video>:
 *   1. TextTrack cues (<track> / player-managed tracks) when a track is showing or hidden.
 *   2. DOM text the player draws over the video. Found with site selectors from
 *      sites.js, falling back to a heuristic: short text over the lower part of
 *      the video that changes while the video plays.
 *
 * Translation: Chrome's on-device Translator API when the language pair is
 * already downloaded, otherwise the offline models in audio/offscreen.js (asked
 * for with the FOL_TRANSLATE_REQUEST message). Nothing leaves the computer.
 */
(function () {
  "use strict";
  if (self.__folCaptionsLoaded) return;
  self.__folCaptionsLoaded = true;

  const LOG = (...a) => { if (settings.debug) console.debug("[fol captions]", ...a); };
  const site = self.FOL_CAPTION_SITES.detectSite(location.hostname);

  // ---------------------------------------------------------------- settings
  const DEFAULTS = Object.assign(
    { enabled: true, showSubtitles: true, targetLanguage: null, hideOriginalCaptions: false, debug: false },
    self.FOL_DEFAULT_SETTINGS || {}
  );
  let settings = { ...DEFAULTS };

  function targetLang() {
    return (settings.targetLanguage || navigator.language || "en").split("-")[0].toLowerCase();
  }

  function active() {
    return settings.enabled !== false && settings.showSubtitles !== false;
  }

  function loadSettings() {
    try {
      chrome.storage.sync.get(Object.keys(DEFAULTS), (got) => {
        settings = { ...DEFAULTS, ...(got || {}) };
        onSettingsChanged();
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "sync") return;
        for (const [k, { newValue }] of Object.entries(changes)) settings[k] = newValue;
        onSettingsChanged();
      });
    } catch (e) {
      // No extension context (e.g. page reloaded the script); keep defaults.
    }
  }

  // ------------------------------------------------------------- translation
  const tCache = new Map();
  const onDevice = { detector: null, translators: new Map(), unavailable: false };

  async function translateOnDevice(text, target) {
    if (onDevice.unavailable || !("Translator" in self) || !("LanguageDetector" in self)) return undefined;
    try {
      // Only use models that are already downloaded: creating a downloadable
      // model needs a user gesture, which a caption update never has.
      if (!onDevice.detector) {
        if ((await self.LanguageDetector.availability()) !== "available") { onDevice.unavailable = true; return undefined; }
        onDevice.detector = await self.LanguageDetector.create();
      }
      const [best] = await onDevice.detector.detect(text);
      if (!best || best.confidence < 0.5) return undefined;
      const source = best.detectedLanguage.split("-")[0];
      if (source === target) return null; // already in the user's language
      const pair = source + ">" + target;
      let tr = onDevice.translators.get(pair);
      if (tr === undefined) {
        const avail = await self.Translator.availability({ sourceLanguage: source, targetLanguage: target });
        tr = avail === "available" ? await self.Translator.create({ sourceLanguage: source, targetLanguage: target }) : null;
        onDevice.translators.set(pair, tr);
      }
      if (!tr) return undefined;
      return await tr.translate(text);
    } catch (e) {
      LOG("on-device translation failed", e);
      return undefined;
    }
  }

  // The language of the last few captions, detected by the browser, offline.
  // (One short line isn't enough: "Hello everyone" alone comes out as Spanish.)
  // null when it isn't one fol translates.
  async function captionLanguage(heard) {
    try {
      const { languages } = await chrome.i18n.detectLanguage(heard.join(". "));
      const code = languages.length ? languages[0].language.split("-")[0] : "";
      return FOL_LANGUAGES.some((l) => l.code === code) ? code : null;
    } catch (e) {
      return null; // the extension was reloaded or updated
    }
  }

  function translateViaEngine(text, source, targetLanguage) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: "FOL_TRANSLATE_REQUEST", text, source, targetLanguage }, (res) => {
          if (chrome.runtime.lastError || !res || !res.ok) {
            LOG("offline translation failed", chrome.runtime.lastError || (res && res.error));
            return resolve(undefined);
          }
          resolve(res.text);
        });
      } catch (e) {
        resolve(undefined);
      }
    });
  }

  /** Resolves to translated text, null when no translation is needed, undefined on failure. */
  async function translate(text, heard = [text]) {
    const target = targetLang();
    const source = await captionLanguage(heard);
    const key = target + "|" + source + "|" + text;
    if (tCache.has(key)) return tCache.get(key);
    let out = await translateOnDevice(text, target);
    if (out === undefined && source) out = source === target ? null : await translateViaEngine(text, source, target);
    if (out !== undefined) {
      tCache.set(key, out);
      if (tCache.size > 1000) tCache.delete(tCache.keys().next().value);
    }
    return out;
  }

  // ------------------------------------------------------------------ helpers
  const IGNORE_BASE = "a, button, input, textarea, select, [role='button'], [contenteditable], .fol-sub-overlay, .fol-overlay";

  function cleanText(s) {
    return String(s || "")
      .replace(/<[^>]+>/g, "") // VTT tags like <c> <i> <00:01.000>
      .replace(/\s+/g, " ")
      .trim();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function overlaps(r, v) {
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    return cx >= v.left && cx <= v.right && cy >= v.top && cy <= v.bottom;
  }

  function isPlaying(video) {
    return !video.paused && !video.ended && video.readyState > 2;
  }

  // ----------------------------------------------------------- per-video state
  const states = new Map(); // video -> state

  class VideoCaptions {
    constructor(video) {
      this.video = video;
      this.sourceText = "";
      this.shownFor = "";
      this.translating = false;
      this.heard = []; // the last few captions, to tell their language
      this.heardSrc = "";
      this.debounce = null;
      this.captionEl = null; // DOM caption block currently used
      this.blockStats = new WeakMap(); // el -> { text, changes, last }
      this.hiddenTracks = new Set();
      this.trackListeners = [];

      this.overlay = document.createElement("div");
      this.overlay.className = "fol-sub-overlay";
      this.overlay.hidden = true;
      this.overlay.setAttribute("aria-live", "polite");
      this.textEl = document.createElement("div");
      this.textEl.className = "fol-sub-text";
      this.overlay.appendChild(this.textEl);
      this.mountOverlay();

      this.attachTracks();
      this.container = this.findContainer();
      this.observer = new MutationObserver(() => this.scheduleScan());
      this.observer.observe(this.container, { childList: true, subtree: true, characterData: true });
      this.scanTimer = setInterval(() => this.scanDom(), 700); // catches canvas-free redraws we miss
    }

    mountOverlay() {
      const host = document.fullscreenElement || document.body;
      if (this.overlay.parentNode !== host) host.appendChild(this.overlay);
    }

    findContainer() {
      // Highest ancestor (up to 6 levels) that is not much bigger than the video.
      const vr = this.video.getBoundingClientRect();
      const vArea = Math.max(1, vr.width * vr.height);
      let best = this.video.parentElement || document.body;
      let el = best;
      for (let i = 0; i < 6 && el && el !== document.body; i++) {
        const r = el.getBoundingClientRect();
        if (r.width * r.height <= vArea * 2.5) best = el;
        el = el.parentElement;
      }
      return best;
    }

    // ---- source 1: text tracks
    attachTracks() {
      const tracks = this.video.textTracks;
      if (!tracks) return;
      const onTracksChange = () => this.refreshTracks();
      tracks.addEventListener("addtrack", onTracksChange);
      tracks.addEventListener("change", onTracksChange);
      this.trackListeners.push(() => {
        tracks.removeEventListener("addtrack", onTracksChange);
        tracks.removeEventListener("change", onTracksChange);
      });
      this.refreshTracks();
    }

    refreshTracks() {
      const tracks = this.video.textTracks;
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        if (t.kind !== "subtitles" && t.kind !== "captions") continue;
        if (t.__folBound) continue;
        t.__folBound = true;
        t.addEventListener("cuechange", () => this.onCueChange(t));
      }
      this.applyHideOriginal();
    }

    onCueChange(track) {
      if (track.mode === "disabled") return; // user has captions off: respect that
      const cues = Array.from(track.activeCues || []);
      this.setSource(cleanText(cues.map((c) => c.text).join("\n")), "track");
    }

    // ---- source 2: DOM captions
    scheduleScan() {
      if (this.scanQueued) return;
      this.scanQueued = true;
      setTimeout(() => { this.scanQueued = false; this.scanDom(); }, 120);
    }

    candidateBlocks(vr) {
      const ignore = [IGNORE_BASE, ...site.ignoreSelectors].join(",");
      const found = new Map(); // el -> fromSelector

      for (const sel of site.captionSelectors) {
        let list;
        try { list = document.querySelectorAll(sel); } catch { continue; }
        for (const el of list) {
          if (el.closest(ignore) || !isVisible(el)) continue;
          if (overlaps(el.getBoundingClientRect(), vr)) found.set(el, true);
        }
      }

      // Heuristic: blocks of short text drawn over the lower 70% of the video.
      const walker = document.createTreeWalker(this.container, NodeFilter.SHOW_TEXT);
      let node;
      let budget = 400;
      while ((node = walker.nextNode()) && budget-- > 0) {
        if (!node.nodeValue.trim()) continue;
        const p = node.parentElement;
        if (!p || p === this.video || p.closest(ignore)) continue;
        const block = this.blockFor(p, vr);
        if (!block || found.has(block) || !isVisible(block)) continue;
        const r = block.getBoundingClientRect();
        if (!overlaps(r, vr)) continue;
        if (r.top + r.height / 2 < vr.top + vr.height * 0.3) continue;
        found.set(block, false);
      }
      return found;
    }

    blockFor(el, vr) {
      // Climb while the ancestor still looks like one caption line/box.
      let block = el;
      let cur = el.parentElement;
      while (cur && cur !== this.container && cur !== document.body) {
        const r = cur.getBoundingClientRect();
        const text = cur.textContent || "";
        if (r.height > vr.height * 0.4 || r.width > vr.width * 1.05 || text.length > 300) break;
        if (cur.querySelector("video, img, svg, button")) break;
        block = cur;
        cur = cur.parentElement;
      }
      return (block.textContent || "").length <= 300 ? block : null;
    }

    scanDom() {
      if (!this.video.isConnected) return this.destroy();
      if (this.sourceKind === "track" && this.trackIsLive()) return;
      const vr = this.video.getBoundingClientRect();
      if (vr.width < 120 || vr.height < 90) return;
      const playing = isPlaying(this.video);
      const now = performance.now();
      let best = null;
      let bestScore = -1;

      for (const [el, fromSelector] of this.candidateBlocks(vr)) {
        const text = cleanText(el.textContent);
        let st = this.blockStats.get(el);
        if (!st) { st = { text, changes: 0, last: 0 }; this.blockStats.set(el, st); }
        else if (st.text !== text) {
          st.text = text;
          if (playing) { st.changes++; st.last = now; }
        }
        // A selector match counts once it changes; a heuristic match needs to
        // change twice during playback so static titles/usernames never qualify.
        const qualifies = fromSelector ? st.changes >= 1 || el === this.captionEl : st.changes >= 2;
        if (!qualifies || !/\p{L}/u.test(text)) continue; // no letters: the player's clock, a counter
        const score = st.last + (fromSelector ? 5000 : 0) + (el === this.captionEl ? 1000 : 0);
        if (score > bestScore) { bestScore = score; best = el; }
      }

      if (best !== this.captionEl) {
        if (this.captionEl) this.captionEl.classList.remove("fol-hide-original");
        this.captionEl = best;
        LOG("caption element", best);
      }
      this.applyHideOriginal();
      const text = best ? cleanText(best.textContent) : "";
      if (best || this.sourceKind === "dom") this.setSource(text, "dom");
    }

    trackIsLive() {
      const tracks = this.video.textTracks;
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        if ((t.kind === "subtitles" || t.kind === "captions") && t.mode !== "disabled") return true;
      }
      return false;
    }

    applyHideOriginal() {
      const hide = active() && settings.hideOriginalCaptions;
      if (this.captionEl) this.captionEl.classList.toggle("fol-hide-original", hide);
      const tracks = this.video.textTracks || [];
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        if (t.kind !== "subtitles" && t.kind !== "captions") continue;
        if (hide && t.mode === "showing") { t.mode = "hidden"; this.hiddenTracks.add(t); }
        else if (!hide && this.hiddenTracks.has(t)) { t.mode = "showing"; this.hiddenTracks.delete(t); }
      }
    }

    // ---- translation + rendering
    setSource(text, kind) {
      if (text === this.sourceText && kind === this.sourceKind) return;
      this.sourceText = text;
      this.sourceKind = kind;
      clearTimeout(this.debounce);
      if (!text) { this.show(""); return; }
      this.remember(text);
      // Auto-captions often grow word by word; wait for a short pause.
      this.debounce = setTimeout(() => this.translateCurrent(), kind === "track" ? 0 : 250);
    }

    remember(text) {
      if (this.video.currentSrc !== this.heardSrc) { this.heard = []; this.heardSrc = this.video.currentSrc; }
      if (this.heard.length && text.startsWith(this.heard.at(-1))) this.heard.pop(); // the same line, grown
      this.heard = [...this.heard, text].slice(-5);
    }

    // While fol translates this video's speech (src/content.js), its own
    // subtitles are shown instead.
    stepsAside() {
      return (this.video.dataset.folAudio || "idle") !== "idle";
    }

    async translateCurrent() {
      const text = this.sourceText;
      const target = targetLang();
      if (!active() || !text || this.stepsAside()) return this.show("");
      // One line at a time: lines that came and went meanwhile are skipped, so
      // a slow computer doesn't fall behind.
      if (this.translating) return;
      this.translating = true;
      const out = await translate(text, this.heard);
      this.translating = false;
      if (text !== this.sourceText || target !== targetLang()) return this.translateCurrent(); // stale
      // null: already in the user's language. undefined: failed; show nothing.
      this.show(typeof out === "string" ? out : "");
    }

    show(text) {
      if (this.stepsAside()) text = ""; // (it may have started during the translation)
      this.textEl.textContent = text;
      this.textEl.dataset.lang = targetLang().toUpperCase();
      this.overlay.hidden = !text || !active();
      if (!this.overlay.hidden) { this.mountOverlay(); this.position(); }
    }

    position() {
      if (this.overlay.hidden) return;
      const vr = this.video.getBoundingClientRect();
      const offscreen = vr.bottom < 0 || vr.top > innerHeight || vr.width === 0;
      this.overlay.style.visibility = offscreen ? "hidden" : "visible";
      if (offscreen) return;
      // Default: near the bottom of the video. With the original caption still
      // visible, sit just above it so both can be read.
      let bottom = vr.top + vr.height * 0.9;
      if (this.captionEl && this.captionEl.isConnected && !settings.hideOriginalCaptions) {
        const cr = this.captionEl.getBoundingClientRect();
        if (cr.height > 0) bottom = cr.top - 6;
        if (bottom - vr.top < vr.height * 0.25) bottom = Math.min(vr.bottom - 4, cr.bottom + 6 + 60); // no room above
      } else if (this.sourceKind === "track" && !settings.hideOriginalCaptions) {
        bottom = vr.top + vr.height * 0.75; // native cues render at the bottom
      }
      Object.assign(this.overlay.style, {
        left: vr.left + "px",
        width: vr.width + "px",
        top: vr.top + "px",
        height: Math.max(0, bottom - vr.top) + "px",
      });
    }

    destroy() {
      clearInterval(this.scanTimer);
      clearTimeout(this.debounce);
      this.observer.disconnect();
      this.trackListeners.forEach((f) => f());
      if (this.captionEl) this.captionEl.classList.remove("fol-hide-original");
      this.overlay.remove();
      states.delete(this.video);
    }
  }

  // ---------------------------------------------------------------- lifecycle
  function scanVideos() {
    if (!active()) return;
    for (const v of document.querySelectorAll("video")) {
      if (!states.has(v)) states.set(v, new VideoCaptions(v));
    }
    for (const s of states.values()) if (!s.video.isConnected) s.destroy();
  }

  function onSettingsChanged() {
    if (!active()) {
      for (const s of Array.from(states.values())) s.destroy();
      return;
    }
    tCache.clear();
    scanVideos();
    for (const s of states.values()) {
      s.applyHideOriginal();
      s.sourceText = ""; // force re-translation into the new language
      const tracks = s.video.textTracks || [];
      for (let i = 0; i < tracks.length; i++) if (tracks[i].__folBound) s.onCueChange(tracks[i]);
      s.scanDom();
    }
  }

  function positionLoop() {
    for (const s of states.values()) s.position();
    requestAnimationFrame(positionLoop);
  }

  document.addEventListener("fullscreenchange", () => {
    for (const s of states.values()) s.mountOverlay();
  });

  loadSettings();
  scanVideos();
  setInterval(scanVideos, 1500);
  requestAnimationFrame(positionLoop);

  self.FOL_CAPTIONS = { states, translate, settings: () => settings };
})();
