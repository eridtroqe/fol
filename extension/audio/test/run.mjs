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
// Long videos (the clip repeated) check the translation in parts: the video starts
// while later parts are still being made, waits if the viewer gets ahead, and is
// listened to about a minute at a time when there's no audio file. A video
// watched faster than this computer translates waits once, long enough to play
// to the end without stopping again. And the models are downloaded ahead.
//
// Needs ffmpeg, openssl and Playwright's Chromium. The first run downloads the
// models (Whisper base ~210 MB, large-v3-turbo ~570 MB for Albanian speech,
// offline translators ~140 MB per direction) into a reused profile in the temp folder.
// Run: node extension/audio/test/run.mjs [spoken] [targets] [sections]   e.g.  it,sq en
// Sections: download, short, reload, nosource, live, longfile, longlisten, fast, slow (default: all).
// To run sections side by side, give each its own copy of the profile folder
// (with the downloaded models) in FOL_TEST_PROFILE.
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

const sections = (process.argv[4] || "download,short,reload,nosource,live,longfile,longlisten,fast,slow").split(",");
const REPEATS = 14; // how often the clip is repeated in the long videos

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

if (sections.some((s) => s.startsWith("long") || s === "fast" || s === "slow")) {
  const lang = spoken[0], audio = path.join(work, "long.ogg"), video = path.join(work, "long.webm");
  execFileSync("ffmpeg", ["-loglevel", "error", "-stream_loop", String(REPEATS - 1), "-i", path.join(here, "fixtures", lang + ".ogg"), "-c:a", "libopus", audio]);
  execFileSync("ffmpeg", ["-loglevel", "error", "-i", audio, "-f", "lavfi", "-i", "testsrc=size=360x640:rate=5",
    "-map", "1:v", "-map", "0:a", "-shortest", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-g", "10", "-b:v", "150k", "-c:a", "copy", video]);
  const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]).toString());
  media.long = media.fast = { audio, video, duration };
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

const VIDEO_IDS = { en: 9100000000001, it: 9100000000002, sq: 9100000000003, long: 9100000000004, fast: 9100000000005 };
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

