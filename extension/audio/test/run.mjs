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
// Sites' own captions are used instead of the audio when a video has some
// (TikTok-style WebVTT, Facebook-style SRT, listed in the page's data), and a
// player that buffers through Media Source in MP4 pieces (like TikTok) is
// translated from what it has downloaded, without the curtain. In a feed of
// reels, translation stays on while scrolling and the next two reels are
// translated ahead, so each comes up with its subtitles. A stretch without
// speech is skipped, with nothing made up for it.
//
// Needs ffmpeg, openssl and Playwright's Chromium. The first run downloads the
// models (Whisper base ~210 MB, large-v3-turbo ~570 MB for Albanian speech,
// offline translators ~140 MB per direction) into a reused profile in the temp folder.
// Run: node extension/audio/test/run.mjs [spoken] [targets] [sections]   e.g.  it,sq en
// Sections: download, short, reload, nosource, live, longfile, longlisten, fast, slow,
// captions, drawn, mse, reels, nospeech, names, crowded, idle (default: all).
// To run sections side by side, give each its own copy of the profile folder
// (with the downloaded models) in FOL_TEST_PROFILE.
import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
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

const sections = (process.argv[4] || "download,short,reload,nosource,live,longfile,longlisten,fast,slow,captions,drawn,mse,reels,nospeech,names,crowded,idle").split(",");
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

if (sections.some((s) => s.startsWith("long") || s === "fast" || s === "slow" || s === "mse" || s === "reels")) {
  const lang = spoken[0], audio = path.join(work, "long.ogg"), video = path.join(work, "long.webm");
  execFileSync("ffmpeg", ["-loglevel", "error", "-stream_loop", String(REPEATS - 1), "-i", path.join(here, "fixtures", lang + ".ogg"), "-c:a", "libopus", audio]);
  execFileSync("ffmpeg", ["-loglevel", "error", "-i", audio, "-f", "lavfi", "-i", "testsrc=size=360x640:rate=5",
    "-map", "1:v", "-map", "0:a", "-shortest", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-g", "10", "-b:v", "150k", "-c:a", "copy", video]);
  const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]).toString());
  media.long = media.fast = { audio, video, duration };
}

// Another clip of about the same length, for a page with several videos.
if (sections.includes("crowded")) {
  const audio = path.join(here, "fixtures", (spoken[0] === "it" ? "en" : "it") + ".ogg");
  media.decoy = { audio, duration: Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audio]).toString()) };
}

// 30 s without speech (rumbling noise and a hum, like wind or a crowd), then
// the clip: the start is skipped by the speech check instead of transcribed.
const NOISE_SECONDS = 30;
if (sections.includes("nospeech")) {
  const audio = path.join(work, "noisy.ogg"), video = path.join(work, "noisy.webm");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", `anoisesrc=color=brown:amplitude=0.4:d=${NOISE_SECONDS}:r=48000:seed=7`,
    "-f", "lavfi", "-i", `aevalsrc=0.05*sin(2*PI*100*t)+0.03*sin(2*PI*150*t):s=48000:d=${NOISE_SECONDS}`, "-i", path.join(here, "fixtures", spoken[0] + ".ogg"),
    "-filter_complex", "[0][1]amix=inputs=2:normalize=0,lowpass=3000[n];[2]aresample=48000,aformat=channel_layouts=mono[c];[n][c]concat=n=2:v=0:a=1",
    "-ac", "1", "-c:a", "libopus", audio]);
  execFileSync("ffmpeg", ["-loglevel", "error", "-i", audio, "-f", "lavfi", "-i", "testsrc=size=360x640:rate=5",
    "-map", "1:v", "-map", "0:a", "-shortest", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "150k", "-c:a", "copy", video]);
  const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]).toString());
  media.noisy = { audio, video, duration };
}

