const SELECTS = ["targetLanguage", "speechModel"];
const KEYS = ["targetLanguage", "speechModel", "enabled", "showSubtitles", "hideOriginalCaptions", "dubAudio"];
const statusEl = document.getElementById("status");
const select = document.getElementById("targetLanguage");

for (const lang of FOL_LANGUAGES) {
  select.add(new Option(lang.name, lang.code));
}

async function load() {
  const settings = await chrome.storage.sync.get(FOL_DEFAULT_SETTINGS);
  for (const key of SELECTS) document.getElementById(key).value = settings[key];
  for (const key of KEYS.filter((k) => !SELECTS.includes(k))) {
    document.getElementById(key).checked = settings[key];
  }
}

let statusTimer;
async function save(key, value) {
  await chrome.storage.sync.set({ [key]: value });
  statusEl.textContent = "Saved";
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => (statusEl.textContent = ""), 1500);
}

for (const key of KEYS) {
  const el = document.getElementById(key);
  el.addEventListener("change", () =>
    save(key, el.type === "checkbox" ? el.checked : el.value)
  );
}

load();
