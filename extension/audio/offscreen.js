// fol speech engine. Runs in a hidden offscreen page so the models stay loaded
// between videos. Everything here runs on this computer: audio never leaves it.
//
// Two ways in:
//  - FOL_VIDEO_PROCESS: a whole video before it plays. The full audio file is
//    downloaded and decoded, transcribed in ~25 s windows with timestamps, and
//    translated; the timed subtitles are saved (cache.js) and sent to the tab.
//    Videos whose audio file can't be downloaded (YouTube, ...) are listened to
//    by the tab instead (fast listening, audio/capture.js), which sends the
//    audio here in pieces (FOL_SCAN_*).
//  - FOL_ASR_RUN: live mode, one short chunk of captured audio at a time, for
//    videos that can't be listened to in advance (live streams, protected video).
//
// Pipeline for each live audio chunk (16 kHz mono):
//   1. Whisper detects the spoken language, choosing only among the languages
//      fol supports (English, Italian, Albanian), unless the tab already knows it.
//   2. Whisper transcribes; the text is then translated by Chrome's built-in
//      on-device Translator if that pair is already installed, or else by a
//      small offline OPUS-MT model for that direction (Italian <-> Albanian goes
//      through English). M2M100, a larger model, is the fallback if one of
//      those can't be loaded.
// Models come from huggingface.co the first time and are cached by the browser.
import { pipeline, env, Tensor } from "../vendor/transformers.min.js";
import { cacheGet, cachePut, cachePrune } from "./cache.js";

env.allowLocalModels = false;
env.useWasmCache = false; // load the ONNX runtime from the extension, never a CDN
env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL("vendor/");
// The manifest makes extension pages cross-origin isolated, which allows
// multi-threaded WebAssembly (several times faster on the CPU).
if (self.crossOriginIsolated) env.backends.onnx.wasm.numThreads = Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 2) - 2));

const SPEECH_MODELS = {
  base: "onnx-community/whisper-base",
  small: "onnx-community/whisper-small",
  turbo: "onnx-community/whisper-large-v3-turbo"
};
// "auto": the small, fast model for most languages; the large one only for
// languages the small models handle badly.
const AUTO_LARGE = new Set(["sq"]);
const DEFAULT_LANGUAGES = ["en", "it", "sq"];
// Offline translators (OPUS-MT, ~140 MB each), one per direction.
const OPUS = {
  "en>it": "Xenova/opus-mt-en-it",
  "it>en": "Xenova/opus-mt-it-en",
  "en>sq": "fintutto/opus-mt-en-sq",
  "sq>en": "fintutto/opus-mt-sq-en"
};
const FALLBACK_MODEL = "Xenova/m2m100_418M"; // ~640 MB; covers all three languages

// Every model is downloaded at a fixed Hugging Face commit, so an author
// changing or force-pushing a model can't change what fol runs. To move to a
// newer version, take the "sha" from https://huggingface.co/api/models/<id>,
// then run `npm test`. Changing a hash makes users download that model again.
const MODEL_REVISIONS = {
  "onnx-community/whisper-base": "27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c",
  "onnx-community/whisper-small": "36050c46d777d46dc4b5f43f6d90574fc38f8732",
  "onnx-community/whisper-large-v3-turbo": "360ebcde2559d60bb474678be3c1de9ef347d01a",
  "Xenova/opus-mt-en-it": "075406e3c8c2c30634d4a1bd8f00c21d9e162011",
  "Xenova/opus-mt-it-en": "fd0b89b9c052adc1f2f64152f555aa17353728be",
  "fintutto/opus-mt-en-sq": "adbd4cd37b470b437a69f693cbcc836747bb04d1",
  "fintutto/opus-mt-sq-en": "abaf511b1932ca42f33b242156f038672a72cc2e",
  "Xenova/m2m100_418M": "9c374f0b7aca709787cea97b047bfbbd1559d177"
};
function pinned(id) {
  const revision = MODEL_REVISIONS[id];
  if (!revision) throw new Error("fol: no pinned revision for model " + id);
  return revision;
}
const WHISPER_TO_ISO = { jw: "jv", haw: "haw" };