// The long video again, as a player like TikTok's streams it: fragmented MP4
// pieces of 2 s (picture and sound together) for Media Source. VP9 and Opus,
// since this Chromium has no H.264/AAC; fol's MP4 reading is the same.
const hls = path.join(work, "hls");
let hlsDurations = [];
if (sections.includes("mse") || sections.includes("reels")) {
  fs.mkdirSync(hls);
  execFileSync("ffmpeg", ["-loglevel", "error", "-i", media.long.audio, "-f", "lavfi", "-i", "testsrc=size=360x640:rate=5",
    "-map", "1:v", "-map", "0:a", "-shortest", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-g", "10", "-b:v", "100k",
    "-c:a", "libopus", "-f", "hls", "-hls_segment_type", "fmp4", "-hls_time", "2", "-hls_playlist_type", "vod",
    "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", path.join(hls, "seg%d.m4s"), path.join(hls, "list.m3u8")]);
  hlsDurations = [...fs.readFileSync(path.join(hls, "list.m3u8"), "utf8").matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
}

// Captions for the clips, as a site would list them: the two sentences, timed
// by the pause between them.
const SENTENCES = {
  en: ["Good morning everyone, today we talk about the new bridge in the city.", "The bridge will open next week and it will be free for everyone."],
  it: ["Buongiorno a tutti, oggi parliamo del nuovo ponte della città.", "Il ponte sarà aperto la prossima settimana e sarà gratuito per tutti."],
  sq: ["Mirëmëngjes të gjithëve, sot flasim për urën e re të qytetit.", "Ura do të hapet javën e ardhshme dhe do të jetë falas për të gjithë."]
};
const captionTimes = {};
for (const lang of spoken) {
  const out = spawnSync("ffmpeg", ["-hide_banner", "-i", media[lang].audio, "-af", "silencedetect=noise=-35dB:d=0.3", "-f", "null", "-"], { encoding: "utf8" }).stderr;
  const starts = [...out.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...out.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const firstEnd = starts.find((t) => t > 1) ?? media[lang].duration / 2;
  const secondStart = ends.find((t) => t > firstEnd) ?? firstEnd + 0.5;
  const secondEnd = starts.find((t) => t > secondStart) ?? media[lang].duration;
  captionTimes[lang] = [[0.2, firstEnd], [secondStart, secondEnd]];
}
const stamp = (t, sep) => new Date(t * 1000).toISOString().slice(11, 23).replace(".", sep);
const captionFile = (lang, format) => {
  const cues = captionTimes[lang].map(([a, b], i) => `${format === "srt" ? i + 1 + "\n" : ""}${stamp(a, format === "srt" ? "," : ".")} --> ${stamp(b, format === "srt" ? "," : ".")}\n${SENTENCES[lang][i]}`);
  return (format === "vtt" ? "WEBVTT\n\n" : "") + cues.join("\n\n") + "\n";
};

const cors = { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" };

// One local https server (self-signed) plays two hosts:
//   media.fol-test.example: plain video files
//   video.test.fbcdn.net:   a fake Facebook CDN serving audio tracks, ignoring byte ranges
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=video.test.fbcdn.net",
  "-keyout", path.join(work, "key.pem"), "-out", path.join(work, "cert.pem")], { stdio: "ignore" });
let cdnHits = 0;
const cdn = https.createServer({ key: fs.readFileSync(path.join(work, "key.pem")), cert: fs.readFileSync(path.join(work, "cert.pem")) }, (req, res) => {
  const hlsFile = req.url.match(/^\/hls\/([\w.]+)$/);
  if (hlsFile && fs.existsSync(path.join(hls, hlsFile[1]))) {
    res.writeHead(200, { ...cors, "content-type": "video/mp4" });
    return res.end(fs.readFileSync(path.join(hls, hlsFile[1])));
  }
  const caption = req.url.match(/^\/caption-(\w+)\.(vtt|srt)$/);
  if (caption && captionTimes[caption[1]]) {
    res.writeHead(200, { ...cors, "content-type": "text/plain; charset=utf-8" });
    return res.end(captionFile(caption[1], caption[2]));
  }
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

const VIDEO_IDS = { en: 9100000000001, it: 9100000000002, sq: 9100000000003, long: 9100000000004, fast: 9100000000005, noisy: 9100000000006, decoy: 9100000000007 };
const efg = (lang) => Buffer.from(JSON.stringify({ vencode_tag: "dash_ln_heaac_vbr3_audio", video_id: VIDEO_IDS[lang], duration_s: Math.round(media[lang].duration) })).toString("base64");

function page(kind, lang) {
  // kind "file": <video src=http file>. kind "dash": blob: video (like Facebook's
  // streaming player) and a byte-range request for the audio track on fbcdn.
  // kind "nosource": blob: video and nothing else, so fol must listen to it.
  // kind "live": the picture and sound come from another playing video, so
  // there's no fixed length (like a live stream).
  const blobVideo = `fetch("${filesUrl}/${lang}.webm").then(r => r.blob()).then(b => { v.src = URL.createObjectURL(b); });`;
  const audioRequest = (lang) => `fetch("https://video.test.fbcdn.net:${cdnPort}/o1/v/t2/f2/m412/audio-${lang}?efg=${encodeURIComponent(efg(lang))}&bytestart=0&byteend=999")`;
  const dashAudio = VIDEO_IDS[lang] ? audioRequest(lang) + ";" : "";
  // kind "mse": the long video streamed like TikTok's player does (above).
  // kind "tiktok": a blob: video whose captions (WebVTT) are listed in the
  // page's data, like TikTok's. kind "fbcaptions": like "dash", plus captions
  // (SRT) listed in the page's data, like Facebook's.
  if (kind === "mse") return playerPage(msePlayer(), "browse-video");
  if (kind === "reels") return reelsPage(lang.split(","));
  if (kind === "tiktok") return playerPage(blobVideo, "browse-video",
    `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { "webapp.video-detail": { itemInfo: { itemStruct: {
      id: String(VIDEO_IDS[lang]), video: { duration: Math.round(media[lang].duration), subtitleInfos: [], claInfo: {
        enableAutoCaption: true, originalLanguageInfo: { languageCode: lang },
        captionInfos: [{ languageCode: lang, isAutoGen: true, isOriginalCaption: true, captionFormat: "webvtt", url: `${filesUrl}/caption-${lang}.vtt` }] } } } } } } })}</script>`);
  if (kind === "fbcaptions") return playerPage(blobVideo + dashAudio, "1",
    `<script type="application/json">${JSON.stringify({ require: [["ScheduledServerJS", "handle", null, [{ __bbox: { result: { data: { video: {
      id: String(VIDEO_IDS[lang]), playable_duration_in_ms: Math.round(media[lang].duration * 1000),
      video_available_captions_locales: [{ locale: { en: "en_US", it: "it_IT", sq: "sq_AL" }[lang], localized_creation_method: null, captions_url: `${filesUrl}/caption-${lang}.srt` }] } } } } }]]] })}</script>`);
  const script = kind === "file" ? `v.src = "${filesUrl}/${lang}.webm";`
    : kind === "dash" ? blobVideo + dashAudio
    // "crowded": like "dash", then the page also loads another video's audio.
    : kind === "crowded" ? blobVideo + `${audioRequest(lang)}.then(() => ${audioRequest("decoy")});`
    : kind === "live" ? `const s = document.createElement("video"); s.crossOrigin = "anonymous"; s.style.cssText = "position:absolute;width:2px;height:2px;opacity:0"; document.body.append(s); s.src = "${filesUrl}/${lang}.webm"; s.muted = true; s.loop = true; s.play().then(() => { v.srcObject = s.captureStream(); }, (e) => console.log("source video: " + e.message));`
    : blobVideo;
  return playerPage(script, "1");
}

function playerPage(script, wrapper, data = "") {
  const attr = wrapper === "1" ? 'data-video-id="1"' : `data-e2e="${wrapper}"`;
  return `<!doctype html><html><head>${data}</head><body style="margin:0;background:#111">
    <div ${attr} style="position:relative;width:360px;height:640px;margin:20px">
      <video id="v" width="360" height="640" playsinline></video>
    </div><script>const v = document.getElementById("v"); ${script}</script></body></html>`;
}

// A feed of three reels, one under the other, like TikTok's: one with an audio
// file, one whose captions are listed in the page's data, and the long video
// streamed through Media Source (loaded past the 90 s that fol makes ahead).
const REEL_IDS = [1, 2, 3].map((i) => "740000000000000000" + i);
function reelsPage([a, b]) {
  const reel = (i) => `<div data-e2e="feed-video" id="item-${REEL_IDS[i - 1]}" style="position:relative;width:360px;height:640px;margin:30px 20px 60px">
      <video id="r${i}" width="360" height="640" playsinline loop></video></div>`;
  const data = { __DEFAULT_SCOPE__: { "webapp.recommend-feed": { itemList: [{ id: REEL_IDS[1], video: { duration: Math.round(media[b].duration), subtitleInfos: [], claInfo: {
    originalLanguageInfo: { languageCode: b },
    captionInfos: [{ languageCode: b, isAutoGen: true, isOriginalCaption: true, captionFormat: "webvtt", url: `${filesUrl}/caption-${b}.vtt` }] } } }] } } };
  return `<!doctype html><html><head><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(data)}</script></head>
    <body style="margin:0;background:#111">${reel(1)}${reel(2)}${reel(3)}<script>
      const r1 = document.getElementById("r1"), r2 = document.getElementById("r2"), r3 = document.getElementById("r3");
      r1.src = "${filesUrl}/${a}.webm";
      fetch("${filesUrl}/${b}.webm").then(r => r.blob()).then(x => { r2.src = URL.createObjectURL(x); });
      ${msePlayer("r3", 120)}
    </script></body></html>`;
}

// A small Media Source player: the header, then 2 s pieces, `lead` seconds ahead
// of the viewer; after a seek it starts again from the piece there.
function msePlayer(el = "v", lead = 30) {
  return `const SEGS = ${JSON.stringify(hlsDurations)}, starts = [];
    let total = 0;
    for (const d of SEGS) { starts.push(total); total += d; }
    const ms = new MediaSource();
    ${el}.src = URL.createObjectURL(ms);
    ms.addEventListener("sourceopen", async () => {
      if (ms.sourceBuffers.length) return;
      ms.duration = total;
      const sb = ms.addSourceBuffer('video/mp4; codecs="vp09.00.10.08, opus"');
      const get = (f) => fetch("${filesUrl}/hls/" + f).then((r) => r.arrayBuffer());
      const append = (buf) => new Promise((res, rej) => { sb.addEventListener("updateend", res, { once: true }); sb.addEventListener("error", rej, { once: true }); sb.appendBuffer(buf); });
      const has = (t) => { for (let i = 0; i < sb.buffered.length; i++) if (sb.buffered.start(i) <= t && sb.buffered.end(i) > t) return true; return false; };
      await append(await get("init.mp4"));
      let next = 0, busy = false, gen = 0;
      ${el}.addEventListener("seeking", () => {
        if (has(${el}.currentTime)) return;
        gen++;
        if (!sb.updating) sb.abort();
        next = Math.max(0, starts.findIndex((s, i) => s + SEGS[i] > ${el}.currentTime));
      });
      setInterval(async () => {
        if (busy || sb.updating || next >= SEGS.length || starts[next] > ${el}.currentTime + ${lead}) return;
        busy = true;
        const g = gen, i = next;
        try {
          if (!has(starts[i] + SEGS[i] / 2)) { const buf = await get("seg" + i + ".m4s"); if (g === gen) await append(buf); }
          if (g === gen) next = i + 1;
        } catch (e) { console.log("player: " + e.message); }
        busy = false;
        if (next >= SEGS.length && !sb.updating && ms.readyState === "open") try { ms.endOfStream(); } catch {}
      }, 100);
    });`;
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
    // And media keys (or another app's media controls) must not pause the test videos.
    "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessRespectPreflightResults,HardwareMediaKeyHandling"],
  viewport: { width: 420, height: 700 }
});
await ctx.route("https://www.tiktok.com/fol-test/**", (r) => {
  const u = new URL(r.request().url());
  return r.fulfill({ contentType: "text/html", body: page(u.searchParams.get("kind"), u.searchParams.get("lang")) });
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
    listening: o.classList.contains("fol-listening"), muted: v.muted, rate: v.playbackRate,
    tapped: +(o.dataset.folTapped || 0), captions: o.dataset.folCaptions || "" };
});