const profile = process.env.FOL_TEST_PROFILE || path.join(os.tmpdir(), "fol-audio-test-profile"); // reused: keeps downloaded models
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
  return { mode: o.dataset.folMode || "idle", cached: o.dataset.folCached || "", complete: !!o.dataset.folComplete, text: s.textContent, status: s.classList.contains("fol-status"),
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
      if (!s.muted && !s.paused) seen.mutedWhileListening = false;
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

// Wait until the translation shows a text subtitle; returns the state then.
async function nextSubtitle(p, timeoutMs = 10000) {
  for (const t0 = Date.now(); Date.now() - t0 < timeoutMs; await p.waitForTimeout(80)) {
    const s = await state(p);
    if (s.mode === "ready" && s.text && !s.status) return s;
  }
  return state(p);
}
const seek = (p, t) => p.evaluate((t) => { document.getElementById("v").currentTime = t; }, t);

async function waitComplete(p, timeoutMs) {
  for (const t0 = Date.now(); Date.now() - t0 < timeoutMs; await p.waitForTimeout(200)) if ((await state(p)).complete) return true;
  return false;
}

// The clip says "good morning" at the start of each repetition, and "free" at the
// end: so the right subtitle at a given moment shows that the timing is right.
const OPENING = { en: /good morning/i, it: /buongiorno/i, sq: /mirëmëngjes/i };

async function longVideo(kind, target) {
  const label = `long ${kind} ${spoken[0]}→${target}`;
  const clip = media.long.duration / REPEATS;
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), target);
  let p = await openPage(kind, "long");
  await p.evaluate(() => document.getElementById("v").play());
  await p.waitForTimeout(500);
  await p.click(".fol-button");
  let s = await waitReady(p, label, 300000);
  check(s.mode === "ready" && !s.complete, `[${label}] a ${Math.round(media.long.duration)} s video starts after ${s.secs.toFixed(1)}s, before all of it is translated`);
  s = await nextSubtitle(p);
  check(OPENING[target].test(s.text) && !s.paused && s.t < 8, `[${label}] plays with subtitles (@${s.t.toFixed(1)}s ${s.text})`);

  // Seek far ahead: the video waits there for its part, then goes on.
  const far = 10 * clip + 0.2;
  await seek(p, far);
  await p.waitForTimeout(400);
  s = await state(p);
  check(s.mode === "preparing" || (kind === "dash" && s.mode === "ready"), `[${label}] seeking ahead waits for that part (${s.mode}: ${s.text.split("\n")[0]})`);
  s = await waitReady(p, label, 120000);
  s = { ...(await nextSubtitle(p)), secs: s.secs };
  check(OPENING[target].test(s.text) && !s.paused && s.t >= far - 0.3 && s.t < far + 5, `[${label}] goes on from there after ${s.secs.toFixed(1)}s (@${s.t.toFixed(1)}s of ${far.toFixed(1)}s: ${s.text})`);

  if (kind === "dash") {
    check(await waitComplete(p, 120000), `[${label}] the rest is translated while the video plays`);
  } else {
    // Listened blocks: 0 to about 60 s, then the rest from the far spot. Get to
    // the end of the first one: the video waits while the part in between is heard.
    check(s.muted === false && s.rate === 1, `[${label}] sound and speed are back to normal`);
    await seek(p, 50);
    await p.waitForTimeout(300);
    check((await state(p)).mode === "ready", `[${label}] going back to a translated part doesn't wait`);
    let at = null;
    for (let i = 0; i < 200 && at == null; i++) {
      s = await state(p);
      if (s.mode === "preparing") at = s.t; else await p.waitForTimeout(100);
    }
    check(at != null && at > 50 && at <= 62, `[${label}] the video waits at the end of what is translated (${at?.toFixed(1)}s${at == null ? `, stuck at ${s.t.toFixed(1)}s ${s.mode} paused=${s.paused}` : ""})`);
    s = await waitReady(p, label, 120000);
    check(s.mode === "ready" && s.maxRate === 4 && s.mutedWhileListening, `[${label}] hears the next part, muted at 4× (${s.secs.toFixed(1)}s)`);
    await p.waitForTimeout(300);
    s = await state(p);
    check(!s.paused && Math.abs(s.t - at) < 2, `[${label}] goes on where it waited (${at?.toFixed(1)}s → ${s.t.toFixed(1)}s)`);
    await seek(p, 7 * clip + 0.2);
    s = await nextSubtitle(p);
    check(OPENING[target].test(s.text), `[${label}] subtitles heard later are timed right (@${s.t.toFixed(1)}s ${s.text})`);
    check(await waitComplete(p, 60000), `[${label}] complete once every part was heard`);
  }
  await p.close();

  // Stopping halfway keeps what was translated. Start over in another language
  // (what was said is saved too), stop early and come back.
  const other = target === "en" ? spoken[0] === "it" ? "it" : "sq" : "en";
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t }), other);
  p = await openPage(kind, "long");
  await p.click(".fol-button");
  s = await waitReady(p, label + "/" + other, 120000);
  check(s.mode === "ready" && !s.listened && s.secs < 20, `[${label}] another language reuses what was heard (${s.secs.toFixed(1)}s)`);
  await p.close();
  p = await openPage(kind, "long");
  await p.click(".fol-button");
  s = await waitReady(p, label + "/" + other, 60000);
  check(s.mode === "ready" && s.secs < 3, `[${label}] coming back reuses the parts already translated (${s.secs.toFixed(1)}s)`);
  await p.close();
}

// Models are downloaded ahead: remove one translator from the browser's cache,
// change the language, and it is downloaded again without any video.
async function downloadAhead() {
  const status = () => sw.evaluate(() => chrome.storage.local.get("modelDownload").then((r) => r.modelDownload || {}));
  const waitState = async (want, ms) => {
    const seen = new Set();
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 300))) {
      const s = await status();
      seen.add(s.state);
      if (want(s)) return { ...s, seen: [...seen] };
    }
    return { ...(await status()), seen: [...seen], timeout: true };
  };
  await sw.evaluate(() => chrome.storage.sync.set({ targetLanguage: "en", speechModel: "auto" }));
  let s = await waitState((x) => x.state === "ready" && x.targetLanguage === "en", 600000);
  check(s.state === "ready", `[download] the models for English are on this computer (${s.seen.join(" → ")})`);
  const cached = (part) => sw.evaluate(async (part) => {
    let n = 0;
    for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) if (r.url.includes(part)) n++;
    return n;
  }, part);
  const drop = (part) => sw.evaluate(async (part) => {
    for (const name of await caches.keys()) { const c = await caches.open(name); for (const r of await c.keys()) if (r.url.includes(part)) await c.delete(r); }
  }, part);
  // English needs the Italian→English translator, not English→Italian.
  await drop("opus-mt-en-it");
  check((await cached("opus-mt-it-en")) > 0 && (await cached("opus-mt-en-it")) === 0, "[download] English has what it needs, and not the English→Italian translator");
  const t0 = Date.now();
  await sw.evaluate(() => chrome.storage.sync.set({ targetLanguage: "it" }));
  s = await waitState((x) => x.state === "ready" && x.targetLanguage === "it", 300000);
  check(s.state === "ready" && s.seen.includes("downloading") && (await cached("opus-mt-en-it")) > 0,
    `[download] choosing Italian downloads it again, with no video open (${((Date.now() - t0) / 1000).toFixed(1)}s, ${s.seen.join(" → ")})`);
  // Asking again (e.g. at the next browser start) finds everything there.
  await sw.evaluate(() => chrome.storage.local.remove("modelDownload"));
  await sw.evaluate(() => { downloadModels(); }); // what the worker does at each browser start
  s = await waitState((x) => x.state === "ready", 120000);
  check(s.state === "ready" && !s.seen.includes("downloading"), `[download] asking again downloads nothing (${s.seen.join(" → ")})`);
  await new Promise((r) => setTimeout(r, 1000));
  const open = await sw.evaluate(() => chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }).then((c) => c.length));
  check(open === 0, "[download] the speech engine is closed again afterwards (no models kept in memory)");
}

