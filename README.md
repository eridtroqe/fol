# fol

A Chrome extension (Manifest V3) that will translate the audio and captions of
videos on **Facebook, Instagram and TikTok** into the user's native language.

## Status: v0.1 scaffold

What works now:
- Detects video players on facebook.com, instagram.com and tiktok.com, including
  videos added later while scrolling (the sites are single-page apps).
- Puts a small **Translate → XX** button on each player and a slot for subtitles.
- Shows the number of videos found on the toolbar icon badge.
- Settings page and popup to pick your native language (defaults to the browser's
  language on first install), saved in `chrome.storage.sync`.

Not built yet: the actual speech-to-text, translation and dubbing. Clicking the
button currently shows "translation is not built yet".

## Try it

1. Open `chrome://extensions` and switch on **Developer mode**.
2. Click **Load unpacked** and choose the `extension/` folder.
3. Visit Facebook, Instagram or TikTok and look for the button on videos.

Smoke test (needs Node and Playwright): `node tests/smoke.js`

## Layout

```
extension/
  manifest.json        MV3 manifest
  src/background.js    service worker: settings defaults, per-tab video counts, audio translate requests
  src/content.js       finds <video> players and adds the overlay
  src/content.css      overlay styles
  src/languages.js     language list and default settings (shared)
  options/             settings page
  popup/               toolbar popup
  icons/               placeholder icons
tests/smoke.js         Playwright smoke test
```

Settings keys in `chrome.storage.sync`: `targetLanguage` (BCP-47 base code such as
`sq` or `en`), `enabled`, `showSubtitles`, `dubAudio`.