async function openPage(kind, source) {
  const p = await ctx.newPage();
  if (process.env.FOL_DEBUG) p.on("console", (m) => console.log("  console:", m.type(), m.text()));
  if (process.env.FOL_DEBUG) p.on("pageerror", (e) => console.log("  pageerror:", e.message));
  // TikTok-like pages name the video in the address, like /@someone/video/ID;
  // so does the long video's, like Facebook's /videos/ID (its work is reused after a reload).
  await p.goto(kind === "mse" || kind === "tiktok" ? `https://www.tiktok.com/fol-test/video/${VIDEO_IDS[source]}?kind=${kind}&lang=${source}`
    : `https://www.facebook.com/fol-test/${kind}${source === "long" ? "/videos/" + VIDEO_IDS.long : ""}?lang=${source}`);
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

// Captions the site draws over the video, without pressing the button: they're
// translated by the offline models on this computer.
async function drawnCaptions(source, target) {
  const label = `drawn ${source}→${target}`;
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t }), target);
  const p = await openPage("file", source);
  await p.evaluate((lines) => {
    const v = document.getElementById("v"), cap = document.createElement("div");
    cap.style.cssText = "position:absolute;left:0;right:0;bottom:40px;color:#fff;text-align:center";
    v.parentElement.append(cap);
    v.loop = true;
    v.play();
    let i = 0;
    setInterval(() => { cap.textContent = lines[i++ % lines.length]; }, 2500);
  }, SENTENCES[source]);
  const t0 = Date.now();
  const seen = new Set();
  while (seen.size < 2 && Date.now() - t0 < 60000) {
    const text = await p.evaluate(() => { const o = document.querySelector(".fol-sub-overlay"); return o && !o.hidden ? o.textContent : ""; });
    if (text) seen.add(text);
    await p.waitForTimeout(100);
  }
  const text = [...seen].join(" ");
  check(seen.size === 2 && EXPECT[target].some((w) => text.toLowerCase().includes(w)), `[${label}] captions on the page are translated offline (${((Date.now() - t0) / 1000).toFixed(1)}s): ${text}`);
  await p.close();
}

