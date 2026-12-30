# Submitting fol to the Chrome Web Store

What to put in each field of the [developer dashboard](https://chrome.google.com/webstore/devconsole).

## Package

Run `npm install && npm run package` and upload `dist/fol-<version>.zip`.

Before the first upload, run `npm test` on a computer that can reach huggingface.co.

## Store listing

| Field | Value |
| --- | --- |
| Title and summary | Taken from the package |
| Description | [listing.html](listing.html), in English and Italian. The English one includes a paragraph in Albanian |
| Category | Accessibility |
| Language | English, with Italian as a second language. Chrome [doesn't support Albanian](https://developer.chrome.com/docs/extensions/reference/api/i18n) as a listing language |
| Store icon | `extension/icons/icon128.png` |
| Screenshots | `store/images/1-…png` to `5-…png`, in that order |
| Small promo tile | `store/images/promo-440x280.png` |
| Homepage URL | https://github.com/eridtroqe/fol |
| Support URL | https://github.com/eridtroqe/fol/issues |

## Privacy

**Single purpose**

> fol translates the speech and captions of videos on Facebook, Instagram, TikTok and YouTube into the user's language and shows the translation as subtitles over the video.

**Permission justifications**

| Permission | Justification |
| --- | --- |
| `storage` | Saves the user's settings (language, subtitle theme and size) and the state of the model download. |
| `offscreen` | Speech recognition and translation run on the user's device with WebAssembly and WebGPU. An offscreen document keeps the models loaded between videos, which a service worker can't do. |
| `webRequest` | Facebook and Instagram stream a video's sound as a separate file. fol reads the addresses of requests to fbcdn.net and cdninstagram.com to find the audio file of the video the user wants translated. It only observes: no request is blocked or changed. |
| Host permissions | facebook.com, instagram.com, tiktok.com and youtube.com: find the videos, show the Translate button and draw the subtitles. fbcdn.net and cdninstagram.com: download the audio file or captions of a video to translate it on the device. |

**Remote code:** No, I am not using remote code.

> All JavaScript and WebAssembly is in the package. fol downloads machine learning models (ONNX weights, tokenizers and their configuration) from huggingface.co. They are data, not code, and each is fixed to one revision.

**Data usage:** tick **Website content** only. fol reads the captions and sound of videos on the page. Google's
[user data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) asks for this to be
disclosed even though it stays on the device. Then tick the three statements: data is not sold, not used for anything
else, and not used for credit or lending.

**Privacy policy URL:** https://eridtroqe.github.io/fol/privacy.html

## Distribution

Free, public, all regions. The dashboard also asks whether the publisher is a trader. That is the publisher's own
decision: a trader's name, address and phone number are shown on the listing
([Google's explanation](https://developer.chrome.com/docs/webstore/program-policies/trader-verification-faq)).
