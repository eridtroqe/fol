// fol service worker: owns settings defaults and per-tab video state.
importScripts("languages.js");

// Per-tab state lives in storage.session so it survives the service worker
// being stopped and restarted. Key: "tab:<id>" -> { platform, videoCount }.
const tabKey = (tabId) => "tab:" + tabId;

chrome.runtime.onInstalled.addListener(async (details) => {
  const stored = await chrome.storage.sync.get(null);
  const defaults = {
    ...FOL_DEFAULT_SETTINGS,
    targetLanguage: folMatchLanguage(chrome.i18n.getUILanguage())
  };
  // Only fill in keys the user hasn't set yet, and replace a language or
  // speech model that is no longer offered.
  const missing = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (!(key in stored)) missing[key] = value;
  }
  if (stored.targetLanguage && !FOL_LANGUAGES.some((l) => l.code === stored.targetLanguage)) {
    missing.targetLanguage = defaults.targetLanguage;
  }
  if (stored.speechModel && !["auto", "base", "small", "turbo"].includes(stored.speechModel)) {
    missing.speechModel = "auto";
  }
  if (stored.subtitleTheme && !FOL_THEMES.some((t) => t.id === stored.subtitleTheme)) {
    missing.subtitleTheme = FOL_DEFAULT_SETTINGS.subtitleTheme;
  }
  if (stored.subtitleSize && !FOL_SIZES.some((s) => s.id === stored.subtitleSize)) {
    missing.subtitleSize = FOL_DEFAULT_SETTINGS.subtitleSize;
  }
  if (Object.keys(missing).length) await chrome.storage.sync.set(missing);

  if (details.reason === "install") chrome.runtime.openOptionsPage();
  downloadModels();
});

// ---- models downloaded ahead
// Right after installing (and at each browser start, in case that was cut
// short), and whenever the language or speech model changes, the speech
// engine downloads the models videos will need. Videos then never wait for a
// download. Progress is in chrome.storage.local "modelDownload".
chrome.runtime.onStartup.addListener(() => downloadModels());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && (changes.targetLanguage || changes.speechModel)) downloadModels();
});

let downloadsRunning = 0;
let openedForDownloads = false; // the engine page was opened only to download
async function downloadModels() {
  downloadsRunning++;
  let r = null;
  try {
    if (!(await engineIsOpen())) openedForDownloads = true;
    r = await withEngine((settings) =>
      chrome.runtime.sendMessage({ target: "offscreen", type: "FOL_MODELS_DOWNLOAD", targetLanguage: settings.targetLanguage, speechModel: settings.speechModel })
    );
  } finally {
    // Once the last check is done, close the engine page again if nothing else
    // uses it: that also gives back the memory used while downloading.
    if (--downloadsRunning === 0 && openedForDownloads) {
      openedForDownloads = false;
      if (r && r.idle) chrome.offscreen.closeDocument().catch(() => {});
    }
  }
}

// ---- on-device speech engine (audio/offscreen.html runs Whisper)
const OFFSCREEN_URL = "audio/offscreen.html";
let creatingOffscreen = null;

async function engineIsOpen() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
  });
  return existing.length > 0;
}

async function ensureOffscreen() {
  if (await engineIsOpen()) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ["WORKERS"],
      justification: "Runs the Whisper speech model on this device to transcribe and translate video audio."
    })
    .finally(() => (creatingOffscreen = null));
  await creatingOffscreen;
}

