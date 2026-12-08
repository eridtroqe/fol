# fol

A Chrome extension (Manifest V3) that will translate the audio and captions of
videos on **Facebook, Instagram and TikTok** into the user's native language.

## What works

- **Languages:** for now fol works with **English, Italian and Albanian**, both
  as the spoken language it listens for and as the language it translates into.
- **Audio translation (private, on-device).** Press **Translate → XX** on a video.
  Whisper (speech recognition) runs inside the extension on your computer: it
  detects which of the three languages is spoken and writes it down. Whisper
  base handles English and Italian; Albanian speech uses the larger
  large-v3-turbo model, because the small ones get Albanian wrong. The text is
  then translated by Chrome's built-in on-device translator when it already has
  the language pair, or otherwise by M2M100, an offline translation model.
  Audio never leaves your computer. Models download from huggingface.co the
  first time (Whisper base about 210 MB, the Albanian speech model about
  570 MB, the offline translator about 640 MB) and are cached after that.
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
3. Open a video on Facebook, Instagram or TikTok, press **Translate → XX** and
   play it. The first time, wait for the model download shown on the video.

## Tests

```bash
npm test
```

This runs `tests/smoke.js` (detection, button, settings),
`extension/captions/test/run.mjs` (caption overlay) and
`extension/audio/test/run.mjs` (audio translation: English, Italian and
Albanian speech, each translated into all three languages; needs ffmpeg).
The audio test downloads the models the first time. To run part of it:
`node extension/audio/test/run.mjs sq en,it` (spoken languages, then targets).

## Layout

```
extension/
  manifest.json        MV3 manifest
  src/background.js    service worker: settings defaults, per-tab video counts, starts the speech engine
  src/content.js       finds <video> players and adds the overlay
  src/content.css      overlay styles
  src/languages.js     language list and default settings (shared)
  audio/capture.js     reads a video's audio and cuts it into chunks at pauses
  audio/offscreen.*    hidden page that runs Whisper and the offline translator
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
