// Shared list of supported languages. Loaded by the content script, the service
// worker (importScripts), the options page and the popup.
// For now fol works with English, Italian and Albanian only: these are the
// languages translations go into AND the languages the speech engine listens
// for. Codes are ISO 639-1 / BCP-47 base codes.
var FOL_LANGUAGES = [
  { code: "en", name: "English" },
  { code: "it", name: "Italiano (Italian)" },
  { code: "sq", name: "Shqip (Albanian)" }
];

var FOL_DEFAULT_SETTINGS = {
  targetLanguage: "en",
  enabled: true,
  showSubtitles: true,
  dubAudio: false,
  hideOriginalCaptions: false,
  // Whisper model for audio translation, downloaded once, runs on this device.
  // "auto": base (fast) for English and Italian, large-v3-turbo for Albanian,
  // which the small models transcribe poorly. "base", "small", "turbo": use
  // that model for every language.
  speechModel: "auto"
};

// Pick the closest supported language for a browser locale like "sq-AL".
function folMatchLanguage(locale) {
  if (!locale) return FOL_DEFAULT_SETTINGS.targetLanguage;
  var base = String(locale).toLowerCase().split(/[-_]/)[0];
  for (var i = 0; i < FOL_LANGUAGES.length; i++) {
    if (FOL_LANGUAGES[i].code === base) return base;
  }
  return FOL_DEFAULT_SETTINGS.targetLanguage;
}
