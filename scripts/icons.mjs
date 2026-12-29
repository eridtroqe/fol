// Draws extension/icons/*.png from store/icon.svg. Run after changing it: node scripts/icons.mjs
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = new URL("..", import.meta.url);
const svg = fs.readFileSync(new URL("store/icon.svg", root), "utf8");
const browser = await chromium.launch();
const page = await browser.newPage();
for (const size of [16, 32, 48, 128]) {
  const pad = size === 128 ? 16 : 0; // the Chrome Web Store wants a 96 px picture inside 128
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>body{margin:${pad}px}svg{display:block;width:${size - 2 * pad}px}</style>${svg}`);
  await page.screenshot({ path: fileURLToPath(new URL(`extension/icons/icon${size}.png`, root)), omitBackground: true });
}
await browser.close();
