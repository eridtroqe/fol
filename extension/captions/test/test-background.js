// Test-only worker: stands in for the offline translator (the real one is
// checked by audio/test/run.mjs, section "drawn").
self.sent = []; // every caption it was asked to translate
self.sources = new Set(); // the languages they were said to be in
self.delayMs = 0;
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== "FOL_TRANSLATE_REQUEST") return;
  self.sent.push(msg.text);
  self.sources.add(msg.source);
  setTimeout(() => sendResponse({ ok: true, text: "[" + msg.targetLanguage + "] " + msg.text }), self.delayMs);
  return true;
});
