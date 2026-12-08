// fol speech engine. Runs in a hidden offscreen page so the models stay loaded
// between videos. Everything here runs on this computer: audio never leaves it.
//
// Pipeline for each audio chunk (16 kHz mono):
//   1. Whisper detects the spoken language, choosing only among the languages
//      fol supports (English, Italian, Albanian), unless the tab already knows it.
//   2. Target is English -> Whisper translates straight to English.
//      Same language     -> Whisper transcribes.
//      Otherwise         -> Whisper transcribes, then the text is translated by
//                           Chrome's built-in on-device Translator if that pair is
//                           already installed, or else by M2M100, an offline
//                           translation model that is downloaded once.
// Models come from huggingface.co the first time and are cached by the browser.
import { pipeline, env, Tensor } from "../vendor/transformers.min.js";

env.allowLocalModels = false;
env.useWasmCache = false; // load the ONNX runtime from the extension, never a CDN
env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL("vendor/");
// The manifest makes extension pages cross-origin isolated, which allows
// multi-threaded WebAssembly (several times faster on the CPU).
if (self.crossOriginIsolated) env.backends.onnx.wasm.numThreads = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));

const SPEECH_MODELS = {
  base: "onnx-community/whisper-base",
  small: "onnx-community/whisper-small",
  turbo: "onnx-community/whisper-large-v3-turbo"
};
// "auto": the small, fast model for most languages; the large one only for
// languages the small models handle badly.
const AUTO_LARGE = new Set(["sq"]);
const DEFAULT_LANGUAGES = ["en", "it", "sq"];
const TRANSLATION_MODEL = "Xenova/m2m100_418M";
// Languages M2M100 can translate between (ISO 639-1, as Whisper reports them).
const M2M_LANGS = new Set(("af am ar ast az ba be bg bn br bs ca ceb cs cy da de el en es et fa ff fi fr fy ga gd gl gu ha he hi hr ht hu hy id ig ilo is it ja jv ka kk km kn ko lb lg ln lo lt lv mg mk ml mn mr ms my ne nl no ns oc or pa pl ps pt ro ru sd si sk sl so sq sr ss su sv sw ta th tl tn tr uk ur uz vi wo xh yi yo zh zu").split(" "));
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
const TURBO = new WeakSet(); // pipelines that can't do Whisper's translate task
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
      const mark = (p) => { if (large) TURBO.add(p); return p; };
      try {
        return mark(await pipeline("automatic-speech-recognition", id, { ...opts, progress_callback: onProgress }));
      } catch (e) {
        if (dev !== "webgpu") throw e;
        console.warn("fol: WebGPU failed, using WebAssembly", e);
        device = "wasm";
        return mark(await pipeline("automatic-speech-recognition", id, {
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

let mtPromise = null;
function getM2M(tabId) {
  if (!mtPromise) {
    mtPromise = pipeline("translation", TRANSLATION_MODEL, {
      device: "wasm", dtype: "q8", progress_callback: progressReporter(tabId, "offline translator")
    });
    mtPromise.catch(() => (mtPromise = null));
  }
  return mtPromise;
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
  const whisper = async (task) => clean((await asr(audio, { language: src, task })).text);

  if (src === tgt) return { text: await whisper("transcribe"), sourceLanguage: src, engine: "whisper" };
  // Whisper can translate into English itself, except large-v3-turbo, which was
  // trained without translation and only transcribes.
  if (tgt === "en" && !TURBO.has(asr)) return { text: await whisper("translate"), sourceLanguage: src, engine: "whisper" };

  const original = await whisper("transcribe");
  if (!original) return { text: "", sourceLanguage: src };

  const isoSrc = WHISPER_TO_ISO[src] || src;
  const viaChrome = await chromeTranslate(original, isoSrc, tgt);
  if (viaChrome) return { text: clean(viaChrome), original, sourceLanguage: src, engine: "chrome" };

  if (!M2M_LANGS.has(tgt)) return { text: original, original, sourceLanguage: src, engine: "none" };
  const mt = await getM2M(tabId);
  let from = isoSrc, input = original;
  if (!M2M_LANGS.has(from)) { // pivot through English
    from = "en";
    input = TURBO.has(asr) ? original : await whisper("translate");
  }
  const [out] = await mt(input, { src_lang: from, tgt_lang: tgt });
  return { text: clean(out.translation_text), original, sourceLanguage: src, engine: "m2m100" };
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
    // Translating into anything but English needs the offline translator
    // (unless Chrome has the pair); start loading it now, in the background.
    if (msg.targetLanguage && msg.targetLanguage !== "en") getM2M(msg.tabId).catch(() => {});
    getAsr(!msg.speechModel || msg.speechModel === "auto" ? "base" : msg.speechModel, msg.tabId).then(
      () => sendResponse({ ok: true, device }),
      (e) => sendResponse({ ok: false, error: String(e && e.message || e) })
    );
    return true;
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