// A video whose captions the site lists: they're translated, no audio needed.
async function captionsVideo(kind, source, target) {
  const label = `captions ${kind} ${source}→${target}`;
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), target);
  const hits = cdnHits;
  const p = await openPage(kind, source);
  await p.evaluate(() => document.getElementById("v").play());
  await p.waitForTimeout(800);
  await p.click(".fol-button");
  const s = await waitReady(p, label, 120000);
  const how = kind === "tiktok" ? source + ":auto" : source + ":made";
  check(s.mode === "ready" && s.captions === how && s.cached === "captions", `[${label}] uses the listed captions (${s.captions || "none"}, ready after ${s.secs.toFixed(1)}s)`);
  check(!s.listened && cdnHits === hits, `[${label}] without listening to the video or downloading its audio`);
  await seek(p, 0);
  const seen = [];
  for (let i = 0; i < 120; i++) {
    const x = await state(p);
    if (x.text && !x.status && !seen.some((y) => y.text === x.text)) {
      seen.push(x);
      console.log(`  [${label}] @${x.t.toFixed(1)}s ${x.lang}: ${x.text}`);
    }
    if (x.ended) break;
    await p.waitForTimeout(150);
  }
  const all = seen.map((x) => x.text).join(" ").toLowerCase();
  const found = EXPECT[target].filter((w) => all.includes(w));
  check(seen.length === 2 && found.length > 0, `[${label}] both sentences shown in ${target.toUpperCase()} (${seen.length}; found: ${found.join(", ") || "none"})`);
  const second = captionTimes[source][1][0];
  check(seen.length === 2 && seen[1].t >= second - 0.3 && seen[1].t < second + 1, `[${label}] timed like the captions (2nd at ${seen[1]?.t.toFixed(1)}s, captions say ${second.toFixed(1)}s)`);
  await p.close();
}

