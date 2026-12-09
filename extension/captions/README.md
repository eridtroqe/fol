# Caption translation (extension/captions)

Reads the captions or auto-captions that Facebook, Instagram, TikTok and YouTube already
show on a video, translates them into the user's language, and draws the
translation as a subtitle over the video.

## Files

| File | Runs in | What it does |
| --- | --- | --- |
| `sites.js` | content script | Per-site caption selectors (best guesses, see below). |
| `content.js` | content script | Finds caption text per `<video>`, translates it, draws the overlay. |
| `overlay.css` | content script | Subtitle styling. |
| `translate.js` | service worker | Handles `FOL_TRANSLATE_REQUEST` messages. |
| `test/` | dev only | Mock page + Playwright check (`xvfb-run -a node extension/captions/test/run.mjs`). |

## Wiring into the main extension

```jsonc
// extension/manifest.json
"host_permissions": ["https://translate.googleapis.com/*"],
"content_scripts": [{
  "matches": ["https://*.facebook.com/*", "https://*.instagram.com/*", "https://*.tiktok.com/*"],
  "js": ["src/languages.js", "captions/sites.js", "captions/content.js"],
  "css": ["captions/overlay.css"],
  "run_at": "document_idle"
}]
```

```js
// extension/src/background.js (classic worker)
importScripts("../captions/translate.js");
```

Settings read from `chrome.storage.sync`: `enabled`, `showSubtitles`,
`targetLanguage` (falls back to the browser language), and a new
`hideOriginalCaptions` (default `false`, shows the translation above the
original line).

## How captions are found

1. **Text tracks.** If the player exposes `<track>` / `video.textTracks` and the
   user has captions on, cues are read on `cuechange`.
2. **DOM text.** Site selectors from `sites.js` are tried first. If none match,
   a heuristic picks short text drawn over the lower 70% of the video that
   changes at least twice while the video is playing, so usernames, titles and
   like counts are ignored.

The extension only reads captions the platform is already showing. If a video
has no captions, or the user has them turned off, nothing is shown (audio
transcription is a separate feature).

## Translation (free options first)

1. **Chrome's built-in on-device Translator API** when the language pair is
   already downloaded. Free, private, no network.
2. **LibreTranslate** (open source, AGPL, free to self-host) when
   `libreTranslateUrl` is set in `chrome.storage.sync` (plus
   `libreTranslateApiKey` if that server needs one). The public
   libretranslate.com instance needs a paid key; self-hosting is free.
3. **Google's unofficial `gtx` endpoint** as a last resort. Free but
   undocumented and rate-limited, and it may start returning captcha pages.
   Set `allowUnofficialGoogle: false` to turn it off.

Possible next step: bundle Mozilla's open-source Bergamot engine (the one
behind Firefox's offline translation) so open-source translation works with
no server at all.

## Known guesses / risks

- All selectors in `sites.js` are unverified against the live sites.
- Instagram and Facebook rely mostly on the heuristic.
- Not yet tested on the real sites; only on `test/page.html`.