async function withEngine(send) {
  try {
    await ensureOffscreen();
    const settings = await chrome.storage.sync.get(FOL_DEFAULT_SETTINGS);
    return (await send(settings)) || { ok: false, error: "speech engine did not answer" };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---- finding a video's full audio track
// Facebook and Instagram stream video in pieces (DASH): separate audio and video
// files fetched a byte range at a time. Each request's "efg" parameter says
// which video it belongs to and whether it is the audio track, so we note the
// audio file of every video a tab loads. Without the byte range, the same URL
// returns the whole audio file, which the speech engine can read in one go.
const AUDIO_LOG_LIMIT = 40;
// tabId -> Map(videoId -> { url, duration, at }). Mirrored to storage.session
// because the service worker may be stopped between the page loading a video
// and the user pressing Translate.
const audioLog = new Map();
const audioKey = (tabId) => "audio:" + tabId;

async function getAudioLog(tabId) {
  if (!audioLog.has(tabId)) {
    const stored = (await chrome.storage.session.get(audioKey(tabId)))[audioKey(tabId)] || [];
    if (!audioLog.has(tabId)) audioLog.set(tabId, new Map(stored));
  }
  return audioLog.get(tabId);
}

function readEfg(url) {
  try {
    const efg = url.searchParams.get("efg");
    return efg ? JSON.parse(atob(decodeURIComponent(efg))) : null;
  } catch {
    return null;
  }
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const url = new URL(details.url);
    const efg = readEfg(url);
    // Instagram names the video by asset id (its video_id is null).
    const videoId = efg && (efg.video_id || efg.xpv_asset_id);
    if (!videoId || !/audio/i.test(efg.vencode_tag || "")) return;
    url.searchParams.delete("bytestart");
    url.searchParams.delete("byteend");
    const id = String(videoId);
    const entry = { url: url.toString(), duration: Number(efg.duration_s) || null, at: Date.now() };
    getAudioLog(details.tabId).then((log) => {
      const known = log.get(id);
      if (known && known.url === entry.url) return; // same file, another byte range
      log.delete(id); // re-insert so the newest is last
      log.set(id, entry);
      while (log.size > AUDIO_LOG_LIMIT) log.delete(log.keys().next().value);
      chrome.storage.session.set({ [audioKey(details.tabId)]: [...log.entries()] });
    });
  },
  { urls: ["*://*.fbcdn.net/*", "*://*.cdninstagram.com/*"] }
);

const platform = (message) => message.platform || "web";

// Pick the audio file for a <video>: its own URL when it plays a plain file,
// else by id when the page names one, else those of about its length among
// recently loaded audio tracks (`several`, newest first: the engine measures them).
async function findAudioSource(tabId, { platform, src, pageVideoId, duration }) {
  if (src && /^https?:/.test(src)) {
    const u = new URL(src);
    return { url: src, key: platform + ":" + (pageVideoId || u.origin + u.pathname) };
  }
  const log = await getAudioLog(tabId);
  if (pageVideoId && log.has(pageVideoId)) {
    const hit = log.get(pageVideoId);
    if (!duration || !hit.duration || Math.abs(hit.duration - duration) <= 2) return { url: hit.url, key: platform + ":" + pageVideoId };
  }
  const several = [...log.entries()].filter(([, a]) => duration && a.duration && Math.abs(a.duration - duration) <= 1.5)
    .map(([id, a]) => ({ url: a.url, key: platform + ":" + id })).reverse();
  return several.length ? { several } : null;
}


function updateBadge(tabId, count) {
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#3b5bdb" });
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : "" });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message && message.type) {
    case "FOL_VIDEOS_CHANGED": {
      const tabId = sender.tab && sender.tab.id;
      if (tabId == null) return;
      chrome.storage.session.set({
        [tabKey(tabId)]: { platform: message.platform, videoCount: message.videoCount }
      });
      updateBadge(tabId, message.videoCount);
      return;
    }
    case "FOL_MODELS_STATUS": {
      chrome.storage.local.set({ modelDownload: message.status });
      return;
    }
    case "FOL_MODELS_DOWNLOAD": {
      downloadModels();
      return;
    }
    case "FOL_GET_TAB_STATE": {
      const key = tabKey(message.tabId);
      chrome.storage.session.get(key).then((r) => sendResponse(r[key] || null));
      return true;
    }
    case "FOL_AUDIO_START": {
      // Load the speech model early (first time: download) so the first chunk
      // of audio doesn't wait for it.
      const tabId = sender.tab && sender.tab.id;
      withEngine(async (settings) =>
        chrome.runtime.sendMessage({
          target: "offscreen", type: "FOL_ASR_PREPARE", tabId,
          speechModel: settings.speechModel, targetLanguage: settings.targetLanguage
        })
      ).then(sendResponse);
      return true;
    }
    case "FOL_AUDIO_CHUNK": {
      const tabId = sender.tab && sender.tab.id;
      withEngine(async (settings) =>
        chrome.runtime.sendMessage({
          target: "offscreen",
          type: "FOL_ASR_RUN",
          tabId,
          audio: message.audio,
          sourceLanguage: message.sourceLanguage || null,
          languages: FOL_LANGUAGES.map((l) => l.code),
          targetLanguage: settings.targetLanguage,
          speechModel: settings.speechModel
        })
      ).then(sendResponse);
      return true;
    }
    case "FOL_TRANSLATE_REQUEST": {
      // A caption shown on a page (captions/content.js), translated on this computer.
      withEngine(() =>
        chrome.runtime.sendMessage({ target: "offscreen", type: "FOL_TEXT_TRANSLATE", text: message.text, source: message.source, targetLanguage: message.targetLanguage })
      ).then(sendResponse);
      return true;
    }
    case "FOL_VIDEO_PREPARE": {
      // Translate a video part by part: find its audio, then hand the job to the
      // speech engine. Progress and the translated parts come back as
      // FOL_VIDEO_* messages forwarded to the tab.
      const tabId = sender.tab && sender.tab.id;
      const jobId = message.jobId;
      Promise.all([findAudioSource(tabId, message), chrome.storage.local.get("testPartDelayMs")]).then(([source, test]) => {
        // No audio file: the tab will listen to the video itself (fast listening).
        // (Captions need no audio, and a file of about the same length is no name.)
        if (!source || (source.several && message.captions)) source = { url: null, key: platform(message) + ":" + (message.pageVideoId || message.pageKey) };
        withEngine(async (settings) =>
        chrome.runtime.sendMessage({
          target: "offscreen",
          type: "FOL_VIDEO_PROCESS",
          tabId,
          jobId,
          key: source.key,
          url: source.url,
          several: source.several || null,
          duration: message.duration,
          position: message.position,
          // YouTube captions, when the video has some: no audio is needed then.
          captions: message.captions || null,
          // The next reel, made while another is watched: after what is watched,
          // and only its first `until` seconds.
          ahead: !!message.ahead,
          // The language spoken, when the site says so (a hint: still checked).
          spokenHint: message.spokenHint || null,
          until: message.until || null,
          languages: FOL_LANGUAGES.map((l) => l.code),
          targetLanguage: settings.targetLanguage,
          speechModel: settings.speechModel,
          // Only set by audio/test/run.mjs, to act like a slower computer.
          testPartDelayMs: test.testPartDelayMs || 0
        })
        ).then((r) => sendResponse(r && r.ok ? { ok: true } : r));
      });
      return true;
    }
    case "FOL_VIDEO_CANCEL": {
      chrome.runtime.sendMessage({ target: "offscreen", type: "FOL_VIDEO_CANCEL", jobId: message.jobId }).catch(() => {});
      return;
    }
    case "FOL_VIDEO_PROGRESS":
    case "FOL_VIDEO_NEED_AUDIO":
    case "FOL_VIDEO_PART":
    case "FOL_VIDEO_DONE":
    case "FOL_VIDEO_FAILED":
    case "FOL_ASR_PROGRESS": {
      // From the offscreen page; pass download progress on to the tab.
      if (message.tabId != null) chrome.tabs.sendMessage(message.tabId, message).catch(() => {});
      return;
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.runtime.sendMessage({ target: "offscreen", type: "FOL_VIDEO_CANCEL", tabId }).catch(() => {});
  chrome.storage.session.remove(tabKey(tabId));
  audioLog.delete(tabId);
  chrome.storage.session.remove(audioKey(tabId));
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  // Full page loads reset the count; the content script reports again.
  if (info.status === "loading" && info.url) {
    chrome.storage.session.remove(tabKey(tabId));
    updateBadge(tabId, 0);
  }
});
