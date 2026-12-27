// fol on YouTube, inside the page itself (manifest: "world": "MAIN", at
// document_start). The rest of fol can't see these, so this small script helps:
//
//  - Audio already downloaded. YouTube's player downloads the video ahead of
//    where you are and hands it to the browser in pieces (Media Source
//    Extensions). This keeps a copy of the audio pieces: WebM files whose
//    "clusters" each hold about 10 s of sound and say where in the video they
//    start. fol translates from them before you get there, so the video doesn't
//    have to wait.
//  - Captions. When a video has captions, the player can fetch the whole track;
//    this asks it to (as if you'd pressed CC for a moment) and keeps the answer.
//
// Nothing leaves the page: the extension's own content script (audio/youtube-tap.js)
// asks for these with window.postMessage, and decodes and translates them on
// this computer like any other audio.
(function () {
  "use strict";
  if (window.__folPage) return;
  window.__folPage = true;

  // ---- audio pieces
  // blob: URL -> store, for each MediaSource the page creates
  //   store: { clusters: Map(startMs -> { stream: { init, scale }, bytes }), bytes }
  const stores = new Map();
  const storeOf = new WeakMap(); // MediaSource -> store
  const MAX_BYTES = 120e6; // about 2 hours of YouTube audio; beyond that the oldest pieces go

  const MS = window.MediaSource;
  if (MS && window.SourceBuffer) {
    const createObjectURL = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
      const url = createObjectURL.apply(this, arguments);
      if (obj instanceof MS) {
        const store = { clusters: new Map(), bytes: 0 };
        storeOf.set(obj, store);
        stores.set(url, store);
        while (stores.size > 3) stores.delete(stores.keys().next().value); // older videos
      }
      return url;
    };
    const revokeObjectURL = URL.revokeObjectURL;
    URL.revokeObjectURL = function (url) {
      stores.delete(String(url));
      return revokeObjectURL.apply(this, arguments);
    };
    const addSourceBuffer = MS.prototype.addSourceBuffer;
    MS.prototype.addSourceBuffer = function (mime) {
      const sb = addSourceBuffer.apply(this, arguments);
      const store = storeOf.get(this);
      if (store && /^audio\/webm/i.test(String(mime))) parsers.set(sb, newParser(store));
      return sb;
    };
    const appendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
      const parser = parsers.get(this);
      if (parser) {
        try {
          const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          parser.push(bytes, this.timestampOffset || 0);
        } catch (e) {
          parser.broken = true; // never get in the player's way
        }
      }
      return appendBuffer.apply(this, arguments);
    };
    // After abort() (a seek), the next piece starts afresh.
    const abort = SourceBuffer.prototype.abort;
    SourceBuffer.prototype.abort = function () {
      const parser = parsers.get(this);
      if (parser) parser.reset();
      return abort.apply(this, arguments);
    };
  }
  const parsers = new WeakMap(); // SourceBuffer -> parser

  // A small WebM reader for the appended bytes: the header (EBML, Segment
  // start, Info, Tracks: what a decoder needs) and whole clusters.
  const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, INFO: 0x1549a966, TRACKS: 0x1654ae6b, CLUSTER: 0x1f43b675, TIMECODE: 0xe7, SCALE: 0x2ad7b1 };
  function readVint(b, p, keepMarker) {
    if (p >= b.length) return null;
    const first = b[p];
    let len = 1, mask = 0x80;
    while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
    if (len > 8 || p + len > b.length) return null;
    let v = keepMarker ? first : first & (mask - 1);
    for (let i = 1; i < len; i++) v = v * 256 + b[p + i];
    return { v, len, unknown: !keepMarker && v === Math.pow(2, 7 * len) - 1 };
  }
  function readUint(b, p, n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + b[p + i];
    return v;
  }

  // Top-level WebM elements (the rest are skipped whole).
  const KNOWN = new Set([ID.EBML, ID.INFO, ID.TRACKS, ID.CLUSTER, 0x114d9b74, 0x1c53bb6b, 0x1254c367, 0x1043a770, 0x1941a469, 0xec, 0xbf]);
  const startsWith = (b, id, p = 0) => b[p] === id >>> 24 && b[p + 1] === ((id >> 16) & 0xff) && b[p + 2] === ((id >> 8) & 0xff) && b[p + 3] === (id & 0xff);
  function findCluster(b, from) {
    for (let p = from; p + 4 <= b.length; p++) if (b[p] === 0x1f && startsWith(b, ID.CLUSTER, p)) return p;
    return -1;
  }

  function newParser(store) {
    let buf = new Uint8Array(0);
    let stream = null; // the current header
    let header = [];
    let offset = 0;
    const parser = {
      broken: false,
      reset() { buf = new Uint8Array(0); },
      push(bytes, timestampOffset) {
        if (parser.broken) return;
        offset = timestampOffset;
        // A piece that starts a new file or cluster: whatever was left over
        // belonged to one that was given up on.
        if (buf.length && bytes.length >= 4 && (startsWith(bytes, 0x1a45dfa3) || startsWith(bytes, 0x1f43b675))) buf = new Uint8Array(0);
        const joined = new Uint8Array(buf.length + bytes.length);
        joined.set(buf);
        joined.set(bytes, buf.length);
        buf = joined;
        let p = 0;
        for (;;) {
          const id = readVint(buf, p, true);
          const size = id && readVint(buf, p + id.len, false);
          if (!size && buf.length - p < 16) break; // the rest comes with the next piece
          if (!size) {
            const next = findCluster(buf, p + 1);
            if (next < 0) { p = Math.max(p, buf.length - 3); break; }
            p = next;
            continue;
          }
          const head = id.len + size.len;
          if (id.v === ID.SEGMENT) {
            // Its size covers the whole file: say "unknown" instead, so a
            // decoder reading just the header and a few clusters is happy.
            const seg = buf.slice(p, p + head);
            seg.fill(0xff, id.len + 1, head);
            seg[id.len] = 0xff >> (size.len - 1); // the length marker, then all ones
            header.push(seg);
            p += head;
            continue;
          }
          if (size.unknown || !KNOWN.has(id.v)) {
            // Not what YouTube sends, or lost track: look for the next cluster.
            const next = findCluster(buf, p + 1);
            if (next < 0) { p = Math.max(p, buf.length - 3); break; }
            p = next;
            continue;
          }
          if (p + head + size.v > buf.length) break; // the rest comes with the next piece
          const element = buf.subarray(p, p + head + size.v);
          if (id.v === ID.EBML) {
            header = [element.slice()];
            stream = null;
          } else if (id.v === ID.INFO || id.v === ID.TRACKS) {
            header.push(element.slice());
            if (id.v === ID.INFO) {
              // TimecodeScale (nanoseconds per tick), 1 ms unless it says otherwise.
              for (let q = head; q < element.length;) {
                const cid = readVint(element, q, true), csize = cid && readVint(element, q + cid.len, false);
                if (!csize) break;
                if (cid.v === ID.SCALE) header.scale = readUint(element, q + cid.len + csize.len, csize.v);
                q += cid.len + csize.len + csize.v;
              }
            }
          } else if (id.v === ID.CLUSTER) {
            if (!stream) {
              const total = header.reduce((n, h) => n + h.length, 0);
              const init = new Uint8Array(total);
              let o = 0;
              for (const h of header) { init.set(h, o); o += h.length; }
              stream = { init, scale: header.scale || 1e6 };
            }
            const tcId = readVint(element, head, true), tcSize = tcId && readVint(element, head + tcId.len, false);
            if (tcId && tcId.v === ID.TIMECODE && tcSize) {
              const startMs = Math.round((readUint(element, head + tcId.len + tcSize.len, tcSize.v) * stream.scale) / 1e6 + offset * 1000);
              const old = store.clusters.get(startMs);
              if (old) store.bytes -= old.bytes.length;
              store.clusters.set(startMs, { stream, bytes: element.slice() });
              store.bytes += element.length;
              trim(store);
            }
          }
          p += head + size.v;
        }
        buf = buf.slice(p);
      }
    };
    return parser;
  }

  // Too much kept: let go of the pieces furthest back.
  function trim(store) {
    if (store.bytes <= MAX_BYTES) return;
    for (const start of [...store.clusters.keys()].sort((a, b) => a - b)) {
      if (store.bytes <= MAX_BYTES * 0.8) break;
      store.bytes -= store.clusters.get(start).bytes.length;
      store.clusters.delete(start);
    }
  }

  // ---- captions
  // Answers to the player's caption requests: "videoId|lang|kind" -> json3 text.
  const captured = new Map();
  const waiting = new Set(); // functions called when a caption answer comes in
  function noteCaptions(url, text) {
    try {
      const u = new URL(url, location.href);
      if (!/\/api\/timedtext/.test(u.pathname)) return;
      if ((u.searchParams.get("fmt") || "") !== "json3" || u.searchParams.get("tlang")) return;
      const key = [u.searchParams.get("v"), u.searchParams.get("lang"), u.searchParams.get("kind") || ""].join("|");
      captured.set(key, text);
      for (const f of waiting) f(key);
    } catch {}
  }
  const fetch0 = window.fetch;
  window.fetch = function (input) {
    const url = typeof input === "string" ? input : input && input.url;
    const p = fetch0.apply(this, arguments);
    if (url && /\/api\/timedtext/.test(url)) p.then((r) => r.clone().text().then((t) => noteCaptions(url, t))).catch(() => {});
    return p;
  };
  const open0 = XMLHttpRequest.prototype.open, send0 = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__folUrl = String(url);
    return open0.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (/\/api\/timedtext/.test(this.__folUrl || "")) {
      this.addEventListener("load", () => {
        if (this.responseType === "" || this.responseType === "text") noteCaptions(this.__folUrl, this.responseText);
      });
    }
    return send0.apply(this, arguments);
  };

  const base = (code) => String(code || "").toLowerCase().split(/[-_]/)[0];

  // The captions to use: ones already in the target language; else the ones in
  // the language spoken (the language of the automatic captions); else the
  // automatic ones; else any other in a language fol knows.
  function pickTrack(tracks, targetLanguage, languages) {
    const known = tracks.filter((t) => languages.includes(base(t.languageCode)));
    const auto = tracks.find((t) => t.kind === "asr");
    const spoken = auto ? base(auto.languageCode) : null;
    const made = known.filter((t) => t.kind !== "asr");
    return made.find((t) => base(t.languageCode) === targetLanguage)
      || (spoken && made.find((t) => base(t.languageCode) === spoken))
      || (auto && languages.includes(spoken) ? auto : null)
      || made[0] || null;
  }

  async function getCaptions({ src, targetLanguage, languages }) {
    const video = [...document.querySelectorAll("video")].find((v) => v.src === src);
    const player = video && video.closest(".html5-video-player");
    if (!player || typeof player.getPlayerResponse !== "function") return { ok: false, why: "no player" };
    const response = player.getPlayerResponse();
    const list = response && response.captions && response.captions.playerCaptionsTracklistRenderer;
    const track = pickTrack((list && list.captionTracks) || [], targetLanguage, languages);
    if (!track) return { ok: false, why: "no captions in a language fol knows" };
    const videoId = (response.videoDetails && response.videoDetails.videoId) || "";
    const key = [videoId, track.languageCode, track.kind || ""].join("|");
    if (!captured.has(key)) {
      // Switch these captions on for a moment, so that the player fetches them.
      const hide = document.createElement("style");
      hide.textContent = ".ytp-caption-window-container { visibility: hidden !important; }";
      document.documentElement.append(hide);
      let before = null;
      try { before = player.getOption("captions", "track"); } catch {}
      try {
        const got = new Promise((resolve) => {
          const f = (k) => { if (k === key) resolve(true); }; // also when they're empty
          waiting.add(f);
          setTimeout(() => { waiting.delete(f); resolve(false); }, 8000);
        });
        if (typeof player.loadModule === "function") player.loadModule("captions");
        // The player's own description of the track: automatic captions are
        // only fetched when given that one.
        let listed = null;
        try {
          listed = (player.getOption("captions", "tracklist", { includeAsr: true }) || [])
            .find((t) => t.languageCode === track.languageCode && (t.kind || "") === (track.kind || ""));
        } catch {}
        player.setOption("captions", "track", listed || { languageCode: track.languageCode, kind: track.kind || "" });
        await got;
      } finally {
        try { player.setOption("captions", "track", before && before.languageCode ? before : {}); } catch {}
        setTimeout(() => hide.remove(), 500);
      }
    }
    const text = captured.get(key);
    if (!text) {
      captured.delete(key); // empty: maybe it works another time
      return { ok: false, why: text === "" ? "YouTube sent empty captions" : "the captions didn't come" };
    }
    return { ok: true, language: base(track.languageCode), kind: track.kind === "asr" ? "auto" : "made", json: text };
  }

  // ---- answering the content script
  window.addEventListener("message", async (event) => {
    const msg = event.data;
    if (event.source !== window || !msg || msg.folPage !== "request") return;
    const reply = (data, transfer) => window.postMessage({ folPage: "reply", id: msg.id, ...data }, location.origin, transfer || []);
    try {
      if (msg.kind === "captions") return reply(await getCaptions(msg));
      const store = stores.get(msg.src);
      if (msg.kind === "audio-index") {
        // Where the pieces start, in ms, sorted.
        return reply({ ok: !!store, starts: store ? [...store.clusters.keys()].sort((a, b) => a - b) : [] });
      }
      if (msg.kind === "audio-get") {
        // Some pieces, each with the header it needs.
        const pieces = [];
        for (const start of msg.starts) {
          const c = store && store.clusters.get(start);
          if (c) pieces.push({ start, init: c.stream.init, bytes: c.bytes });
        }
        return reply({ ok: true, pieces });
      }
    } catch (e) {
      reply({ ok: false, why: String((e && e.message) || e) });
    }
  });
})();
