// End-to-end check of audio translation, using the real extension in Chromium.
//
// For each spoken language (English, Italian, Albanian) and each target language,
// a fake facebook.com page plays a clip (fixtures/README.md). The test starts the
// video, presses the fol button and checks that:
//   - the video pauses and stays paused while the translation is prepared,
//   - it then resumes where it was, with subtitles in the target language,
//   - seeking back shows the saved subtitles without translating again,
//   - pressing the button again (and reloading the page) uses the cache.
// Three ways of getting the audio are covered: a plain video file; Facebook-
// style streaming, where a fake fbcdn.net server serves the audio track with
// the same "efg" request data Facebook uses; and no audio file at all (like
// YouTube), where fol listens to the video itself, muted at 4× behind a curtain.
// One more run checks live translation, for a video with no fixed length.
//
// Needs ffmpeg, openssl and Playwright's Chromium. The first run downloads the
// models (Whisper base ~210 MB, large-v3-turbo ~570 MB for Albanian speech,
// offline translators ~140 MB per direction) into a reused profile in the temp folder.
// Run: node extension/audio/test/run.mjs [spoken] [targets]   e.g.  it,sq en
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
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

// Words that should show up when the clip's meaning is rendered in each language.
const EXPECT = {
  en: ["bridge", "free", "next week", "good morning", "city"],
  it: ["ponte", "gratuit", "gratis", "prossima settimana", "buongiorno", "città"],
  sq: ["urë", "ura", "urën", "falas", "javën", "mirëmëngjes", "qytet"]
};

// ---- media: a small video per language, plus its duration
const work = fs.mkdtempSync(path.join(os.tmpdir(), "fol-audio-"));
const media = {};
for (const lang of spoken) {
  const audio = path.join(here, "fixtures", lang + ".ogg");
  const video = path.join(work, lang + ".webm");
  execFileSync("ffmpeg", ["-loglevel", "error", "-i", audio, "-f", "lavfi", "-i", "testsrc=size=360x640:rate=15",
    "-map", "1:v", "-map", "0:a", "-shortest", "-c:v", "libvpx", "-b:v", "150k", "-c:a", "libopus", video]);
  const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]).toString());
  media[lang] = { audio, video, duration };
}

const cors = { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" };

// One local https server (self-signed) plays two hosts:
//   media.fol-test.example: plain video files
//   video.test.fbcdn.net:   a fake Facebook CDN serving audio tracks, ignoring byte ranges
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=video.test.fbcdn.net",
  "-keyout", path.join(work, "key.pem"), "-out", path.join(work, "cert.pem")], { stdio: "ignore" });
let cdnHits = 0;
const cdn = https.createServer({ key: fs.readFileSync(path.join(work, "key.pem")), cert: fs.readFileSync(path.join(work, "cert.pem")) }, (req, res) => {
  const file = req.url.match(/^\/(\w+)\.webm/);
  if (file && media[file[1]]) {
    res.writeHead(200, { ...cors, "content-type": "video/webm" });
    return res.end(fs.readFileSync(media[file[1]].video));
  }
  const m = req.url.match(/\/audio-(\w+)\?/);
  if (!m || !media[m[1]]) { res.writeHead(404, cors); return res.end(); }
  if (!/bytestart/.test(req.url)) cdnHits++; // a full-file download (by fol)
  res.writeHead(200, { ...cors, "content-type": "audio/ogg" });
  res.end(fs.readFileSync(media[m[1]].audio));
});
await new Promise((r) => cdn.listen(0, "127.0.0.1", r));
const cdnPort = cdn.address().port;
const filesUrl = `https://media.fol-test.example:${cdnPort}`;

const VIDEO_IDS = { en: 9100000000001, it: 9100000000002, sq: 9100000000003 };
const efg = (lang) => Buffer.from(JSON.stringify({ vencode_tag: "dash_ln_heaac_vbr3_audio", video_id: VIDEO_IDS[lang], duration_s: Math.round(media[lang].duration) })).toString("base64");