// A player that streams MP4 pieces through Media Source (like TikTok's), with no
// audio file and no captions: fol translates what the player has downloaded,
// while the video plays, without the curtain.
async function mseVideo(target) {
  const label = `mse ${spoken[0]}→${target}`;
  const clip = media.long.duration / REPEATS;
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), target);
  const p = await openPage("mse", "long");
  await p.evaluate(() => document.getElementById("v").play());
  await p.waitForTimeout(1500);
  await p.click(".fol-button");
  let s = await waitReady(p, label, 300000);
  check(s.mode === "ready" && !s.listened && s.tapped >= 1, `[${label}] starts after ${s.secs.toFixed(1)}s from the player's own audio (${s.tapped} piece(s)), no curtain`);
  s = await nextSubtitle(p);
  check(OPENING[target].test(s.text) && !s.paused, `[${label}] plays with subtitles (@${s.t.toFixed(1)}s ${s.text})`);
  // Watch for a while: more is taken from the player as it downloads; no stops.
  let waits = 0, prev = "ready";
  const t0 = Date.now();
  while (Date.now() - t0 < 40000) {
    s = await state(p);
    if (s.mode === "preparing" && prev === "ready") waits++;
    prev = s.mode;
    await p.waitForTimeout(200);
  }
  check(waits === 0 && s.tapped >= 2 && !s.listening, `[${label}] 40 s of watching without a stop (${waits} stop(s), ${s.tapped} pieces taken)`);
  // Far ahead, past what the player has: a short wait, still no curtain.
  const far = 11 * clip + 0.2;
  await seek(p, far);
  s = await waitReady(p, label, 120000);
  const after = await nextSubtitle(p);
  check(s.mode === "ready" && !s.listened && OPENING[target].test(after.text) && after.t >= far - 0.3 && after.t < far + 5,
    `[${label}] seeking far ahead goes on after ${s.secs.toFixed(1)}s, timed right (@${after.t.toFixed(1)}s of ${far.toFixed(1)}s: ${after.text})`);
  await p.close();
}

// What fol has saved: [key, value] pairs.
const saved = (store) => sw.evaluate((store) => new Promise((resolve, reject) => {
  const open = indexedDB.open("fol-cache");
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const s = open.result.transaction(store).objectStore(store), keys = s.getAllKeys(), values = s.getAll();
    values.onsuccess = () => { open.result.close(); resolve(keys.result.map((k, i) => [k, values.result[i]])); };
  };
}), store);

