// Smoke test: loads the unpacked extension in Chromium, serves fake
// Facebook/Instagram/TikTok pages with <video> tags, and checks detection,
// the translate button and the settings page. Run: node tests/smoke.js
const { chromium } = require('playwright');
const path = require('path'); const os = require('os'); const fs = require('fs');
const ext = path.resolve(__dirname, '../extension');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fol-'));
(async () => {
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false, args: ['--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  console.log('ext id', id);
  const html = (n) => `<html><body><div data-e2e="feed-video"><video width="400" height="600"></video></div>
    <script>setTimeout(()=>{const d=document.createElement('div');d.innerHTML='<video width="400" height="600"></video><video width="40" height="40"></video>';document.body.appendChild(d)},800)</script></body></html>`;
  await ctx.route(/https:\/\/www\.(tiktok|instagram|facebook)\.com\/.*/, r => r.fulfill({ contentType: 'text/html', body: html() }));
  for (const site of ['tiktok','instagram','facebook']) {
    const page = await ctx.newPage();
    await page.goto(`https://www.${site}.com/`);
    await page.waitForTimeout(1800);
    const r = await page.evaluate(() => ({
      tagged: [...document.querySelectorAll('video')].map(v => v.dataset.folPlatform || null),
      buttons: [...document.querySelectorAll('.fol-button')].map(b => b.textContent),
    }));
    console.log(site, JSON.stringify(r));
    if (site==='tiktok') {
      await page.click('.fol-button');
      await page.waitForTimeout(500);
      console.log('subtitle msg:', await page.textContent('.fol-subtitles'));
    }
  }
  const state = await sw.evaluate(() => chrome.storage.session.get(null));
  console.log('session', JSON.stringify(state));
  const opt = await ctx.newPage();
  await opt.goto(`chrome-extension://${id}/options/options.html`);
  await opt.selectOption('#targetLanguage', 'sq');
  await opt.waitForTimeout(300);
  console.log('saved', JSON.stringify(await sw.evaluate(() => chrome.storage.sync.get(null))));
  const p2 = ctx.pages().find(p => p.url().includes('tiktok'));
  console.log('tiktok button after change:', await p2.textContent('.fol-button'));
  await ctx.close();
})().catch(e => { console.error(e); process.exit(1); });
