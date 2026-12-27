// fol audio capture (content script). Listens to a <video>'s own audio with
// captureStream(), cuts it into short chunks at pauses in speech, and sends each
// chunk to the on-device speech engine. Playback is not changed.
(function () {
  "use strict";
  if (self.FolAudioSession) return;

  const RATE = 16000; // what Whisper expects
  const MIN_SECONDS = 2.5; // cut at the first pause after this much audio
  const MAX_SECONDS = 6.5; // cut here even without a pause
  const PAUSE_RMS = 0.012; // audio quieter than this counts as a pause...
  const PAUSE_SECONDS = 0.3; // ...once it lasts this long (shorter dips happen inside words)
  const SILENT_RMS = 0.004; // chunks quieter than this are skipped
  const MAX_MERGED_SECONDS = 20; // waiting audio is joined up to this length
  const MAX_WAITING = 2; // beyond this (40 s behind), drop the oldest so subtitles stay live

  const rms = (a) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * a[i];
    return Math.sqrt(s / Math.max(1, a.length));
  };

  // Average-downsample to 16 kHz (enough low-pass for speech).
  function downsample(input, fromRate) {
    if (fromRate === RATE) return Float32Array.from(input);
    const ratio = fromRate / RATE;
    const out = new Float32Array(Math.floor(input.length / ratio));
    for (let i = 0; i < out.length; i++) {
      const a = Math.floor(i * ratio), b = Math.min(input.length, Math.floor((i + 1) * ratio));
      let s = 0;
      for (let j = a; j < b; j++) s += input[j];
      out[i] = s / Math.max(1, b - a);
    }
    return out;
  }

  function toBase64Pcm16(f32) {
    const pcm = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) pcm[i] = Math.max(-1, Math.min(1, f32[i])) * 32767;
    const bytes = new Uint8Array(pcm.buffer);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  class FolAudioSession {
    // onText(text, seconds): a translated line to show for about `seconds`.
    // onStatus(text): a status line (loading, errors). Empty string clears it.
    constructor(video, { onText, onStatus }) {
      this.video = video;
      this.onText = onText;
      this.onStatus = onStatus;
      this.frames = [];
      this.frameCount = 0;
      this.quietCount = 0;
      this.waiting = [];
      this.busy = false;
      this.stopped = false;
      this.sourceLanguage = null;
      this.gotResult = false;
      this.onEmptied = () => this.reset();
      this.onPause = () => this.flush(1);
    }

    async start() {
      const v = this.video;
      if (typeof v.captureStream !== "function") return this.onStatus("fol: this browser can't read the video's audio.");
      try {
        this.stream = this.stream || v.captureStream();
      } catch (e) {
        return this.onStatus("fol: can't read this video's audio (" + e.message + ").");
      }
      this.ctx = new AudioContext();
      this.sink = this.ctx.createGain();
      this.sink.gain.value = 0; // keep the graph running without playing anything twice
      this.sink.connect(this.ctx.destination);
      this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
      this.proc.onaudioprocess = (e) => this.onAudio(e.inputBuffer.getChannelData(0));
      this.proc.connect(this.sink);
      this.attachTrack();
      this.onAddTrack = () => this.attachTrack();
      this.stream.addEventListener("addtrack", this.onAddTrack);
      v.addEventListener("emptied", this.onEmptied);
      v.addEventListener("pause", this.onPause);

      this.onStatus(v.paused ? "fol: play the video to start translating…" : "fol: listening…");
      const ready = await chrome.runtime.sendMessage({ type: "FOL_AUDIO_START" }).catch((e) => ({ ok: false, error: e.message }));
      if (this.stopped) return;
      if (!ready || !ready.ok) return this.onStatus("fol: speech engine failed to start: " + ((ready && ready.error) || "unknown error"));
      if (!this.gotResult) this.onStatus(v.paused ? "fol: play the video to start translating…" : "fol: listening…");
    }

    attachTrack() {
      const track = this.stream.getAudioTracks()[0];
      if (!track || track === this.track) return;
      if (this.source) this.source.disconnect();
      this.track = track;
      this.source = this.ctx.createMediaStreamSource(new MediaStream([track]));
      this.source.connect(this.proc);
    }

    onAudio(frame) {
      if (this.stopped || this.video.paused) return;
      const pcm = downsample(frame, this.ctx.sampleRate);
      this.frames.push(pcm);
      this.frameCount += pcm.length;
      this.quietCount = rms(pcm) < PAUSE_RMS ? this.quietCount + pcm.length : 0;
      const seconds = this.frameCount / RATE;
      const paused = this.quietCount / RATE >= PAUSE_SECONDS;
      if (seconds >= MAX_SECONDS || (seconds >= MIN_SECONDS && paused)) this.flush(0);
    }

    flush(minSeconds) {
      if (this.frameCount / RATE < minSeconds || !this.frameCount) return;
      const chunk = new Float32Array(this.frameCount);
      let o = 0;
      for (const f of this.frames) { chunk.set(f, o); o += f.length; }
      this.frames = [];
      this.frameCount = 0;
      this.quietCount = 0;
      if (rms(chunk) < SILENT_RMS) return;
      // While the engine is busy (e.g. loading a model), join waiting audio into
      // longer chunks instead of dropping it, up to Whisper's 30 s window.
      const last = this.waiting[this.waiting.length - 1];
      if (last && (last.length + chunk.length) / RATE <= MAX_MERGED_SECONDS) {
        const merged = new Float32Array(last.length + chunk.length);
        merged.set(last);
        merged.set(chunk, last.length);
        this.waiting[this.waiting.length - 1] = merged;
      } else {
        this.waiting.push(chunk);
      }
      while (this.waiting.length > MAX_WAITING) this.waiting.shift(); // far behind: skip ahead
      this.pump();
    }

    async pump() {
      if (this.busy || this.stopped || !this.waiting.length) return;
      this.busy = true;
      const chunk = this.waiting.shift();
      const r = await chrome.runtime
        .sendMessage({ type: "FOL_AUDIO_CHUNK", audio: toBase64Pcm16(chunk), sourceLanguage: this.sourceLanguage })
        .catch((e) => ({ ok: false, error: e.message }));
      this.busy = false;
      if (this.stopped) return;
      if (!r || !r.ok) {
        this.onStatus("fol: translation failed: " + ((r && r.error) || "no answer"));
      } else {
        this.learnLanguage(r.sourceLanguage);
        if (r.text && !isNoise(r.text)) {
          this.gotResult = true;
          this.onText(r.text, chunk.length / RATE + 2, `${r.engine} ${r.device} threads=${r.threads} isolated=${r.isolated} ${r.ms}ms for ${(chunk.length / RATE).toFixed(1)}s`);
        }
      }
      this.pump();
    }

    // Keep the language detected on the first chunk for the rest of the video:
    // it saves a step per chunk, and short or noisy chunks are easy to misjudge.
    // A new video (the "emptied" event) starts over.
    learnLanguage(lang) {
      if (lang && !this.sourceLanguage) this.sourceLanguage = lang;
    }

    reset() {
      this.frames = [];
      this.frameCount = 0;
      this.quietCount = 0;
      this.waiting = [];
      this.sourceLanguage = null;
    }

    stop() {
      this.stopped = true;
      this.reset();
      const v = this.video;
      v.removeEventListener("emptied", this.onEmptied);
      v.removeEventListener("pause", this.onPause);
      if (this.stream && this.onAddTrack) this.stream.removeEventListener("addtrack", this.onAddTrack);
      try { this.source && this.source.disconnect(); } catch {}
      try { this.proc && this.proc.disconnect(); } catch {}
      if (this.ctx) this.ctx.close().catch(() => {});
    }
  }

  // Whisper sometimes "hears" these stock phrases in music or noise.
  const NOISE = /^[\s.,!?♪*()\[\]-]*$|^\(?(music|applause|laughter|silence)\)?\.?$|^(thank you|thanks for watching)[.!]*$/i;
  function isNoise(text) {
    return NOISE.test(text.trim());
  }

  // ---- Fast listening
  // For videos whose audio file can't be downloaded (YouTube, and other sites
  // when the file isn't found): play the video muted at 4× with pitch
  // correction off and record what it plays. That recording is the same sound
  // squeezed in time, so it can be laid back onto the video's own timeline
  // exactly. Whisper understands it as well as normal-speed audio (tested: 8×
  // starts losing words). A minute of video takes about 16 seconds, so longer
  // videos are listened to one block at a time (src/content.js).
  //
  // Timing: every recorded buffer is noted with the wall-clock time and the
  // video's position. currentTime follows what reaches the speakers, so a buffer
  // recorded at wall time w holds what the video plays at w + output latency;
  // the recording is mapped to the video's timeline through those notes, which
  // also covers speed changes and pauses for buffering.
  const LISTEN_RATE = 4;
  const WARMUP_SECONDS = 1; // the first second at normal speed while the audio path starts
                            // (before the block, when it doesn't begin at 0)

  const until = (test, ms, what) => new Promise((resolve, reject) => {
    const t0 = performance.now();
    const check = () => {
      if (test()) return resolve();
      if (performance.now() - t0 > ms) return reject(new Error(what));
      setTimeout(check, 20);
    };
    check();
  });

  // Returns the sound of the video between opts.from and opts.to (seconds; the
  // whole video by default) as 16 kHz mono samples on the video's timeline.
  // opts.onProgress(fraction), opts.cancelled() -> true to stop.
  async function fastListen(video, opts = {}) {
    const v = video;
    const onProgress = opts.onProgress || (() => {});
    const cancelled = opts.cancelled || (() => false);
    const duration = v.duration;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("this video has no fixed length");
    if (typeof v.captureStream !== "function") throw new Error("this browser can't read the video's audio");
    const from = opts.from || 0, to = Math.min(opts.to ?? duration, duration);
    const startAt = Math.max(0, from - WARMUP_SECONDS);

    const saved = { muted: v.muted, rate: v.playbackRate, pitch: v.preservesPitch, loop: v.loop };
    const ctx = new AudioContext();
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const sink = ctx.createGain();
    sink.gain.value = 0;
    proc.connect(sink);
    sink.connect(ctx.destination);
    const chunks = [], marks = []; // marks: [samples recorded so far, wall seconds, video seconds]
    let total = 0;
    proc.onaudioprocess = (e) => {
      const d = e.inputBuffer.getChannelData(0);
      chunks.push(Float32Array.from(d));
      total += d.length;
      marks.push([total, performance.now() / 1000, v.currentTime]);
    };

    let stream = null, source = null;
    const stopAt = Math.min(to, duration - 0.3); // stop just before the end: players start the next video on "ended"
    try {
      v.pause();
      if (Math.abs(v.currentTime - startAt) > 0.05) {
        v.currentTime = startAt;
        await until(() => !v.seeking, 10000, "the video didn't go to the part to listen to");
      }
      // Forget what was noted before the video got there.
      chunks.length = marks.length = total = 0;
      v.loop = false;
      v.muted = true;
      v.preservesPitch = false;
      v.playbackRate = 1;
      stream = v.captureStream();
      await v.play();
      await until(() => stream.getAudioTracks().length > 0, 8000, "this video has no readable audio");
      source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      source.connect(proc);

      let lastTime = -1, lastMove = performance.now();
      await new Promise((resolve, reject) => {
        const tick = () => {
          if (cancelled()) return reject(new Error("cancelled"));
          const t = v.currentTime, now = performance.now();
          if (t >= startAt + WARMUP_SECONDS && v.playbackRate !== LISTEN_RATE) v.playbackRate = LISTEN_RATE; // also if the player resets it
          if (!v.muted) v.muted = true;
          if (v.paused && !v.ended && t < stopAt) v.play().catch(() => {});
          if (t > lastTime + 0.01) { lastTime = t; lastMove = now; }
          else if (now - lastMove > 20000) return reject(new Error("the video stopped loading"));
          onProgress(Math.max(0, Math.min(1, (t - from) / (to - from))));
          if (t >= stopAt || v.ended) return resolve();
          setTimeout(tick, 50);
        };
        tick();
      });
    } finally {
      v.pause();
      try { if (source) source.disconnect(); proc.disconnect(); } catch {}
      ctx.close().catch(() => {});
      if (stream) for (const track of stream.getTracks()) track.stop();
      v.playbackRate = saved.rate;
      v.preservesPitch = saved.pitch;
      v.loop = saved.loop;
      v.muted = saved.muted;
    }
    if (!total) throw new Error("no audio was recorded");

    // Lay the recording onto the video's timeline.
    const latency = ctx.outputLatency || 0.2;
    let j = 0;
    const timed = marks.map(([n, wall]) => {
      const w = wall + latency;
      while (j < marks.length - 2 && marks[j + 1][1] < w) j++;
      const [, w0, t0] = marks[j], [, w1, t1] = marks[j + 1] || marks[j];
      return [n, w1 > w0 ? t0 + (t1 - t0) * (w - w0) / (w1 - w0) : t0];
    }).filter((m, i, a) => i === 0 || m[1] > a[i - 1][1]);
    const recorded = new Float32Array(total);
    let o = 0;
    for (const c of chunks) { recorded.set(c, o); o += c.length; }
    const end = Math.min(to, timed[timed.length - 1][1]);
    const out = new Float32Array(Math.max(0, Math.ceil((end - from) * RATE)));
    let k = 0;
    for (let i = 0; i < out.length; i++) {
      const t = from + i / RATE;
      while (k < timed.length - 2 && timed[k + 1][1] < t) k++;
      const [n0, t0] = timed[k], [n1, t1] = timed[k + 1] || timed[k];
      const x = t1 > t0 ? n0 + (n1 - n0) * (t - t0) / (t1 - t0) : n0;
      const a = Math.floor(x), f = x - a;
      out[i] = a >= 0 && a + 1 < recorded.length ? recorded[a] * (1 - f) + recorded[a + 1] * f : 0;
    }
    return out;
  }

  self.FolAudioSession = FolAudioSession;
  self.FolFastListen = { listen: fastListen, toBase64Pcm16, RATE };
})();
