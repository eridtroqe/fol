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
  await ctx.route(/https:\/\/www\.(tiktok|facebook)\.com\/.*/, r => r.fulfill({ contentType: 'text/html', body: html() }));
  // Instagram (seen 2026-12-30): the video sits in same-size boxes with their own
  // stacking order, under a click layer as big as the video; a post has a header above.
  const igPost = `<article><header style="height:60px">name</header><div style="width:400px"><div style="position:relative;z-index:0;width:400px;height:600px">
    <div style="position:relative;z-index:0;height:100%"><div style="height:100%"><video style="display:block;width:100%;height:100%"></video></div></div>
    <div role="button" class="cover" style="position:absolute;inset:0" onclick="window.siteClicks=(window.siteClicks||0)+1"></div></div></div></article>`;
  const igHtml = `<html><body>${igPost}${igPost}<video width="40" height="40"></video></body></html>`;
  await ctx.route(/https:\/\/www\.instagram\.com\/.*/, r => r.fulfill({ contentType: 'text/html', body: igHtml }));
  // A post with a photo, a video and another photo, in a frame that shows one at a time.
  const photo = '<div style="flex:none;width:400px;height:600px"></div>';
  const igSlides = `<html><body><div style="width:400px;height:600px;overflow:hidden"><div id="row" style="display:flex;width:400px;height:600px">
    ${photo}<div style="flex:none;width:400px;height:600px"><video style="display:block;width:100%;height:100%"></video></div>${photo}</div></div></body></html>`;
  await ctx.route('https://www.instagram.com/p/slides/', r => r.fulfill({ contentType: 'text/html', body: igSlides }));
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
    if (site === 'instagram') { // a real click must reach the button, not Instagram's layer over the video
      const box = await page.locator('.fol-button').first().boundingBox();
      const video = await page.locator('video').first().boundingBox();
      if (box.y < video.y || box.y > video.y + 40) throw new Error('instagram: the button is not at the top of the video');
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(300);
      const said = await page.locator('.fol-subtitles').first().textContent();
      if (!said || await page.evaluate(() => window.siteClicks)) throw new Error('instagram: the click did not reach the button');
      await page.mouse.click(video.x + 200, video.y + 300);
      if (await page.evaluate(() => window.siteClicks) !== 1) throw new Error('instagram: clicks beside the button must still reach the site');
      await page.locator('.fol-button').first().click();
      const covered = await page.evaluate(({ x, y }) => { // the site's own pop-ups stay on top
        const popup = document.createElement('div');
        popup.style.cssText = 'position:fixed;inset:0;z-index:1';
        document.body.append(popup);
        const top = document.elementFromPoint(x, y);
        popup.remove();
        return top === popup;
      }, { x: box.x + 5, y: box.y + 5 });
      if (!covered) throw new Error("instagram: the button shows through the site's pop-ups");
    }
    if (site==='tiktok') {
      await page.click('.fol-button');
      await page.waitForTimeout(500);
      console.log('subtitle msg:', await page.textContent('.fol-subtitles'));
    }
  }
  const slides = await ctx.newPage();
  await slides.goto('https://www.instagram.com/p/slides/');
  await slides.waitForSelector('.fol-button', { state: 'attached' });
  for (const slide of [0, 1, 2]) { // the button moves with its video, and isn't left on a photo
    const off = await slides.evaluate((slide) => {
      document.getElementById('row').style.transform = `translateX(${-400 * slide}px)`;
      return document.querySelector('.fol-button').getBoundingClientRect().left - document.querySelector('video').getBoundingClientRect().left;
    }, slide);
    if (off < 0 || off > 40) throw new Error(`instagram: on slide ${slide + 1} the button is ${off}px from its video`);
  }
  await slides.close();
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
