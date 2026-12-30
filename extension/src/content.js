// fol content script: finds video players on Facebook, Instagram, TikTok and YouTube,
// tags them, and adds a small translate button on top of each one.
(function () {
  "use strict";
  if (window.__folContentLoaded) return;
  window.__folContentLoaded = true;

  function detectPlatform(hostname) {
    if (/(^|\.)facebook\.com$/.test(hostname)) return "facebook";
    if (/(^|\.)instagram\.com$/.test(hostname)) return "instagram";
    if (/(^|\.)tiktok\.com$/.test(hostname)) return "tiktok";
    if (/(^|\.)youtube\.com$/.test(hostname)) return "youtube";
    return null;
  }

  const platform = detectPlatform(location.hostname);
  if (!platform) return;

  // GUESS: per-platform hints for the element that wraps the player, so the
  // overlay sits on the whole player and survives the <video> being swapped.
  // These sites change their markup often; when no selector matches we take
  // the outermost box that covers exactly the video.
  const CONTAINER_SELECTORS = {
    facebook: ['[data-video-id]', '[data-pagelet*="Video"]', '[role="presentation"]'],
    instagram: [], // an article is the whole post, with its header and comments
    tiktok: ['[data-e2e="feed-video"]', '[data-e2e="browse-video"]', '[class*="DivVideoContainer"]', '[class*="DivBasicPlayerWrapper"]'],
    // The player box (watch page, Shorts, hover previews); stable for years.
    youtube: ['.html5-video-player']
  };

  // Ignore tiny or hidden videos (avatars, previews, ads thumbnails).
  const MIN_WIDTH = 120;
  const MIN_HEIGHT = 120;

  let nextId = 1;
  let settings = { ...FOL_DEFAULT_SETTINGS };
  const tracked = new Map(); // fol id -> { video, overlay }

  function findContainer(video) {
    for (const selector of CONTAINER_SELECTORS[platform]) {
      const match = video.closest(selector);
      if (match) return match;
    }
    // Outermost: Instagram lays its own click layer over the inner boxes, and
    // our z-index can't rise above it from in there.
    let box = video.parentElement;
    const size = video.getBoundingClientRect();
    for (let up = box; up && up !== document.body; up = up.parentElement) {
      const r = up.getBoundingClientRect();
      if (["left", "top", "width", "height"].some((k) => Math.abs(r[k] - size[k]) > 4)) break;
      if (getComputedStyle(up).overflow !== "visible") break; // a frame that shows one slide of several
      if (up.querySelectorAll("video").length > 1) break; // a list of videos
      box = up;
    }
    if (box) box.classList.add("fol-isolated");
    return box;
  }

  function isPlayer(video) {
    const rect = video.getBoundingClientRect();
    return rect.width >= MIN_WIDTH && rect.height >= MIN_HEIGHT;
  }

  function languageName(code) {
    const lang = FOL_LANGUAGES.find((l) => l.code === code);
    return lang ? lang.name : code;
  }

  function createOverlay(id) {
    const overlay = document.createElement("div");
    overlay.className = "fol-overlay";
    overlay.dataset.folFor = id;

    const button = document.createElement("button");
    button.type = "button";
    button.className = "fol-button";
    button.title = "Translate with fol";
    button.textContent = "Translate → " + settings.targetLanguage.toUpperCase();
    button.addEventListener("click", (event) => {
      // Don't let the click pause/open the video underneath.
      event.preventDefault();
      event.stopPropagation();
      requestTranslation(id);
    });

    // Translated speech is drawn here.
    const subtitles = document.createElement("div");
    subtitles.className = "fol-subtitles";
    subtitles.setAttribute("aria-live", "polite");

    overlay.append(button, subtitles);
    return overlay;
  }

  // ---- Audio translation
  // Pressing the button pauses the video while its next part is translated
  // (audio/offscreen.js, all on this computer), then resumes where it was with
  // subtitles timed to the video. The rest is translated while the video plays;
  // the video only waits again if the viewer gets ahead of the translation, e.g.
  // by seeking. Parts are saved per video and language, so rewinding, replaying
  // or coming back later reuses them.
  // A video with captions in a language fol knows (YouTube, Shorts, TikTok,
  // Facebook, Instagram) needs no audio: the captions are translated, which is
  // quick (audio/page-media.js). Otherwise the audio comes from the video's
  // audio file when fol can find it (Facebook, Instagram), or from what the
  // site's player has already downloaded, a little ahead of the viewer
  // (YouTube, TikTok), while the video plays. Where none of that works,
  // fol listens to the video itself: it plays it muted at 4× behind a curtain
  // and records the sound (audio/capture.js). The video can't be watched
  // meanwhile, so fol listens to about a minute at a time, each time the viewer
  // reaches the end of what is translated. Only when that's impossible (live
  // streams, protected video) does fol fall back to live mode, translating as
  // the video plays.
  //
  // Reels (Shorts, TikTok, Instagram and Facebook Reels): once the viewer turns
  // translation on, it stays on as they scroll; the next two reels are
  // translated meanwhile, as far as the site has loaded them, so that a reel
  // usually has its subtitles the moment it comes up.
  //
  // entry.mode: "idle" | "preparing" (the video waits) | "ready" (timed
  // subtitles; later parts may still be in the making) | "live"
  const LEAD_SECONDS = 5; // translated ahead of the viewer before the video (re)starts...
  const MEASURE_SECONDS = 15; // ...or, once a part more was made, enough that it won't stop again
  const LISTEN_SECONDS = 60; // listen to this much at a time (about 16 s of waiting)...
  const LISTEN_EXTRA = 20; // ...or up to this much more if that finishes the video
  const SETTLE_MS = 700; // don't start listening while the viewer is still seeking
  const GAP_TOLERANCE = 0.5; // same as in audio/offscreen.js
  const TAP_MIN_SECONDS = 12; // YouTube: wait until the player has downloaded this much more...
  const TAP_MAX_SECONDS = 120; // ...and hand over at most this much at a time
  const TAP_WAIT_MS = 5000; // a waiting viewer: if it hasn't by then, listen behind the curtain
  const AHEAD_COUNT = 2; // reels: the next ones translated while one is watched...
  const AHEAD_SECONDS = 90; // ...up to this far into each (the rest once it's watched)
  const AHEAD_LEAD = 20; // ...once the watched one is this far ahead (or done), so it never waits for them

  function buttonLabel(entry) {
    if (entry && entry.mode === "preparing") return "✕ Cancel";
    if (entry && (entry.mode === "ready" || entry.mode === "live")) return "■ Stop translating";
    return "Translate → " + settings.targetLanguage.toUpperCase();
  }

  function setMode(entry, mode) {
    entry.mode = mode;
    entry.overlay.dataset.folMode = mode;
    entry.video.dataset.folAudio = mode; // captions/content.js steps aside meanwhile
    const button = entry.overlay.querySelector(".fol-button");
    button.textContent = buttonLabel(entry);
    button.classList.toggle("fol-active", mode !== "idle");
  }

  function show(entry, text, kind, seconds) {
    const subtitles = entry.overlay.querySelector(".fol-subtitles");
    clearTimeout(entry.clearTimer);
    subtitles.textContent = text;
    subtitles.classList.toggle("fol-status", kind === "status");
    subtitles.classList.toggle("fol-long", text.length > 90);
    if (kind === "text") subtitles.dataset.lang = settings.targetLanguage.toUpperCase();
    else delete subtitles.dataset.lang;
    placeSubtitles(entry, subtitles);
    if (seconds) entry.clearTimer = setTimeout(() => (subtitles.textContent = ""), seconds * 1000);
  }

  // Sit near the bottom of the picture itself; players often have black bars,
  // so the container is taller than the video.
  function placeSubtitles(entry, subtitles) {
    const vr = entry.video.getBoundingClientRect();
    const or = entry.overlay.getBoundingClientRect();
    if (!vr.height || !or.height) return;
    const bottom = Math.max(0, or.bottom - vr.bottom) + vr.height * 0.1;
    subtitles.style.bottom = Math.round(bottom) + "px";
  }

  // The video id in URLs like /reel/123, /videos/123, /video/123 or ?v=123;
  // on YouTube /watch?v=ID or /shorts/ID, for the page's main player only
  // (not hover previews).
  function pageVideoId(entry) {
    const path = location.pathname + location.search;
    if (platform === "youtube") {
      if (!entry.video.closest("#movie_player, #shorts-player, ytd-reel-video-renderer")) return null;
      const m = path.match(/[?&]v=([\w-]{11})/) || path.match(/\/(?:shorts|live|embed)\/([\w-]{11})/);
      return m ? m[1] : null;
    }
    // On reels pages the address names the reel on screen, and changes as you
    // scroll: there a reel is named by its own wrapper, or not at all.
    if (onReels()) return elementVideoId(entry.video);
    const m = path.match(/\/(?:reel|reels|videos|video|watch)\/(\d{6,})/) || path.match(/[?&]v=(\d{6,})/);
    return m ? m[1] : null;
  }

  // Pages where videos are scrolled through one by one.
  function onReels() {
    const p = location.pathname;
    if (platform === "youtube") return /^\/shorts\//.test(p);
    if (platform === "tiktok") return /^\/(foryou|following|friends)?\/?$|\/video\/\d/.test(p);
    return /^\/reels?\//.test(p);
  }

  // An id the page puts on the video's own wrapper (TikTok's feed items).
  function elementVideoId(video) {
    for (let el = video, i = 0; el && i < 8; el = el.parentElement, i++) {
      if (i && el.querySelectorAll("video").length > 1) break; // that holds other videos too
      for (const attr of el.attributes) {
        if (/^(src|poster|style|class)$/.test(attr.name)) continue;
        const m = /\d{15,20}/.exec(attr.value);
        if (m) return m[0];
      }
    }
    return null;
  }

  // What the engine needs to know to name the video and find its audio. The
  // same for a reel made ahead and, later, watched, so the work is found again.
  function describe(entry) {
    const v = entry.video;
    return {
      platform,
      src: v.currentSrc || v.src || "",
      pageVideoId: pageVideoId(entry),
      // Names the video when nothing else does (e.g. a feed), while it's loaded.
      // (Page and length aren't enough: another video would get its subtitles.)
      pageKey: location.host + "#" + entry.name,
      duration: v.duration,
      spokenHint: v.dataset.folSpoken || null // set by FolPageMedia.captions()
    };
  }

  // YouTube plays ads in the same <video>.
  const adShowing = (entry) => platform === "youtube" && !!entry.video.closest(".ad-showing");

  function requestTranslation(id) {
    const entry = tracked.get(id);
    if (!entry) return;
    if (entry.mode === "preparing" || entry.mode === "ready" || entry.mode === "live") {
      following = false;
      return entry.mode === "preparing" ? cancelPrepare(entry) : stopTranslation(entry);
    }
    following = onReels();
    prepare(entry);
  }

  // Keep the video paused while its translation is being made (except while
  // fol itself is listening to it).
  function hold(entry) {
    const v = entry.video;
    entry.holdHandler = () => {
      if (entry.mode !== "preparing" || entry.listening) return;
      entry.wasPlaying = entry.playWhenReady = true; // the viewer pressed play: do it once ready
      v.pause();
    };
    v.addEventListener("play", entry.holdHandler);
    v.addEventListener("playing", entry.holdHandler);
    v.pause();
  }

  function release(entry) {
    if (!entry.holdHandler) return;
    entry.video.removeEventListener("play", entry.holdHandler);
    entry.video.removeEventListener("playing", entry.holdHandler);
    entry.holdHandler = null;
  }

  async function prepare(entry) {
    const v = entry.video;
    stopAhead(entry); // the translation so far is saved: the job below finds it
    entry.followedSrc = v.currentSrc || v.src;
    entry.followedId = pageVideoId(entry);
    entry.wasPlaying = !v.paused;
    entry.playWhenReady = true;
    entry.resumeAt = v.currentTime;
    entry.jobId = null;
    entry.parts = []; // translated so far: { start, end, cues }, in order
    entry.cues = [];
    entry.complete = false;
    entry.canListen = false;
    entry.speed = null; // seconds of video translated per second, once known
    entry.made = null;
    entry.cuesLanguage = settings.targetLanguage;
    setMode(entry, "preparing");
    if (adShowing(entry)) {
      show(entry, "fol: waiting for the ad to finish…", "status");
      await waitForAd(entry);
      if (entry.mode !== "preparing") return;
      entry.resumeAt = 0;
    }
    hold(entry);
    show(entry, "fol: preparing the translation…", "status");
    entry.captions = null;
    if (Number.isFinite(v.duration) && typeof FolPageMedia === "object") {
      entry.captions = await FolPageMedia.captions(v, {
        pageVideoId: pageVideoId(entry), targetLanguage: settings.targetLanguage, languages: FOL_LANGUAGES.map((l) => l.code)
      }).catch(() => null);
      if (entry.mode !== "preparing") return;
      entry.overlay.dataset.folCaptions = entry.captions ? entry.captions.language + ":" + entry.captions.kind : "";
    }
    if (!Number.isFinite(v.duration)) {
      // A live stream: there are no later parts to translate ahead.
      release(entry);
      setMode(entry, "idle");
      if (entry.wasPlaying) v.play().catch(() => {});
      startLive(entry, "fol: this is a live video, translating as it plays.");
      return;
    }
    startTicking(entry);
    startJob(entry);
  }

  // Hand the video to the speech engine. It sends back the parts saved earlier
  // and then makes the missing ones, starting with the one being watched.
  async function startJob(entry) {
    const v = entry.video;
    // Made here, so that no early message from the engine is missed.
    const jobId = (entry.jobId = Date.now() * 1000 + Math.floor(Math.random() * 1000));
    entry.canListen = false;
    entry.tapFailed = false; // the player's audio couldn't be used: listen instead
    entry.tapMissSince = 0;
    delete entry.overlay.dataset.folComplete;
    const r = await chrome.runtime
      .sendMessage({
        type: "FOL_VIDEO_PREPARE",
        jobId,
        ...describe(entry),
        position: position(entry),
        captions: entry.captions || null
      })
      .catch((e) => ({ ok: false, error: e.message }));
    if (entry.jobId !== jobId) return void cancelJob(jobId); // stopped meanwhile
    if (!r || !r.ok) return onVideoFailed(entry, { error: (r && r.error) || "speech engine not reachable" });
    if (entry.complete) return;
    let missed = 0;
    clearInterval(entry.aliveTimer);
    entry.aliveTimer = setInterval(async () => {
      if (await tellPosition(entry)) missed = 0;
      // The engine lost the job (e.g. it was restarted): hand it over again.
      // Everything translated so far is saved.
      else if (++missed >= 2 && entry.jobId === jobId && !entry.complete && !entry.listening) startJob(entry);
    }, 5000);
  }

  const cancelJob = (jobId) => chrome.runtime.sendMessage({ type: "FOL_VIDEO_CANCEL", jobId }).catch(() => {});

  // Where the viewer is (while fol listens, the video itself is somewhere else).
  const position = (entry) => (entry.mode === "preparing" ? entry.resumeAt : entry.video.currentTime);

  // Tells the engine that the video is still being watched, and where.
  async function tellPosition(entry) {
    if (!entry.jobId) return false;
    const r = await chrome.runtime
      .sendMessage({ target: "offscreen", type: "FOL_VIDEO_ALIVE", jobId: entry.jobId, position: position(entry) })
      .catch(() => null);
    return !!(r && r.ok);
  }

  function waitForAd(entry) {
    return new Promise((resolve) => {
      const check = () => {
        if (!adShowing(entry) || entry.mode !== "preparing") return resolve();
        if (entry.video.paused) entry.video.play().catch(() => {}); // a paused ad never ends
        setTimeout(check, 300);
      };
      check();
    });
  }

  // How far the translation reaches from time t without a gap (t itself if
  // there's none yet).
  const translatedUntil = (entry, t) => reach(entry.parts, t);
  function reach(parts, t) {
    for (const p of [...parts].sort((a, b) => a.start - b.start)) if (p.start <= t + GAP_TOLERANCE && p.end > t) t = p.end;
    return t;
  }

  // How much has to be translated ahead of the viewer before the video plays.
  // When this computer translates slower than the video plays, a few seconds
  // ahead would run out and the video would stop again and again; so it waits
  // once for as much as it needs to play to the end without stopping.
  const relativeSpeed = (entry) => entry.speed / Math.max(1, entry.video.playbackRate);
  const tooSlow = (entry) => entry.speed != null && relativeSpeed(entry) < 1;

  function leadNeeded(entry) {
    const left = entry.video.duration - entry.resumeAt - GAP_TOLERANCE;
    let need = Math.min(LEAD_SECONDS, left);
    if (tooSlow(entry)) need = Math.max(need, left * (1 - relativeSpeed(entry)) * 1.1);
    return Math.min(need, left);
  }

  function enoughToPlay(entry) {
    if (entry.complete) return true;
    const t = entry.resumeAt;
    return translatedUntil(entry, t) - t >= leadNeeded(entry);
  }

  // Measures how fast new parts come (only when the whole audio is at hand:
  // parts heard by listening come as fast as fol can listen).
  function measureSpeed(entry, msg) {
    if (!msg.fromFile || msg.cached === "translation") return;
    const now = performance.now();
    if (!entry.made) { entry.made = [[now, 0]]; return; } // the first part also waited for the models
    entry.made.push([now, msg.parts.reduce((sum, p) => sum + p.end - p.start, 0)]);
    // The recent parts only: how fast it goes can change (other work on this computer).
    while (entry.made.length > 2 && entry.made.slice(2).reduce((sum, [, s]) => sum + s, 0) >= MEASURE_SECONDS) entry.made.shift();
    const seconds = entry.made.slice(1).reduce((sum, [, s]) => sum + s, 0);
    if (seconds < MEASURE_SECONDS) return;
    entry.speed = seconds / ((now - entry.made[0][0]) / 1000);
    entry.overlay.dataset.folSpeed = entry.speed.toFixed(2);
  }

  // Runs all the time while a video is being translated: shows the subtitle for
  // the current moment, makes the video wait when the viewer gets ahead of the
  // translation, and lets it go on when there's enough.
  function tick(entry) {
    const v = entry.video;
    if (entry.mode === "ready") {
      if (adShowing(entry)) return;
      const t = v.currentTime;
      if (!entry.complete && translatedUntil(entry, t) - t < 0.3 * Math.max(1, v.playbackRate) && v.duration - t > GAP_TOLERANCE) waitForMore(entry);
      else renderCue(entry);
      if (entry.canListen && canTap(entry)) hearFromPlayer(entry);
    } else if (entry.mode === "preparing" && !entry.listening && !entry.tapping) {
      if (enoughToPlay(entry)) resume(entry);
      else if (entry.canListen && performance.now() - (entry.movedAt || 0) > SETTLE_MS) {
        const now = performance.now();
        if (canTap(entry) && now - (entry.tapMissSince ||= now) < TAP_WAIT_MS) hearFromPlayer(entry);
        else listen(entry);
      }
    }
  }

  function startTicking(entry) {
    stopTicking(entry);
    const v = entry.video;
    entry.tick = () => tick(entry);
    entry.onSeeking = () => {
      if (entry.listening) return;
      entry.movedAt = performance.now();
      if (entry.mode === "preparing") entry.resumeAt = v.currentTime;
      if (!entry.complete) tellPosition(entry);
      tick(entry);
    };
    for (const ev of ["timeupdate", "seeked", "play"]) v.addEventListener(ev, entry.tick);
    v.addEventListener("seeking", entry.onSeeking);
    entry.tickTimer = setInterval(entry.tick, 150); // timeupdate alone fires only ~4 times a second
  }

  function stopTicking(entry) {
    if (!entry.tick) return;
    for (const ev of ["timeupdate", "seeked", "play"]) entry.video.removeEventListener(ev, entry.tick);
    entry.video.removeEventListener("seeking", entry.onSeeking);
    clearInterval(entry.tickTimer);
    entry.tick = null;
  }

  function waitForMore(entry) {
    const v = entry.video;
    entry.wasPlaying = entry.playWhenReady = !v.paused;
    entry.resumeAt = v.currentTime;
    entry.tapMissSince = 0;
    setMode(entry, "preparing");
    hold(entry);
    show(entry, "fol: translating the next part…", "status");
    tellPosition(entry);
  }

  function resume(entry) {
    const v = entry.video;
    if (entry.cuesLanguage !== settings.targetLanguage) {
      // The language was changed while the video was waiting.
      const { wasPlaying } = entry;
      endJob(entry);
      release(entry);
      prepare(entry);
      entry.wasPlaying = wasPlaying;
      return;
    }
    release(entry);
    setMode(entry, "ready");
    if (Math.abs(v.currentTime - entry.resumeAt) > 0.3) v.currentTime = entry.resumeAt;
    if (entry.complete && !entry.cues.length) show(entry, "fol: no speech found in this video.", "status", 4);
    else show(entry, "", "status");
    entry.shownCue = null;
    renderCue(entry);
    if (entry.playWhenReady) v.play().catch(() => show(entry, "fol: translation ready, press play.", "status", 4));
  }

  // The next block to listen to: the untranslated stretch the viewer is in, if
  // it's short enough, or else the first minute of it from where they are.
  function blockToHear(entry) {
    const t = translatedUntil(entry, position(entry));
    const gapStart = Math.max(0, ...entry.parts.map((p) => p.end).filter((e) => e <= t));
    const gapEnd = Math.min(entry.video.duration, ...entry.parts.map((p) => p.start).filter((s) => s > t));
    const max = LISTEN_SECONDS + LISTEN_EXTRA;
    const from = gapEnd - gapStart <= max || t - gapStart < 10 ? gapStart : t - 1;
    const last = gapEnd - from <= max;
    return { from, to: last ? gapEnd : from + LISTEN_SECONDS, last, gapEnd };
  }

  // No audio file: send the engine the audio the site's player has already
  // downloaded from where the translation ends, without touching the video.
  // Tried about once a second while the engine waits for audio; the player
  // downloads more as the video plays. (Only players that buffer on the page
  // itself, with a blob: address: YouTube, TikTok.)
  const canTap = (entry) => typeof FolPageMedia === "object" && /^blob:/.test(entry.video.src) && !entry.tapFailed && !entry.tapping &&
    performance.now() - (entry.tapAt || 0) > 1000;

  async function hearFromPlayer(entry) {
    const jobId = entry.jobId;
    const block = blockToHear(entry);
    entry.tapping = true;
    entry.tapAt = performance.now();
    try {
      const heard = await FolPageMedia.audio(entry.video, block.from, Math.min(block.gapEnd, block.from + TAP_MAX_SECONDS), TAP_MIN_SECONDS,
        Math.max(block.from, position(entry)));
      if (!heard || entry.jobId !== jobId || !entry.canListen) return;
      const last = heard.to >= block.gapEnd - 1; // all of it (the audio may end a little before the video)
      if (!last && heard.to - heard.from < TAP_MIN_SECONDS) return;
      entry.canListen = false; // until the engine asks again
      entry.tapMissSince = 0;
      const r = await chrome.runtime
        .sendMessage({
          target: "offscreen", type: "FOL_SCAN_AUDIO", jobId, from: heard.from, to: last ? block.gapEnd : heard.to, last,
          pcm: FolFastListen.toBase64Pcm16(heard.audio)
        })
        .catch((e) => ({ ok: false, error: e.message }));
      if (r && r.ok) {
        entry.overlay.dataset.folTapped = String(+(entry.overlay.dataset.folTapped || 0) + 1);
        return;
      }
      // Hand it over the usual way (which knows what to do if the engine is gone).
      if (entry.jobId === jobId) {
        entry.tapFailed = true;
        entry.canListen = true;
      }
    } catch (e) {
      console.warn("fol: couldn't use the player's audio", e);
      entry.tapFailed = true;
    } finally {
      entry.tapping = false;
    }
  }

  // No audio file: listen to the next block of the video (muted, 4×, behind a
  // curtain) and send the recording to the speech engine.
  async function listen(entry) {
    const v = entry.video, jobId = entry.jobId;
    const stillWanted = () => entry.mode === "preparing" && entry.jobId === jobId;
    const block = blockToHear(entry);
    entry.canListen = false; // until the engine asks again
    entry.listening = true;
    entry.listenPct = 0;
    entry.overlay.classList.add("fol-listening");
    try {
      let audio = null;
      for (let attempt = 0; !audio; attempt++) {
        if (adShowing(entry)) {
          show(entry, "fol: waiting for the ad to finish…", "status");
          await waitForAd(entry);
        }
        if (!stillWanted()) throw new Error("cancelled");
        try {
          audio = await FolFastListen.listen(v, {
            from: block.from,
            to: block.to,
            cancelled: () => !stillWanted() || adShowing(entry),
            onProgress: (f) => {
              entry.listenPct = Math.round(f * 100);
              showListening(entry);
            }
          });
        } catch (e) {
          // An ad came up in the middle: listen again once it's over.
          if (!stillWanted() || !adShowing(entry) || attempt >= 2) throw e;
        }
      }
      if (!stillWanted()) throw new Error("cancelled");
      v.currentTime = entry.resumeAt; // show the user's spot while the translation is made
      show(entry, "fol: now translating what it heard…", "status");
      const r = await chrome.runtime.sendMessage({
        target: "offscreen", type: "FOL_SCAN_AUDIO", jobId, ...block, pcm: FolFastListen.toBase64Pcm16(audio)
      });
      if (!r || !r.ok) throw new Error((r && r.error) || "the speech engine stopped");
    } catch (e) {
      if (entry.cancelledWhileListening) {
        // The user pressed Cancel: back to where they were.
        entry.cancelledWhileListening = false;
        v.currentTime = entry.resumeAt;
        if (entry.wasPlaying) v.play().catch(() => {});
        return;
      }
      if (!stillWanted()) return;
      v.currentTime = entry.resumeAt;
      onVideoFailed(entry, { error: e.message });
    } finally {
      entry.listening = false;
      entry.overlay.classList.remove("fol-listening");
    }
  }

  function showListening(entry) {
    const lines = [`fol: listening ahead with the sound off… ${entry.listenPct || 0}%`, "The video goes on when this part is translated."];
    if (entry.downloadNote) lines.push(entry.downloadNote);
    show(entry, lines.join("\n"), "status");
  }

  // Forget the engine's job, if any.
  function endJob(entry) {
    if (entry.jobId && !entry.complete) cancelJob(entry.jobId);
    entry.jobId = null;
    clearInterval(entry.aliveTimer);
    stopTicking(entry);
  }

  function cancelPrepare(entry, { newVideo = false } = {}) {
    endJob(entry);
    release(entry);
    setMode(entry, "idle");
    show(entry, "", "status");
    // While listening, the video is put back once listening has stopped (listen()).
    if (entry.listening) entry.cancelledWhileListening = !newVideo;
    else if (entry.wasPlaying && !newVideo) entry.video.play().catch(() => {});
  }

  function onVideoPart(entry, msg) {
    entry.overlay.dataset.folCached = msg.cached || "";
    entry.parts = [...entry.parts.filter((p) => !msg.parts.some((q) => q.start === p.start)), ...msg.parts].sort((a, b) => a.start - b.start);
    entry.cues = entry.parts.flatMap((p) => p.cues);
    measureSpeed(entry, msg);
    if (entry.mode === "preparing" && !entry.listening && tooSlow(entry) && !enoughToPlay(entry)) {
      const ahead = translatedUntil(entry, entry.resumeAt) - entry.resumeAt;
      show(entry, `fol: translating ahead, so the video won't have to stop again… ${Math.floor((100 * ahead) / leadNeeded(entry))}%`, "status");
    }
    tick(entry);
  }

  function onVideoDone(entry, msg) {
    entry.overlay.dataset.folCached = msg.cached || "";
    entry.complete = true;
    entry.overlay.dataset.folComplete = "true";
    clearInterval(entry.aliveTimer);
    tick(entry);
  }

  function onVideoFailed(entry, msg) {
    const waiting = entry.mode === "preparing";
    endJob(entry);
    release(entry);
    setMode(entry, "idle");
    if (waiting && entry.wasPlaying) entry.video.play().catch(() => {});
    startLive(entry, "fol: couldn't translate ahead (" + msg.error + "), translating as it plays instead.");
  }

  // Timed subtitles: show the cue for the current playback position. Seeking,
  // rewinding and replaying just look up a different cue.
  function renderCue(entry) {
    const t = entry.video.currentTime, cues = entry.cues;
    let lo = 0, hi = cues.length - 1, i = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) { i = mid; lo = mid + 1; } else hi = mid - 1;
    }
    const cue = i >= 0 && t < cues[i].end ? cues[i] : null;
    if (cue === entry.shownCue) return;
    entry.shownCue = cue;
    if (cue) show(entry, cue.text, "text");
    else if (entry.overlay.querySelector(".fol-subtitles").dataset.lang) show(entry, "", "text");
  }

  function startLive(entry, note) {
    if (typeof FolAudioSession !== "function") {
      show(entry, "fol: extension not fully loaded, try reloading the page.", "status", 4);
      return;
    }
    const subtitles = entry.overlay.querySelector(".fol-subtitles");
    entry.session = new FolAudioSession(entry.video, {
      onText: (text, seconds, info) => { subtitles.dataset.info = info || ""; show(entry, text, "text", seconds); },
      onStatus: (text) => show(entry, text, "status")
    });
    setMode(entry, "live");
    entry.session.start().then(() => { if (note && !entry.session?.gotResult) show(entry, note, "status", 6); });
  }

  function stopTranslation(entry, opts) {
    if (entry.mode === "preparing") return cancelPrepare(entry, opts);
    if (entry.session) { entry.session.stop(); entry.session = null; }
    endJob(entry);
    setMode(entry, "idle");
    show(entry, "", "status");
  }

  const entryForJob = (jobId) => [...tracked.values()].find((e) => e.jobId === jobId);

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (onAheadMessage(msg)) return;
    if (msg.type === "FOL_ASR_PROGRESS") {
      // Model download/loading progress.
      for (const entry of tracked.values()) {
        if (entry.listening) {
          entry.downloadNote = /100%$/.test(msg.text) ? "" : msg.text;
          showListening(entry);
        } else if (entry.mode === "preparing" || (entry.mode === "live" && entry.session && !entry.session.gotResult)) show(entry, msg.text, "status");
      }
    } else if (msg.type === "FOL_VIDEO_NEED_AUDIO") {
      // The engine is done with what it has. tick() listens to the next block
      // once the viewer needs it.
      const entry = entryForJob(msg.jobId);
      if (entry) { entry.canListen = true; tick(entry); }
    } else if (msg.type === "FOL_VIDEO_PROGRESS") {
      const entry = entryForJob(msg.jobId);
      if (entry && entry.mode === "preparing" && !entry.listening && !tooSlow(entry)) show(entry, `fol: ${msg.stage}…`, "status");
    } else if (msg.type === "FOL_VIDEO_PART") {
      const entry = entryForJob(msg.jobId);
      if (entry) onVideoPart(entry, msg);
    } else if (msg.type === "FOL_VIDEO_DONE") {
      const entry = entryForJob(msg.jobId);
      if (entry) onVideoDone(entry, msg);
    } else if (msg.type === "FOL_VIDEO_FAILED") {
      const entry = entryForJob(msg.jobId);
      if (entry) onVideoFailed(entry, msg);
    }
  });

  // ---- Reels: translation stays on while scrolling, the next ones made ahead
  let following = false; // the viewer turned translation on for a reel

  const hasLength = (v) => v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0;

  // The video on screen: the one most visible, if most of it is.
  function watchedEntry() {
    let best = null, most = 0;
    for (const entry of tracked.values()) {
      const r = entry.video.getBoundingClientRect();
      const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      const seen = w > 0 && h > 0 ? w * h : 0;
      if (seen > most && seen >= 0.6 * r.width * r.height) { best = entry; most = seen; }
    }
    return best;
  }

  // The reels after the watched one, in the page's order.
  const after = (a, b) => !!(a.video.compareDocumentPosition(b.video) & Node.DOCUMENT_POSITION_FOLLOWING);
  const reelsAfter = (watched) => [...tracked.values()]
    .filter((e) => e !== watched && after(watched, e))
    .sort((a, b) => (after(a, b) ? -1 : 1))
    .slice(0, AHEAD_COUNT);

  // YouTube Shorts plays all of them in one <video>, and its address may name
  // the new Short a moment after it's loaded: wait for that, since the address
  // names the translation.
  const addressLags = (entry) => platform === "youtube" && entry.followedSrc != null &&
    (entry.video.currentSrc || entry.video.src) !== entry.followedSrc && pageVideoId(entry) === entry.followedId;

  function followReels() {
    if (following && (!onReels() || !settings.enabled)) following = false;
    if (!following) {
      for (const entry of tracked.values()) stopAhead(entry);
      return;
    }
    const watched = watchedEntry();
    if (!watched) return; // between two reels
    for (const entry of tracked.values()) {
      // Scrolled away: stop there (what was translated is saved).
      if (entry !== watched && entry.mode !== "idle") stopTranslation(entry, { newVideo: true });
    }
    if (watched.mode === "idle" && hasLength(watched.video) && !addressLags(watched)) prepare(watched);

    const next = reelsAfter(watched);
    for (const entry of tracked.values()) if (entry.ahead && !next.includes(entry)) stopAhead(entry);
    for (const entry of next) if (entry.ahead && entry.ahead.canListen) aheadTap(entry);
    // One at a time, in order, and only while the watched one doesn't need the engine.
    const t = watched.video.currentTime;
    if (watched.mode !== "ready" || (!watched.complete && translatedUntil(watched, t) - t < AHEAD_LEAD)) return;
    for (const entry of next) {
      if (entry.mode !== "idle" || !hasLength(entry.video)) return;
      if (entry.ahead && entry.ahead.src !== (entry.video.currentSrc || entry.video.src)) stopAhead(entry);
      if (!entry.ahead) return void startAhead(entry);
      if (entry.ahead.state === "starting" || entry.ahead.state === "working") return;
      // done, failed, or waiting for the site to load more of it: the next one
    }
  }
  setInterval(followReels, 500);

  function setAhead(entry, state) {
    entry.ahead.state = state;
    entry.overlay.dataset.folAhead = state;
    if (state === "done" || state === "failed") clearInterval(entry.ahead.alive);
  }

  async function startAhead(entry) {
    const v = entry.video;
    const ahead = (entry.ahead = {
      jobId: Date.now() * 1000 + Math.floor(Math.random() * 1000), src: v.currentSrc || v.src,
      language: settings.targetLanguage, parts: [], canListen: false
    });
    setAhead(entry, "starting");
    const captions = typeof FolPageMedia === "object" ? await FolPageMedia.captions(v, {
      pageVideoId: pageVideoId(entry), targetLanguage: settings.targetLanguage, languages: FOL_LANGUAGES.map((l) => l.code)
    }).catch(() => null) : null;
    if (entry.ahead !== ahead) return;
    const r = await chrome.runtime
      .sendMessage({ type: "FOL_VIDEO_PREPARE", jobId: ahead.jobId, ...describe(entry), position: 0, captions, ahead: true, until: AHEAD_SECONDS })
      .catch((e) => ({ ok: false, error: e.message }));
    if (entry.ahead !== ahead) return void cancelJob(ahead.jobId);
    if (!r || !r.ok) return setAhead(entry, "failed");
    if (ahead.state === "done" || ahead.state === "failed") return; // (already: it was saved)
    if (ahead.state === "starting") setAhead(entry, "working");
    ahead.alive = setInterval(() => {
      chrome.runtime.sendMessage({ target: "offscreen", type: "FOL_VIDEO_ALIVE", jobId: ahead.jobId, position: 0 }).catch(() => {});
    }, 5000);
  }

  function stopAhead(entry) {
    const ahead = entry.ahead;
    if (!ahead) return;
    clearInterval(ahead.alive);
    if (ahead.state !== "done" && ahead.state !== "failed") cancelJob(ahead.jobId);
    entry.ahead = null;
    delete entry.overlay.dataset.folAhead;
  }

  // The engine wants more of a reel made ahead: what its player has downloaded
  // (TikTok loads the next reel early). Tried every 2 s until there's enough.
  async function aheadTap(entry) {
    const ahead = entry.ahead, v = entry.video;
    if (ahead.tapping || performance.now() - (ahead.tapAt || 0) < 2000) return;
    if (typeof FolPageMedia !== "object" || !/^blob:/.test(v.src)) return setAhead(entry, "waiting");
    ahead.tapping = true;
    ahead.tapAt = performance.now();
    try {
      const end = Math.min(v.duration, AHEAD_SECONDS + 8); // (8 s more: the engine stops at a pause in the last 8 s)
      const from = reach(ahead.parts, 0);
      const heard = await FolPageMedia.audio(v, from, Math.min(end, from + TAP_MAX_SECONDS), TAP_MIN_SECONDS, from);
      if (entry.ahead !== ahead || !ahead.canListen) return;
      if (!heard || (heard.to < end - 1 && heard.to - heard.from < TAP_MIN_SECONDS)) return setAhead(entry, "waiting");
      const last = heard.to >= v.duration - 1;
      ahead.canListen = false;
      const r = await chrome.runtime
        .sendMessage({
          target: "offscreen", type: "FOL_SCAN_AUDIO", jobId: ahead.jobId, from: heard.from, to: last ? v.duration : heard.to, last,
          pcm: FolFastListen.toBase64Pcm16(heard.audio)
        })
        .catch(() => null);
      if (entry.ahead === ahead) setAhead(entry, r && r.ok ? "working" : "failed");
    } catch (e) {
      if (entry.ahead === ahead) setAhead(entry, "waiting");
    } finally {
      ahead.tapping = false;
    }
  }

  function onAheadMessage(msg) {
    if (!/^FOL_VIDEO_/.test(msg.type || "")) return false;
    const entry = [...tracked.values()].find((e) => e.ahead && e.ahead.jobId === msg.jobId);
    if (!entry) return false;
    const ahead = entry.ahead;
    if (msg.type === "FOL_VIDEO_NEED_AUDIO") ahead.canListen = true;
    else if (msg.type === "FOL_VIDEO_PART") ahead.parts.push(...msg.parts);
    else if (msg.type === "FOL_VIDEO_DONE") setAhead(entry, "done");
    else if (msg.type === "FOL_VIDEO_FAILED") setAhead(entry, "failed");
    return true;
  }

  function track(video) {
    if (video.dataset.folId || !isPlayer(video)) return false;
    const id = "fol-" + nextId++;
    video.dataset.folId = id;
    video.dataset.folPlatform = platform;

    const container = findContainer(video);
    if (!container) return false;
    if (getComputedStyle(container).position === "static") {
      container.classList.add("fol-positioned");
    }
    const overlay = createOverlay(id);
    overlay.hidden = !settings.enabled;
    container.appendChild(overlay);
    const entry = { video, overlay, mode: "idle", name: crypto.randomUUID() };
    tracked.set(id, entry);
    // A different video loaded into the same player (e.g. swiping to the next
    // reel): its translation no longer applies.
    video.addEventListener("emptied", () => {
      stopAhead(entry);
      if (entry.mode !== "idle") stopTranslation(entry, { newVideo: true });
      entry.name = crypto.randomUUID();
    });
    return true;
  }

  function untrackRemoved() {
    let changed = false;
    for (const [id, entry] of tracked) {
      if (!entry.video.isConnected) {
        stopAhead(entry);
        stopTranslation(entry);
        entry.overlay.remove();
        tracked.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function scan() {
    let changed = untrackRemoved();
    for (const video of document.querySelectorAll("video")) {
      if (track(video)) changed = true;
    }
    if (changed) report();
  }

  function report() {
    chrome.runtime
      .sendMessage({ type: "FOL_VIDEOS_CHANGED", platform, videoCount: tracked.size })
      .catch(() => {}); // service worker may be restarting; next scan retries
  }

  // These sites are single-page apps that add videos as you scroll, so watch
  // the DOM. Throttle scans to at most one per animation frame-ish window.
  let scheduled = false;
  function scheduleScan() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      scan();
    }, 250);
  }

  new MutationObserver(scheduleScan).observe(document.documentElement, {
    childList: true,
    subtree: true
  });
  // Videos often get their size only after metadata loads.
  document.addEventListener("loadedmetadata", scheduleScan, true);

  function applySettings() {
    document.documentElement.dataset.folTheme = settings.subtitleTheme || "gold";
    document.documentElement.dataset.folSize = settings.subtitleSize || "large";
    for (const entry of tracked.values()) {
      entry.overlay.hidden = !settings.enabled;
      if (entry.ahead && (!settings.enabled || entry.ahead.language !== settings.targetLanguage)) stopAhead(entry);
      if (!settings.enabled) stopTranslation(entry);
      else if (entry.mode === "ready" && entry.cuesLanguage !== settings.targetLanguage) {
        // New language: translate again (what was said so far is saved, so this is quick).
        stopTranslation(entry);
        prepare(entry);
      }
      entry.overlay.querySelector(".fol-button").textContent = buttonLabel(entry);
    }
  }

  chrome.storage.sync.get(FOL_DEFAULT_SETTINGS).then((stored) => {
    settings = stored;
    applySettings();
    scan();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.modelDownload) {
      // Models still downloading (just installed): say so on videos waiting for them.
      const status = changes.modelDownload.newValue;
      if (!status || status.state !== "downloading") return;
      for (const entry of tracked.values()) {
        if (entry.mode === "preparing" && !entry.listening) show(entry, "fol: " + folModelStatusText(status, false), "status");
      }
      return;
    }
    if (area !== "sync") return;
    for (const [key, { newValue }] of Object.entries(changes)) settings[key] = newValue;
    applySettings();
  });
})();
