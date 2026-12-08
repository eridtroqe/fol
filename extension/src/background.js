// fol service worker: owns settings defaults and per-tab video state.
importScripts("languages.js");

// The captions feature (extension/captions/) handles FOL_TRANSLATE_REQUEST
// (text translation). Load it when present; the worker still starts without it.
try {
  importScripts("../captions/translate.js");
} catch (e) {
  // captions/translate.js not in this build yet
}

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
  if (Object.keys(missing).length) await chrome.storage.sync.set(missing);

  if (details.reason === "install") chrome.runtime.openOptionsPage();
});

// ---- on-device speech engine (audio/offscreen.html runs Whisper)
const OFFSCREEN_URL = "audio/offscreen.html";
let creatingOffscreen = null;

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
  });
  if (existing.length) return;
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
    case "FOL_ASR_PROGRESS": {
      // From the offscreen page; pass download progress on to the tab.
      if (message.tabId != null) chrome.tabs.sendMessage(message.tabId, message).catch(() => {});
      return;
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(tabKey(tabId)));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  // Full page loads reset the count; the content script reports again.
  if (info.status === "loading" && info.url) {
    chrome.storage.session.remove(tabKey(tabId));
    updateBadge(tabId, 0);
  }
});