// A job cancelled while it writes down a part (a reel made ahead, now watched):
// the next job for that video uses the part instead of making it again.
async function takeOver(target) {
  const r = await sw.evaluate(async ({ url, duration, target }) => {
    await ensureOffscreen();
    const key = "takeover:" + Date.now(), written = { 1: 0, 2: 0 };
    const send = (m) => chrome.runtime.sendMessage({ target: "offscreen", ...m });
    const start = (jobId) => send({ type: "FOL_VIDEO_PROCESS", jobId, key, url, duration, position: 0, ahead: jobId === 1, targetLanguage: target, speechModel: "auto", languages: ["en", "it", "sq"] });
    return new Promise((resolve) => {
      setTimeout(() => resolve({ end: "timeout", written }), 120000);
      chrome.runtime.onMessage.addListener((m) => {
        if (m.type === "FOL_VIDEO_PROGRESS" && m.stage === "writing down what is said" && ++written[m.jobId] && m.jobId === 1) send({ type: "FOL_VIDEO_CANCEL", jobId: 1 }).catch(() => {}), start(2);
        if (m.jobId === 2 && /DONE|FAILED/.test(m.type)) resolve({ end: m.type, written });
      });
      start(1);
    });
  }, { url: `${filesUrl}/${spoken[0]}.webm`, duration: media[spoken[0]].duration, target });
  check(r.end === "FOL_VIDEO_DONE" && r.written[1] === 1 && r.written[2] === 0, `[takeover ${spoken[0]}→${target}] a part being written down isn't made twice (${r.end}, ${JSON.stringify(r.written)})`);
}

// Scrolling reels: translation stays on, and the next two reels are translated
// while one is watched, so each has its subtitles as soon as it comes up.
async function reelsFeed(target) {
  const [a, b] = [spoken[0], spoken[1] || spoken[0]];
  const label = `reels ${a},${b},streamed→${target}`;
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), target);
  const p = await ctx.newPage();
  if (process.env.FOL_DEBUG) p.on("console", (m) => console.log("  console:", m.type(), m.text()));
  await p.goto(`https://www.tiktok.com/fol-test/video/${REEL_IDS[0]}?kind=reels&lang=${a},${b}`);
  await p.waitForFunction(() => document.querySelectorAll(".fol-overlay").length === 3 && [1, 2, 3].every((i) => document.getElementById("r" + i).readyState >= 1), null, { timeout: 20000 });
  const reel = (i) => p.evaluate((i) => {
    const v = document.getElementById("r" + i), o = document.querySelector(`.fol-overlay[data-fol-for="${v.dataset.folId}"]`), s = o.querySelector(".fol-subtitles");
    return { mode: o.dataset.folMode || "idle", ahead: o.dataset.folAhead || "", cached: o.dataset.folCached || "", text: s.textContent, status: s.classList.contains("fol-status"),
      lang: s.dataset.lang || "", t: v.currentTime, paused: v.paused, listening: o.classList.contains("fol-listening"), tapped: +(o.dataset.folTapped || 0) };
  }, i);
  // What the site does as you scroll: the reel on screen plays, the others stop.
  const goTo = (i) => p.evaluate((i) => {
    for (const v of document.querySelectorAll("video")) v.pause();
    const v = document.getElementById("r" + i);
    v.scrollIntoView({ block: "center" });
    v.play().catch(() => {});
  }, i);
  const button = (i) => p.evaluate((i) => `.fol-overlay[data-fol-for="${document.getElementById("r" + i).dataset.folId}"] .fol-button`, i);
  const until = async (fn, timeoutMs) => {
    const t0 = Date.now();
    for (; Date.now() - t0 < timeoutMs; await p.waitForTimeout(150)) { const x = await fn(); if (x) return { x, secs: (Date.now() - t0) / 1000 }; }
    return { x: null, secs: timeoutMs / 1000 };
  };
  const subtitle = async (i) => (await until(async () => { const r = await reel(i); return r.mode === "ready" && r.text && !r.status && r.text; }, 15000)).x || "";
  const meant = (text) => EXPECT[target].some((w) => text.toLowerCase().includes(w));

  await goTo(1);
  await p.waitForTimeout(800);
  await p.click(await button(1));
  let w = await until(async () => (await reel(1)).mode === "ready", 300000);
  check(!!w.x, `[${label}] the first reel is translated (${w.secs.toFixed(1)}s)`);

  w = await until(async () => (await reel(2)).ahead === "done", 120000);
  check(!!w.x, `[${label}] meanwhile the next reel is translated ahead (${w.secs.toFixed(1)}s)`);
  w = await until(async () => (await reel(3)).ahead === "done", 120000);
  check(!!w.x, `[${label}] and the one after it, up to 90 s (${w.secs.toFixed(1)}s more)`);
  const end3 = Math.max(0, ...(await saved("transcripts")).filter(([k]) => k.includes(REEL_IDS[2])).flatMap(([, x]) => x.parts.map((q) => q.end)));
  check(end3 >= 89.5 && Math.abs(end3 - 90) > 0.01 && end3 < 98.5, `[${label}] it stops at a pause, not at exactly 90 s (${end3.toFixed(2)}s)`);
  const r1 = await reel(1);
  check(r1.mode === "ready" && !r1.paused, `[${label}] the watched reel kept playing meanwhile (${r1.mode}, ${r1.paused ? "paused" : "playing"})`);

  await goTo(2);
  w = await until(async () => (await reel(2)).mode === "ready", 20000);
  let r = await reel(2);
  check(!!w.x && w.secs < 2 && r.cached === "translation", `[${label}] scrolling on: the next reel has its subtitles at once (${w.secs.toFixed(1)}s, ${r.cached || "made now"})`);
  check((await reel(1)).mode === "idle", `[${label}] the reel scrolled away from stops being translated`);
  let text = await subtitle(2);
  console.log(`  [${label}] reel 2: ${text}`);
  check(meant(text), `[${label}] reel 2 subtitles in ${target.toUpperCase()} (${text})`);

  await goTo(3);
  w = await until(async () => (await reel(3)).mode === "ready", 20000);
  r = await reel(3);
  check(!!w.x && w.secs < 3 && !r.listening && r.cached === "translation", `[${label}] the streamed reel too (${w.secs.toFixed(1)}s, ${r.cached || "made now"}, ${r.listening ? "curtain" : "no curtain"})`);
  text = await subtitle(3);
  console.log(`  [${label}] reel 3: ${text}`);
  check(meant(text), `[${label}] reel 3 subtitles in ${target.toUpperCase()} (${text})`);

  // Turning it off turns it off for the next reels too.
  await p.click(await button(3));
  await goTo(2);
  await p.waitForTimeout(2000);
  check((await reel(2)).mode === "idle", `[${label}] after pressing stop, the next reel isn't translated`);
  await p.close();
}

