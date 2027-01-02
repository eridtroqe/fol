<img src="store/icon.svg" width="72" alt="">

# fol

**Subtitles in English, Italian or Albanian for videos on Facebook, Instagram,
TikTok and YouTube, made on your own computer.**

*Fol* means "speak" in Albanian. It is a Chrome extension: press
**Translate → SQ** (or IT, or EN) on a video, and fol writes down what is said
and shows it as subtitles in your language.

![An English video about a new bridge: Translate is pressed, and Albanian subtitles appear](store/images/demo.gif)

*This demo video was translated beforehand. The first time, a video waits while
fol translates its next part.*

- **Private.** Speech recognition (Whisper) and translation run inside the
  browser. Audio and captions are never sent to a translation service, and there
  is no account, tracking or ads. See the [privacy policy](https://eridtroqe.github.io/fol/privacy.html).
- **English, Italian and Albanian**, in any direction. fol recognizes which one is
  spoken.
- **Works with or without captions.** If a video has captions, fol translates
  those; if not, it listens to the speech.
- **Keeps up with reels.** On TikTok, Instagram and Facebook, the next reels the
  site has loaded are translated while you watch.
- **Easy to read.** Large, bold, high-contrast subtitles in Atkinson
  Hyperlegible, in three themes and three sizes.

## Install

**Works in Chrome, Edge, Brave, Opera and Vivaldi.** Firefox isn't supported yet.

fol isn't in the Chrome Web Store yet. To run it from this repository you need
[Node.js](https://nodejs.org) and one of these browsers (Chrome 116 or later):

1. Download the code and its model runtime:
   ```bash
   git clone https://github.com/eridtroqe/fol.git
   cd fol
   npm install
   ```
2. Open `chrome://extensions`, switch on **Developer mode**, click
   **Load unpacked** and choose the `extension/` folder.
3. Open a video on one of the four sites and press **Translate**.

**The first time, fol downloads its models, about 1 GB in all.** Your browser
keeps them, so later videos don't wait for a download.

## More

- [How it works](docs/how-it-works.md): each site, the models, speed, code layout
- Run the tests with `npm test` (needs ffmpeg and openssl, and
  `npx playwright install chromium` once first)
- [Report a problem or suggest something](https://github.com/eridtroqe/fol/issues)

## License

[MIT](LICENSE). The bundled libraries, font and downloaded models have
[their own licenses](extension/THIRD_PARTY_LICENSES.txt).

fol is an independent project, not affiliated with Meta, TikTok or Google.