function page(kind, lang) {
  // kind "file": <video src=http file>. kind "dash": blob: video (like Facebook's
  // streaming player) and a byte-range request for the audio track on fbcdn.
  // kind "nosource": blob: video and nothing else, so fol must listen to it.
  // kind "live": the picture and sound come from another playing video, so
  // there's no fixed length (like a live stream).
  const blobVideo = `fetch("${filesUrl}/${lang}.webm").then(r => r.blob()).then(b => { v.src = URL.createObjectURL(b); });`;
  const script = kind === "file" ? `v.src = "${filesUrl}/${lang}.webm";`
    : kind === "dash" ? blobVideo + `fetch("https://video.test.fbcdn.net:${cdnPort}/o1/v/t2/f2/m412/audio-${lang}?efg=${encodeURIComponent(efg(lang))}&bytestart=0&byteend=999");`
    : kind === "live" ? `const s = document.createElement("video"); s.crossOrigin = "anonymous"; s.style.cssText = "position:absolute;width:2px;height:2px;opacity:0"; document.body.append(s); s.src = "${filesUrl}/${lang}.webm"; s.muted = true; s.loop = true; s.play().then(() => { v.srcObject = s.captureStream(); }, (e) => console.log("source video: " + e.message));`
    : blobVideo;
  return `<!doctype html><html><body style="margin:0;background:#111">
    <div data-video-id="1" style="position:relative;width:360px;height:640px;margin:20px">
      <video id="v" width="360" height="640" playsinline></video>
    </div><script>const v = document.getElementById("v"); ${script}</script></body></html>`;
}

