// fol speech engine. Runs in a hidden offscreen page so the models stay loaded
// between videos. Everything here runs on this computer: audio never leaves it.
//
// Two ways in:
//  - FOL_VIDEO_PROCESS: a video of fixed length, in parts of up to 28 s. Each part
//    is transcribed with timestamps, translated, saved (cache.js) and sent to
//    the tab at once (FOL_VIDEO_PART), starting with the part being watched, so
//    the video can play while the rest is still being made. The audio file is
//    downloaded; videos without one (YouTube, ...) are listened to by the tab
//    instead (fast listening, audio/capture.js), one block at a time, whenever
//    this page asks for more (FOL_VIDEO_NEED_AUDIO -> FOL_SCAN_AUDIO). On
//    YouTube that audio usually comes from what the player has downloaded; and
//    a YouTube video with captions needs no audio at all: they're translated
//    the same way, part by part (msg.captions).
//  - FOL_ASR_RUN: live mode, one short chunk of captured audio at a time, for
//    videos that can't be listened to in advance (live streams, protected video).
// Captions a page shows (captions/content.js) are translated here too, one line
// at a time (FOL_TEXT_TRANSLATE).
//
// Pipeline for each live audio chunk (16 kHz mono):
//   1. Whisper detects the spoken language, choosing only among the languages
//      fol supports (English, Italian, Albanian), unless the tab already knows it.
//   2. Whisper transcribes; the text is then translated by Chrome's built-in
//      on-device Translator if that pair is already installed, or else by a
//      small offline OPUS-MT model for that direction (Italian <-> Albanian goes
//      through English). M2M100, a larger model, is the fallback if one of
//      those can't be loaded.
// Models come from huggingface.co and are cached by the browser. They are
// downloaded right after fol is installed (and when the language or speech
// model is changed), so that no video has to wait for a download: see
// downloadModels() below.
import { pipeline, env, Tensor, AutoModel } from "../vendor/transformers.min.js";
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
  "Xenova/m2m100_418M": "9c374f0b7aca709787cea97b047bfbbd1559d177",
  "onnx-community/silero-vad": "e71cae966052b992a7eca6b17738916ce0eca4ec"
};
function pinned(id) {
  const revision = MODEL_REVISIONS[id];
  if (!revision) throw new Error("fol: no pinned revision for model " + id);
  return revision;
}