let device = null;
async function pickDevice() {
  if (device) return device;
  try {
    device = navigator.gpu && (await navigator.gpu.requestAdapter()) ? "webgpu" : "wasm";
  } catch {
    device = "wasm";
  }
  return device;
}

// ---- progress reporting (forwarded to the tab by the service worker)
function progressReporter(tabId, label) {
  const files = new Map();
  let last = -1;
  return (p) => {
    if (p.status === "progress" && p.total) files.set(p.file, [p.loaded, p.total]);
    if (p.status !== "progress") return;
    let loaded = 0, total = 0;
    for (const [l, t] of files.values()) { loaded += l; total += t; }
    if (total < 5e6) return; // small config files first; wait for the real weights
    const pct = Math.floor((loaded / total) * 100);
    if (pct === last) return;
    last = pct;
    const mb = Math.round(total / 1e6);
    chrome.runtime.sendMessage({
      type: "FOL_ASR_PROGRESS", tabId,
      text: `fol: loading ${label} (${mb} MB, downloaded only the first time) ${pct}%`
    }).catch(() => {});
  };
}

// ---- models (loaded once, reused)
const asrCache = new Map();
function getAsr(size, tabId) {
  const id = SPEECH_MODELS[size] || SPEECH_MODELS.base;
  if (!asrCache.has(id)) {
    const p = (async () => {
      const dev = await pickDevice();
      const large = size === "turbo";
      const onProgress = progressReporter(tabId, large ? "large speech model" : "speech model");
      const opts = large
        ? dev === "webgpu"
          ? { device: "webgpu", dtype: { encoder_model: "q4f16", decoder_model_merged: "q4f16" } }
          : { device: "wasm", dtype: { encoder_model: "q4", decoder_model_merged: "q4" } }
        : dev === "webgpu"
          ? { device: "webgpu", dtype: { encoder_model: "fp32", decoder_model_merged: "q4" } }
          : { device: "wasm", dtype: { encoder_model: "q8", decoder_model_merged: "q8" } };
      try {
        return (await pipeline("automatic-speech-recognition", id, { ...opts, revision: pinned(id), progress_callback: onProgress }));
      } catch (e) {
        if (dev !== "webgpu") throw e;
        console.warn("fol: WebGPU failed, using WebAssembly", e);
        device = "wasm";
        return (await pipeline("automatic-speech-recognition", id, {
          revision: pinned(id),
          device: "wasm", dtype: large ? { encoder_model: "q4", decoder_model_merged: "q4" } : { encoder_model: "q8", decoder_model_merged: "q8" },
          progress_callback: onProgress
        }));
      }
    })();
    p.catch(() => asrCache.delete(id));
    asrCache.set(id, p);
  }
  return asrCache.get(id);
}

// CPU only: these models are quick there, and the GPU-friendly half-precision
// M2M100 outputs garbage ("，，，，").
const mtCache = new Map();
function getTranslator(model, tabId) {
  if (!mtCache.has(model)) {
    const p = pipeline("translation", model, {
      revision: pinned(model), device: "wasm", dtype: "q8", progress_callback: progressReporter(tabId, "offline translator")
    });
    p.catch(() => mtCache.delete(model));
    mtCache.set(model, p);
  }
  return mtCache.get(model);
}

// Which OPUS-MT models translate src -> tgt: direct, or through English.
function opusRoute(src, tgt) {
  if (OPUS[src + ">" + tgt]) return [OPUS[src + ">" + tgt]];
  if (OPUS[src + ">en"] && OPUS["en>" + tgt]) return [OPUS[src + ">en"], OPUS["en>" + tgt]];
  return null;
}

// Start downloading/loading the translators a job will need.
function preloadTranslators(src, tgt, tabId) {
  if (!tgt || src === tgt) return;
  const models = src ? opusRoute(src, tgt) : OPUS["en>" + tgt] ? [OPUS["en>" + tgt]] : null;
  for (const m of models || []) getTranslator(m, tabId).catch(() => {});
}

