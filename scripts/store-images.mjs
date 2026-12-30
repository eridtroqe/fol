// Makes the pictures for the Chrome Web Store and the README, in store/images/:
// five screenshots (1280x800), the promo tile (440x280) and demo.gif.
//
// They show the real extension, loaded in Chromium, on a page of our own (no
// site's design is copied) with a drawn video that speaks the sentences of
// extension/audio/test/fixtures. The subtitles are those sentences as the
// fixtures' README gives them in each language, saved into fol's storage first:
// fol then shows them as for a video it has already translated, so no model
// needs to be downloaded, and the demo doesn't show the wait of a first time.
//
// Needs ffmpeg and Playwright's Chromium. Run: npm run store-images
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = path.join(root, "extension");
const out = path.join(root, "store", "images");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "fol-store-"));
fs.mkdirSync(out, { recursive: true });

const SENTENCES = {
  en: ["Good morning everyone, today we talk about the new bridge in the city.", "The bridge will open next week and it will be free for everyone."],
  it: ["Buongiorno a tutti, oggi parliamo del nuovo ponte della città.", "Il ponte sarà aperto la prossima settimana e sarà gratuito per tutti."],
  sq: ["Mirëmëngjes të gjithëve, sot flasim për urën e re të qytetit.", "Ura do të hapet javën e ardhshme dhe do të jetë falas për të gjithë."]
};
// When each sentence is spoken in the fixture, in seconds.
const TIMES = { en: [[0.2, 4.4], [5, 9.6]], it: [[0.2, 4.3], [4.9, 10.2]] };
const FPS = 15;