// A video that starts without speech: nothing is made up for that stretch,
// and the speech after it is translated and shown on time.
async function noSpeechVideo(target) {
  const label = `nospeech ${spoken[0]}→${target}`;
  // A detector that breaks while running: the part counts as speech.
  const engine = fs.readFileSync(path.join(ext, "audio", "offscreen.js"), "utf8");
  const source = engine.slice(engine.indexOf("async function hasSpeech("), engine.indexOf("// CPU only: these models"));
  const broken = new Function("getVad", "Tensor", "RATE", "console", source + "return hasSpeech(new Float32Array(16000));");
  check((await broken(async () => async () => { throw new Error("broken"); }, class {}, 16000, { warn() {} }).catch(() => false)) === true, `[${label}] a failing speech detector doesn't stop the translation`);
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), target);
  const p = await openPage("dash", "noisy"); // (a blob: video can be sought in; its audio file on the fake CDN)
  await p.evaluate(() => document.getElementById("v").play());
  await p.waitForTimeout(800);
  await p.click(".fol-button");
  const r = await waitReady(p, label, 300000);
  check(r.mode === "ready", `[${label}] ready after ${r.secs.toFixed(1)}s`);
  const watch = async (seconds) => {
    const seen = [];
    for (const t0 = Date.now(); Date.now() - t0 < seconds * 1000; await p.waitForTimeout(150)) {
      const x = await state(p);
      if (x.mode === "ready" && x.text && !x.status && !seen.some((y) => y.text === x.text)) seen.push(x);
      if (x.ended) break;
    }
    return seen;
  };
  await seek(p, 2);
  const during = await watch(8);
  check(during.length === 0, `[${label}] no subtitles made up where nobody speaks (${during.map((x) => x.text).join(" / ") || "none"})`);
  await seek(p, NOISE_SECONDS - 1.5);
  await waitReady(p, label, 300000);
  const after = await watch(16);
  const all = after.map((x) => x.text).join(" ").toLowerCase();
  const found = EXPECT[target].filter((w) => all.includes(w));
  for (const x of after) console.log(`  [${label}] @${x.t.toFixed(1)}s ${x.text}`);
  check(found.length > 0 && after.length > 0 && after[0].t >= NOISE_SECONDS - 0.3, `[${label}] the speech after it is shown, on time (first @${after[0]?.t.toFixed(1)}s; found: ${found.join(", ") || "none"})`);
  await p.close();
}

