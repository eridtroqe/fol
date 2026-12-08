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

  self.FolAudioSession = FolAudioSession;
})();
