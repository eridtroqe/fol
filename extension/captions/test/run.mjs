// End-to-end check of the caption overlay on a local mock page.
// Needs: Chromium + playwright (pre-installed in CI images), ffmpeg, xvfb-run on Linux.
// Run: xvfb-run -a node extension/captions/test/run.mjs
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const here = path.dirname(fileURLToPath(import.meta.url));
const captionsDir = path.dirname(here);

// Build a throwaway extension: real caption files + test manifest/worker.
const extDir = fs.mkdtempSync(path.join(os.tmpdir(), "fol-ext-"));
for (const f of ["sites.js", "content.js", "translate.js", "overlay.css"]) fs.copyFileSync(path.join(captionsDir, f), path.join(extDir, f));
fs.copyFileSync(path.join(here, "test-background.js"), path.join(extDir, "test-background.js"));
fs.copyFileSync(path.join(here, "manifest.test.json"), path.join(extDir, "manifest.json"));

const clip = path.join(extDir, "clip.webm");
execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=15:duration=6", "-c:v", "libvpx", "-b:v", "200k", clip]);

const files = { "/": ["page.html", "text/html"], "/captions.vtt": ["captions.vtt", "text/vtt"] };
const server = http.createServer((req, res) => {
  if (req.url === "/clip.webm") { res.writeHead(200, { "content-type": "video/webm" }); return res.end(fs.readFileSync(clip)); }
  const f = files[req.url];
  if (!f) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": f[1] });
  res.end(fs.readFileSync(path.join(here, f[0])));
}).listen(0);
const port = server.address().port;

const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "fol-prof-")), {
  headless: false,
  args: ["--headless=new", "--mute-audio", `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, "--autoplay-policy=no-user-gesture-required"],
  viewport: { width: 900, height: 800 },
});
let failures = 0;
const check = (ok, msg) => { console.log((ok ? "PASS " : "FAIL ") + msg); if (!ok) failures++; };

try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker");
  await sw.evaluate(() => chrome.storage.sync.set({ targetLanguage: "sq", hideOriginalCaptions: false }));

  const page = await ctx.newPage();
  await page.goto(`http://localhost:${port}/`);

  const overlays = () => page.$$eval(".fol-sub-overlay", (els) => els.map((e) => ({
    hidden: e.hidden, text: e.textContent, rect: e.getBoundingClientRect().toJSON(),
  })));

  // DOM captions: overlay A should show translated changing lines, never the static title.
  const seenA = new Set();
  const seenB = new Set();
  for (let t = 0; t < 40; t++) {
    await page.waitForTimeout(250);
    for (const o of await overlays()) {
      if (o.hidden || !o.text) continue;
      (o.rect.top < 300 ? seenA : seenB).add(o.text);
    }
  }
  console.log("player A overlay texts:", [...seenA]);
  console.log("player B overlay texts:", [...seenB]);
  check([...seenA].some((t) => /^\[sq\] (Welcome to my kitchen|Today we cook pasta|Add some salt|Hello everyone)$/.test(t)), "DOM caption translated and shown over player A");
  check(![...seenA, ...seenB].some((t) => /Static title|likes/.test(t)), "static title / like count never picked up as captions");
  check([...seenB].some((t) => /^\[sq\] (Good morning|This is a track caption|See you soon)$/.test(t)), "text-track caption translated and shown over player B");

  // Overlay sits inside its video's box.
  const geo = await page.evaluate(() => {
    const v = document.getElementById("va").getBoundingClientRect();
    const o = [...document.querySelectorAll(".fol-sub-overlay")].find((e) => !e.hidden && e.getBoundingClientRect().top < 300);
    const r = o && o.querySelector(".fol-sub-text").getBoundingClientRect();
    return r && { inside: r.left >= v.left - 1 && r.right <= v.right + 1 && r.top >= v.top && r.bottom <= v.bottom, cap: document.getElementById("cap").getBoundingClientRect().top, bottom: r.bottom };
  });
  check(geo && geo.inside, "player A subtitle drawn inside the video");
  check(geo && geo.bottom <= geo.cap, "translated line sits above the original caption");

  // Hide original captions.
  await sw.evaluate(() => chrome.storage.sync.set({ hideOriginalCaptions: true }));
  await page.waitForTimeout(1500);
  const hidden = await page.evaluate(() => ({
    dom: getComputedStyle(document.getElementById("cap").closest(".x1a2b3")).opacity === "0" || getComputedStyle(document.getElementById("cap")).opacity === "0",
    track: document.getElementById("vb").textTracks[0].mode,
  }));
  check(hidden.dom, "original DOM caption hidden when hideOriginalCaptions is on");
  check(hidden.track === "hidden", "native track rendering hidden when hideOriginalCaptions is on (mode=" + hidden.track + ")");

  // Language switch re-translates.
  await sw.evaluate(() => chrome.storage.sync.set({ targetLanguage: "it" }));
  await page.waitForTimeout(2500);
  const after = (await overlays()).filter((o) => !o.hidden).map((o) => o.text);
  check(after.length > 0 && after.every((t) => t.startsWith("[it] ")), "switching language re-translates: " + JSON.stringify(after));

  await page.screenshot({ path: path.join(os.tmpdir(), "fol-captions-test.png") });

  // LibreTranslate is used when configured.
  await sw.evaluate(() => chrome.storage.sync.set({ libreTranslateUrl: "https://lt.example.org/" }));
  await page.waitForTimeout(2500);
  const lt = (await overlays()).filter((o) => !o.hidden).map((o) => o.text);
  check(lt.length > 0 && lt.every((t) => t.startsWith("[lt:it] ")), "LibreTranslate used when libreTranslateUrl is set: " + JSON.stringify(lt));

  // Empty input is handled without throwing.
  const rej = await sw.evaluate(() => new Promise((r) => {
    const res = self.FOL_CAPTIONS_TRANSLATE.translateMany([], "sq").then(() => "ok");
    r(res);
  }));
  check(rej === "ok", "empty text list handled without throwing");

  // Turning subtitles off removes overlays.
  await sw.evaluate(() => chrome.storage.sync.set({ showSubtitles: false }));
  await page.waitForTimeout(800);
  check((await overlays()).length === 0, "overlays removed when showSubtitles is off");

} finally {
  await ctx.close();
  server.close();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
