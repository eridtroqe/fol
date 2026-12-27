// fol, inside the video site's page itself (manifest: "world": "MAIN", at
// document_start, on YouTube, TikTok, Facebook and Instagram). The rest of fol
// can't see into the page, so this small script keeps two things for it:
//
//  - Audio already downloaded. Players download a video ahead of where you are
//    and hand it to the browser in pieces (Media Source Extensions). This keeps
//    a copy of the audio pieces as they go by: WebM "clusters" on YouTube, MP4
//    "fragments" on TikTok, each with where in the video it starts and ends.
//    fol translates from them before you get there, so the video doesn't have
//    to wait. (Facebook and Instagram buffer in a worker this can't see; fol
//    downloads their whole audio file instead.)
//  - Captions. YouTube's player fetches a caption track when asked to (as if
//    you'd pressed CC for a moment). TikTok, Facebook and Instagram list each
//    video's caption files in the data they load for the page; this notes
//    those lists and fetches the file when fol asks.
//
// Nothing leaves the page: the extension's content script (audio/page-media.js)
// asks for these with window.postMessage, and decodes and translates them on
// this computer.
(function () {
  "use strict";
  if (window.__folPage) return;
  window.__folPage = true;

  const isYouTube = /(^|\.)youtube\.com$/.test(location.hostname);
  const base = (code) => String(code || "").toLowerCase().split(/[-_.]/)[0];

  // ======================================================== audio pieces
  // blob: URL -> store, one per MediaSource the page makes:
  //   { pieces: Map(startMs -> { stream: { init }, bytes, endMs }), bytes }
  const stores = new Map();
  const storeOf = new WeakMap(); // MediaSource -> store
  const readers = new WeakMap(); // SourceBuffer -> reader
  const MAX_BYTES = 120e6; // beyond that, the pieces furthest back go

  const MS = window.MediaSource;
  if (MS && window.SourceBuffer) {
    const createObjectURL = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
      const url = createObjectURL.apply(this, arguments);
      if (obj instanceof MS) {
        const store = { pieces: new Map(), bytes: 0 };
        storeOf.set(obj, store);
        stores.set(url, store);
        while (stores.size > 4) stores.delete(stores.keys().next().value); // older videos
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
      const m = String(mime).toLowerCase();
      if (store) {
        if (/^audio\/webm/.test(m)) readers.set(sb, webmReader(store));
        // MP4 audio, or video with its sound in the same stream (TikTok)
        else if (/^audio\/mp4/.test(m) || (/^video\/mp4/.test(m) && /mp4a|opus|ac-3|ec-3/.test(m))) readers.set(sb, mp4Reader(store));
      }
      return sb;
    };
    const appendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
      const reader = readers.get(this);
      if (reader && !reader.broken) {
        try {
          const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          reader.push(bytes, this.timestampOffset || 0);
        } catch (e) {
          reader.broken = true; // never get in the player's way
        }
      }
      return appendBuffer.apply(this, arguments);
    };
    // After abort() (a seek), the next piece starts afresh.
    const abort = SourceBuffer.prototype.abort;
    SourceBuffer.prototype.abort = function () {
      const reader = readers.get(this);
      if (reader) reader.reset();
      return abort.apply(this, arguments);
    };
  }

  function keep(store, startMs, endMs, stream, bytes) {
    const old = store.pieces.get(startMs);
    if (old) store.bytes -= old.bytes.length;
    store.pieces.set(startMs, { stream, bytes, endMs });
    store.bytes += bytes.length;
    if (store.bytes <= MAX_BYTES) return;
    for (const start of [...store.pieces.keys()].sort((a, b) => a - b)) {
      if (store.bytes <= MAX_BYTES * 0.8) break;
      store.bytes -= store.pieces.get(start).bytes.length;
      store.pieces.delete(start);
    }
  }

  // Bytes come in pieces of any size: keep the rest until it's whole.
  function join(a, b) {
    if (!a.length) return b.slice();
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  }
  const u32 = (b, p) => ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3];
  const startsWith = (b, id, p = 0) => b[p] === id >>> 24 && b[p + 1] === ((id >> 16) & 0xff) && b[p + 2] === ((id >> 8) & 0xff) && b[p + 3] === (id & 0xff);

  // ---- WebM (YouTube): a header (EBML, Segment start, Info, Tracks: what a
  // decoder needs), then clusters of about 10 s.
  const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, INFO: 0x1549a966, TRACKS: 0x1654ae6b, CLUSTER: 0x1f43b675, TIMECODE: 0xe7, SCALE: 0x2ad7b1,
    SIMPLEBLOCK: 0xa3, BLOCKGROUP: 0xa0, BLOCK: 0xa1 };
  // Top-level elements (the rest are skipped whole).
  const KNOWN = new Set([ID.EBML, ID.INFO, ID.TRACKS, ID.CLUSTER, 0x114d9b74, 0x1c53bb6b, 0x1254c367, 0x1043a770, 0x1941a469, 0xec, 0xbf]);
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
  function findCluster(b, from) {
    for (let p = from; p + 4 <= b.length; p++) if (b[p] === 0x1f && startsWith(b, ID.CLUSTER, p)) return p;
    return -1;
  }
  // The children of an element (id, where its data starts, its size).
  function* children(b, from, to) {
    for (let q = from; q < to;) {
      const cid = readVint(b, q, true), csize = cid && readVint(b, q + cid.len, false);
      if (!csize) return;
      yield { id: cid.v, at: q + cid.len + csize.len, size: csize.v };
      q += cid.len + csize.len + csize.v;
    }
  }

  function webmReader(store) {
    let buf = new Uint8Array(0), stream = null, header = [], offset = 0;
    const reader = {
      broken: false,
      reset() { buf = new Uint8Array(0); },
      push(bytes, timestampOffset) {
        offset = timestampOffset;
        // A piece that starts a new file or cluster: what was left over belonged
        // to one that was given up on.
        if (buf.length && bytes.length >= 4 && (startsWith(bytes, ID.EBML) || startsWith(bytes, ID.CLUSTER))) buf = new Uint8Array(0);
        buf = join(buf, bytes);
        let p = 0;
        for (;;) {
          const id = readVint(buf, p, true);
          const size = id && readVint(buf, p + id.len, false);
          if (!size && buf.length - p < 16) break; // the rest comes with the next piece
          if (!size || (id.v !== ID.SEGMENT && (size.unknown || !KNOWN.has(id.v)))) {
            // Not what YouTube sends, or lost track: look for the next cluster.
            const next = findCluster(buf, p + 1);
            if (next < 0) { p = Math.max(p, buf.length - 3); break; }
            p = next;
            continue;
          }
          const head = id.len + size.len;
          if (id.v === ID.SEGMENT) {
            // Its size covers the whole file: say "unknown" instead, so that a
            // decoder reading the header and a few clusters is happy.
            const seg = buf.slice(p, p + head);
            seg.fill(0xff, id.len + 1, head);
            seg[id.len] = 0xff >> (size.len - 1); // the length marker, then all ones
            header.push(seg);
            p += head;
            continue;
          }
          if (p + head + size.v > buf.length) break;
          const element = buf.subarray(p, p + head + size.v);
          if (id.v === ID.EBML) {
            header = [element.slice()];
            stream = null;
          } else if (id.v === ID.INFO || id.v === ID.TRACKS) {
            header.push(element.slice());
            if (id.v === ID.INFO) {
              // TimecodeScale (nanoseconds per tick), 1 ms unless it says otherwise.
              for (const c of children(element, head, element.length)) if (c.id === ID.SCALE) header.scale = readUint(element, c.at, c.size);
            }
          } else if (id.v === ID.CLUSTER) {
            if (!stream) {
              const init = new Uint8Array(header.reduce((n, h) => n + h.length, 0));
              let o = 0;
              for (const h of header) { init.set(h, o); o += h.length; }
              stream = { init, scale: header.scale || 1e6 };
            }
            cluster(element, head);
          }
          p += head + size.v;
        }
        buf = buf.slice(p);
      }
    };
    // Where a cluster starts (its timecode) and ends (its last block, plus a
    // 20 ms Opus frame).
    function cluster(element, head) {
      let tc = null, last = 0;
      for (const c of children(element, head, element.length)) {
        if (c.id === ID.TIMECODE) tc = readUint(element, c.at, c.size);
        let block = c.id === ID.SIMPLEBLOCK ? c.at : -1;
        if (c.id === ID.BLOCKGROUP) for (const g of children(element, c.at, c.at + c.size)) if (g.id === ID.BLOCK) block = g.at;
        if (block >= 0) {
          const track = readVint(element, block, false);
          if (track) {
            let rel = (element[block + track.len] << 8) | element[block + track.len + 1];
            if (rel & 0x8000) rel -= 0x10000;
            last = Math.max(last, rel);
          }
        }
      }
      if (tc == null) return;
      const ms = (ticks) => (ticks * stream.scale) / 1e6;
      const startMs = Math.round(ms(tc) + offset * 1000);
      keep(store, startMs, Math.round(ms(tc + last) + 20 + offset * 1000), stream, element.slice());
    }
    return reader;
  }

  // ---- MP4 (TikTok, ...): a header (ftyp, moov) then fragments (moof + mdat).
  // Each fragment's start is in its tfdt box, in the sound track's timescale;
  // its length is the sum of its samples' durations (trun, tfhd or trex).
  function* boxes(b, from, to) {
    for (let p = from; p + 8 <= to;) {
      let size = u32(b, p), head = 8;
      const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      if (size === 1) { size = u32(b, p + 8) * 4294967296 + u32(b, p + 12); head = 16; }
      else if (size === 0) size = to - p;
      if (size < head || p + size > to) return;
      yield { type, at: p, head, size, data: p + head, end: p + size };
      p += size;
    }
  }
  const child = (b, box, type) => { for (const c of boxes(b, box.data, box.end)) if (c.type === type) return c; return null; };

  // The sound track of a moov: its id, timescale and default sample duration.
  function soundTrack(b, moov) {
    const defaults = new Map();
    const mvex = child(b, moov, "mvex");
    if (mvex) for (const t of boxes(b, mvex.data, mvex.end)) if (t.type === "trex") defaults.set(u32(b, t.data + 4), u32(b, t.data + 12));
    for (const trak of boxes(b, moov.data, moov.end)) {
      if (trak.type !== "trak") continue;
      const mdia = child(b, trak, "mdia"), tkhd = child(b, trak, "tkhd");
      const hdlr = mdia && child(b, mdia, "hdlr"), mdhd = mdia && child(b, mdia, "mdhd");
      if (!hdlr || !mdhd || !tkhd) continue;
      if (String.fromCharCode(...b.subarray(hdlr.data + 8, hdlr.data + 12)) !== "soun") continue;
      const id = u32(b, tkhd.data + (b[tkhd.data] === 1 ? 20 : 12));
      const timescale = u32(b, mdhd.data + (b[mdhd.data] === 1 ? 20 : 12));
      return { id, timescale, defaultDuration: defaults.get(id) || 0 };
    }
    return null;
  }

  // Start and length (in the track's ticks) of the sound in a moof.
  function fragmentTime(b, moof, track) {
    for (const traf of boxes(b, moof.data, moof.end)) {
      if (traf.type !== "traf") continue;
      const tfhd = child(b, traf, "tfhd");
      if (!tfhd || u32(b, tfhd.data + 4) !== track.id) continue;
      const flags = u32(b, tfhd.data) & 0xffffff;
      let q = tfhd.data + 8, dflt = track.defaultDuration;
      if (flags & 0x1) q += 8;
      if (flags & 0x2) q += 4;
      if (flags & 0x8) dflt = u32(b, q);
      const tfdt = child(b, traf, "tfdt");
      if (!tfdt) return null;
      const start = b[tfdt.data] === 1 ? u32(b, tfdt.data + 4) * 4294967296 + u32(b, tfdt.data + 8) : u32(b, tfdt.data + 4);
      let length = 0;
      for (const trun of boxes(b, traf.data, traf.end)) {
        if (trun.type !== "trun") continue;
        const tf = u32(b, trun.data) & 0xffffff, count = u32(b, trun.data + 4);
        let r = trun.data + 8;
        if (tf & 0x1) r += 4;
        if (tf & 0x4) r += 4;
        const each = ((tf & 0x100) ? 4 : 0) + ((tf & 0x200) ? 4 : 0) + ((tf & 0x400) ? 4 : 0) + ((tf & 0x800) ? 4 : 0);
        if (tf & 0x100) for (let i = 0; i < count; i++) length += u32(b, r + i * each);
        else length += count * dflt;
      }
      return { start, length };
    }
    return null;
  }

  function mp4Reader(store) {
    let buf = new Uint8Array(0), stream = null, header = [], moof = null, offset = 0;
    const reader = {
      broken: false,
      reset() { buf = new Uint8Array(0); moof = null; },
      push(bytes, timestampOffset) {
        offset = timestampOffset;
        buf = join(buf, bytes);
        let p = 0;
        for (;;) {
          if (buf.length - p < 8) break;
          let size = u32(buf, p);
          const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
          if (!/^[a-z0-9 ]{4}$/i.test(type)) { buf = new Uint8Array(0); moof = null; return; } // lost track: wait for the next piece
          if (size === 1) { if (buf.length - p < 16) break; size = u32(buf, p + 8) * 4294967296 + u32(buf, p + 12); }
          if (size < 8 || p + size > buf.length) break;
          const box = buf.subarray(p, p + size);
          if (type === "ftyp") { header = [box.slice()]; stream = null; }
          else if (type === "moov") {
            header.push(box.slice());
            const init = new Uint8Array(header.reduce((n, h) => n + h.length, 0));
            let o = 0;
            for (const h of header) { init.set(h, o); o += h.length; }
            const all = [...boxes(init, 0, init.length)].find((x) => x.type === "moov");
            const track = all && soundTrack(init, all);
            stream = track ? { init, track } : null;
          } else if (type === "moof") moof = box.slice();
          else if (type === "mdat" && moof && stream) {
            const t = fragmentTime(moof, { data: 8, end: moof.length }, stream.track);
            if (t) {
              const ms = (ticks) => (ticks / stream.track.timescale) * 1000;
              keep(store, Math.round(ms(t.start) + offset * 1000), Math.round(ms(t.start + t.length) + offset * 1000), stream, join(moof, box));
            }
            moof = null;
          }
          p += size;
        }
        buf = buf.slice(p);
      }
    };
    return reader;
  }

  // ======================================================== captions
  // ---- YouTube: the player fetches a track when asked; the answer is kept.
  const fetchedByPlayer = new Map(); // "videoId|lang|kind" -> json3 text
  const waiting = new Set(); // called when such an answer comes in

  // ---- TikTok, Facebook, Instagram: caption lists found in the page's data.
  // id -> { tracks: [{ language, kind: "made" | "auto", original, url }], spoken, duration, at }
  const listed = new Map();
  const LISTED_LIMIT = 300;

  function note(id, record) {
    if (!id || (!record.tracks.length && !record.spoken)) return; // (the language spoken helps too)
    listed.delete(String(id));
    listed.set(String(id), { ...record, at: Date.now() });
    while (listed.size > LISTED_LIMIT) listed.delete(listed.keys().next().value);
  }

  // TikTok writes "eng-US"; fol's languages are two letters.
  const THREE = { eng: "en", ita: "it", sqi: "sq", alb: "sq" };
  const lang = (code) => { const b = base(code); return THREE[b] || b; };

  // Walks a page's data for videos with caption lists.
  function findCaptionLists(o, depth = 0) {
    if (!o || typeof o !== "object" || depth > 60) return;
    if (Array.isArray(o)) { for (const x of o) findCaptionLists(x, depth + 1); return; }
    // TikTok: an item { id, video: { claInfo: { captionInfos }, subtitleInfos, duration } }
    if (typeof o.id === "string" && o.video && typeof o.video === "object" && (o.video.claInfo || o.video.subtitleInfos)) {
      const cla = o.video.claInfo || {};
      const tracks = (cla.captionInfos || []).map((c) => ({
        language: lang(c.languageCode || c.language), kind: c.isAutoGen ? "auto" : "made",
        original: !!c.isOriginalCaption, url: c.url || (c.urlList || [])[0]
      }));
      if (!tracks.length) {
        for (const s of o.video.subtitleInfos || []) {
          tracks.push({ language: lang(s.LanguageCodeName), kind: /asr/i.test(s.Source || "") ? "auto" : "made", original: !/mt/i.test(s.Source || ""), url: s.Url });
        }
      }
      const spoken = cla.originalLanguageInfo && lang(cla.originalLanguageInfo.languageCode || cla.originalLanguageInfo.language);
      note(o.id, { tracks: tracks.filter((t) => t.url), spoken, duration: Number(o.video.duration) || null });
    }
    // Facebook, Instagram: a video { id, video_available_captions_locales: [{ locale, captions_url }] }
    if (Array.isArray(o.video_available_captions_locales) && o.video_available_captions_locales.length) {
      const tracks = o.video_available_captions_locales.map((c) => ({
        language: lang(c.locale), kind: /auto/i.test(String(c.localized_creation_method || "")) ? "auto" : "made",
        original: true, url: c.captions_url
      }));
      const ms = Number(o.playable_duration_in_ms) || Number(o.length_in_second) * 1000 || null;
      note(o.id || o.videoId, { tracks: tracks.filter((t) => t.url), spoken: null, duration: ms ? ms / 1000 : null });
    }
    for (const k in o) {
      const v = o[k];
      if (v && typeof v === "object") findCaptionLists(v, depth + 1);
    }
  }

  // Responses the page loads: look into those that may list captions.
  const MAYBE = /claInfo|subtitleInfos|video_available_captions_locales/;
  function readResponse(url, text) {
    if (isYouTube) return noteYouTubeCaptions(url, text);
    if (typeof text !== "string" || !MAYBE.test(text)) return;
    // Facebook sends several JSON documents, one per line (sometimes after "for (;;);").
    for (const part of text.replace(/^for \(;;\);/, "").split(/\n(?=[{[])/)) {
      try { findCaptionLists(JSON.parse(part)); } catch {}
    }
  }
  const scannedScripts = new WeakSet();
  function scanScripts() {
    for (const s of document.querySelectorAll('script[type="application/json"], script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#SIGI_STATE')) {
      if (scannedScripts.has(s)) continue;
      scannedScripts.add(s);
      const text = s.textContent;
      if (MAYBE.test(text)) try { findCaptionLists(JSON.parse(text)); } catch {}
    }
  }

  function noteYouTubeCaptions(url, text) {
    try {
      const u = new URL(url, location.href);
      if (!/\/api\/timedtext/.test(u.pathname)) return;
      if ((u.searchParams.get("fmt") || "") !== "json3" || u.searchParams.get("tlang")) return;
      const key = [u.searchParams.get("v"), u.searchParams.get("lang"), u.searchParams.get("kind") || ""].join("|");
      fetchedByPlayer.set(key, text);
      for (const f of waiting) f(key);
    } catch {}
  }

  const WATCH = isYouTube ? /\/api\/timedtext/ : /graphql|\/api\/|\/ajax\//;
  const fetch0 = window.fetch;
  window.fetch = function (input) {
    const url = typeof input === "string" ? input : input && input.url;
    const p = fetch0.apply(this, arguments);
    if (url && WATCH.test(url)) {
      p.then((r) => {
        if (!/json|text|javascript/.test(r.headers.get("content-type") || "")) return;
        r.clone().text().then((t) => readResponse(url, t), () => {});
      }).catch(() => {});
    }
    return p;
  };
  const open0 = XMLHttpRequest.prototype.open, send0 = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__folUrl = String(url);
    return open0.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (WATCH.test(this.__folUrl || "")) {
      this.addEventListener("load", () => {
        if (this.responseType === "" || this.responseType === "text") readResponse(this.__folUrl, this.responseText);
      });
    }
    return send0.apply(this, arguments);
  };

  // The captions to use: made ones in the target language; else made ones in
  // the language spoken; else automatic ones in the language spoken; else made
  // ones in another language fol knows. Tracks: { language, kind, original }.
  function pickTrack(tracks, targetLanguage, languages, spoken) {
    const known = tracks.filter((t) => languages.includes(t.language));
    const made = known.filter((t) => t.kind === "made");
    if (!spoken) {
      const originals = known.filter((t) => t.original && t.kind === "auto");
      if (originals.length === 1) spoken = originals[0].language;
    }
    return made.find((t) => t.language === targetLanguage)
      || (spoken && made.find((t) => t.language === spoken))
      || (spoken && known.find((t) => t.kind === "auto" && t.language === spoken))
      || made[0] || null;
  }

  // ---- YouTube
  // The language heard: that of the audio track playing (the original, or a
  // dub the viewer chose). Its id holds it, e.g. "251;<base64 with lang en-US>".
  function youtubeSpoken(player, list) {
    try {
      const id = String((player.getAudioTrack() || {}).id || "");
      const b64 = (id.split(";")[1] || "").replace(/-/g, "+").replace(/_/g, "/");
      const m = b64 && /lang[\s\S]{1,2}([a-z]{2,3})/.exec(atob(b64 + "===".slice((b64.length + 3) % 4)));
      if (m) return lang(m[1]);
    } catch {}
    const audio = (list.audioTracks || [])[list.defaultAudioTrackIndex || 0];
    if (audio && audio.audioTrackId) return lang(audio.audioTrackId);
    const auto = (list.captionTracks || []).filter((t) => t.kind === "asr");
    return auto.length === 1 ? lang(auto[0].languageCode) : null;
  }

  async function youtubeCaptions(player, targetLanguage, languages) {
    const response = player.getPlayerResponse();
    const list = (response && response.captions && response.captions.playerCaptionsTracklistRenderer) || {};
    const all = list.captionTracks || [];
    const tracks = all.map((t) => ({ language: lang(t.languageCode), kind: t.kind === "asr" ? "auto" : "made", original: true, yt: t }));
    const picked = pickTrack(tracks, targetLanguage, languages, youtubeSpoken(player, list));
    if (!picked) return { ok: false, why: "no captions in a language fol knows" };
    const track = picked.yt;
    const videoId = (response.videoDetails && response.videoDetails.videoId) || "";
    const key = [videoId, track.languageCode, track.kind || ""].join("|");
    if (!fetchedByPlayer.has(key)) {
      // Switch these captions on for a moment, hidden, so that the player fetches them.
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
        let own = null;
        try {
          own = (player.getOption("captions", "tracklist", { includeAsr: true }) || [])
            .find((t) => t.languageCode === track.languageCode && (t.kind || "") === (track.kind || ""));
        } catch {}
        player.setOption("captions", "track", own || { languageCode: track.languageCode, kind: track.kind || "" });
        await got;
      } finally {
        try { player.setOption("captions", "track", before && before.languageCode ? before : {}); } catch {}
        setTimeout(() => hide.remove(), 500);
      }
    }
    const text = fetchedByPlayer.get(key);
    if (!text) {
      fetchedByPlayer.delete(key); // empty: maybe it works another time
      return { ok: false, why: text === "" ? "YouTube sent empty captions" : "the captions didn't come" };
    }
    return { ok: true, language: picked.language, kind: picked.kind, format: "json3", text };
  }

  // ---- TikTok, Facebook, Instagram
  // Which listed video this <video> is: the id in the page's address, or one
  // the page puts on the video's own surroundings (TikTok's feed), or else, for
  // a video with no id around it, the only listed video of the same length.
  function listedFor(video, pageVideoId) {
    if (pageVideoId && listed.has(String(pageVideoId))) return listed.get(String(pageVideoId));
    let named = false;
    for (let el = video, i = 0; el && i < 15; el = el.parentElement, i++) {
      if (i && el.querySelectorAll("video").length > 1) break; // that holds other videos too (a feed)
      for (const attr of el.attributes || []) {
        if (/^(src|poster|style|class)$/.test(attr.name)) continue;
        const m = /\d{15,20}/.exec(attr.value);
        if (!m) continue;
        if (listed.has(m[0])) return listed.get(m[0]);
        named = true;
      }
    }
    // Named, but not listed (yet): another listed video of about the same length isn't it.
    if (named) return null;
    const same = [...listed.values()].filter((r) => r.duration && Math.abs(r.duration - video.duration) <= 1);
    return same.length === 1 ? same[0] : null;
  }

  async function listedCaptions(video, pageVideoId, targetLanguage, languages) {
    scanScripts();
    const record = listedFor(video, pageVideoId);
    if (!record) return { ok: false, why: "no captions listed for this video" };
    const picked = pickTrack(record.tracks, targetLanguage, languages, record.spoken);
    if (!picked) return { ok: false, why: "no captions in a language fol knows" };
    const r = await fetch0(picked.url, { credentials: "omit" });
    const text = r.ok ? await r.text() : "";
    if (!/-->/.test(text)) return { ok: false, why: "the captions didn't come (" + r.status + ")" };
    return { ok: true, language: picked.language, kind: picked.kind, format: /^\uFEFF?WEBVTT/.test(text) ? "vtt" : "srt", text };
  }

  // The language spoken, when the site says so: sent with every answer, also
  // without captions, so the speech engine can get ready for it.
  function spokenOf(video, player, pageVideoId) {
    try {
      if (player) {
        const response = player.getPlayerResponse();
        return youtubeSpoken(player, (response && response.captions && response.captions.playerCaptionsTracklistRenderer) || {});
      }
      return (listedFor(video, pageVideoId) || {}).spoken || null;
    } catch {
      return null;
    }
  }

  async function getCaptions({ folId, pageVideoId, targetLanguage, languages }) {
    const video = document.querySelector(`video[data-fol-id="${CSS.escape(String(folId))}"]`);
    if (!video) return { ok: false, why: "no such video" };
    const player = video.closest(".html5-video-player");
    const youtube = player && typeof player.getPlayerResponse === "function" ? player : null;
    const r = youtube ? await youtubeCaptions(youtube, targetLanguage, languages) : await listedCaptions(video, pageVideoId, targetLanguage, languages);
    return { ...r, spoken: spokenOf(video, youtube, pageVideoId) };
  }

  // ======================================================== answering
  window.addEventListener("message", async (event) => {
    const msg = event.data;
    if (event.source !== window || !msg || msg.folPage !== "request") return;
    const reply = (data) => window.postMessage({ folPage: "reply", id: msg.id, ...data }, location.origin);
    try {
      if (msg.kind === "captions") return reply(await getCaptions(msg));
      const video = document.querySelector(`video[data-fol-id="${CSS.escape(String(msg.folId))}"]`);
      const store = video && stores.get(video.src);
      if (msg.kind === "audio-index") {
        // The pieces: [startMs, endMs], sorted.
        return reply({ ok: !!store, pieces: store ? [...store.pieces.entries()].map(([s, p]) => [s, p.endMs]).sort((a, b) => a[0] - b[0]) : [] });
      }
      if (msg.kind === "audio-get") {
        // Some pieces, each with the header it needs.
        const pieces = [];
        for (const start of msg.starts) {
          const c = store && store.pieces.get(start);
          if (c) pieces.push({ start, end: c.endMs, init: c.stream.init, bytes: c.bytes });
        }
        return reply({ ok: true, pieces });
      }
    } catch (e) {
      reply({ ok: false, why: String((e && e.message) || e) });
    }
  });
})();