// ---- the drawn video: a bridge at dusk
function drawScene(c, w, h, t) {
  const horizon = h * 0.62, u = Math.min(w, h) / 720;
  const sky = c.createLinearGradient(0, 0, 0, horizon);
  for (const [at, colour] of [[0, "#1d2a5c"], [0.5, "#8b5a8c"], [0.8, "#f08a5d"], [1, "#ffd08a"]]) sky.addColorStop(at, colour);
  c.fillStyle = sky; c.fillRect(0, 0, w, horizon);
  const sunX = w * 0.68, sunY = horizon - 70 * u;
  const glow = c.createRadialGradient(sunX, sunY, 0, sunX, sunY, 260 * u);
  glow.addColorStop(0, "rgba(255,240,190,.95)"); glow.addColorStop(0.2, "rgba(255,214,140,.6)"); glow.addColorStop(1, "rgba(255,190,120,0)");
  c.fillStyle = glow; c.fillRect(0, 0, w, horizon);
  c.fillStyle = "rgba(255,225,205,.22)";
  for (const [x, y, r] of [[0.15, 0.2, 90], [0.5, 0.12, 120], [0.88, 0.27, 80]]) {
    const cx = ((x * w + t * 9 * u) % (w * 1.3)) - w * 0.1;
    c.beginPath(); c.ellipse(cx, y * h, r * u * 1.6, r * u * 0.16, 0, 0, 7); c.fill();
    c.beginPath(); c.ellipse(cx + 60 * u, y * h + 16 * u, r * u * 1.1, r * u * 0.12, 0, 0, 7); c.fill();
  }
  // hills and the city
  c.fillStyle = "#5a3f6b"; c.beginPath(); c.moveTo(0, horizon);
  for (let x = 0; x <= w; x += 8) c.lineTo(x, horizon - (46 + 28 * Math.sin(x / (170 * u)) + 15 * Math.sin(x / (61 * u))) * u);
  c.lineTo(w, horizon); c.fill();
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let x = 0; x < w; ) {
    const bw = (22 + rnd() * 34) * u, bh = (24 + rnd() * 74) * u;
    c.fillStyle = "#33284f"; c.fillRect(x, horizon - bh, bw, bh);
    c.fillStyle = "rgba(255,221,130,.75)";
    for (let wy = horizon - bh + 8 * u; wy < horizon - 8 * u; wy += 12 * u) for (let wx = x + 5 * u; wx < x + bw - 6 * u; wx += 9 * u) if (rnd() > 0.6) c.fillRect(wx, wy, 3.5 * u, 5 * u);
    x += bw + rnd() * 5 * u;
  }
  // water
  const water = c.createLinearGradient(0, horizon, 0, h);
  water.addColorStop(0, "#c9705f"); water.addColorStop(0.35, "#5c4677"); water.addColorStop(1, "#141b3d");
  c.fillStyle = water; c.fillRect(0, horizon, w, h - horizon);
  for (let i = 0; i < 70; i++) {
    const y = horizon + ((i * 37) % 100) / 100 * (h - horizon), near = (y - horizon) / (h - horizon);
    const sunny = i % 2, x = sunny ? sunX + Math.sin(i * 5 + t * 1.3) * (30 + 120 * near) * u : (i * 211 + t * 14 * u) % w;
    c.fillStyle = sunny ? "rgba(255,222,160,.5)" : "rgba(255,255,255,.09)";
    c.fillRect(x, y, (26 + 60 * near) * u, (1.5 + 2.5 * near) * u);
  }
  // the bridge
  const deck = horizon - 34 * u, top = horizon - 300 * u, towers = w > h ? [w * 0.27, w * 0.73] : [w * 0.16, w * 0.84];
  const cable = (x) => {
    const [a, b] = towers;
    if (x < a) return top + (deck - top) * Math.pow((a - x) / (a + 60 * u), 1.1);
    if (x > b) return top + (deck - top) * Math.pow((x - b) / (w - b + 60 * u), 1.1);
    const m = (2 * x - a - b) / (b - a); return deck - 18 * u - (deck - 18 * u - top) * m * m;
  };
  c.strokeStyle = "rgba(24,20,44,.75)"; c.lineWidth = 2 * u;
  for (let x = 6 * u; x < w; x += 22 * u) { c.beginPath(); c.moveTo(x, cable(x)); c.lineTo(x, deck); c.stroke(); }
  c.strokeStyle = "#18142c"; c.lineWidth = 6 * u; c.beginPath();
  for (let x = 0; x <= w; x += 4) x ? c.lineTo(x, cable(x)) : c.moveTo(x, cable(x));
  c.stroke();
  c.fillStyle = "#18142c";
  for (const x of towers) {
    c.fillRect(x - 17 * u, top - 14 * u, 11 * u, horizon - top + 50 * u); c.fillRect(x + 6 * u, top - 14 * u, 11 * u, horizon - top + 50 * u);
    for (const y of [0, 0.3, 0.6]) c.fillRect(x - 17 * u, top + (deck - top) * y, 34 * u, 9 * u);
    c.fillRect(x - 30 * u, horizon + 30 * u, 60 * u, 16 * u);
  }
  c.fillRect(0, deck, w, 13 * u);
  for (let i = 0; i < 9; i++) {
    const right = i % 2, x = (((i * 0.137 + (right ? t : -t) * 0.035) % 1) + 1) % 1 * w;
    c.fillStyle = "#18142c"; c.fillRect(x, deck - 8 * u, 21 * u, 8 * u);
    c.fillStyle = right ? "#fff3c4" : "#ff6b57"; c.fillRect(x + 18 * u, deck - 6 * u, 4 * u, 3 * u);
  }
}

