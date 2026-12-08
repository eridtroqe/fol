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

    // Where subtitles will be drawn later.
    const subtitles = document.createElement("div");
    subtitles.className = "fol-subtitles";
    subtitles.setAttribute("aria-live", "polite");

    overlay.append(button, subtitles);
    return overlay;
  }

  function requestTranslation(id, button) {
    const entry = tracked.get(id);
    if (!entry) return;
    button.disabled = true;
    chrome.runtime.sendMessage(
      {
        type: "FOL_AUDIO_TRANSLATE_REQUEST",
        folId: id,
        platform,
        src: entry.video.currentSrc || null,
        pageUrl: location.href
      },
      (response) => {
        button.disabled = false;
        const subtitles = entry.overlay.querySelector(".fol-subtitles");
        if (chrome.runtime.lastError || !response) {
          subtitles.textContent = "fol: extension not reachable, try reloading the page.";
        } else if (!response.ok) {
          subtitles.textContent =
            "fol: translation to " + languageName(response.targetLanguage) + " is not built yet.";
        }
        setTimeout(() => (subtitles.textContent = ""), 4000);
      }
    );
  }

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
    for (const { overlay } of tracked.values()) {
      overlay.hidden = !settings.enabled;
      overlay.querySelector(".fol-button").textContent =
        "Translate → " + settings.targetLanguage.toUpperCase();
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
