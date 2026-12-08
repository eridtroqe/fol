const KEYS = ["targetLanguage", "enabled", "showSubtitles", "dubAudio"];
const statusEl = document.getElementById("status");
const select = document.getElementById("targetLanguage");

for (const lang of FOL_LANGUAGES) {
  select.add(new Option(lang.name, lang.code));
}

async function load() {
  const settings = await chrome.storage.sync.get(FOL_DEFAULT_SETTINGS);
  select.value = settings.targetLanguage;
  for (const key of ["enabled", "showSubtitles", "dubAudio"]) {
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
