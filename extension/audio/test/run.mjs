// End-to-end check of on-device audio translation, using the real extension.
// For each spoken language (English, Italian, Albanian) a fake facebook.com page
// plays a clip; we press the fol button with each target language and check
// that subtitles appear, carry the right tag, and are in the right language.
// Needs: ffmpeg and Playwright's Chromium. The first run downloads the models
// (Whisper base ~210 MB, Whisper large-v3-turbo ~760 MB for Albanian speech,
// offline translator ~640 MB) into a profile in the temp folder that is reused.
// Run: node extension/audio/test/run.mjs [spoken languages] [target languages]
//   e.g. node extension/audio/test/run.mjs it,sq en
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const here = path.dirname(fileURLToPath(import.meta.url));
const ext = path.resolve(here, "../..");

if (!fs.existsSync(path.join(ext, "vendor", "transformers.min.js"))) {
  console.error("extension/vendor is missing: run `npm install` first.");
  process.exit(1);
}

const LANGS = ["en", "it", "sq"];
const spoken = (process.argv[2] || LANGS.join(",")).split(",");
const targets = (process.argv[3] || LANGS.join(",")).split(",");

// Words that should show up when the clip's meaning is rendered in each language
// (fixtures/README.md has the full sentences).
const EXPECT = {
  en: ["bridge", "free", "next week", "good morning", "city"],
  it: ["ponte", "gratuit", "gratis", "prossima settimana", "buongiorno", "città"],
  sq: ["urë", "ura", "urën", "falas", "javën", "mirëmëngjes", "qytet"]
};

// Turn each audio fixture into a small video so the page has a real <video>.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "fol-audio-"));
const clips = {};
for (const lang of spoken) {
  clips[lang] = path.join(work, lang + ".webm");
  execFileSync("ffmpeg", ["-loglevel", "error", "-i", path.join(here, "fixtures", lang + ".ogg"),
    "-f", "lavfi", "-i", "testsrc=size=360x640:rate=15", "-map", "1:v", "-map", "0:a", "-shortest",
    "-c:v", "libvpx", "-b:v", "150k", "-c:a", "libopus", clips[lang]]);
}

const page = (lang) => `<!doctype html><html><body style="margin:0;background:#111">
  <div data-video-id="1" style="position:relative;width:360px;height:640px;margin:20px">
    <video id="v" src="/fol-test/${lang}.webm" width="360" height="640" playsinline></video>
  </div></body></html>`;

const profile = path.join(os.tmpdir(), "fol-audio-test-profile"); // reused: keeps downloaded models
const ctx = await chromium.launchPersistentContext(profile, {
  headless: false,
  args: ["--headless=new", `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--autoplay-policy=no-user-gesture-required"],
  viewport: { width: 420, height: 700 }
});
await ctx.route("https://www.facebook.com/fol-test/**", (r) => {
  const m = r.request().url().match(/\/fol-test\/(\w+)\.webm$/);
  if (m) return r.fulfill({ contentType: "video/webm", body: fs.readFileSync(clips[m[1]]) });
  const lang = new URL(r.request().url()).searchParams.get("lang");
  return r.fulfill({ contentType: "text/html", body: page(lang) });
});

let failures = 0;
const check = (ok, msg) => { console.log((ok ? "PASS " : "FAIL ") + msg); if (!ok) failures++; };

async function runFor(source, target, timeoutMs) {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker");
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), target);
  const p = await ctx.newPage();
  await p.goto(`https://www.facebook.com/fol-test/?lang=${source}`);
  await p.waitForSelector(".fol-button", { timeout: 15000 });
  await p.click(".fol-button");
  const t0 = Date.now();
  const seen = [];
  let started = false;
  let lastStatus = "";
  let endedAt = 0;
  let lastNewAt = 0;
  const label = `${source}→${target}`;
  while (Date.now() - t0 < timeoutMs) {
    const s = await p.evaluate(() => {
      const el = document.querySelector(".fol-subtitles");
      const v = document.getElementById("v");
      return { text: el.textContent, status: el.classList.contains("fol-status"), lang: el.dataset.lang || "", info: el.dataset.info || "", ended: v.ended };
    });
    // Start playback once the engine is ready, so the first words aren't lost.
    if (!started && /listening|play the video/.test(s.text)) {
      await p.evaluate(() => { const v = document.getElementById("v"); v.currentTime = 0; v.play(); });
      started = true;
    }
    if (s.text && !s.status && !seen.some((x) => x.text === s.text)) {
      seen.push({ ...s, at: ((Date.now() - t0) / 1000).toFixed(1) });
      lastNewAt = Date.now();
      console.log(`  [${label}] ${seen.at(-1).at}s ${s.lang}: ${s.text}   (${s.info})`);
    } else if (s.status && s.text && s.text.replace(/\d+%/, "") !== lastStatus) {
      lastStatus = s.text.replace(/\d+%/, "");
      if (/loading|failed/.test(s.text)) console.log(`  [${label}] status: ${s.text}`);
    }
    // After the clip ends, wait for the last chunks to come back (25 s at most).
    if (s.ended && !endedAt) endedAt = Date.now();
    if (endedAt && seen.length && Date.now() - Math.max(endedAt, lastNewAt) > 12000) break;
    if (endedAt && Date.now() - endedAt > 25000 && seen.length) break;
    await p.waitForTimeout(250);
  }
  await p.close();
  const all = seen.map((x) => x.text).join(" ").toLowerCase();
  const hits = EXPECT[target].filter((w) => all.includes(w));
  check(seen.length > 0, `[${label}] subtitles appeared`);
  check(seen.length > 0 && seen.every((x) => x.lang === target.toUpperCase()), `[${label}] subtitles carry the ${target.toUpperCase()} tag`);
  check(hits.length > 0, `[${label}] text is in ${target.toUpperCase()} (found: ${hits.join(", ") || "none"})`);
}

try {
  for (const source of spoken) {
    for (const target of targets) await runFor(source, target, 900000);
  }
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await ctx.close();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
