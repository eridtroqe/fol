const select = document.getElementById("targetLanguage");
const tabStatus = document.getElementById("tabStatus");

for (const lang of FOL_LANGUAGES) select.add(new Option(lang.name, lang.code));

chrome.storage.sync.get(FOL_DEFAULT_SETTINGS).then((s) => (select.value = s.targetLanguage));
select.addEventListener("change", () => chrome.storage.sync.set({ targetLanguage: select.value }));

const themeSelect = document.getElementById("subtitleTheme");
for (const t of FOL_THEMES) themeSelect.add(new Option(t.name + " (" + t.detail.split(" · ")[0].toLowerCase() + ")", t.id));
chrome.storage.sync.get(FOL_DEFAULT_SETTINGS).then((s) => (themeSelect.value = s.subtitleTheme));
themeSelect.addEventListener("change", () => chrome.storage.sync.set({ subtitleTheme: themeSelect.value }));

const sizeSelect = document.getElementById("subtitleSize");
for (const s of FOL_SIZES) sizeSelect.add(new Option(s.name, s.id));
chrome.storage.sync.get(FOL_DEFAULT_SETTINGS).then((s) => (sizeSelect.value = s.subtitleSize));
sizeSelect.addEventListener("change", () => chrome.storage.sync.set({ subtitleSize: sizeSelect.value }));

document.getElementById("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());

const modelsEl = document.getElementById("models");
const showModels = (status) => { modelsEl.textContent = folModelStatusText(status, false); modelsEl.hidden = !modelsEl.textContent; };
chrome.storage.local.get("modelDownload").then((r) => showModels(r.modelDownload));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.modelDownload) showModels(changes.modelDownload.newValue);
});

const PLATFORM_NAMES = { facebook: "Facebook", instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };

chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
  const state = tab && (await chrome.runtime.sendMessage({ type: "FOL_GET_TAB_STATE", tabId: tab.id }));
  if (!state) {
    tabStatus.textContent = "Open Facebook, Instagram, TikTok or YouTube to translate videos.";
  } else {
    const n = state.videoCount;
    tabStatus.textContent = `${PLATFORM_NAMES[state.platform]}: ${n} video${n === 1 ? "" : "s"} found on this page.`;
  }
});