const profile = path.join(os.tmpdir(), "fol-audio-test-profile"); // reused: keeps downloaded models
// Chrome can keep running an older copy of the extension's service worker from
// a reused profile. Forget the worker scripts (not CacheStorage, which holds the
// downloaded models) so the code under test is the current one.
for (const dir of ["Database", "ScriptCache"]) fs.rmSync(path.join(profile, "Default", "Service Worker", dir), { recursive: true, force: true });
const ctx = await chromium.launchPersistentContext(profile, {
  headless: false,
  ignoreHTTPSErrors: true,
  args: ["--headless=new", "--mute-audio", `--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
    "--autoplay-policy=no-user-gesture-required", "--ignore-certificate-errors",
    `--host-resolver-rules=MAP video.test.fbcdn.net 127.0.0.1, MAP media.fol-test.example 127.0.0.1`,
    // The fake hosts live on 127.0.0.1; let a "public" page reach them.
    "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessRespectPreflightResults"],
  viewport: { width: 420, height: 700 }
});
await ctx.route("https://www.facebook.com/fol-test/**", (r) => {
  const u = new URL(r.request().url());
  return r.fulfill({ contentType: "text/html", body: page(u.pathname.split("/")[2], u.searchParams.get("lang")) });
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker");
// Start from an empty translation cache so the first pass really translates.
await sw.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase("fol-cache"); q.onsuccess = q.onerror = q.onblocked = () => r(); }));

let failures = 0;
const secondSubtitleAt = {}; // "it>en" -> when the second subtitle came up, with the audio file
const check = (ok, msg) => { console.log((ok ? "PASS " : "FAIL ") + msg); if (!ok) failures++; };
const state = (p) => p.evaluate(() => {
  const v = document.getElementById("v"), o = document.querySelector(".fol-overlay"), s = document.querySelector(".fol-subtitles");
  return { mode: o.dataset.folMode || "idle", cached: o.dataset.folCached || "", text: s.textContent, status: s.classList.contains("fol-status"),
    lang: s.dataset.lang || "", t: v.currentTime, paused: v.paused, ended: v.ended,
    listening: o.classList.contains("fol-listening"), muted: v.muted, rate: v.playbackRate };
});

async function openPage(kind, source) {
  const p = await ctx.newPage();
  if (process.env.FOL_DEBUG) p.on("console", (m) => console.log("  console:", m.type(), m.text()));
  if (process.env.FOL_DEBUG) p.on("pageerror", (e) => console.log("  pageerror:", e.message));
  await p.goto(`https://www.facebook.com/fol-test/${kind}?lang=${source}`);
  await p.waitForSelector(".fol-button", { timeout: 15000 });
  await p.waitForFunction(() => document.getElementById("v").readyState >= 2, null, { timeout: 15000 }).catch(async (e) => {
    console.log("  video did not load:", await p.evaluate(() => { const v = document.getElementById("v"); return JSON.stringify({ src: v.src, rs: v.readyState, ns: v.networkState, err: v.error && v.error.message }); }));
    throw e;
  });
  return p;
}

async function waitReady(p, label, timeoutMs) {
  const t0 = Date.now();
  let last = "";
  const seen = { listened: false, maxRate: 0, mutedWhileListening: true };
  while (Date.now() - t0 < timeoutMs) {
    const s = await state(p);
    if (s.listening) {
      seen.listened = true;
      seen.maxRate = Math.max(seen.maxRate, s.rate);
      if (!s.muted) seen.mutedWhileListening = false;
    }
    if (s.mode !== "preparing") return { ...s, ...seen, secs: (Date.now() - t0) / 1000 };
    const short = s.text.replace(/\d+%.*/, "");
    if (s.text && short !== last) { last = short; console.log(`  [${label}] ${s.text}`); }
    await p.waitForTimeout(200);
  }
  return { mode: "timeout", secs: timeoutMs / 1000 };
}

async function runFor(kind, source, target) {
  const label = `${kind} ${source}→${target}`;
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), target);
  const p = await openPage(kind, source);

  // The user starts the video, then presses Translate a moment later.
  await p.evaluate(() => document.getElementById("v").play());
  await p.waitForTimeout(1500);
  const before = await state(p);
  await p.evaluate(() => document.getElementById("v").addEventListener("pause", () => (window.__paused = true), { once: true }));
  await p.click(".fol-button");
  await p.waitForTimeout(300);
  let s = await state(p);
  check(await p.evaluate(() => !!window.__paused), `[${label}] pressing Translate pauses the video`);
  if (s.mode === "preparing") {
    await p.evaluate(() => document.getElementById("v").play().catch(() => {}));
    await p.waitForTimeout(400);
    s = await state(p);
    // (When fol listens to the video itself, it plays muted behind a curtain.)
    check(s.paused || s.mode !== "preparing" || (s.listening && s.muted), `[${label}] the video stays paused (or silent, behind fol's curtain) while the translation is prepared`);
  } else {
    console.log(`  [${label}] ready at once (transcript already saved)`);
  }

  const ready = await waitReady(p, label, 900000);
  check(ready.mode === "ready", `[${label}] translation ready after ${ready.secs.toFixed(1)}s`);
  if (kind === "nosource") {
    check(ready.listened && ready.maxRate === 4 && ready.mutedWhileListening, `[${label}] fol listened to the video itself: muted, at ${ready.maxRate}×, behind a curtain`);
  }
  await p.waitForTimeout(300);
  s = await state(p);
  if (kind === "nosource") check(!s.muted && s.rate === 1, `[${label}] sound and speed are back to normal afterwards`);
  check(!s.paused && s.t >= before.t - 0.3 && s.t < before.t + 3, `[${label}] resumes where it was (${before.t.toFixed(1)}s → ${s.t.toFixed(1)}s)`);

  // Watch to the end, collecting subtitles.
  const seen = [];
  for (let i = 0; i < 200; i++) {
    s = await state(p);
    if (s.text && !s.status && !seen.some((x) => x.text === s.text)) {
      seen.push(s);
      console.log(`  [${label}] @${s.t.toFixed(1)}s ${s.lang}: ${s.text}`);
    }
    if (s.ended) break;
    await p.waitForTimeout(150);
  }
  const all = seen.map((x) => x.text).join(" ").toLowerCase();
  const hits = EXPECT[target].filter((w) => all.includes(w));
  check(seen.length >= 2, `[${label}] subtitles shown while playing (${seen.length})`);
  check(seen.length > 0 && seen.every((x) => x.lang === target.toUpperCase()), `[${label}] subtitles carry the ${target.toUpperCase()} tag`);
  check(hits.length > 0, `[${label}] text is in ${target.toUpperCase()} (found: ${hits.join(", ") || "none"})`);

  // Rewind: the first subtitle comes back at once, without preparing again.
  await p.evaluate(() => { const v = document.getElementById("v"); v.currentTime = 0.5; v.play(); });
  await p.waitForTimeout(500);
  s = await state(p);
  check(s.mode === "ready" && seen.length > 0 && s.text === seen[0].text, `[${label}] rewinding shows the saved first subtitle`);
  // When does the second subtitle come up? (Compared across ways of getting the audio.)
  let secondAt = null;
  if (seen.length >= 2) {
    for (let i = 0; i < 300 && secondAt == null; i++) {
      const x = await p.evaluate(() => ({ t: document.getElementById("v").currentTime, text: document.querySelector(".fol-subtitles").textContent }));
      if (x.text === seen[1].text) secondAt = x.t;
      else await p.waitForTimeout(40);
    }
  }

  // Stop, then translate again: served from the cache.
  await p.click(".fol-button");
  await p.waitForTimeout(200);
  check((await state(p)).mode === "idle" && !(await state(p)).text, `[${label}] Stop hides the subtitles`);
  await p.click(".fol-button");
  const again = await waitReady(p, label, 20000);
  check(again.mode === "ready" && again.cached === "translation" && again.secs < 5, `[${label}] translating again uses the cache (${again.secs.toFixed(1)}s)`);
  await p.close();
  return { seen, secondAt };
}

