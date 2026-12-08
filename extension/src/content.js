// fol content script: finds video players on Facebook, Instagram and TikTok,
// tags them, and adds a small translate button on top of each one.
(function () {
  "use strict";
  if (window.__folContentLoaded) return;
  window.__folContentLoaded = true;

  function detectPlatform(hostname) {
    if (/(^|\.)facebook\.com$/.test(hostname)) return "facebook";
    if (/(^|\.)instagram\.com$/.test(hostname)) return "instagram";
    if (/(^|\.)tiktok\.com$/.test(hostname)) return "tiktok";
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
    tiktok: ['[data-e2e="feed-video"]', '[data-e2e="browse-video"]', '[class*="DivVideoContainer"]', '[class*="DivBasicPlayerWrapper"]']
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
      requestTranslation(id, button);
    });

    // Translated speech is drawn here.
    const subtitles = document.createElement("div");
    subtitles.className = "fol-subtitles";
    subtitles.setAttribute("aria-live", "polite");

    overlay.append(button, subtitles);
    return overlay;
  }

  // Audio translation: the button starts/stops an on-device Whisper session
  // (audio/capture.js) for that video.
  function buttonLabel(entry) {
    return entry && entry.session ? "■ Stop translating" : "Translate → " + settings.targetLanguage.toUpperCase();
  }

  function requestTranslation(id, button) {
    const entry = tracked.get(id);
    if (!entry) return;
    if (entry.session) {
      stopSession(entry);
      return;
    }
    const subtitles = entry.overlay.querySelector(".fol-subtitles");
    let clearTimer = null;
    const show = (text, kind, seconds) => {
      clearTimeout(clearTimer);
      subtitles.textContent = text;
      subtitles.classList.toggle("fol-status", kind === "status");
      subtitles.classList.toggle("fol-long", text.length > 90);
      placeSubtitles(entry, subtitles);
      subtitles.classList.toggle("fol-long", text.length > 90);
      placeSubtitles(entry, subtitles);
      if (kind === "text") subtitles.dataset.lang = settings.targetLanguage.toUpperCase();
      else delete subtitles.dataset.lang;
      if (seconds) clearTimer = setTimeout(() => (subtitles.textContent = ""), seconds * 1000);
    };
    if (typeof FolAudioSession !== "function") {
      show("fol: extension not fully loaded, try reloading the page.", "status", 4);
      return;
    }
    entry.show = show;
    entry.session = new FolAudioSession(entry.video, {
      onText: (text, seconds, info) => { subtitles.dataset.info = info || ""; show(text, "text", seconds); },
      onStatus: (text) => show(text, "status", 0)
    });
    entry.session.start();
    button.textContent = buttonLabel(entry);
    button.classList.add("fol-active");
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

  // Sit near the bottom of the picture itself; players often have black bars,
  // so the container is taller than the video.
  function placeSubtitles(entry, subtitles) {
    const vr = entry.video.getBoundingClientRect();
    const or = entry.overlay.getBoundingClientRect();
    if (!vr.height || !or.height) return;
    const bottom = Math.max(0, or.bottom - vr.bottom) + vr.height * 0.1;
    subtitles.style.bottom = Math.round(bottom) + "px";
  }

  function stopSession(entry) {
    if (!entry.session) return;
    entry.session.stop();
    entry.session = null;
    const subtitles = entry.overlay.querySelector(".fol-subtitles");
    subtitles.textContent = "";
    const button = entry.overlay.querySelector(".fol-button");
    button.textContent = buttonLabel(entry);
    button.classList.remove("fol-active");
  }

  // Model download progress from the speech engine.
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "FOL_ASR_PROGRESS") return;
    for (const entry of tracked.values()) {
      if (entry.session && !entry.session.gotResult && entry.show) entry.show(msg.text, "status", 0);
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
    tracked.set(id, { video, overlay });
    return true;
  }

  function untrackRemoved() {
    let changed = false;
    for (const [id, entry] of tracked) {
      if (!entry.video.isConnected) {
        stopSession(entry);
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
    for (const entry of tracked.values()) {
      entry.overlay.hidden = !settings.enabled;
      if (!settings.enabled) stopSession(entry);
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