async function runTranslator(mt, text, opts = {}) {
  // A length cap: these models can loop ("... bridge. Avui, ... bridge. Avui").
  const words = text.split(/\s+/).length;
  const [r] = await mt(text, { ...opts, max_new_tokens: Math.min(400, words * 4 + 20) });
  return clean(r.translation_text);
}

async function offlineTranslate(text, src, tgt, tabId) {
  const route = opusRoute(src, tgt);
  if (route) {
    try {
      let out = text;
      for (const model of route) out = await runTranslator(await getTranslator(model, tabId), out);
      return out;
    } catch (e) {
      console.warn("fol: OPUS-MT failed, using M2M100", e);
    }
  }
  return runTranslator(await getTranslator(FALLBACK_MODEL, tabId), text, { src_lang: src, tgt_lang: tgt });
}

// One sentence at a time (the models loop when given several at once).
// Chrome's own on-device translator is used when it already has the pair.
async function translateText(text, src, tgt, tabId) {
  if (!text || src === tgt) return text;
  const viaChrome = await chromeTranslate(text, src, tgt);
  if (viaChrome) return clean(viaChrome);
  return offlineTranslate(text, src, tgt, tabId);
}

const chromeTranslators = new Map();
async function chromeTranslate(text, src, tgt) {
  if (!("Translator" in self)) return null;
  const key = src + ">" + tgt;
  try {
    if (!chromeTranslators.has(key)) {
      const avail = await self.Translator.availability({ sourceLanguage: src, targetLanguage: tgt });
      // Only use pairs that are already installed: downloading one needs a click
      // on a web page, which this hidden page cannot get.
      chromeTranslators.set(key, avail === "available"
        ? await self.Translator.create({ sourceLanguage: src, targetLanguage: tgt })
        : null);
    }
    const t = chromeTranslators.get(key);
    return t ? await t.translate(text) : null;
  } catch (e) {
    chromeTranslators.set(key, null);
    return null;
  }
}

// ---- Whisper helpers
async function detectLanguage(asr, audio, allowed) {
  const { model, processor } = asr;
  const gc = model.generation_config;
  const { input_features } = await processor(audio);
  const start = new Tensor("int64", BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1]);
  const out = await model({ input_features, decoder_input_ids: start });
  const vocab = out.logits.dims.at(-1);
  const logits = out.logits.data;
  const offset = logits.length - vocab;
  let best = "en", bestScore = -Infinity;
  for (const [token, id] of Object.entries(gc.lang_to_id)) {
    if (!allowed.includes(token.slice(2, -2))) continue;
    const score = Number(logits[offset + id]);
    if (score > bestScore) { bestScore = score; best = token.slice(2, -2); }
  }
  return best;
}

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();

async function runChunk({ audio, targetLanguage, sourceLanguage, speechModel, languages, tabId }) {
  const allowed = languages && languages.length ? languages : DEFAULT_LANGUAGES;
  const auto = !speechModel || speechModel === "auto";
  let src = sourceLanguage;
  if (!src) src = await detectLanguage(await getAsr(auto ? "base" : speechModel, tabId), audio, allowed);
  const asr = await getAsr(auto ? (AUTO_LARGE.has(src) ? "turbo" : "base") : speechModel, tabId);
  const tgt = targetLanguage || "en";
  const text = clean((await asr(audio, { language: src, task: "transcribe" })).text);
  if (!text || src === tgt) return { text, sourceLanguage: src, engine: "whisper" };
  const iso = WHISPER_TO_ISO[src] || src;
  return { text: await translateText(text, iso, tgt, tabId), original: text, sourceLanguage: src, engine: "whisper+translate" };
}

function decodePcm(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const pcm16 = new Int16Array(bytes.buffer);
  const out = new Float32Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i++) out[i] = pcm16[i] / 32768;
  return out;
}

