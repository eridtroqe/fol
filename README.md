# fol

A Chrome extension (Manifest V3) that will translate the audio and captions of
videos on **Facebook, Instagram, TikTok and YouTube** (including Shorts) into
the user's native language.

## What works

- **Languages:** for now fol works with **English, Italian and Albanian**, both
  as the spoken language it listens for and as the language it translates into.
- **Audio translation (private, on-device).** Press **Translate → XX** on a video.
  The video pauses while fol translates the next part of it (18 to 28 seconds
  of speech at a time), then continues from where it was with timed subtitles
  while fol translates the rest. It only waits again if you get ahead of the
  translation, for example by seeking; fol then does that part first. On a
  computer that translates slower than the video plays, fol measures how fast it
  goes and waits once at the start for enough to play to the end without
  stopping again, instead of stopping every few seconds. Every
  finished part is saved on your computer (for the last 300 videos), so nothing
  is translated twice: rewinding, pressing the button again or reopening the
  video later shows it at once, even if you stopped halfway. (After a page
  reload, only when the site gives the video an id or its audio file.)
  - fol needs the video's sound first. On Facebook it downloads the audio
    track the player streams.
  - A video with captions in English, Italian or Albanian (made by hand, or
    the site's automatic ones) needs no sound at all: fol translates the
    captions, which takes a few seconds for the whole video. On YouTube
    (Shorts too) fol has the player fetch the whole caption track; TikTok,
    Facebook and Instagram list each video's caption files (WebVTT, SRT) in
    the data the page loads, and fol reads the file from there. Hand-made
    captions in your language come first, then those in the language spoken
    (on an auto-dubbed YouTube video, the language of the audio playing).
  - Without captions, on YouTube and TikTok fol keeps a copy of the audio the
    site's player has already downloaded, a little ahead of you (WebM or MP4
    pieces, `audio/page-helper.js`), and translates it while the video plays,
    so the video doesn't stop; it only waits a few seconds when you jump past
    what the player has downloaded. Facebook and Instagram buffer in a worker
    fol can't see, but there fol downloads the video's whole audio file.
  - Scrolling reels (YouTube Shorts, TikTok, Instagram and Facebook Reels):
    once you turn translation on, it stays on as you scroll. While you watch
    one reel, fol translates the next two (their first 90 s) in the
    background, after the one you're watching, so the next reel usually has
    its subtitles as soon as it comes up. That works for the reels the site
    has already loaded: Instagram loads the next three, TikTok and Facebook
    the next one (the one after comes as you scroll). YouTube Shorts loads a
    Short only when it comes up, so there each Short is translated then
    (with captions, in a moment; else from the player's audio, a few seconds).
  - Where neither works (and on other sites when no audio file is found),
    fol **listens to the video itself**:
    it plays it muted at 4× behind a curtain and records the sound, then puts
    the video back where you were. You can't watch meanwhile, so fol listens to
    about a minute at a time (about 16 seconds of waiting, plus a few to
    translate) and again each time you reach the end of what is translated.
    Videos up to 80 seconds, like most Shorts, are done in one go. Whisper understands this recording as well as normal-speed
    audio, and the subtitles end up timed within a tenth of a second.
  - Whisper (speech recognition) runs inside the extension.
    Whisper detects which of the three languages is spoken and writes it down
    with timings. Whisper base handles English and Italian; Albanian speech uses
    the larger large-v3-turbo model, because the small ones get Albanian wrong.
    To be quick about it:
    - On a graphics card that supports it, Whisper base runs in half
      precision, about a third faster with the same text.
    - The part you wait for is kept short (about 10 s from where you are), so
      the video starts sooner; the rest of it follows. (Not with the large
      model, where a short part saves little.)
    - Parts without speech (music, noise) are skipped: a small speech detector
      (Silero VAD, 2 MB) finds them, so Whisper doesn't run on them or make up
      words for them.
    - When Albanian is likely (the site says so, or it was the last language
      heard), the large model is loaded and made ready ahead.
  - The text is translated by Chrome's built-in on-device translator when it
    already has the language pair, or otherwise by small offline OPUS-MT models,
    one per direction (Italian ↔ Albanian goes through English). M2M100, a
    larger model, is only a fallback if one of those can't be loaded.
  - Live streams (no fixed length) are translated as they play instead (live
    mode), a few seconds behind. On YouTube, fol waits for ads to finish first.
  - Audio never leaves your computer. Models download from huggingface.co right
    after fol is installed (Whisper base 80 to 210 MB, the Albanian speech model
    570 MB, or 760 MB without a supported graphics card, each translation direction about 140 MB, the speech detector 2 MB), and again only for
    what a new language or speech model needs, so videos never wait for a
    download. The models leave the memory after 10 minutes without use. The settings page and the popup show the download's progress.
    A long video with an audio file starts about as soon as a short one.
- **Caption translation.** When a video already shows captions, they are
  translated automatically, on your computer too (see `extension/captions/README.md`).
- **Easy-to-read subtitles.** Translations are shown in a solid box with
  large, bold letters in Atkinson Hyperlegible (a typeface made by the Braille
  Institute for people with low vision) and a language tag, so they can't be
  mixed up with the video's own captions. Pick one of three themes in Settings
  or the popup: **Night gold** (yellow on black, 17.2:1 contrast), **Signal
  yellow** (black on yellow, 15.6:1) or **Deep blue** (white on navy, 15.3:1).
  WCAG's highest level (AAA) asks for 7:1. Text size can be set too: **Large**,
  **Extra large** (1.3×) or **Largest** (1.6×).
- Settings page and popup to pick your language and the speech model.

## Try it

1. Install dependencies, which also copies the model runtime into
   `extension/vendor/`:
   ```bash
   npm install
   ```
2. Open `chrome://extensions`, switch on **Developer mode**, click
   **Load unpacked** and choose the `extension/` folder.
3. Open a video on Facebook, Instagram, TikTok or YouTube and press **Translate → XX**.
   The video waits while its first part is translated (progress is shown on the
   video), then plays. If you're quicker than the model download that starts
   when fol is installed, the video shows that download's progress first.

## Tests

```bash
npm test
```

This runs `tests/smoke.js` (detection, button, settings),
`extension/captions/test/run.mjs` (caption overlay) and
`extension/audio/test/run.mjs` (audio translation: English, Italian and
Albanian speech, each translated into all three languages; checks that the
video waits for the translation, resumes where it was, reuses the subtitles
when rewinding and uses the saved translation the second time and after a
reload; that fol can listen to a video with no audio file, muted at 4×, with
subtitles timed like with the file; that a long video starts before all of it
is translated, waits when you get ahead and keeps what was done; that a video
watched faster than it can be translated stops at most once; that models are
downloaded ahead, with no video open; that captions a site lists (TikTok-style
WebVTT, Facebook-style SRT) are used instead of the audio; that captions drawn
on the page are translated by the offline models; that a player
streaming MP4 pieces through Media Source is translated from what it has
downloaded, without the curtain, even after a seek; that while scrolling
reels the next two are translated ahead and come up with their subtitles at
once; that a stretch without speech gets no made-up subtitles; and live mode
for a video with no fixed length. Needs ffmpeg and openssl).
The audio test downloads the models the first time. To run part of it:
`node extension/audio/test/run.mjs sq en,it` (spoken languages, then targets), or
`node extension/audio/test/run.mjs it en longfile,longlisten` (only some sections).

## Layout

```
extension/
  manifest.json        MV3 manifest
  src/background.js    service worker: settings, per-tab video counts, finds videos' audio files, starts the speech engine
  src/content.js       finds <video> players and adds the overlay
  src/content.css      overlay styles
  src/themes.css       subtitle themes (colours, typeface) and text sizes
  fonts/               Atkinson Hyperlegible Bold (SIL Open Font License, OFL.txt)
  src/languages.js     language list and default settings (shared)
  audio/capture.js     reads a video's audio: fast listening (muted, 4×) and live mode
  audio/page-helper.js runs inside the site's page: keeps the audio its player downloaded, finds captions
  audio/page-media.js  asks page-helper.js for those, reads captions, decodes the audio for the speech engine
  audio/offscreen.*    hidden page that runs Whisper and the offline translators
  audio/cache.js       saved transcripts and translations (IndexedDB)
  src/models.js        words for the model download's progress (settings, popup, videos)
  captions/            translation of captions the site already shows
  THIRD_PARTY_LICENSES.txt  licenses of the bundled code and font, and credits for the models
  vendor/              model runtime copied by `npm install` (not in git)
  options/             settings page
  popup/               toolbar popup
  icons/               placeholder icons
tests/smoke.js         Playwright smoke test
scripts/vendor.mjs     copies Transformers.js and ONNX Runtime into extension/vendor
```

Settings keys in `chrome.storage.sync`: `targetLanguage` (BCP-47 base code such as
`sq` or `en`), `enabled`, `showSubtitles`, `hideOriginalCaptions`, `speechModel`
(`auto`, `base`, `small` or `turbo`), `subtitleTheme`, `subtitleSize`.
