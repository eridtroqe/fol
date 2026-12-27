// fol: can a hidden second YouTube player listen ahead while you watch?
//
// fol can't download YouTube's audio, so today it plays the video itself at 4×
// (muted, behind a curtain) to hear it, and you can't watch meanwhile. A hidden
// second player in the same page could listen ahead instead, so the video you
// watch never stops. This check tries that in your own Chrome, which an
// automated test browser can't (YouTube refuses to play there).
//
// How to run it:
//   1. Open a YouTube video (a normal video or a Short), click on the page once
//      and press play. Keep it playing during the check.
//   2. Open DevTools (Cmd+Option+J on a Mac), go to Console.
//      The first time, Chrome asks you to type "allow pasting": do that.
//   3. Paste all of this file and press Enter.
// A box at the top right shows the progress; it takes up to a minute. When it
// says "Done", copy the result lines from the box (or the console) into the chat.
//
// What it does: it adds a hidden player for the same video (first YouTube's
// embedded player, then a hidden copy of the watch page), plays it muted at 4×
// a little ahead of where you are, and measures how loud its sound is and how
// fast it plays. Nothing is recorded or sent anywhere: only those numbers are
// computed, on your computer. The hidden player may count as a view of the
// video and show up in your watch history. Reload the page to undo everything.
(async () => {
  const LOAD_MS = 25000, AD_MS = 60000, MEASURE_MS = 6000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const id = ((location.search.match(/[?&]v=([\w-]{11})/) || location.pathname.match(/\/(?:shorts|live)\/([\w-]{11})/)) || [])[1];

  const box = document.createElement("pre");
  box.style.cssText = "position:fixed;top:70px;right:16px;z-index:2147483647;max-width:460px;margin:0;padding:12px 14px;border-radius:8px;" +
    "background:#111;color:#fff;font:13px/1.45 ui-monospace,Menlo,monospace;white-space:pre-wrap;box-shadow:0 4px 20px #0008";
  document.body.append(box);
  const say = (line) => { box.textContent += line + "\n"; console.log("[fol check] " + line); };

  say("fol: second-player check");
  if (location.hostname !== "www.youtube.com" || !id) return say("Open a YouTube video page first (youtube.com/watch?v=… or /shorts/…), then run this again.");
  const main = document.querySelector("#shorts-player video, #movie_player video") || document.querySelector("video");
  if (!main) return say("No video found on this page. Wait until it plays, then run this again.");
  if (document.querySelector("#movie_player.ad-showing, #shorts-player.ad-showing")) return say("An ad is playing in your video. Run this again once the video itself plays.");
  if (main.paused) say("Note: your video is paused. Press play to also check that it keeps playing during the check.");
  // About 30 s ahead of you, leaving enough to play 8 s at 4×; short videos from the start.
  const length = main.duration || 0;
  const ahead = length > 60 ? Math.floor(Math.min((main.currentTime || 0) + 30, length - 35)) : 0;

  async function tryPlayer(name, src, seekTo) {
    say(`\n${name}: loading…`);
    const f = document.createElement("iframe");
    // No allow="autoplay": then it can't start with sound, only muted.
    f.style.cssText = "position:fixed;left:0;bottom:0;width:400px;height:300px;opacity:0;pointer-events:none;border:0;z-index:-1";
    f.src = src;
    document.body.append(f);
    let ctx = null;
    try {
      // 1. The player loads, or YouTube refuses.
      let d = null, v = null;
      for (const t0 = performance.now(); performance.now() - t0 < LOAD_MS && !v; await sleep(250)) {
        try { d = f.contentDocument; } catch { return { ok: false, why: "the browser blocks reading it (another origin)" }; }
        const found = d && d.querySelector("video");
        if (found) { found.muted = true; if (found.readyState >= 2) v = found; }
        const error = d && d.body && (d.querySelector(".ytp-error") || (/Error code/.test(d.body.innerText) ? d.body : null));
        if (error && error.innerText.trim()) return { ok: false, why: "YouTube refuses: " + error.innerText.trim().replace(/\s+/g, " ").slice(0, 140) };
      }
      if (!v) return { ok: false, why: "no video loaded in 25 s" + (d && d.body ? " (page says: " + d.body.innerText.trim().replace(/\s+/g, " ").slice(0, 120) + ")" : "") };
      say(`${name}: loaded`);

      // 2. Ads first, if any (fol would wait for them too).
      let ad = false;
      for (const t0 = performance.now(); d.querySelector(".ad-showing") && performance.now() - t0 < AD_MS; await sleep(500)) {
        if (!ad) say(`${name}: an ad is playing, waiting for it…`);
        ad = true;
        v.muted = true;
        if (v.paused) v.play().catch(() => {});
      }
      if (d.querySelector(".ad-showing")) return { ok: false, ad, why: "an ad was still playing after 60 s" };

      // 3. Play it muted at 4×, a bit ahead of you, and listen.
      v.muted = true;
      v.preservesPitch = false;
      if (seekTo != null && Math.abs(v.currentTime - seekTo) > 2) v.currentTime = seekTo;
      try { await v.play(); } catch (e) { return { ok: false, ad, why: "it wouldn't play: " + e.message }; }
      v.playbackRate = 4;
      const stream = v.captureStream();
      for (let i = 0; i < 40 && !stream.getAudioTracks().length; i++) await sleep(100);
      if (!stream.getAudioTracks().length) return { ok: false, ad, why: "its sound can't be read (no audio track)" };
      ctx = new AudioContext();
      await ctx.resume().catch(() => {});
      if (ctx.state !== "running") return { ok: false, ad, why: "Chrome didn't allow listening: click on the page once, then run the check again" };
      const proc = ctx.createScriptProcessor(4096, 1, 1), sink = ctx.createGain();
      sink.gain.value = 0;
      let sum = 0, n = 0;
      proc.onaudioprocess = (e) => { const x = e.inputBuffer.getChannelData(0); for (let i = 0; i < x.length; i++) sum += x[i] * x[i]; n += x.length; };
      ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(proc);
      proc.connect(sink);
      sink.connect(ctx.destination);
      say(`${name}: playing at 4×, listening for ${MEASURE_MS / 1000} s…`);
      for (let i = 0; i < 8; i++) { // 2 s to get going
        await sleep(250);
        if (v.playbackRate !== 4) v.playbackRate = 4;
        if (v.paused) v.play().catch(() => {});
      }
      sum = n = 0;

      const start = v.currentTime, wall = performance.now();
      const mainStart = main.currentTime, mainWasPlaying = !main.paused;
      let resets = 0, stops = 0, loading = 0, adLater = false;
      for (const t0 = performance.now(); performance.now() - t0 < MEASURE_MS; await sleep(250)) {
        if (v.ended || v.currentTime >= v.duration - 0.5) break; // a short video: reached its end
        if (v.playbackRate !== 4) { resets++; v.playbackRate = 4; }
        if (!v.muted) v.muted = true;
        if (v.paused) { stops++; v.play().catch(() => {}); }
        if (v.readyState < 3) loading++;
        if (d.querySelector(".ad-showing")) adLater = true;
      }
      const secs = (performance.now() - wall) / 1000;
      const speed = (v.currentTime - start) / secs;
      const level = Math.sqrt(sum / Math.max(1, n));
      const mainMoved = main.currentTime - mainStart;
      const heard = level > 0.003;
      return {
        ok: speed > 3 && heard, ad, speed, level, resets, stops,
        main: mainWasPlaying ? (main.paused ? "your video got paused" : `your video kept playing (${mainMoved.toFixed(1)} s in ${secs.toFixed(1)} s)`) : "your video was paused, not checked",
        why: speed <= 3
          ? `it only played at ${speed.toFixed(1)}×` + [resets && `YouTube reset its speed ${resets}×`, stops && `it stopped ${stops}×`,
              loading && `it was waiting for data ${Math.round((loading * 100) / (MEASURE_MS / 250))}% of the time`, adLater && "an ad came up"].filter(Boolean).map((x) => "; " + x).join("")
          : heard ? "" : "its sound was silent (that part of the video may just be quiet: try another spot)"
      };
    } finally {
      if (ctx) ctx.close().catch(() => {});
      f.remove();
    }
  }

  const results = [
    ["Embedded player", await tryPlayer("Embedded player", `https://www.youtube.com/embed/${id}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0&start=${ahead}`, ahead)],
    ["Hidden watch page", await tryPlayer("Hidden watch page", `https://www.youtube.com/watch?v=${id}&t=${ahead}s`, ahead)]
  ];

  say("\nDone. Copy these lines into the chat:");
  say(`Chrome ${(navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || "?"}, video ${location.pathname.startsWith("/shorts") ? "Short" : "normal"}, ${Math.round(main.duration || 0)} s long`);
  for (const [name, r] of results) {
    if (r.ok) say(`✔ ${name}: works. ${r.speed.toFixed(1)}×, sound level ${r.level.toFixed(3)}, ${r.main}${r.ad ? ", after an ad" : ""}${r.resets ? `, speed reset ${r.resets}×` : ""}${r.stops ? `, stopped ${r.stops}×` : ""}`);
    else say(`✘ ${name}: ${r.why}${r.ad ? " (an ad came first)" : ""}${r.main ? "; " + r.main : ""}`);
  }
})();
