// Shared list of target languages. Loaded by the content script, the service
// worker (importScripts), the options page and the popup.
// GUESS: a starter list of widely spoken languages. Codes are BCP-47 so they
// can be passed straight to most speech/translation APIs later.
var FOL_LANGUAGES = [
  { code: "en", name: "English" },
  { code: "es", name: "Español (Spanish)" },
  { code: "fr", name: "Français (French)" },
  { code: "de", name: "Deutsch (German)" },
  { code: "it", name: "Italiano (Italian)" },
  { code: "pt", name: "Português (Portuguese)" },
  { code: "sq", name: "Shqip (Albanian)" },
  { code: "tr", name: "Türkçe (Turkish)" },
  { code: "ru", name: "Русский (Russian)" },
  { code: "uk", name: "Українська (Ukrainian)" },
  { code: "pl", name: "Polski (Polish)" },
  { code: "nl", name: "Nederlands (Dutch)" },
  { code: "el", name: "Ελληνικά (Greek)" },
  { code: "ar", name: "العربية (Arabic)" },
  { code: "hi", name: "हिन्दी (Hindi)" },
  { code: "bn", name: "বাংলা (Bengali)" },
  { code: "ur", name: "اردو (Urdu)" },
  { code: "id", name: "Bahasa Indonesia (Indonesian)" },
  { code: "vi", name: "Tiếng Việt (Vietnamese)" },
  { code: "th", name: "ไทย (Thai)" },
  { code: "zh", name: "中文 (Chinese)" },
  { code: "ja", name: "日本語 (Japanese)" },
  { code: "ko", name: "한국어 (Korean)" }
];

var FOL_DEFAULT_SETTINGS = {
  targetLanguage: "en",
  enabled: true,
  showSubtitles: true,
  dubAudio: false,
  hideOriginalCaptions: false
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