// Two videos with no id and the same length, one after the other in the same
// player: each has its own name, so neither gets the other's saved subtitles.
async function videoNames() {
  await sw.evaluate(() => {
    self.pageKeys = [];
    chrome.runtime.onMessage.addListener((m) => { if (m && m.type === "FOL_VIDEO_PREPARE") self.pageKeys.push(m.pageKey); });
  });
  const p = await openPage("nosource", spoken[0]);
  const nameNow = async () => {
    await sw.evaluate(() => { self.pageKeys.length = 0; });
    await p.click(".fol-button");
    let key = null;
    for (let i = 0; i < 100 && !key; i++) { await p.waitForTimeout(100); key = await sw.evaluate(() => self.pageKeys[0]); }
    await p.click(".fol-button"); // cancel
    await p.waitForFunction(() => document.querySelector(".fol-overlay").dataset.folMode === "idle");
    return key;
  };
  const first = await nameNow(), again = await nameNow();
  await p.evaluate(async (url) => {
    const v = document.getElementById("v");
    v.src = URL.createObjectURL(await (await fetch(url)).blob());
    await new Promise((r) => v.addEventListener("canplay", r, { once: true }));
  }, `${filesUrl}/${spoken[0]}.webm`);
  const second = await nameNow();
  check(!!first && first === again, `[names] pressing the button again finds the same video (${first})`);
  check(!!second && second !== first, `[names] the next video of the same length gets another name (${second})`);
  await p.close();
}

// The engine page closes itself when it has had nothing to do for a while, and
// not while a job runs.
function idleEngine() {
  const engine = fs.readFileSync(path.join(ext, "audio", "offscreen.js"), "utf8");
  const source = engine.slice(engine.indexOf("const IDLE_LIMIT_MS"), engine.indexOf("// Which OPUS-MT models translate src"));
  const jobs = new Map([[1, {}]]), timers = [];
  let closed = 0;
  const stayOpen = new Function("jobs", "downloading", "window", "setTimeout", "clearTimeout", source + "return stayOpen;")(
    jobs, new Map(), { close: () => closed++ }, (fn, ms) => timers.push({ fn, ms }), () => {});
  stayOpen();
  timers.at(-1).fn();
  const whileBusy = closed;
  jobs.clear();
  timers.at(-1).fn();
  check(whileBusy === 0 && timers.length === 2 && timers[1].ms === 600000 && closed === 1, "[idle] the engine closes after 10 minutes with nothing to do, not during a job");
}

// Several audio files of about the video's length (a feed): the one that is
// really as long as the video is used, not the newest.
async function crowdedPage(target) {
  const source = spoken[0], label = `crowded ${source}→${target}`;
  await sw.evaluate((t) => chrome.storage.sync.set({ targetLanguage: t, speechModel: "auto" }), target);
  const p = await openPage("crowded", source);
  await p.waitForTimeout(1000);
  await p.click(".fol-button");
  const r = await waitReady(p, label, 300000);
  const keys = (await saved("transcripts")).map(([k]) => k);
  const has = (name) => keys.some((k) => k.startsWith(`facebook:${VIDEO_IDS[name]}|`));
  check(r.mode === "ready" && !r.listened, `[${label}] ready after ${r.secs.toFixed(1)}s from an audio file`);
  check(has(source) && !has("decoy"), `[${label}] with its own sound, not another video's (${keys.join(", ")})`);
  await p.close();
}

try {
  if (sections.includes("idle")) idleEngine();
  if (sections.includes("names")) await videoNames();
  if (sections.includes("crowded")) await crowdedPage(targets[0]);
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
  if (sections.includes("captions")) {
    // Captions in another language than the target, when there's a choice, so they're translated.
    const other = (source) => targets.find((t) => t !== source) || targets[0];
    await captionsVideo("tiktok", spoken[0], other(spoken[0]));
    await captionsVideo("fbcaptions", spoken[spoken.length - 1], other(spoken[spoken.length - 1]));
    const kept = (await saved("transcripts")).map(([k]) => k);
    const loose = (await saved("translations")).map(([k]) => k).filter((k) => !kept.some((t) => k.startsWith(t + "|")));
    check(kept.some((k) => k.includes("|captions:")) && !loose.length, `[captions] saved translations can be cleaned up later (${loose.join(", ") || "all"})`);
  }
  if (sections.includes("drawn")) for (const source of spoken) for (const target of targets) if (source !== target) await drawnCaptions(source, target);
  if (sections.includes("mse")) await mseVideo(targets[0]);
  if (sections.includes("reels")) {
    await reelsFeed(targets[0]);
    await takeOver(targets[0]);
  }
  if (sections.includes("nospeech")) await noSpeechVideo(targets[0]);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await ctx.close();
  cdn.close();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
