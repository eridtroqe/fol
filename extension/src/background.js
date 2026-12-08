// fol service worker: owns settings defaults and per-tab video state.
importScripts("languages.js");

// The captions feature (extension/captions/, built in a separate branch)
// provides the real FOL_TRANSLATE_REQUEST handler. Load it when present and
// fall back to the placeholder below until that branch is merged.
let captionsLoaded = false;
try {
  importScripts("../captions/translate.js");
  captionsLoaded = true;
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
  // Only fill in keys the user hasn't set yet.
  const missing = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (!(key in stored)) missing[key] = value;
  }
  if (Object.keys(missing).length) await chrome.storage.sync.set(missing);

  if (details.reason === "install") chrome.runtime.openOptionsPage();
});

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
    case "FOL_TRANSLATE_REQUEST": {
      if (captionsLoaded) return; // captions/translate.js answers this one
      // TODO: real pipeline. Plan: capture audio (tabCapture/offscreen doc),
      // speech-to-text, translate into settings.targetLanguage, then send
      // subtitle cues (and optionally dubbed audio) back to the tab.
      chrome.storage.sync.get(FOL_DEFAULT_SETTINGS).then((settings) => {
        sendResponse({
          ok: false,
          reason: "not_implemented",
          targetLanguage: settings.targetLanguage
        });
      });
      return true; // keep the channel open for the async response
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