async function makeVideo(page, name, lang, w, h) {
  const file = path.join(work, name);
  const audio = path.join(ext, "audio/test/fixtures", lang + ".ogg");
  const seconds = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audio]).toString());
  const ff = spawn("ffmpeg", ["-loglevel", "error", "-y", "-f", "image2pipe", "-c:v", "mjpeg", "-r", String(FPS), "-i", "-", "-i", audio,
    "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "5", "-b:v", "5M", "-g", "15", "-pix_fmt", "yuv420p", "-c:a", "libopus", file], { stdio: ["pipe", "inherit", "inherit"] });
  const closed = new Promise((done, fail) => ff.on("close", (code) => (code ? fail(new Error("ffmpeg " + code)) : done())));
  await page.setContent(`<canvas width="${w}" height="${h}"></canvas><script>${drawScene}</script>`);
  for (let i = 0; i < Math.ceil(seconds * FPS); i++) {
    const url = await page.evaluate(([w, h, t]) => { const k = document.querySelector("canvas"); drawScene(k.getContext("2d"), w, h, t); return k.toDataURL("image/jpeg", 0.92); }, [w, h, i / FPS]);
    ff.stdin.write(Buffer.from(url.split(",")[1], "base64"));
  }
  ff.stdin.end();
  await closed;
  return { file, seconds };
}

// ---- the page around it
const font = fs.readFileSync(path.join(ext, "fonts/atkinson-hyperlegible-latin-700-normal.woff2")).toString("base64");
const css = `@font-face{font-family:A;src:url(data:font/woff2;base64,${font})}*{box-sizing:border-box;margin:0}
  body{height:100vh;overflow:hidden;background:#15161b;color:#fff;font:20px/1.4 Inter,system-ui,sans-serif}
  h1{font:700 42px/1.15 A;text-wrap:balance}p{color:#b9bcc8;margin-top:10px}
  .wide{padding:34px 40px}.wide .player{width:1056px;height:594px;margin:26px auto 0}
  .tall{display:grid;grid-template-columns:1fr 414px;gap:70px;align-items:center;padding:32px 110px}.tall h1{font-size:54px}.tall .player{height:736px}
  .demo{padding:0}.demo .player{width:100vw;height:100vh;border-radius:0}
  .player{position:relative;border-radius:16px;overflow:hidden;background:#000}video{display:block;width:100%;height:100%;object-fit:cover}`;
const pageHtml = ({ layout, title = "", text = "", video }) => `<!doctype html><meta charset="utf-8"><title>fol</title><style>${css}</style>
  <body class="${layout}">${title && `<header><h1>${title}</h1><p>${text}</p></header>`}<div class="player"><video src="/fol-media/${video}" playsinline></video></div>`;

const plain = await chromium.launch();
const canvas = await plain.newPage();
const other = await plain.newPage();
const [wide, tall] = await Promise.all([makeVideo(canvas, "en.webm", "en", 1280, 720), makeVideo(other, "it.webm", "it", 720, 1280)]);
const videos = { "en.webm": { ...wide, lang: "en" }, "it.webm": { ...tall, lang: "it" } };

const ctx = await chromium.launchPersistentContext(path.join(work, "profile"), {
  headless: false, viewport: { width: 1280, height: 800 },
  args: ["--headless=new", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--disable-extensions-except=${ext}`, `--load-extension=${ext}`]
});
const pages = {};
await ctx.route("https://www.facebook.com/**", (route) => {
  const name = new URL(route.request().url()).pathname.split("/").pop();
  if (!videos[name]) return pages[name] ? route.fulfill({ contentType: "text/html", body: pageHtml(pages[name]) }) : route.fulfill({ status: 404 });
  const body = fs.readFileSync(videos[name].file);
  const [, from, to] = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range || "") || [];
  if (from === undefined) return route.fulfill({ contentType: "video/webm", headers: { "accept-ranges": "bytes" }, body });
  const end = to ? Number(to) : body.length - 1;
  return route.fulfill({ status: 206, contentType: "video/webm", headers: { "accept-ranges": "bytes", "content-range": `bytes ${from}-${end}/${body.length}` }, body: body.subarray(Number(from), end + 1) });
});
const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
const extUrl = "chrome-extension://" + sw.url().split("/")[2];

// Save the subtitles as fol does (audio/cache.js), and settings as after setup.
const settings = await ctx.newPage();
await settings.goto(extUrl + "/options/options.html");
await settings.evaluate(async ({ videos, SENTENCES, TIMES }) => {
  const { cachePut } = await import("/audio/cache.js");
  for (const [name, { lang, seconds }] of Object.entries(videos)) {
    const key = `facebook:https://www.facebook.com/fol-media/${name}|auto`;
    const lines = (l, field) => ({ start: 0, end: seconds + 1, [field]: SENTENCES[l].map((text, i) => ({ start: TIMES[lang][i][0], end: TIMES[lang][i][1], text })) });
    await cachePut("transcripts", key, { language: lang, parts: [lines(lang, "segments")] });
    for (const to of ["en", "it", "sq"]) if (to !== lang) await cachePut("translations", key + "|" + to, { sourceLanguage: lang, parts: [lines(to, "cues")] });
  }
}, { videos, SENTENCES, TIMES });
const set = (values) => sw.evaluate((v) => chrome.storage.sync.set(v), values);
// Settings and popup as they look once the models are there: let the download
// this run starts (or fails to, offline) come to an end first.
async function ready() {
  for (let i = 0; i < 100; i++) {
    const state = await sw.evaluate(async () => (await chrome.storage.local.get("modelDownload")).modelDownload?.state);
    if (state === "ready" || state === "failed") break;
    await new Promise((r) => setTimeout(r, 200));
  }
  await sw.evaluate(() => chrome.storage.local.set({ modelDownload: { state: "ready" } }));
}

async function open(name, setup, values) {
  pages[name] = setup;
  await set({ targetLanguage: "sq", subtitleTheme: "gold", subtitleSize: "large", ...values });
  const page = await ctx.newPage();
  await page.goto("https://www.facebook.com/fol/" + name);
  await page.waitForSelector(".fol-button");
  await page.waitForFunction(() => document.querySelector("video").readyState >= 3);
  return page;
}
// Press fol's own button, go to `at` seconds and wait for the subtitle.
async function translated(page, at) {
  await page.click(".fol-button");
  await page.waitForFunction(() => document.querySelector(".fol-overlay").dataset.folMode === "ready");
  await page.evaluate((at) => { const v = document.querySelector("video"); v.pause(); v.currentTime = at; }, at);
  await page.waitForSelector(".fol-subtitles[data-lang]:not(:empty)");
  await page.waitForTimeout(500);
}
const shot = (page, name) => page.screenshot({ path: path.join(out, name) });

let page = await open("albanian", { layout: "wide", title: "Watch videos in your language", text: "Press Translate, and subtitles appear in English, Italian or Albanian.", video: "en.webm" });
await translated(page, 6.5);
await shot(page, "1-albanian-subtitles.png");
await page.close();

page = await open("reel", { layout: "tall", title: "Reels and Shorts too", text: "fol hears that this one is in Italian and shows it in English. Works on Facebook, Instagram, TikTok and YouTube.", video: "it.webm" }, { targetLanguage: "en" });
await translated(page, 2);
await shot(page, "2-reel-italian-to-english.png");
await page.close();

page = await open("large", { layout: "wide", title: "Subtitles you can actually read", text: "Three text sizes and three high-contrast themes, all above WCAG AAA.", video: "en.webm" }, { targetLanguage: "it", subtitleTheme: "blue", subtitleSize: "largest" });
await translated(page, 6.5);
await shot(page, "3-largest-text.png");
await page.close();

// The popup is a page of its own: open it for this tab, and lay it over the page
// where Chrome shows it.
page = await open("popup", { layout: "wide", title: "Change it from the toolbar", text: "Pick the language, the look and the text size.", video: "en.webm" }, { subtitleTheme: "sun" });
await translated(page, 6.5);
await ready();
const tabId = await sw.evaluate(async () => Object.keys(await chrome.storage.session.get(null)).filter((k) => /^tab:/.test(k)).map((k) => Number(k.slice(4))).pop());
const popup = await ctx.newPage();
await popup.setViewportSize({ width: 288, height: 400 });
await popup.addInitScript((id) => { chrome.tabs.query = async () => [{ id }]; }, tabId);
await popup.goto(extUrl + "/popup/popup.html");
await popup.waitForTimeout(500);
const picture = (await popup.screenshot({ fullPage: true, clip: { x: 0, y: 0, width: 288, height: await popup.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height)) } })).toString("base64");
await popup.close();
await page.bringToFront();
await page.evaluate((src) => { const i = new Image(); i.src = "data:image/png;base64," + src; i.style.cssText = "position:fixed;right:40px;top:20px;z-index:2147483647;border-radius:12px;box-shadow:0 12px 48px rgba(0,0,0,.6)"; document.body.append(i); return i.decode(); }, picture);
await shot(page, "4-popup.png");
await page.close();

