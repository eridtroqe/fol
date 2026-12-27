// fol: what the site's own player already has, for src/content.js.
// audio/page-helper.js runs inside the page and keeps a copy of the audio the
// player has downloaded and of the video's captions; this asks it for them over
// window.postMessage and turns them into what the speech engine takes.
// Everything stays on this computer.
//
//   FolPageMedia.captions(video, { pageVideoId, targetLanguage, languages })
//     -> { language, kind: "made" | "auto", segments: [{ start, end, text }] } | null
//   FolPageMedia.audio(video, from, to, atLeast, latest)
//     -> { audio: Float32Array (16 kHz mono), from, to } | null: the audio from
//        `from` (or, if the player has nothing there, from where its pieces
//        start, as long as that's no later than `latest`) to as far as the
//        player had downloaded without a gap; null when that's less than
//        `atLeast` seconds (and short of `to`)
// The video is named to the page by its data-fol-id (set by src/content.js).
const FolPageMedia = (() => {
  const RATE = 16000;
  let nextId = 1;
  const pending = new Map();

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (event.source !== window || !msg || msg.folPage !== "reply") return;
    const done = pending.get(msg.id);
    if (done) {
      pending.delete(msg.id);
      done(msg);
    }
  });

  function ask(kind, data, timeoutMs) {
    return new Promise((resolve) => {
      const id = "fol-" + nextId++;
      pending.set(id, resolve);
      window.postMessage({ folPage: "request", id, kind, ...data }, location.origin);
      setTimeout(() => {
        if (pending.delete(id)) resolve({ ok: false, why: "no answer from the page" });
      }, timeoutMs);
    });
  }

  // ---- captions
  const NOISE = /^[\s.,!?♪*()\[\]-]*$|^[\[(][^\])]*[\])]$/; // "♪", "[Music]", "(applause)"
  const tidy = (s) => String(s || "").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/[♪♫]/g, " ").replace(/\s+/g, " ").replace(/^(>>|-)\s*/, "").trim();
  const ENDS = /[.!?…»"”)]$/;

  // Caption lines: YouTube's json3 (events with a start, a length and pieces of
  // text), WebVTT (TikTok) or SRT (Facebook).
  function captionLines(text, format) {
    if (format === "json3") {
      return (JSON.parse(text).events || [])
        .filter((e) => e.segs && e.segs.length && e.tStartMs != null)
        .map((e) => ({ start: e.tStartMs / 1000, end: (e.tStartMs + (e.dDurationMs || 2000)) / 1000, segs: e.segs }));
    }
    const time = (s) => {
      const m = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(s);
      return m ? (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, "0") / 1000 : null;
    };
    const lines = [];
    for (const block of text.replace(/\r/g, "").split(/\n{2,}/)) {
      const rows = block.split("\n");
      const at = rows.findIndex((r) => r.includes("-->"));
      if (at < 0) continue;
      const [a, b] = rows[at].split("-->");
      const start = time(a), end = time(b);
      if (start == null || end == null) continue;
      lines.push({ start, end, text: rows.slice(at + 1).join(" ") });
    }
    return lines.sort((x, y) => x.start - y.start);
  }

  function captionSegments(text, format, auto, duration) {
    const lines = captionLines(text, format);
    let segments = [];
    if (auto && format === "json3") {
      // YouTube's automatic captions come word by word, a line at a time: make
      // sentences (or short stretches of speech) out of the words.
      const words = [];
      for (const e of lines) {
        for (const s of e.segs) {
          const w = tidy(s.utf8);
          if (w) words.push({ t: e.start + (s.tOffsetMs || 0) / 1000, end: e.end, text: w });
        }
      }
      words.sort((a, b) => a.t - b.t);
      let cur = null;
      words.forEach((w, i) => {
        const next = words[i + 1];
        if (!cur) cur = { start: w.t, end: w.t, text: "" };
        cur.text += (cur.text ? " " : "") + w.text;
        // Where this word ends: when the next begins, unless there's a pause.
        cur.end = next && next.t - w.t < 1.5 ? next.t : Math.min(w.end, w.t + 1);
        const pause = !next || next.t - w.t >= 1.5;
        const long = cur.end - cur.start >= 7 || cur.text.split(" ").length >= 20;
        if (pause || ENDS.test(w.text) || long) {
          segments.push(cur);
          cur = null;
        }
      });
    } else {
      for (const line of lines) {
        const t = tidy(line.segs ? line.segs.map((s) => s.utf8 || "").join(" ") : line.text);
        if (!t) continue;
        const prev = segments[segments.length - 1];
        // A sentence spread over several caption lines is translated as one.
        if (prev && !ENDS.test(prev.text) && line.start - prev.end < 0.5 && line.end - prev.start < 8 && prev.text.length + t.length < 160) {
          prev.text += " " + t;
          prev.end = Math.max(prev.end, line.end);
        } else {
          segments.push({ start: line.start, end: line.end, text: t });
        }
      }
    }
    segments = segments.filter((s) => !NOISE.test(s.text) && s.start < duration);
    return segments.map((s) => ({ start: +s.start.toFixed(2), end: +Math.min(s.end, duration).toFixed(2), text: s.text }));
  }

  async function captions(video, { pageVideoId, targetLanguage, languages }) {
    const r = await ask("captions", { folId: video.dataset.folId, pageVideoId, targetLanguage, languages }, 12000);
    // The language spoken, when the site says so (read by src/content.js for the speech engine).
    if (r.spoken) video.dataset.folSpoken = r.spoken;
    else delete video.dataset.folSpoken;
    if (!r.ok) return null;
    const segments = captionSegments(r.text, r.format, r.kind === "auto", video.duration);
    return segments.length ? { language: r.language, kind: r.kind, segments } : null;
  }

  // ---- audio
  function mono(buffer) {
    const out = new Float32Array(buffer.length);
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const ch = buffer.getChannelData(c);
      for (let i = 0; i < out.length; i++) out[i] += ch[i] / buffer.numberOfChannels;
    }
    return out;
  }

  async function audio(video, from, to, atLeast = 0, latest = from) {
    const folId = video.dataset.folId;
    const index = await ask("audio-index", { folId }, 3000);
    if (!index.ok || !index.pieces.length) return null;
    const pieces = index.pieces.map(([s, e]) => [s / 1000, e / 1000]);
    // The piece with `from` in it, and those right after it (no gap), up to `to`.
    let first = pieces.findIndex(([s, e]) => s <= from + 0.05 && e > from);
    if (first < 0) {
      // e.g. after a seek, the player starts at the piece the viewer is in
      first = pieces.findIndex(([s]) => s > from && s <= latest + 0.05);
      if (first < 0) return null;
      from = pieces[first][0];
    }
    let last = first;
    while (last + 1 < pieces.length && pieces[last + 1][0] < to && pieces[last + 1][0] - pieces[last][1] <= 0.5) last++;
    const reach = pieces[last][1];
    if (reach < Math.min(to - 1, from + atLeast)) return null; // not enough yet: don't decode anything
    const got = await ask("audio-get", { folId, starts: index.pieces.slice(first, last + 1).map(([s]) => s) }, 10000);
    if (!got.ok || !got.pieces.length) return null;

    // Pieces that came in the same format are decoded together (the header,
    // then the pieces), and put one after the other.
    const groups = [];
    for (const p of got.pieces) {
      const g = groups[groups.length - 1];
      if (g && g.init.length === p.init.length && g.init.every((b, i) => b === p.init[i])) g.pieces.push(p);
      else groups.push({ init: p.init, start: p.start / 1000, pieces: [p] });
    }
    const out = new Float32Array(Math.ceil((Math.min(to, reach) - from) * RATE) + RATE);
    let filled = 0; // samples from `from` on, without a gap
    for (const g of groups) {
      const at = Math.round((g.start - from) * RATE);
      if (at > filled + RATE / 2) break; // a gap
      const bytes = new Uint8Array(g.init.length + g.pieces.reduce((n, p) => n + p.bytes.length, 0));
      bytes.set(g.init);
      let o = g.init.length;
      for (const p of g.pieces) { bytes.set(p.bytes, o); o += p.bytes.length; }
      let decoded;
      try {
        decoded = mono(await new OfflineAudioContext(1, 1, RATE).decodeAudioData(bytes.buffer));
      } catch {
        break;
      }
      const skip = Math.max(0, -at);
      const n = Math.min(decoded.length - skip, out.length - Math.max(0, at));
      if (n <= 0) continue;
      out.set(decoded.subarray(skip, skip + n), Math.max(0, at));
      filled = Math.max(filled, Math.max(0, at) + n);
    }
    if (filled < RATE) return null;
    return { audio: out.subarray(0, filled), from, to: from + filled / RATE };
  }

  return { captions, audio, captionSegments };
})();