// Watched at 8×: after one wait to measure how fast this computer translates,
// the video waits long enough to play to the end without stopping. "slow" uses
// a slower computer: the engine takes 4 s more per part (about 23 s of video),
// so it makes about 4 s of video per second, slower than 8×.
async function fasterThanTranslation(rate, partDelayMs = 0) {
  const label = `${partDelayMs ? "slow" : "fast"} ${spoken[0]}→${targets[0]}`;
  await sw.evaluate((ms) => chrome.storage.local.set({ testPartDelayMs: ms }), partDelayMs);
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), targets[0]);
  const p = await openPage("dash", "fast"); // the long video under another id: nothing saved for it yet
  await p.evaluate((rate) => { document.getElementById("v").playbackRate = rate; }, rate);
  await p.click(".fol-button");
  let s = await waitReady(p, label, 300000);
  check(s.mode === "ready", `[${label}] starts after ${s.secs.toFixed(1)}s`);
  const waits = [];
  let waiting = false;
  for (let i = 0; i < 3000; i++) {
    s = await state(p);
    if (s.mode === "preparing" && !waiting) { waits.push(s.t.toFixed(0) + "s (speed " + (await p.evaluate(() => document.querySelector(".fol-overlay").dataset.folSpeed)) + ")"); waiting = true; }
    if (s.mode === "ready") waiting = false;
    if (s.ended) break;
    await p.waitForTimeout(100);
  }
  const speed = await p.evaluate(() => document.querySelector(".fol-overlay").dataset.folSpeed);
  check(s.ended && waits.length <= 1, `[${label}] plays to the end at ${rate}×, stopping at most once (stopped at: ${waits.join(", ") || "never"}; measured ${speed} s of video per s; at the end: ${JSON.stringify({ t: s.t, mode: s.mode, paused: s.paused, ended: s.ended, complete: s.complete, text: s.text.slice(0, 60) })})`);
  await sw.evaluate(() => chrome.storage.local.remove("testPartDelayMs"));
  await p.close();
}

try {
  if (sections.includes("download")) await downloadAhead();
  if (sections.includes("short")) for (const source of spoken) {
    for (const target of targets) {
      const { secondAt } = await runFor(source === spoken[0] && target === targets[0] ? "file" : "dash", source, target);
      if (secondAt != null) secondSubtitleAt[source + ">" + target] = secondAt;
    }
  }

  // Reloading the page keeps the cache (IndexedDB), and the dash audio isn't downloaded again.
  if (sections.includes("reload")) {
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
  if (sections.includes("nosource")) for (const [source, target] of [[spoken[0], targets[targets.length - 1]], ...(spoken.includes("sq") && spoken[0] !== "sq" ? [["sq", targets[0]]] : [])]) {
    const { secondAt } = await runFor("nosource", source, target);
    const ref = secondSubtitleAt[source + ">" + target];
    if (ref != null) {
      check(secondAt != null && Math.abs(secondAt - ref) < 0.8, `[nosource ${source}→${target}] subtitles are timed like with the audio file (2nd at ${secondAt?.toFixed(1)}s vs ${ref.toFixed(1)}s)`);
    }
  }

  // A video with no fixed length (live stream): live translation as it plays.
  if (sections.includes("live")) {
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

  if (sections.includes("longfile")) await longVideo("dash", targets[0]);
  if (sections.includes("longlisten")) await longVideo("nosource", targets[0]);
  if (sections.includes("fast")) await fasterThanTranslation(8);
  if (sections.includes("slow")) await fasterThanTranslation(8, 4000);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await ctx.close();
  cdn.close();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
