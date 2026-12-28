// Smoke test: loads the unpacked extension in Chromium, serves fake
// Facebook/Instagram/TikTok/YouTube pages with <video> tags, and checks detection,
// the translate button and the settings page. Run: node tests/smoke.js
const { chromium } = require('playwright');
const path = require('path'); const os = require('os'); const fs = require('fs');
const ext = path.resolve(__dirname, '../extension');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fol-'));
(async () => {
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false, args: ['--headless=new', '--mute-audio', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  console.log('ext id', id);
  const html = (n) => `<html><body><div data-e2e="feed-video"><video width="400" height="600"></video></div>
    <script>setTimeout(()=>{const d=document.createElement('div');d.innerHTML='<video width="400" height="600"></video><video width="40" height="40"></video>';document.body.appendChild(d)},800)</script></body></html>`;
  const ytHtml = `<html><body><div id="movie_player" class="html5-video-player" style="position:relative;width:640px;height:360px"><video width="640" height="360"></video></div></body></html>`;
  await ctx.route(/https:\/\/www\.(tiktok|instagram|facebook)\.com\/.*/, r => r.fulfill({ contentType: 'text/html', body: html() }));
  await ctx.route(/https:\/\/www\.youtube\.com\/.*/, r => r.fulfill({ contentType: 'text/html', body: ytHtml }));
  for (const site of ['tiktok','instagram','facebook','youtube']) {
    const page = await ctx.newPage();
    await page.goto(site === 'youtube' ? 'https://www.youtube.com/watch?v=abcdefghijk' : `https://www.${site}.com/`);
    await page.waitForTimeout(1800);
    const r = await page.evaluate(() => ({
      tagged: [...document.querySelectorAll('video')].map(v => v.dataset.folPlatform || null),
      buttons: [...document.querySelectorAll('.fol-button')].map(b => b.textContent),
    }));
    console.log(site, JSON.stringify(r));
    if (site !== 'youtube') { // two videos get a button, the tiny one doesn't
      const want = JSON.stringify({ tagged: [site, site, null], buttons: ['Translate → EN', 'Translate → EN'] });
      if (JSON.stringify(r) !== want) throw new Error(`${site}: expected ${want}`);
    } else {
      const inPlayer = await page.evaluate(() => !!document.querySelector('.html5-video-player > .fol-overlay'));
      if (r.tagged[0] !== 'youtube' || r.buttons.length !== 1 || !inPlayer) throw new Error('YouTube player not detected');
    }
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
  const saved = await sw.evaluate(() => chrome.storage.sync.get(null));
  console.log('saved', JSON.stringify(saved));
  if (saved.targetLanguage !== 'sq') throw new Error('the settings page did not save the language');
  const p2 = ctx.pages().find(p => p.url().includes('instagram'));
  const button = await p2.textContent('.fol-button');
  console.log('instagram button after change:', button);
  if (button !== 'Translate → SQ') throw new Error('open pages did not follow the language change');
  await ctx.close();
})().catch(e => { console.error(e); process.exit(1); });
