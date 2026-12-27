// fol on YouTube: what the page's own player already has, for src/content.js.
// audio/youtube-page.js runs inside the page and keeps a copy of the audio the
// player has downloaded and of the captions it has fetched; this asks it for
// them over window.postMessage and turns them into what the speech engine
// takes. Everything stays on this computer.
//
//   FolYouTube.captions(video, targetLanguage, languages)
//     -> { language, kind: "made" | "auto", segments: [{ start, end, text }] } | null
//   FolYouTube.audio(video, from, to, atLeast)
//     -> { audio: Float32Array (16 kHz mono, starting at `from`), to } | null,
//        `to` being as far as the player had downloaded without a gap; null
//        when that's less than `atLeast` seconds (and short of `to`)
const FolYouTube = (() => {
  const RATE = 16000;
  const MAX_GAP = 12; // seconds between the starts of two pieces that follow each other (they're ~10 s)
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
  const tidy = (s) => String(s || "").replace(/[♪♫]/g, " ").replace(/\s+/g, " ").replace(/^(>>|-)\s*/, "").trim();
  const ENDS = /[.!?…»"”)]$/;

  // YouTube's json3 caption format: events with a start, a length and pieces of text.
  function captionSegments(json, auto, duration) {
    const events = (JSON.parse(json).events || []).filter((e) => e.segs && e.segs.length && e.tStartMs != null);
    let segments = [];
    if (auto) {
      // Automatic captions come word by word, a line at a time: make sentences
      // (or short stretches of speech) out of the words.
      const words = [];
      for (const e of events) {
        for (const s of e.segs) {
          const text = tidy(s.utf8);
          if (text) words.push({ t: (e.tStartMs + (s.tOffsetMs || 0)) / 1000, end: (e.tStartMs + (e.dDurationMs || 0)) / 1000, text });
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
      for (const e of events) {
        const text = tidy(e.segs.map((s) => s.utf8 || "").join(" "));
        if (!text) continue;
        const start = e.tStartMs / 1000, end = (e.tStartMs + (e.dDurationMs || 2000)) / 1000;
        const prev = segments[segments.length - 1];
        // A sentence spread over several caption lines is translated as one.
        if (prev && !ENDS.test(prev.text) && start - prev.end < 0.5 && end - prev.start < 8 && prev.text.length + text.length < 160) {
          prev.text += " " + text;
          prev.end = Math.max(prev.end, end);
        } else {
          segments.push({ start, end, text });
        }
      }
    }
    segments = segments.filter((s) => !NOISE.test(s.text) && s.start < duration);
    return segments.map((s) => ({ start: +s.start.toFixed(2), end: +Math.min(s.end, duration).toFixed(2), text: s.text }));
  }

  async function captions(video, targetLanguage, languages) {
    const r = await ask("captions", { src: video.src, targetLanguage, languages }, 12000);
    if (!r.ok) return null;
    const segments = captionSegments(r.json, r.kind === "auto", video.duration);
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

  async function audio(video, from, to, atLeast = 0) {
    const index = await ask("audio-index", { src: video.src }, 3000);
    if (!index.ok || !index.starts.length) return null;
    const starts = index.starts.map((ms) => ms / 1000);
    // The piece with `from` in it, and those right after it, up to `to`.
    let first = -1;
    for (let i = 0; i < starts.length && starts[i] <= from + 0.05; i++) first = i;
    if (first < 0) return null;
    let last = first;
    while (last + 1 < starts.length && starts[last + 1] < to && starts[last + 1] - starts[last] <= MAX_GAP) last++;
    // Not enough yet (a piece is about 10 s): don't decode anything.
    if (starts[last] + 10 < Math.min(to - 1, from + atLeast)) return null;
    const got = await ask("audio-get", { src: video.src, starts: index.starts.slice(first, last + 1) }, 10000);
    if (!got.ok || !got.pieces.length) return null;

    // Pieces that came in the same format are decoded together (a WebM header,
    // then the pieces), and placed one after the other.
    const groups = [];
    for (const p of got.pieces) {
      const g = groups[groups.length - 1];
      if (g && g.init.length === p.init.length && g.init.every((b, i) => b === p.init[i])) g.pieces.push(p);
      else groups.push({ init: p.init, start: p.start / 1000, pieces: [p] });
    }
    const out = new Float32Array(Math.ceil((to - from) * RATE));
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
    return { audio: out.subarray(0, filled), to: from + filled / RATE };
  }

  return { captions, audio, captionSegments };
})();