try {
  for (const source of spoken) {
    for (const target of targets) {
      const { secondAt } = await runFor(source === spoken[0] && target === targets[0] ? "file" : "dash", source, target);
      if (secondAt != null) secondSubtitleAt[source + ">" + target] = secondAt;
    }
  }

  // Reloading the page keeps the cache (IndexedDB), and the dash audio isn't downloaded again.
  {
    const [source, target] = [spoken[spoken.length - 1], targets[targets.length - 1]];
    await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t }), target);
    const hits = cdnHits;
    const p = await openPage("dash", source);
    await p.click(".fol-button");
    const r = await waitReady(p, `reload ${source}→${target}`, 20000);
    check(r.mode === "ready" && r.cached === "translation" && cdnHits === hits, `[reload ${source}→${target}] a new page load reuses the saved translation (${r.secs.toFixed(1)}s, no download)`);
    await p.close();
  }

  // No audio file (like YouTube): fol listens to the video itself. The timing
  // of its subtitles should match the run that had the audio file.
  for (const [source, target] of [[spoken[0], targets[targets.length - 1]], ...(spoken.includes("sq") && spoken[0] !== "sq" ? [["sq", targets[0]]] : [])]) {
    const { secondAt } = await runFor("nosource", source, target);
    const ref = secondSubtitleAt[source + ">" + target];
    if (ref != null) {
      check(secondAt != null && Math.abs(secondAt - ref) < 0.8, `[nosource ${source}→${target}] subtitles are timed like with the audio file (2nd at ${secondAt?.toFixed(1)}s vs ${ref.toFixed(1)}s)`);
    }
  }

  // A video with no fixed length (live stream): live translation as it plays.
  {
    const source = spoken.includes("it") ? "it" : spoken[0];
    await sw.evaluate(() => chrome.storage.sync.set({ targetLanguage: "en" }));
    const p = await openPage("live", source);
    await p.click(".fol-button");
    await p.waitForTimeout(1500);
    const s0 = await state(p);
    check(s0.mode === "live", `[live ${source}→en] a video with no fixed length is translated as it plays`);
    await p.evaluate(() => document.getElementById("v").play());
    let got = "";
    for (let i = 0; i < 120 && !got; i++) {
      const s = await state(p);
      if (s.text && !s.status) got = s.text;
      await p.waitForTimeout(250);
    }
    console.log(`  [live] ${got}`);
    check(!!got, `[live ${source}→en] live subtitles appear`);
    await p.close();
  }
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await ctx.close();
  cdn.close();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
