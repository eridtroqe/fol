const SELECTS = ["targetLanguage", "speechModel"];
const KEYS = ["targetLanguage", "speechModel", "enabled", "showSubtitles", "hideOriginalCaptions", "dubAudio"];
const statusEl = document.getElementById("status");
const select = document.getElementById("targetLanguage");

for (const lang of FOL_LANGUAGES) {
  select.add(new Option(lang.name, lang.code));
}

// Theme picker: one card per theme, each with a preview on a video-like
// background, in the language translations go into.
const SAMPLE = {
  en: "Good morning! The new bridge opens next week.",
  it: "Buongiorno! Il nuovo ponte apre la prossima settimana.",
  sq: "Mirëmëngjes! Ura e re hapet javën tjetër."
};
const themesEl = document.getElementById("themes");
for (const theme of FOL_THEMES) {
  const card = document.createElement("label");
  card.className = "theme-card";
  card.dataset.folTheme = theme.id;
  card.innerHTML = `
    <input type="radio" name="subtitleTheme" value="${theme.id}">
    <span class="theme-preview"><span class="fol-sub-text"></span></span>
    <span class="theme-name"></span>
    <span class="theme-detail"></span>`;
  card.querySelector(".theme-name").textContent = theme.name;
  card.querySelector(".theme-detail").textContent = theme.detail;
  card.querySelector("input").addEventListener("change", () => save("subtitleTheme", theme.id));
  themesEl.append(card);
}
// Text size: three buttons, each showing "Aa" at its size.
const sizesEl = document.getElementById("sizes");
for (const size of FOL_SIZES) {
  const opt = document.createElement("label");
  opt.className = "size-option";
  opt.dataset.folSize = size.id;
  opt.innerHTML = `<input type="radio" name="subtitleSize" value="${size.id}"><span class="size-sample" aria-hidden="true">Aa</span><span class="size-name"></span>`;
  opt.querySelector(".size-name").textContent = size.name;
  opt.querySelector("input").addEventListener("change", () => {
    themesEl.dataset.folSize = size.id;
    save("subtitleSize", size.id);
  });
  sizesEl.append(opt);
}

function updatePreviews(lang) {
  for (const el of themesEl.querySelectorAll(".fol-sub-text")) {
    el.dataset.lang = lang.toUpperCase();
    el.textContent = SAMPLE[lang] || SAMPLE.en;
  }
}

async function load() {
  const settings = await chrome.storage.sync.get(FOL_DEFAULT_SETTINGS);
  for (const key of SELECTS) document.getElementById(key).value = settings[key];
  for (const key of KEYS.filter((k) => !SELECTS.includes(k))) {
    document.getElementById(key).checked = settings[key];
  }
  const radio = themesEl.querySelector(`input[value="${settings.subtitleTheme}"]`) || themesEl.querySelector("input");
  radio.checked = true;
  const sizeRadio = sizesEl.querySelector(`input[value="${settings.subtitleSize}"]`) || sizesEl.querySelector("input");
  sizeRadio.checked = true;
  themesEl.dataset.folSize = sizeRadio.value;
  updatePreviews(settings.targetLanguage);
}
select.addEventListener("change", () => updatePreviews(select.value));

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

// Download of the speech and translation models (audio/offscreen.js).
const modelsEl = document.getElementById("models");
const retryEl = document.getElementById("retryModels");
function showModels(status) {
  modelsEl.textContent = folModelStatusText(status, true);
  modelsEl.dataset.state = (status && status.state) || "";
  retryEl.hidden = !status || status.state !== "failed";
}
chrome.storage.local.get("modelDownload").then((r) => showModels(r.modelDownload));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.modelDownload) showModels(changes.modelDownload.newValue);
});
retryEl.addEventListener("click", () => chrome.runtime.sendMessage({ type: "FOL_MODELS_DOWNLOAD" }));
