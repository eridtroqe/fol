# fol

A Chrome extension (Manifest V3) that will translate the audio and captions of
videos on **Facebook, Instagram and TikTok** into the user's native language.

## What works

- **Languages:** for now fol works with **English, Italian and Albanian**, both
  as the spoken language it listens for and as the language it translates into.
- **Audio translation (private, on-device).** Press **Translate → XX** on a video.
  The video pauses, fol translates the whole video, then the video continues
  from where it was with timed subtitles. Seeking or rewinding uses those
  subtitles; nothing is translated again. Translations are saved on your
  computer (the last 300 videos), so pressing the button again, or reopening
  the video later, shows them at once.
  - fol finds the video's audio file (on Facebook, from the audio track the
    player streams) and runs Whisper (speech recognition) inside the extension.
    Whisper detects which of the three languages is spoken and writes it down
    with timings. Whisper base handles English and Italian; Albanian speech uses
    the larger large-v3-turbo model, because the small ones get Albanian wrong.
  - The text is translated by Chrome's built-in on-device translator when it
    already has the language pair, or otherwise by small offline OPUS-MT models,
    one per direction (Italian ↔ Albanian goes through English). M2M100, a
    larger model, is only a fallback if one of those can't be loaded.
  - If the audio file can't be found, fol translates as the video plays instead
    (live mode), a few seconds behind.
  - Audio never leaves your computer. Models download from huggingface.co the
    first time (Whisper base about 210 MB, the Albanian speech model about
    570 MB, each translation direction about 140 MB) and are cached after that.
    A 2½-minute reel is ready in about 20 to 30 seconds.
- **Caption translation.** When a video already shows captions, they are
  translated automatically (see `extension/captions/README.md`).
- Translations are drawn in yellow on solid black (17.2:1 contrast) with a
  language tag, so they don't get mixed up with the video's own captions.
- Settings page and popup to pick your language and the speech model.

## Try it

1. Install dependencies, which also copies the model runtime into
   `extension/vendor/`:
   ```bash
   npm install
   ```
2. Open `chrome://extensions`, switch on **Developer mode**, click
   **Load unpacked** and choose the `extension/` folder.
3. Open a video on Facebook, Instagram or TikTok and press **Translate → XX**.
   The video waits while the translation is prepared (progress is shown on the
   video; the first time this includes the model download), then plays.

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
reload; also the live fallback. Needs ffmpeg and openssl).
The audio test downloads the models the first time. To run part of it:
`node extension/audio/test/run.mjs sq en,it` (spoken languages, then targets).

## Layout

```
extension/
  manifest.json        MV3 manifest
  src/background.js    service worker: settings, per-tab video counts, finds videos' audio files, starts the speech engine
  src/content.js       finds <video> players and adds the overlay
  src/content.css      overlay styles
  src/languages.js     language list and default settings (shared)
  audio/capture.js     live mode: reads a playing video's audio and cuts it into chunks at pauses
  audio/offscreen.*    hidden page that runs Whisper and the offline translators
  audio/cache.js       saved transcripts and translations (IndexedDB)
  captions/            translation of captions the site already shows
  vendor/              model runtime copied by `npm install` (not in git)
  options/             settings page
  popup/               toolbar popup
  icons/               placeholder icons
tests/smoke.js         Playwright smoke test
scripts/vendor.mjs     copies Transformers.js and ONNX Runtime into extension/vendor
```

Settings keys in `chrome.storage.sync`: `targetLanguage` (BCP-47 base code such as
`sq` or `en`), `enabled`, `showSubtitles`, `hideOriginalCaptions`, `dubAudio`,
`speechModel` (`base` or `small`).
