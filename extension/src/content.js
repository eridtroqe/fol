// fol content script: finds video players on Facebook, Instagram, TikTok and YouTube,
// tags them, and adds a small translate button on top of each one.
(function () {
  "use strict";
  if (window.__folContentLoaded) return;
  window.__folContentLoaded = true;

  function detectPlatform(hostname) {
    if (/(^|\.)facebook\.com$/.test(hostname)) return "facebook";
    if (/(^|\.)instagram\.com$/.test(hostname)) return "instagram";
    if (/(^|\.)tiktok\.com$/.test(hostname)) return "tiktok";
    if (/(^|\.)youtube\.com$/.test(hostname)) return "youtube";
    return null;
  }

  const platform = detectPlatform(location.hostname);
  if (!platform) return;

  // GUESS: per-platform hints for the element that wraps the player, so the
  // overlay sits on the whole player and survives the <video> being swapped.
  // These sites change their markup often; when no selector matches we fall
  // back to the video's parent element.
  const CONTAINER_SELECTORS = {
    facebook: ['[data-video-id]', '[data-pagelet*="Video"]', '[role="presentation"]'],
    instagram: ['article', '[role="presentation"]'],
    tiktok: ['[data-e2e="feed-video"]', '[data-e2e="browse-video"]', '[class*="DivVideoContainer"]', '[class*="DivBasicPlayerWrapper"]'],
    // The player box (watch page, Shorts, hover previews); stable for years.
    youtube: ['.html5-video-player']
  };

  // Ignore tiny or hidden videos (avatars, previews, ads thumbnails).
  const MIN_WIDTH = 120;
  const MIN_HEIGHT = 120;

  let nextId = 1;
  let settings = { ...FOL_DEFAULT_SETTINGS };
  const tracked = new Map(); // fol id -> { video, overlay }

  function findContainer(video) {
    for (const selector of CONTAINER_SELECTORS[platform]) {
      const match = video.closest(selector);
      if (match) return match;
    }
    return video.parentElement;
  }

  function isPlayer(video) {
    const rect = video.getBoundingClientRect();
    return rect.width >= MIN_WIDTH && rect.height >= MIN_HEIGHT;
  }

  function languageName(code) {
    const lang = FOL_LANGUAGES.find((l) => l.code === code);
    return lang ? lang.name : code;
  }

  function createOverlay(id) {
    const overlay = document.createElement("div");
    overlay.className = "fol-overlay";
    overlay.dataset.folFor = id;

    const button = document.createElement("button");
    button.type = "button";
    button.className = "fol-button";
    button.title = "Translate with fol";
    button.textContent = "Translate → " + settings.targetLanguage.toUpperCase();
    button.addEventListener("click", (event) => {
      // Don't let the click pause/open the video underneath.
      event.preventDefault();
      event.stopPropagation();
      requestTranslation(id);
    });

    // Translated speech is drawn here.
    const subtitles = document.createElement("div");
    subtitles.className = "fol-subtitles";
    subtitles.setAttribute("aria-live", "polite");

    overlay.append(button, subtitles);
    return overlay;
  }

  // ---- Audio translation
  // Pressing the button pauses the video and translates its whole audio first
  // (audio/offscreen.js, all on this computer), then resumes where it was with
  // subtitles timed to the video. Results are cached per video and language,
  // so rewinding, replaying or coming back later reuses them.
  // The audio comes from the video's audio file when fol can find it (Facebook).
  // Otherwise (YouTube, ...) fol listens to the video itself: it plays it muted
  // at 4× behind a curtain and records the sound (audio/capture.js). Only when
  // that's impossible (live streams, protected video) does fol fall back to
  // live mode, translating as the video plays.
  //
  // entry.mode: "idle" | "preparing" | "ready" (timed subtitles) | "live"

  function buttonLabel(entry) {
    if (entry && entry.mode === "preparing") return "✕ Cancel";
    if (entry && (entry.mode === "ready" || entry.mode === "live")) return "■ Stop translating";
    return "Translate → " + settings.targetLanguage.toUpperCase();
  }

  function setMode(entry, mode) {
    entry.mode = mode;
    entry.overlay.dataset.folMode = mode;
    entry.video.dataset.folAudio = mode; // captions/content.js steps aside meanwhile
    const button = entry.overlay.querySelector(".fol-button");
    button.textContent = buttonLabel(entry);
    button.classList.toggle("fol-active", mode !== "idle");
  }

  function show(entry, text, kind, seconds) {
    const subtitles = entry.overlay.querySelector(".fol-subtitles");
    clearTimeout(entry.clearTimer);
    subtitles.textContent = text;
    subtitles.classList.toggle("fol-status", kind === "status");
    subtitles.classList.toggle("fol-long", text.length > 90);
    if (kind === "text") subtitles.dataset.lang = settings.targetLanguage.toUpperCase();
    else delete subtitles.dataset.lang;
    placeSubtitles(entry, subtitles);
    if (seconds) entry.clearTimer = setTimeout(() => (subtitles.textContent = ""), seconds * 1000);
  }

  // Sit near the bottom of the picture itself; players often have black bars,
  // so the container is taller than the video.
  function placeSubtitles(entry, subtitles) {
    const vr = entry.video.getBoundingClientRect();
    const or = entry.overlay.getBoundingClientRect();
    if (!vr.height || !or.height) return;
    const bottom = Math.max(0, or.bottom - vr.bottom) + vr.height * 0.1;
    subtitles.style.bottom = Math.round(bottom) + "px";
  }

  // The video id in URLs like /reel/123, /videos/123, /video/123 or ?v=123;
  // on YouTube /watch?v=ID or /shorts/ID, for the page's main player only
  // (not hover previews).
  function pageVideoId(entry) {
    const path = location.pathname + location.search;
    if (platform === "youtube") {
      if (!entry.video.closest("#movie_player, #shorts-player, ytd-reel-video-renderer")) return null;
      const m = path.match(/[?&]v=([\w-]{11})/) || path.match(/\/(?:shorts|live|embed)\/([\w-]{11})/);
      return m ? m[1] : null;
    }
    const m = path.match(/\/(?:reel|reels|videos|video|watch)\/(\d{6,})/) || path.match(/[?&]v=(\d{6,})/);
    return m ? m[1] : null;
  }

  // YouTube plays ads in the same <video>.
  const adShowing = (entry) => platform === "youtube" && !!entry.video.closest(".ad-showing");

  function requestTranslation(id) {
    const entry = tracked.get(id);
    if (!entry) return;
    if (entry.mode === "preparing") return cancelPrepare(entry);
    if (entry.mode === "ready" || entry.mode === "live") return stopTranslation(entry);
    prepare(entry);
  }

  // Keep the video paused while its translation is being made (except while
  // fol itself is listening to it).
  function hold(entry) {
    const v = entry.video;
    entry.holdHandler = () => { if (entry.mode === "preparing" && !entry.listening) v.pause(); };
    v.addEventListener("play", entry.holdHandler);
    v.addEventListener("playing", entry.holdHandler);
    v.pause();
  }

  function release(entry) {
    if (!entry.holdHandler) return;
    entry.video.removeEventListener("play", entry.holdHandler);
    entry.video.removeEventListener("playing", entry.holdHandler);
    entry.holdHandler = null;
  }

  async function prepare(entry) {
    const v = entry.video;
    entry.wasPlaying = !v.paused;
    entry.resumeAt = v.currentTime;
    entry.jobId = null;
    setMode(entry, "preparing");
    hold(entry);
    show(entry, "fol: preparing the translation…", "status");
    if (adShowing(entry)) {
      show(entry, "fol: waiting for the ad to finish…", "status");
      await waitForAd(entry);
      if (entry.mode !== "preparing") return;
      entry.resumeAt = 0;
    }
    if (!Number.isFinite(v.duration)) {
      // A live stream: there is no "whole video" to translate first.
      release(entry);
      setMode(entry, "idle");
      if (entry.wasPlaying) v.play().catch(() => {});
      startLive(entry, "fol: this is a live video, translating as it plays.");
      return;
    }
    const r = await chrome.runtime
      .sendMessage({
        type: "FOL_VIDEO_PREPARE",
        platform,
        src: v.currentSrc || v.src || "",
        pageVideoId: pageVideoId(entry),
        // Names the video when the URL doesn't (e.g. a feed): page + length.
        pageKey: location.host + location.pathname + location.search + "#" + Math.round(v.duration),
        duration: v.duration
      })
      .catch((e) => ({ ok: false, error: e.message }));
    if (entry.mode !== "preparing") return; // cancelled meanwhile
    if (!r || !r.ok) {
      release(entry);
      setMode(entry, "idle");
      if (entry.wasPlaying) v.play().catch(() => {});
      startLive(entry, "fol: " + ((r && r.error) || "speech engine not reachable") + ". Translating as it plays instead.");
      return;
    }
    entry.jobId = r.jobId;
    entry.videoKey = r.key;
  }

  function waitForAd(entry) {
    return new Promise((resolve) => {
      const check = () => (!adShowing(entry) || entry.mode !== "preparing" ? resolve() : setTimeout(check, 300));
      check();
    });
  }

  // No audio file: listen to the video (muted, 4×, behind a curtain) and send
  // the recording to the speech engine.
  async function listen(entry) {
    const v = entry.video, jobId = entry.jobId;
    const toEngine = (msg) => chrome.runtime.sendMessage({ target: "offscreen", jobId, ...msg });
    const alive = setInterval(() => toEngine({ type: "FOL_SCAN_ALIVE" }).catch(() => {}), 5000);
    const stillWanted = () => entry.mode === "preparing" && entry.jobId === jobId;
    entry.listening = true;
    entry.overlay.classList.add("fol-listening");
    try {
      let audio = null;
      for (let attempt = 0; !audio; attempt++) {
        if (adShowing(entry)) {
          show(entry, "fol: waiting for the ad to finish…", "status");
          await waitForAd(entry);
        }
        if (!stillWanted()) return;
        try {
          audio = await FolFastListen.listen(v, {
            cancelled: () => !stillWanted() || adShowing(entry),
            onProgress: (f) => {
              entry.listenPct = Math.round(f * 100);
              showListening(entry);
            }
          });
        } catch (e) {
          // An ad came up in the middle: listen again once it's over.
          if (!stillWanted() || !adShowing(entry) || attempt >= 2) throw e;
        }
      }
      entry.listening = false;
      entry.overlay.classList.remove("fol-listening");
      if (!stillWanted()) return;
      v.currentTime = entry.resumeAt; // show the user's spot while the translation is made
      show(entry, "fol: listened to the whole video, now translating…", "status");
      const R = FolFastListen.RATE, PIECE = 30 * R;
      for (let i = 0; i < audio.length; i += PIECE) {
        const r = await toEngine({ type: "FOL_SCAN_AUDIO", offset: i / R, pcm: FolFastListen.toBase64Pcm16(audio.subarray(i, i + PIECE)) });
        if (!r || !r.ok) throw new Error((r && r.error) || "the speech engine stopped");
      }
      await toEngine({ type: "FOL_SCAN_END", duration: audio.length / R });
    } catch (e) {
      if (entry.cancelledWhileListening) {
        // The user pressed Cancel: back to where they were.
        entry.cancelledWhileListening = false;
        v.currentTime = entry.resumeAt;
        if (entry.wasPlaying) v.play().catch(() => {});
        return;
      }
      if (!stillWanted()) return;
      chrome.runtime.sendMessage({ type: "FOL_VIDEO_CANCEL", jobId }).catch(() => {});
      v.currentTime = entry.resumeAt;
      onVideoFailed(entry, { error: e.message });
    } finally {
      clearInterval(alive);
      entry.listening = false;
      entry.overlay.classList.remove("fol-listening");
    }
  }

  function showListening(entry) {
    const lines = [`fol: listening to the video with the sound off… ${entry.listenPct || 0}%`, "The video starts when the translation is ready."];
    if (entry.downloadNote) lines.push(entry.downloadNote);
    show(entry, lines.join("\n"), "status");
  }

  function cancelPrepare(entry, { newVideo = false } = {}) {
    if (entry.jobId) chrome.runtime.sendMessage({ type: "FOL_VIDEO_CANCEL", jobId: entry.jobId }).catch(() => {});
    release(entry);
    setMode(entry, "idle");
    show(entry, "", "status");
    // While listening, the video is put back once listening has stopped (listen()).
    if (entry.listening) entry.cancelledWhileListening = !newVideo;
    else if (entry.wasPlaying && !newVideo) entry.video.play().catch(() => {});
  }

  function onVideoDone(entry, msg) {
    const v = entry.video;
    entry.cues = msg.cues || [];
    entry.cuesLanguage = settings.targetLanguage;
    entry.overlay.dataset.folCached = msg.cached || "";
    release(entry);
    setMode(entry, "ready");
    if (Math.abs(v.currentTime - entry.resumeAt) > 0.3) v.currentTime = entry.resumeAt;
    if (!entry.cues.length) show(entry, "fol: no speech found in this video.", "status", 4);
    else show(entry, "", "status");
    startCues(entry);
    v.play().catch(() => show(entry, "fol: translation ready, press play.", "status", 4));
  }

  function onVideoFailed(entry, msg) {
    release(entry);
    setMode(entry, "idle");
    if (entry.wasPlaying) entry.video.play().catch(() => {});
    startLive(entry, "fol: couldn't translate the whole video first (" + msg.error + "), translating as it plays instead.");
  }

  // Timed subtitles: show the cue for the current playback position. Seeking,
  // rewinding and replaying just look up a different cue.
  function startCues(entry) {
    const v = entry.video;
    entry.cueIndex = -2;
    entry.render = () => {
      if (entry.mode !== "ready") return;
      const t = v.currentTime, cues = entry.cues;
      let lo = 0, hi = cues.length - 1, i = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (cues[mid].start <= t) { i = mid; lo = mid + 1; } else hi = mid - 1;
      }
      const index = i >= 0 && t < cues[i].end ? i : -1;
      if (index === entry.cueIndex) return;
      entry.cueIndex = index;
      if (index >= 0) show(entry, cues[index].text, "text");
      else if (entry.overlay.querySelector(".fol-subtitles").dataset.lang) show(entry, "", "text");
    };
    for (const ev of ["timeupdate", "seeking", "seeked", "play"]) v.addEventListener(ev, entry.render);
    entry.renderTimer = setInterval(entry.render, 150); // timeupdate alone fires only ~4 times a second
    entry.render();
  }

  function stopCues(entry) {
    if (!entry.render) return;
    for (const ev of ["timeupdate", "seeking", "seeked", "play"]) entry.video.removeEventListener(ev, entry.render);
    clearInterval(entry.renderTimer);
    entry.render = null;
  }

  function startLive(entry, note) {
    if (typeof FolAudioSession !== "function") {
      show(entry, "fol: extension not fully loaded, try reloading the page.", "status", 4);
      return;
    }
    const subtitles = entry.overlay.querySelector(".fol-subtitles");
    entry.session = new FolAudioSession(entry.video, {
      onText: (text, seconds, info) => { subtitles.dataset.info = info || ""; show(entry, text, "text", seconds); },
      onStatus: (text) => show(entry, text, "status")
    });
    setMode(entry, "live");
    entry.session.start().then(() => { if (note && !entry.session?.gotResult) show(entry, note, "status", 6); });
  }

  function stopTranslation(entry, opts) {
    if (entry.mode === "preparing") cancelPrepare(entry, opts);
    if (entry.session) { entry.session.stop(); entry.session = null; }
    stopCues(entry);
    release(entry);
    setMode(entry, "idle");
    show(entry, "", "status");
  }

  const entryForJob = (jobId) => [...tracked.values()].find((e) => e.jobId === jobId && e.mode === "preparing");

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === "FOL_ASR_PROGRESS") {
      // Model download/loading progress.
      for (const entry of tracked.values()) {
        if (entry.listening) {
          entry.downloadNote = /100%$/.test(msg.text) ? "" : msg.text;
          showListening(entry);
        } else if (entry.mode === "preparing" || (entry.mode === "live" && entry.session && !entry.session.gotResult)) show(entry, msg.text, "status");
      }
    } else if (msg.type === "FOL_VIDEO_NEED_AUDIO") {
      const entry = entryForJob(msg.jobId);
      if (entry) listen(entry);
    } else if (msg.type === "FOL_VIDEO_PROGRESS") {
      const entry = entryForJob(msg.jobId);
      if (entry) show(entry, `fol: ${msg.stage}… ${msg.pct}% (the video starts when the translation is ready)`, "status");
    } else if (msg.type === "FOL_VIDEO_DONE") {
      const entry = entryForJob(msg.jobId);
      if (entry) onVideoDone(entry, msg);
    } else if (msg.type === "FOL_VIDEO_FAILED") {
      const entry = entryForJob(msg.jobId);
      if (entry) onVideoFailed(entry, msg);
    }
  });

  function track(video) {
    if (video.dataset.folId || !isPlayer(video)) return false;
    const id = "fol-" + nextId++;
    video.dataset.folId = id;
    video.dataset.folPlatform = platform;

    const container = findContainer(video);
    if (!container) return false;
    if (getComputedStyle(container).position === "static") {
      container.classList.add("fol-positioned");
    }
    const overlay = createOverlay(id);
    overlay.hidden = !settings.enabled;
    container.appendChild(overlay);
    const entry = { video, overlay, mode: "idle" };
    tracked.set(id, entry);
    // A different video loaded into the same player (e.g. swiping to the next
    // reel): its translation no longer applies.
    video.addEventListener("emptied", () => { if (entry.mode !== "idle") stopTranslation(entry, { newVideo: true }); });
    return true;
  }

  function untrackRemoved() {
    let changed = false;
    for (const [id, entry] of tracked) {
      if (!entry.video.isConnected) {
        stopTranslation(entry);
        entry.overlay.remove();
        tracked.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function scan() {
    let changed = untrackRemoved();
    for (const video of document.querySelectorAll("video")) {
      if (track(video)) changed = true;
    }
    if (changed) report();
  }

  function report() {
    chrome.runtime
      .sendMessage({ type: "FOL_VIDEOS_CHANGED", platform, videoCount: tracked.size })
      .catch(() => {}); // service worker may be restarting; next scan retries
  }

  // These sites are single-page apps that add videos as you scroll, so watch
  // the DOM. Throttle scans to at most one per animation frame-ish window.
  let scheduled = false;
  function scheduleScan() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      scan();
    }, 250);
  }

  new MutationObserver(scheduleScan).observe(document.documentElement, {
    childList: true,
    subtree: true
  });
  // Videos often get their size only after metadata loads.
  document.addEventListener("loadedmetadata", scheduleScan, true);

  function applySettings() {
    document.documentElement.dataset.folTheme = settings.subtitleTheme || "gold";
    document.documentElement.dataset.folSize = settings.subtitleSize || "large";
    for (const entry of tracked.values()) {
      entry.overlay.hidden = !settings.enabled;
      if (!settings.enabled) stopTranslation(entry);
      else if (entry.mode === "ready" && entry.cuesLanguage !== settings.targetLanguage) {
        // New language: translate again (the transcript is cached, so this is quick).
        stopTranslation(entry);
        prepare(entry);
      }
      entry.overlay.querySelector(".fol-button").textContent = buttonLabel(entry);
    }
  }

  chrome.storage.sync.get(FOL_DEFAULT_SETTINGS).then((stored) => {
    settings = stored;
    applySettings();
    scan();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    for (const [key, { newValue }] of Object.entries(changes)) settings[key] = newValue;
    applySettings();
  });
})();