let device = null;
let gpuHalf = false; // the GPU can compute in half precision (shader-f16)
async function pickDevice() {
  if (device) return device;
  try {
    const adapter = navigator.gpu && (await navigator.gpu.requestAdapter());
    device = adapter ? "webgpu" : "wasm";
    gpuHalf = !!adapter && adapter.features.has("shader-f16");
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
    stayOpen(); // (live mode waits for this without a job)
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
// The files each speech model needs depend on where it runs. On a GPU that
// computes in half precision, the base and small models run in it: about a
// third faster than full precision with a 4-bit decoder, the same text. (The
// large model is fastest as it is: 4-bit, half precision.)
function asrOptions(size, dev) {
  if (size === "turbo") {
    return dev === "webgpu"
      ? { device: "webgpu", dtype: { encoder_model: "q4f16", decoder_model_merged: "q4f16" } }
      : { device: "wasm", dtype: { encoder_model: "q4", decoder_model_merged: "q4" } };
  }
  if (dev === "webgpu" && gpuHalf) return { device: "webgpu", dtype: { encoder_model: "fp16", decoder_model_merged: "fp16" } };
  return dev === "webgpu"
    ? { device: "webgpu", dtype: { encoder_model: "fp32", decoder_model_merged: "q4" } }
    : { device: "wasm", dtype: { encoder_model: "q8", decoder_model_merged: "q8" } };
}
const MT_OPTIONS = { device: "wasm", dtype: "q8" };

// A speech model, on the GPU if it works there (in full precision if half
// precision fails), else on the CPU.
async function loadAsr(id, size, onProgress) {
  const dev = await pickDevice();
  const load = (options) => pipeline("automatic-speech-recognition", id, { ...options, revision: pinned(id), progress_callback: onProgress });
  if (dev === "webgpu") {
    try {
      return await load(asrOptions(size, "webgpu"));
    } catch (e) {
      let error = e;
      if (gpuHalf && size !== "turbo") {
        console.warn("fol: half precision failed on the GPU, using full precision", e);
        gpuHalf = false;
        try {
          return await load(asrOptions(size, "webgpu"));
        } catch (e2) {
          error = e2;
        }
      }
      console.warn("fol: WebGPU failed, using WebAssembly", error);
      device = "wasm";
    }
  }
  return load(asrOptions(size, "wasm"));
}

const asrCache = new Map();
function getAsr(size, tabId) {
  const id = SPEECH_MODELS[size] || SPEECH_MODELS.base;
  if (!asrCache.has(id)) {
    const p = (async () => {
      const onProgress = progressReporter(tabId, size === "turbo" ? "large speech model" : "speech model");
      await downloading.get(id); // being downloaded right now: wait, then load it from the cache
      return loadAsr(id, size, onProgress);
    })();
    p.catch(() => asrCache.delete(id));
    asrCache.set(id, p);
  }
  return asrCache.get(id);
}

let lastSpoken = null; // the language last heard, while this page lives

// ---- speech detection
// Silero VAD (2 MB, MIT, on the CPU). A part with no 0.25 s of speech in a row
// is not transcribed: instrumental music rarely has that, and speech, even
// under loud music, always does. It stops at the first such stretch, so speech
// costs little and music about 0.15 s per part (instead of a Whisper run, which
// may also make up words). If it can't run, every part counts as speech.
const VAD_MODEL = "onnx-community/silero-vad";
const VAD_OPTIONS = { config: { model_type: "custom" }, dtype: "fp32", device: "wasm" };
let vadModel = null;
function getVad() {
  vadModel ??= (async () => {
    await downloading.get(VAD_MODEL);
    return AutoModel.from_pretrained(VAD_MODEL, { ...VAD_OPTIONS, revision: pinned(VAD_MODEL) });
  })();
  vadModel.catch(() => (vadModel = null));
  return vadModel;
}

async function hasSpeech(audio) {
  try {
    const vad = await getVad();
    const FRAME = 512, RUN = 8; // 32 ms frames; 8 in a row
    const sr = new Tensor("int64", BigInt64Array.from([BigInt(RATE)]), []);
    let state = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
    let run = 0;
    for (let i = 0; i + FRAME <= audio.length; i += FRAME) {
      const { output, stateN } = await vad({ input: new Tensor("float32", audio.slice(i, i + FRAME), [1, FRAME]), sr, state });
      state = stateN;
      run = output.data[0] >= 0.5 ? run + 1 : 0;
      if (run >= RUN) return true;
    }
    return false;
  } catch (e) {
    console.warn("fol: speech detection unavailable", e);
    return true;
  }
}

// CPU only: these models are quick there, and the GPU-friendly half-precision
// M2M100 outputs garbage ("，，，，").
const mtCache = new Map();
function getTranslator(model, tabId) {
  if (!mtCache.has(model)) {
    const p = (async () => {
      await downloading.get(model);
      return pipeline("translation", model, { ...MT_OPTIONS, revision: pinned(model), progress_callback: progressReporter(tabId, "offline translator") });
    })();
    p.catch(() => mtCache.delete(model));
    mtCache.set(model, p);
  }
  return mtCache.get(model);
}

// ---- downloading ahead
// Everything a video into `targetLanguage` can need: the speech model(s) and an
// offline translator from each other language, unless Chrome's own on-device
// translator already has that pair. Each missing model is loaded once, which
// downloads and caches its files exactly as they'll be used later, and then let
// go of: models only stay in memory while videos are being translated (and a
// while after, see stayOpen()).
const downloading = new Map(); // model id -> promise, while it downloads
let downloadRun = Promise.resolve();

async function modelsNeeded(targetLanguage, speechModel) {
  const dev = await pickDevice();
  const sizes = !speechModel || speechModel === "auto" ? ["base", "turbo"] : [speechModel];
  const out = sizes.map((size) => ({
    id: SPEECH_MODELS[size] || SPEECH_MODELS.base, task: "automatic-speech-recognition", options: asrOptions(size, dev), size,
    label: size === "turbo" ? "large speech model (for Albanian)" : "speech model"
  }));
  out.push({ id: VAD_MODEL, kind: "vad", options: VAD_OPTIONS, files: ["onnx/model.onnx"], label: "speech detector" });
  for (const src of DEFAULT_LANGUAGES) {
    if (src === targetLanguage || (await chromeHasPair(src, targetLanguage))) continue;
    for (const id of opusRoute(src, targetLanguage) || []) {
      if (!out.some((m) => m.id === id)) out.push({ id, task: "translation", options: MT_OPTIONS, label: "offline translator" });
    }
  }
  return out;
}

async function chromeHasPair(src, tgt) {
  try {
    return "Translator" in self && (await self.Translator.availability({ sourceLanguage: src, targetLanguage: tgt })) === "available";
  } catch {
    return false;
  }
}

// Whether a model's files are in the browser's cache, as Transformers.js saves
// them. (Its own ModelRegistry.is_pipeline_cached() looks for the wrong file
// when the parts of a model have different precisions, as here, and would say
// the large speech model is missing every time.)
const DTYPE_SUFFIX = { fp32: "", fp16: "_fp16", q8: "_quantized", int8: "_int8", uint8: "_uint8", q4: "_q4", q4f16: "_q4f16" };
async function isDownloaded(m) {
  try {
    const dtypes = typeof m.options.dtype === "string" ? { encoder_model: m.options.dtype, decoder_model_merged: m.options.dtype } : m.options.dtype;
    const files = m.files || ["config.json", "tokenizer.json", ...Object.entries(dtypes).map(([part, q]) => `onnx/${part}${DTYPE_SUFFIX[q] ?? "_" + q}.onnx`)];
    const cache = await caches.open("transformers-cache");
    for (const f of files) if (!(await cache.match(`https://huggingface.co/${m.id}/resolve/${pinned(m.id)}/${f}`))) return false;
    return true;
  } catch {
    return false;
  }
}

// Progress goes to chrome.storage.local "modelDownload" (written by the service
// worker: this page can't use chrome.storage), where the settings page and the
// popup read it: { state: "checking" | "downloading" | "ready" | "failed",
// targetLanguage, speechModel, label, index, count (which model of how many),
// pct (of that model), error }.
function downloadModels(targetLanguage, speechModel) {
  const run = downloadRun.then(async () => {
    const status = { targetLanguage, speechModel: speechModel || "auto" };
    const report = (fields) => chrome.runtime.sendMessage({ type: "FOL_MODELS_STATUS", status: { ...Object.assign(status, fields) } }).catch(() => {});
    await report({ state: "checking" });
    try {
      const needed = await modelsNeeded(targetLanguage, speechModel);
      const missing = [];
      for (const m of needed) if (!(await isDownloaded(m))) missing.push(m);
      let lastReport = 0;
      const failed = [];
      for (const [i, m] of missing.entries()) {
        if (asrCache.has(m.id) || mtCache.has(m.id)) continue; // a video is loading it already
        const files = new Map(); // file -> [loaded, total]
        const at = { state: "downloading", label: m.label, index: i + 1, count: missing.length, pct: 0 };
        await report(at);
        const onProgress = (e) => {
          if (e.status !== "progress" || !e.total) return;
          files.set(e.file, [e.loaded, e.total]);
          let loaded = 0, total = 0;
          for (const [l, t] of files.values()) { loaded += l; total += t; }
          if (total < 5e6 || Date.now() - lastReport < 500) return; // small config files come first
          lastReport = Date.now();
          report({ ...at, pct: Math.min(99, Math.floor((loaded / total) * 100)) });
        };
        const p = (async () => {
          // (Speech models as getAsr() loads them: what works on this computer.)
          const model = m.size ? await loadAsr(m.id, m.size, onProgress)
            : m.kind === "vad" ? await AutoModel.from_pretrained(m.id, { ...m.options, revision: pinned(m.id), progress_callback: onProgress })
            : await pipeline(m.task, m.id, { ...m.options, revision: pinned(m.id), progress_callback: onProgress });
          await model.dispose();
        })();
        downloading.set(m.id, p.catch(() => {}));
        try {
          await p;
        } catch (e) {
          console.warn("fol: could not download " + m.id, e);
          failed.push(m.label + ": " + ((e && e.message) || e));
        } finally {
          downloading.delete(m.id);
        }
      }
      if (failed.length) throw new Error(failed.join("; "));
      await report({ state: "ready", label: "", index: 0, count: 0, pct: 100 });
    } catch (e) {
      console.warn("fol: model download failed", e);
      await report({ state: "failed", error: String((e && e.message) || e) });
    }
  });
  downloadRun = run.catch(() => {});
  return run;
}

// Nothing to do: the service worker may close this page to give back the memory.
const isIdle = () => jobs.size === 0 && asrCache.size === 0 && mtCache.size === 0 && downloading.size === 0 && !vadModel;

// The models take a lot of memory (the large one about 1 GB): this page closes
// itself after a while with nothing to do. The service worker opens it again
// for the next video.
const IDLE_LIMIT_MS = 10 * 60000;
let idleTimer = null;
function stayOpen() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => (jobs.size || downloading.size ? stayOpen() : window.close()), IDLE_LIMIT_MS);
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

async function transcribeChunk({ audio, sourceLanguage, speechModel, languages, tabId }) {
  const allowed = languages && languages.length ? languages : DEFAULT_LANGUAGES;
  const auto = !speechModel || speechModel === "auto";
  let src = sourceLanguage;
  if (!src) src = await detectLanguage(await getAsr(auto ? "base" : speechModel, tabId), audio, allowed);
  const asr = await getAsr(auto ? (AUTO_LARGE.has(src) ? "turbo" : "base") : speechModel, tabId);
  const text = clean((await asr(audio, { language: src, task: "transcribe" })).text);
  return { text, sourceLanguage: src, engine: "whisper" };
}

async function translateChunk(r, { targetLanguage, tabId }) {
  const tgt = targetLanguage || "en";
  if (!r.text || r.sourceLanguage === tgt) return r;
  return { ...r, text: await translateText(r.text, r.sourceLanguage, tgt, tabId), original: r.text, engine: "whisper+translate" };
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

// ---- videos of fixed length, part by part
const RATE = 16000;
const jobs = new Map(); // jobId -> job, see newJob()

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

// Audio files that may be this video's: the one whose sound is really as long.
// (Sites give the length in whole seconds, and a feed loads many videos.)
const soundLengths = new Map(); // audio url -> seconds
async function closestSource(sources, duration) {
  if (sources.length === 1) return sources[0];
  const off = await Promise.all(sources.map(async ({ url }) => {
    try {
      if (!soundLengths.has(url)) soundLengths.set(url, (await decodeAudioFile(url)).length / RATE);
      return Math.abs(soundLengths.get(url) - duration);
    } catch {
      return Infinity;
    }
  }));
  return sources[off.indexOf(Math.min(...off))];
}

function rmsOf(a, from = 0, to = a.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

// The middle of the quietest 0.2 s between two samples: a good place to cut.
function quietestMoment(audio, from, to) {
  const FRAME = Math.round(0.2 * RATE);
  let cut = to, quietest = Infinity;
  for (let f = from; f + FRAME <= to; f += FRAME / 2) {
    const e = rmsOf(audio, f, f + FRAME);
    if (e < quietest) { quietest = e; cut = f + FRAME / 2; }
  }
  return cut;
}

// Cut samples start..stop into windows of at most 28 s (Whisper reads 30 s at a
// time), each ending at the quietest moment between 18 and 28 s so words aren't split.
function splitWindows(audio, start, stop) {
  const MAX = 28 * RATE, MIN = 18 * RATE;
  const out = [];
  while (stop - start > MAX) {
    const cut = quietestMoment(audio, start + MIN, start + MAX);
    out.push([start, cut]);
    start = cut;
  }
  out.push([start, stop]);
  return out;
}

// Parts of the video (seconds) still to transcribe, with their audio.
// `audio` starts at `offset` seconds into the video and has the sound of from..to.
// The last part ends exactly at `to`, even when the audio is a little shorter.
function partsToTranscribe(audio, offset, from, to) {
  const sample = (t) => Math.max(0, Math.min(audio.length, Math.round((t - offset) * RATE)));
  const windows = splitWindows(audio, sample(from), sample(to));
  return windows.map(([a, b], i) => ({
    start: i ? offset + a / RATE : from,
    end: i < windows.length - 1 ? offset + b / RATE : to,
    audio: audio.subarray(a, b),
    audioStart: offset + a / RATE
  }));
}

// The stretches of 0..end that no part covers yet.
const GAP_TOLERANCE = 0.5; // a video's length can differ slightly between visits
function gapsIn(parts, end) {
  const gaps = [];
  let t = 0;
  for (const p of [...parts].sort((a, b) => a.start - b.start)) {
    if (p.start - t > GAP_TOLERANCE) gaps.push([t, p.start]);
    t = Math.max(t, p.end);
  }
  if (end - t > GAP_TOLERANCE) gaps.push([t, end]);
  return gaps;
}

const NOISE = /^[\s.,!?♪*()\[\]-]*$|^\(?(music|applause|laughter|silence|musica|muzikë)\)?\.?$|^(thank you|thanks for watching|grazie per la visione)[.!]*$/i;

// Run Whisper over one part and collect its timed segments.
async function whisperPart(asr, part, language) {
  const segments = [];
  const r = await asr(part.audio, { language, task: "transcribe", return_timestamps: true });
  for (const c of r.chunks || [{ timestamp: [0, null], text: r.text }]) {
    const text = clean(c.text);
    if (!text || NOISE.test(text)) continue;
    const start = part.audioStart + (c.timestamp[0] ?? 0);
    const end = Math.min(part.end, c.timestamp[1] != null ? part.audioStart + c.timestamp[1] : part.end);
    segments.push({ start, end: Math.max(end, start + 0.5), text });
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

// The models are not safe to run concurrently, so each kind has its own queue:
// Whisper (on the GPU when there is one) and the translators (on the CPU) can
// work side by side. Jobs queue one part at a time, so several tabs take turns.
// Work for videos made ahead (the next reels) only runs when nothing that is
// being watched waits.
function makeQueue() {
  const waiting = [[], []]; // [watched, ahead]
  let busy = false;
  const next = () => {
    if (busy) return;
    const task = waiting[0].shift() || waiting[1].shift();
    if (!task) return;
    busy = true;
    Promise.resolve().then(task.fn).then(task.resolve, task.reject).finally(() => {
      busy = false;
      next();
    });
  };
  return (fn, ahead = false) => new Promise((resolve, reject) => {
    waiting[ahead ? 1 : 0].push({ fn, resolve, reject });
    next();
  });
}
const onSpeech = makeQueue();
const onTranslator = makeQueue();

// A job lives while its tab watches the video. The tab says so every few seconds
// (FOL_VIDEO_ALIVE, with the position being watched); without that (tab closed,
// page gone) the job stops. Background tabs may only get to say it once a minute.
const ALIVE_LIMIT_MS = 150000;
function newJob(msg) {
  const job = { id: msg.jobId, tabId: msg.tabId, position: msg.position || 0, ahead: !!msg.ahead, cancelled: false, heard: null, timer: null };
  job.cancel = () => {
    job.cancelled = true;
    if (job.heard) job.heard.reject(new Error("cancelled"));
  };
  job.poke = () => {
    clearTimeout(job.timer);
    job.timer = setTimeout(job.cancel, ALIVE_LIMIT_MS);
  };
  job.check = () => { if (job.cancelled) throw new Error("cancelled"); };
  job.poke();
  return job;
}

// Ask the tab to listen to another block of the video, and wait for it:
// FOL_SCAN_AUDIO { jobId, from, to, last, pcm } (seconds). It may take a while:
// the tab only listens once the viewer has caught up with what is translated.
function hearMore(job) {
  return new Promise((resolve, reject) => {
    job.check();
    job.heard = { resolve, reject };
    notify({ type: "FOL_VIDEO_NEED_AUDIO", tabId: job.tabId, jobId: job.id });
  }).finally(() => (job.heard = null));
}

// The block's parts. Unless it runs up to the end (or to something already
// translated), it stops at a pause in its last 8 s, so no sentence is cut; the
// next block starts from there.
function partsOfBlock({ from, to, last, audio }) {
  if (!last) to = from + quietestMoment(audio, Math.max(0, audio.length - 8 * RATE), audio.length) / RATE;
  return partsToTranscribe(audio, from, from, to);
}

// The next part to work on: the one being watched, else the first one after it,
// else (everything from there on is done) the first one before it.
function takeNext(todo, position) {
  todo.sort((a, b) => a.start - b.start);
  const i = todo.findIndex((p) => p.end > position);
  return todo.splice(Math.max(0, i), 1)[0];
}

const isSilent = (part) => rmsOf(part.audio) <= 0.004;
const VIEWER_LEAD = 5; // as LEAD_SECONDS in src/content.js

async function processVideo(msg, job) {
  if (msg.several) Object.assign(msg, await closestSource(msg.several, msg.duration));
  const { tabId, jobId, key, url, targetLanguage: tgt, speechModel, languages, duration, captions } = msg;
  // A video made ahead (the next reel) is only translated up to this point;
  // the rest, if any, once it is watched.
  const until = msg.until ? Math.min(duration, msg.until) : duration;
  const tKey = key + "|" + (captions ? "captions:" + captions.language + ":" + captions.kind : speechModel || "auto");
  const trKey = tKey + "|" + tgt;
  const auto = !speechModel || speechModel === "auto";
  const allowed = languages && languages.length ? languages : DEFAULT_LANGUAGES;
  // Only the part being watched is worth reporting on; others are made ahead.
  const progress = (stage, part) => {
    if (!part || (part.start <= job.position && part.end > job.position)) notify({ type: "FOL_VIDEO_PROGRESS", tabId, jobId, stage });
  };
  // fromFile: all of the audio is at hand, so the rest comes as fast as this computer can make it.
  const send = (parts, cached) => notify({ type: "FOL_VIDEO_PART", tabId, jobId, parts, cached, fromFile: !!(url || captions) });
  const done = (cached) => notify({ type: "FOL_VIDEO_DONE", tabId, jobId, cached });

  // 1. What is already translated into this language, from an earlier visit.
  const savedTranslation = await cacheGet("translations", trKey);
  const translated = savedParts(savedTranslation, "cues", duration);
  if (translated.length) send(translated, "translation");
  if (!gapsIn(translated, until).length) return done("translation");

  // 2. What is already transcribed (e.g. for another language): only translate.
  //    Captions are as good as a transcript.
  //    A job just cancelled for this video (a reel made ahead, now watched) may
  //    still be writing down a part: wait for it, or that part is made twice.
  job.tKey = tKey;
  if (!captions) await Promise.allSettled([...jobs.values()].filter((j) => j.cancelled && j.tKey === tKey).map((j) => j.writing));
  const savedTranscript = captions ? null : await cacheGet("transcripts", tKey);
  const transcript = captions
    ? { language: captions.language, parts: captionParts(captions.segments, duration) }
    : { language: savedTranscript ? savedTranscript.language : null, parts: savedParts(savedTranscript, "segments", duration) };
  const missing = gapsIn(translated, until);
  const todo = transcript.parts.filter((p) => missing.some(([a, b]) => p.start < b - 0.1 && p.end > a + 0.1));
  const cached = captions ? "captions" : gapsIn(transcript.parts, duration).length ? "" : "transcript";
  if (captions) {
    preloadTranslators(captions.language, tgt, tabId);
    // Nothing to keep, but cachePrune() finds old translations by their transcripts.
    await cachePut("transcripts", tKey, { language: captions.language, parts: [] });
  }
  const hint = msg.spokenHint ? String(msg.spokenHint).toLowerCase().split(/[-_]/)[0] : null;
  // The large model takes a few seconds to load: when Albanian is likely (the
  // site says so, or it was the last language heard), it's loaded meanwhile.
  // (Only loaded: a trial run would hold up whatever the GPU does next.)
  if (auto && !cached && [hint, lastSpoken].some((l) => AUTO_LARGE.has(l))) getAsr("turbo", tabId).catch(() => {});

  // 3. The rest needs the video's audio.
  let asr = null, speechFound = transcript.parts.some((p) => p.segments.length);
  if (!cached) {
    // Load the models meanwhile.
    preloadTranslators(null, tgt, tabId);
    getAsr(auto ? "base" : speechModel, tabId).catch(() => {});
    if (url) {
      progress("getting the audio");
      const audio = await decodeAudioFile(url);
      // (Made ahead: the parts that start before `until`, so none is cut short.)
      for (const [from, to] of gapsIn(transcript.parts, duration)) todo.push(...partsToTranscribe(audio, 0, from, to).filter((p) => p.start < until));
    }
  }

  // Spoken language: from this part, which has speech in it (a louder one may be
  // music). Until some speech has been understood, look again each time.
  async function findLanguage(part) {
    progress("finding the spoken language", part);
    transcript.language = lastSpoken = await detectLanguage(await getAsr(auto ? "base" : speechModel, tabId), part.audio, allowed);
    preloadTranslators(transcript.language, tgt, tabId);
    asr = null;
  }

  // The part the viewer waits for, or soon will, is made short (about 10 s from
  // where they are), so the video starts sooner; the rest of it comes next. Not
  // with the large model: most of its work is the same for any part (6.7 s for
  // 28 s, 5.2 s for 10 s), so it would only make the parts after it late.
  function shortenForViewer(part, size) {
    if (size === "turbo" || job.ahead || !part.audio || part.end - part.start < 16) return part;
    if (part.start > job.position + VIEWER_LEAD || part.end <= job.position) return part;
    const from = Math.max(part.start, job.position) - part.audioStart;
    const a = Math.round((from + 6) * RATE), b = Math.round((from + 12) * RATE);
    if (b > part.audio.length - 4 * RATE) return part;
    const cut = quietestMoment(part.audio, a, b);
    const at = part.audioStart + cut / RATE;
    if (at - part.start > 16) return part;
    todo.push({ start: at, end: part.end, audio: part.audio.subarray(cut), audioStart: at });
    return { start: part.start, end: at, audio: part.audio.subarray(0, cut), audioStart: part.audioStart };
  }

  // The part's segments, and its bounds (it may come back shorter).
  async function transcribe(part) {
    job.check();
    if (isSilent(part) || !(await hasSpeech(part.audio))) return { ...part, segments: [] };
    if (!speechFound) await findLanguage(part);
    const size = auto ? (AUTO_LARGE.has(transcript.language) ? "turbo" : "base") : speechModel;
    asr ??= await getAsr(size, tabId);
    job.check();
    part = shortenForViewer(part, size);
    progress("writing down what is said", part);
    const segments = await whisperPart(asr, part, transcript.language);
    if (segments.length) speechFound = true;
    return { ...part, segments };
  }

  async function translate({ start, end, segments }, language) {
    const texts = [];
    progress("translating", { start, end });
    for (const s of segments) {
      job.check();
      texts.push(await translateText(s.text, language, tgt, tabId));
    }
    if (msg.testPartDelayMs) await new Promise((r) => setTimeout(r, msg.testPartDelayMs));
    const part = { start, end, cues: toCues(segments, texts) };
    translated.push(part);
    send([part], cached);
    await cachePut("translations", trKey, { parts: translated, sourceLanguage: language });
  }

  // While one part is being translated, the next one is already transcribed.
  let translating = Promise.resolve();
  for (;;) {
    job.check();
    if (!todo.length) {
      await translating;
      if (!gapsIn(transcript.parts, until).length) break;
      todo.push(...partsOfBlock(await hearMore(job)));
    }
    let part = takeNext(todo, job.position);
    if (!part.segments) {
      job.writing = onSpeech(() => transcribe(part), job.ahead).then(async ({ start, end, segments }) => {
        transcript.parts.push({ start, end, segments });
        await cachePut("transcripts", tKey, transcript);
        return { start, end, segments };
      });
      part = await job.writing;
    }
    await translating;
    const language = transcript.language;
    translating = onTranslator(() => translate(part, language), job.ahead);
    translating.catch(() => {}); // awaited above; avoid an unhandled rejection meanwhile
  }
  done(cached);
}

// Captions ({ start, end, text }) in parts of about 20 s that cover the whole
// video, like a transcript made here.
function captionParts(segments, duration) {
  const parts = [];
  let start = 0, list = [];
  for (const s of [...segments].sort((a, b) => a.start - b.start)) {
    if (list.length && s.start - start >= 20) {
      parts.push({ start, end: s.start, segments: list });
      start = s.start;
      list = [];
    }
    list.push(s);
  }
  parts.push({ start, end: Math.max(duration, start), segments: list });
  return parts;
}

// Saved work as parts. Entries saved by earlier versions hold the whole video.
function savedParts(saved, field, duration) {
  if (!saved) return [];
  return saved.parts || [{ start: 0, end: duration, [field]: saved[field] || [] }];
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;
  stayOpen();
  if (msg.type === "FOL_ASR_PREPARE") {
    // Start loading the offline translator in the background as well.
    preloadTranslators(null, msg.targetLanguage, msg.tabId);
    getAsr(!msg.speechModel || msg.speechModel === "auto" ? "base" : msg.speechModel, msg.tabId).then(
      () => sendResponse({ ok: true, device }),
      (e) => sendResponse({ ok: false, error: String(e && e.message || e) })
    );
    return true;
  }
  if (msg.type === "FOL_MODELS_DOWNLOAD") {
    downloadModels(msg.targetLanguage, msg.speechModel).then(() => sendResponse({ ok: true, idle: isIdle() }));
    return true;
  }
  if (msg.type === "FOL_VIDEO_PROCESS") {
    const job = newJob(msg);
    jobs.set(job.id, job);
    sendResponse({ ok: true });
    processVideo(msg, job)
      .catch((e) => {
        if (job.cancelled) return;
        console.error("fol: video translation failed", e);
        notify({ type: "FOL_VIDEO_FAILED", tabId: msg.tabId, jobId: msg.jobId, error: String((e && e.message) || e) });
      })
      .finally(() => {
        clearTimeout(job.timer);
        jobs.delete(job.id);
        cachePrune();
      });
    return;
  }
  if (msg.type === "FOL_VIDEO_CANCEL") {
    // One job, or all jobs of a closed tab.
    for (const job of jobs.values()) if (job.id === msg.jobId || (msg.tabId != null && job.tabId === msg.tabId)) job.cancel();
    return;
  }
  if (msg.type === "FOL_VIDEO_ALIVE" || msg.type === "FOL_SCAN_AUDIO") {
    const job = jobs.get(msg.jobId);
    if (!job || job.cancelled) { sendResponse({ ok: false, error: "no such job" }); return; }
    job.poke();
    if (msg.position != null) job.position = msg.position;
    if (msg.type === "FOL_SCAN_AUDIO" && job.heard) job.heard.resolve({ from: msg.from, to: msg.to, last: msg.last, audio: decodePcm(msg.pcm) });
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "FOL_TEXT_TRANSLATE") {
    onTranslator(() => translateText(msg.text, msg.source, msg.targetLanguage)).then(
      (text) => sendResponse({ ok: true, text }),
      (e) => sendResponse({ ok: false, error: String(e && e.message || e) })
    );
    return true;
  }
  if (msg.type === "FOL_ASR_RUN") {
    const t0 = performance.now();
    onSpeech(() => transcribeChunk({ ...msg, audio: decodePcm(msg.audio) })).then((r) => onTranslator(() => translateChunk(r, msg))).then(
      (r) => sendResponse({ ok: true, ...r, device, threads: env.backends.onnx.wasm.numThreads, isolated: self.crossOriginIsolated, ms: Math.round(performance.now() - t0) }),
      (e) => {
        console.error("fol: speech engine error", e);
        sendResponse({ ok: false, error: String(e && e.message || e) });
      }
    );
    return true;
  }
});