// ---- whole-video mode
const RATE = 16000;
const jobs = new Map(); // jobId -> { cancelled, audio: { parts, resolve, reject, timer } }

function notify(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

async function decodeAudioFile(url) {
  const res = await fetch(url, { credentials: "omit" });
  if (!res.ok) throw new Error("could not download the audio (HTTP " + res.status + ")");
  const buf = await res.arrayBuffer();
  const decoded = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(buf);
  const out = new Float32Array(decoded.length);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const ch = decoded.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i] / decoded.numberOfChannels;
  }
  return out;
}

function rmsOf(a, from = 0, to = a.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

// Cut the audio into windows of at most 28 s (Whisper reads 30 s at a time),
// each ending at the quietest moment between 18 and 28 s so words aren't split.
function splitWindows(audio) {
  const MAX = 28 * RATE, MIN = 18 * RATE, FRAME = Math.round(0.2 * RATE);
  const out = [];
  let start = 0;
  while (start < audio.length) {
    if (audio.length - start <= MAX) { out.push([start, audio.length]); break; }
    let cut = start + MAX, quietest = Infinity;
    for (let f = start + MIN; f + FRAME <= start + MAX; f += FRAME / 2) {
      const e = rmsOf(audio, f, f + FRAME);
      if (e < quietest) { quietest = e; cut = f + FRAME / 2; }
    }
    out.push([start, cut]);
    start = cut;
  }
  return out;
}

const NOISE = /^[\s.,!?♪*()\[\]-]*$|^\(?(music|applause|laughter|silence|musica|muzikë)\)?\.?$|^(thank you|thanks for watching|grazie per la visione)[.!]*$/i;

// Run Whisper over the windows and collect timed segments.
async function whisperWindows(asr, audio, windows, language, task, job, progress) {
  const segments = [];
  for (let i = 0; i < windows.length; i++) {
    if (job.cancelled) throw new Error("cancelled");
    const [a, b] = windows[i];
    progress(i / windows.length);
    const r = await asr(audio.subarray(a, b), { language, task, return_timestamps: true });
    const offset = a / RATE, windowEnd = b / RATE;
    for (const c of r.chunks || [{ timestamp: [0, null], text: r.text }]) {
      const text = clean(c.text);
      if (!text || NOISE.test(text)) continue;
      const start = offset + (c.timestamp[0] ?? 0);
      const end = Math.min(windowEnd, c.timestamp[1] != null ? offset + c.timestamp[1] : windowEnd);
      segments.push({ start, end: Math.max(end, start + 0.5), text });
    }
  }
  return segments;
}

// Subtitles stay up until the next one starts (if that's soon), and at least 1 s.
function toCues(segments, texts) {
  return segments.map((s, i) => {
    const next = segments[i + 1];
    let end = Math.max(s.end, s.start + 1);
    if (next && next.start - end < 1.2) end = next.start;
    if (next) end = Math.min(end, next.start);
    return { start: +s.start.toFixed(2), end: +end.toFixed(2), text: texts[i] };
  }).filter((c) => c.text);
}

// A video seen for the first time: transcribe it window by window (on the GPU
// when there is one) while translating each finished window's sentences (on the
// CPU) at the same time.
async function transcribeAndTranslate(audio, msg, job, progress) {
  const { languages, speechModel, tabId, targetLanguage: tgt } = msg;
  const allowed = languages && languages.length ? languages : DEFAULT_LANGUAGES;
  const auto = !speechModel || speechModel === "auto";
  const windows = splitWindows(audio).filter(([a, b]) => rmsOf(audio, a, b) > 0.004);
  if (!windows.length) return { transcript: { language: null, segments: [] }, cues: [] };

  // The translator takes a while to load the first time; start it now.
  preloadTranslators(null, tgt, tabId);

  // Spoken language: from the loudest of the first three windows.
  const probe = windows.slice(0, 3).reduce((best, w) => (rmsOf(audio, ...w) > rmsOf(audio, ...best) ? w : best));
  progress("finding the spoken language", 0);
  const language = await detectLanguage(await getAsr(auto ? "base" : speechModel, tabId), audio.subarray(...probe), allowed);
  const src = WHISPER_TO_ISO[language] || language;
  const asr = await getAsr(auto ? (AUTO_LARGE.has(language) ? "turbo" : "base") : speechModel, tabId);
  preloadTranslators(src, tgt, tabId);

  const segments = [], texts = [];
  let translated = 0;
  let chain = Promise.resolve();
  const report = (stage, windowsDone) => {
    const total = Math.max(1, segments.length);
    progress(stage, 0.6 * (windowsDone / windows.length) + 0.4 * (translated / total) * (windowsDone / windows.length));
  };
  for (let i = 0; i < windows.length; i++) {
    if (job.cancelled) throw new Error("cancelled");
    report("transcribing and translating", i);
    const segs = await whisperWindows(asr, audio, [windows[i]], language, "transcribe", job, () => {});
    const first = segments.length;
    segments.push(...segs);
    if (src !== tgt) {
      chain = chain.then(async () => {
        for (let k = first; k < first + segs.length; k++) {
          if (job.cancelled) throw new Error("cancelled");
          texts[k] = await translateText(segments[k].text, src, tgt, tabId);
          translated++;
        }
      });
      chain.catch(() => {}); // awaited below; avoid an unhandled rejection meanwhile
    }
  }
  const transcript = { language, segments, duration: audio.length / RATE };

  let cues;
  if (src === tgt) {
    cues = toCues(segments, segments.map((x) => x.text));
  } else {
    const timer = setInterval(() => report("translating", windows.length), 1000);
    try { await chain; } finally { clearInterval(timer); }
    cues = toCues(segments, texts);
  }
  return { transcript, cues };
}

// Audio recorded by the tab (fast listening, audio/capture.js) arrives in
// pieces: FOL_SCAN_AUDIO { jobId, offset (seconds), pcm }, then FOL_SCAN_END
// { jobId, duration }. FOL_SCAN_ALIVE is sent every few seconds while the tab
// is still listening; without it (tab closed, page gone) the job gives up.
const SCAN_SILENCE_LIMIT_MS = 30000;
function receiveAudio(job) {
  return new Promise((resolve, reject) => {
    job.audio = { parts: [], resolve, reject, timer: null };
    job.audio.poke = () => {
      clearTimeout(job.audio.timer);
      job.audio.timer = setTimeout(() => reject(new Error("the page stopped sending the video's audio")), SCAN_SILENCE_LIMIT_MS);
    };
    job.audio.poke();
  }).finally(() => clearTimeout(job.audio && job.audio.timer));
}

async function processVideo(msg) {
  const { tabId, jobId, key, url, targetLanguage, speechModel } = msg;
  const job = jobs.get(jobId);
  const tKey = key + "|" + (speechModel || "auto");
  const trKey = tKey + "|" + targetLanguage;
  const progress = (stage, frac) => notify({ type: "FOL_VIDEO_PROGRESS", tabId, jobId, stage, pct: Math.round(frac * 100) });
  const done = (cues, sourceLanguage, cached) => notify({ type: "FOL_VIDEO_DONE", tabId, jobId, key, cues, sourceLanguage, cached });

  // 1. Already translated into this language.
  const saved = await cacheGet("translations", trKey);
  if (saved && saved.cues) return done(saved.cues, saved.sourceLanguage, "translation");

  // 2. Transcribed before (e.g. in another language): only translate.
  const transcript = await cacheGet("transcripts", tKey);
  if (transcript) {
    return serial(async () => {
      const src = WHISPER_TO_ISO[transcript.language] || transcript.language;
      const texts = [];
      for (let i = 0; i < transcript.segments.length; i++) {
        if (job.cancelled) throw new Error("cancelled");
        progress("translating", i / transcript.segments.length);
        texts.push(await translateText(transcript.segments[i].text, src, targetLanguage, tabId));
      }
      const cues = toCues(transcript.segments, texts);
      await cachePut("translations", trKey, { cues, sourceLanguage: transcript.language });
      done(cues, transcript.language, "transcript");
    });
  }

  // 3. New video. Without an audio file, the tab listens to the video and
  //    sends what it heard (outside the queue, so other tabs aren't held up).
  let audio = null;
  if (!url) {
    const heard = receiveAudio(job);
    // Load the models meanwhile.
    preloadTranslators(null, targetLanguage, tabId);
    getAsr(!speechModel || speechModel === "auto" ? "base" : speechModel, tabId).catch(() => {});
    notify({ type: "FOL_VIDEO_NEED_AUDIO", tabId, jobId });
    audio = await heard;
  }
  return serial(async () => {
    if (job.cancelled) throw new Error("cancelled");
    if (!audio) {
      progress("getting the audio", 0);
      audio = await decodeAudioFile(url);
    }
    const result = await transcribeAndTranslate(audio, msg, job, progress);
    await cachePut("transcripts", tKey, result.transcript);
    await cachePut("translations", trKey, { cues: result.cues, sourceLanguage: result.transcript.language });
    cachePrune();
    done(result.cues, result.transcript.language, "");
  });
}

// One chunk at a time: the models are not safe to run concurrently.
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;
  if (msg.type === "FOL_ASR_PREPARE") {
    // Start loading the offline translator in the background as well.
    preloadTranslators(null, msg.targetLanguage, msg.tabId);
    getAsr(!msg.speechModel || msg.speechModel === "auto" ? "base" : msg.speechModel, msg.tabId).then(
      () => sendResponse({ ok: true, device }),
      (e) => sendResponse({ ok: false, error: String(e && e.message || e) })
    );
    return true;
  }
  if (msg.type === "FOL_VIDEO_PROCESS") {
    jobs.set(msg.jobId, { cancelled: false });
    sendResponse({ ok: true });
    processVideo(msg)
      .catch((e) => {
        if (String(e && e.message) === "cancelled") return;
        console.error("fol: video translation failed", e);
        notify({ type: "FOL_VIDEO_FAILED", tabId: msg.tabId, jobId: msg.jobId, error: String((e && e.message) || e) });
      })
      .finally(() => jobs.delete(msg.jobId));
    return;
  }
  if (msg.type === "FOL_VIDEO_CANCEL") {
    const job = jobs.get(msg.jobId);
    if (job) {
      job.cancelled = true;
      if (job.audio) job.audio.reject(new Error("cancelled"));
    }
    return;
  }
  if (msg.type === "FOL_SCAN_ALIVE" || msg.type === "FOL_SCAN_AUDIO" || msg.type === "FOL_SCAN_END") {
    const job = jobs.get(msg.jobId);
    if (!job || !job.audio) { sendResponse({ ok: false, error: "no such job" }); return; }
    job.audio.poke();
    if (msg.type === "FOL_SCAN_AUDIO") job.audio.parts.push([msg.offset, decodePcm(msg.pcm)]);
    if (msg.type === "FOL_SCAN_END") {
      const audio = new Float32Array(Math.ceil(msg.duration * RATE));
      for (const [offset, pcm] of job.audio.parts) audio.set(pcm.subarray(0, Math.max(0, audio.length - Math.round(offset * RATE))), Math.round(offset * RATE));
      job.audio.parts = [];
      job.audio.resolve(audio);
    }
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "FOL_ASR_RUN") {
    const t0 = performance.now();
    serial(() => runChunk({ ...msg, audio: decodePcm(msg.audio) })).then(
      (r) => sendResponse({ ok: true, ...r, device, threads: env.backends.onnx.wasm.numThreads, isolated: self.crossOriginIsolated, ms: Math.round(performance.now() - t0) }),
      (e) => {
        console.error("fol: speech engine error", e);
        sendResponse({ ok: false, error: String(e && e.message || e) });
      }
    );
    return true;
  }
});