await set({ targetLanguage: "sq", subtitleTheme: "gold", subtitleSize: "large" });
await ready();
await settings.reload();
await settings.addStyleTag({ content: "main{margin:0 auto!important;border-radius:0!important;min-height:100vh}" });
await settings.waitForTimeout(500);
await shot(settings, "5-settings.png");

// ---- the demo: the video plays, the pointer presses Translate, subtitles follow
page = await open("demo", { layout: "demo", video: "en.webm" });
await page.setViewportSize({ width: 960, height: 540 });
await page.evaluate(() => {
  const p = document.createElement("div");
  p.innerHTML = '<svg width="30" height="30" viewBox="0 0 24 24"><path d="M5 2l14 11-6.5.8 3.7 7-3 1.5-3.6-7.1L5 19.5z" fill="#fff" stroke="#000" stroke-width="1.4"/></svg>';
  p.id = "pointer"; p.style.cssText = "position:fixed;left:480px;top:330px;z-index:2147483647;transition:left .9s,top .9s;pointer-events:none"; document.body.append(p);
});
const frames = [];
const cdp = await ctx.newCDPSession(page);
cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => { frames.push([metadata.timestamp, data]); cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {}); });
await cdp.send("Page.startScreencast", { format: "png", maxWidth: 960, maxHeight: 540 });
await page.evaluate(() => document.querySelector("video").play());
await page.waitForTimeout(400);
await page.evaluate(() => { const b = document.querySelector(".fol-button").getBoundingClientRect(), p = document.getElementById("pointer").style; p.left = b.left + b.width * 0.6 + "px"; p.top = b.top + b.height * 0.5 + "px"; });
await page.waitForTimeout(1100);
await page.click(".fol-button");
await page.waitForTimeout(900);
await page.evaluate(() => { const p = document.getElementById("pointer").style; p.left = "985px"; p.top = "300px"; });
await page.waitForFunction(() => document.querySelector("video").currentTime > 9.4);
await cdp.send("Page.stopScreencast");
// (The first pictures may still have the size the window had before.)
const sizeOf = ([, data]) => { const b = Buffer.from(data.slice(0, 64), "base64"); return b.readUInt32BE(16) + "x" + b.readUInt32BE(20); };
const size = sizeOf(frames.at(-1));
const kept = frames.filter((f) => sizeOf(f) === size);
console.log("demo frames:", kept.length, "of", frames.length, size);
const list = kept.map(([at, data], i) => {
  const file = path.join(work, `f${String(i).padStart(4, "0")}.png`);
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  return `file '${file}'\nduration ${Math.max(0.01, (kept[i + 1] ? kept[i + 1][0] : at + 1) - at).toFixed(3)}`;
});
fs.writeFileSync(path.join(work, "list.txt"), list.join("\n"));
execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", path.join(work, "list.txt"),
  "-vf", "fps=6,hqdn3d=4:3:12:9,scale=640:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none:diff_mode=rectangle", path.join(out, "demo.gif")]);
await ctx.close();

// ---- promo tile: the icon over the drawn scene, no text
await canvas.setViewportSize({ width: 440, height: 280 });
const icon = fs.readFileSync(path.join(root, "store/icon.svg"), "utf8").replace(/<rect[^>]*>/, "").replace('viewBox="0 0 96 96"', 'viewBox="12 14 72 70" width="190" height="185"');
await canvas.setContent(`<style>body{margin:0;overflow:hidden}svg{position:absolute;left:125px;top:52px;filter:drop-shadow(0 6px 18px rgba(0,0,0,.5))}</style>
  <canvas width="440" height="280"></canvas>${icon}<script>${drawScene};drawScene(document.querySelector("canvas").getContext("2d"),440,280,3)</script>`);
await canvas.screenshot({ path: path.join(out, "promo-440x280.png") });
await plain.close();
fs.rmSync(work, { recursive: true, force: true });
for (const f of fs.readdirSync(out)) console.log(f, Math.round(fs.statSync(path.join(out, f)).size / 1000) + " KB");
