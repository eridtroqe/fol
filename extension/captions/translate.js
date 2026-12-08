/*
 * fol: caption translation for the service worker.
 *
 * Classic script, loaded by the background worker with
 *   importScripts("../captions/translate.js");
 *
 * Handles FOL_TRANSLATE_REQUEST messages:
 *   request:  { type: "FOL_TRANSLATE_REQUEST", texts: string[], target: "sq", source?: "en" }
 *   response: { ok: true, translations: string[], detectedSource: "en" | null }
 *          or { ok: false, error: "..." }
 *
 * Providers, tried in order (the content script tries Chrome's free on-device
 * Translator API before it ever sends this message):
 *   1. LibreTranslate (open source, AGPL, free to self-host) when the user sets
 *      chrome.storage.sync "libreTranslateUrl" (plus "libreTranslateApiKey" if
 *      the server needs one).
 *   2. Google's public "gtx" web endpoint. GUESS / RISK: free but unofficial,
 *      undocumented and rate-limited (it can answer with a captcha page). Kept
 *      only as a last resort; turn it off with "allowUnofficialGoogle": false.
 */
(function () {
  "use strict";

  const CACHE_MAX = 2000;
  const cache = new Map(); // `${source}|${target}|${text}` -> { text, detected }

  function cacheGet(key) {
    if (!cache.has(key)) return undefined;
    const v = cache.get(key);
    cache.delete(key);
    cache.set(key, v); // refresh LRU position
    return v;
  }

  function cacheSet(key, value) {
    cache.set(key, value);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  async function gtxTranslate(text, target, source) {
    const url =
      "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t" +
      "&sl=" + encodeURIComponent(source || "auto") +
      "&tl=" + encodeURIComponent(target) +
      "&q=" + encodeURIComponent(text);
    const res = await fetch(url);
    if (!res.ok) throw new Error("translate HTTP " + res.status);
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("json")) throw new Error("translate provider refused the request (rate limited?)");
    const data = await res.json();
    // Shape: [[["translated", "original", ...], ...], null, "detectedLang", ...]
    const translated = (data[0] || []).map((seg) => (seg && seg[0]) || "").join("");
    return { text: translated, detected: typeof data[2] === "string" ? data[2] : null };
  }

  async function libreTranslate(text, target, source, cfg) {
    const base = cfg.libreTranslateUrl.replace(/\/+$/, "");
    const body = { q: text, source: source || "auto", target, format: "text" };
    if (cfg.libreTranslateApiKey) body.api_key = cfg.libreTranslateApiKey;
    const res = await fetch(base + "/translate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error("LibreTranslate HTTP " + res.status);
    const data = await res.json();
    if (typeof data.translatedText !== "string") throw new Error("LibreTranslate: " + (data.error || "bad response"));
    const det = data.detectedLanguage && data.detectedLanguage.language;
    return { text: data.translatedText, detected: det || null };
  }

  function providerConfig() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(["libreTranslateUrl", "libreTranslateApiKey", "allowUnofficialGoogle"], (got) =>
        resolve(got || {})
      );
    });
  }

  async function translateOne(text, target, source, cfg) {
    const errors = [];
    if (cfg.libreTranslateUrl) {
      try { return await libreTranslate(text, target, source, cfg); } catch (e) { errors.push(e.message); }
    }
    if (cfg.allowUnofficialGoogle !== false) {
      try { return await gtxTranslate(text, target, source); } catch (e) { errors.push(e.message); }
    }
    throw new Error(errors.join("; ") || "no translation provider configured");
  }

  async function translateMany(texts, target, source) {
    const cfg = await providerConfig();
    const out = [];
    let detectedSource = null;
    for (const raw of texts) {
      const text = String(raw || "").trim();
      if (!text) { out.push(""); continue; }
      const key = (source || "auto") + "|" + target + "|" + text;
      let hit = cacheGet(key);
      if (!hit) {
        hit = await translateOne(text, target, source, cfg);
        cacheSet(key, hit);
      }
      detectedSource = detectedSource || hit.detected;
      out.push(hit.text);
    }
    return { translations: out, detectedSource };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "FOL_TRANSLATE_REQUEST") return false;
    const texts = Array.isArray(msg.texts) ? msg.texts.slice(0, 20) : [];
    if (!msg.target) {
      sendResponse({ ok: false, error: "missing target language" });
      return false;
    }
    translateMany(texts, msg.target, msg.source)
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true; // async response
  });

  // Provider settings changed: earlier results may come from another provider.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && ["libreTranslateUrl", "libreTranslateApiKey", "allowUnofficialGoogle"].some((k) => k in changes)) {
      cache.clear();
    }
  });

  // Exposed for tests / other worker code.
  self.FOL_CAPTIONS_TRANSLATE = { translateMany };
})();
