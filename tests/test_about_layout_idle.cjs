/* Synthetic fixture only: desktop regression, zoom, modal occlusion and resume. */
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const server = require('../scripts/preview_endfield_settings.cjs');

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: .5 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + server.address().port + '/?models=masonry');
    await page.waitForFunction(() => window.__ready && document.querySelector('.ef-preview-note'));
    const terrain = page.locator('#efTerrain canvas');
    const draws = () => terrain.getAttribute('data-draws');
    await page.waitForFunction(() => document.querySelector('#efTerrain canvas').dataset.mapSettled === 'true');
    await page.evaluate(() => document.querySelector('#aboutFloat').click());
    await page.waitForSelector('.about-character');
    const frozen = await draws();
    await page.mouse.move(120, 230);
    await page.waitForTimeout(400);
    assert.equal(await draws(), frozen);
    for (const [width, height, zoom, theme, layout] of [
      [1280, 720, 150, 'light_endfield', 'wide'], [1024, 768, 125, 'dark_endfield', 'classic'],
      [1280, 720, 100, 'dark_endfield', 'wide'], [1024, 768, 100, 'light_endfield', 'classic'],
      [2560, 1392, 110, 'dark_endfield', 'wide'], [3440, 1440, 125, 'light_endfield', 'wide'],
      [1440, 900, 80, 'light_endfield', 'classic'], [1517, 640, 110, 'dark_endfield', 'wide'],
      [600, 960, 125, 'light_endfield', 'portrait'], [460, 480, 100, 'dark_endfield', 'tiny']
    ]) {
      await page.setViewportSize({width, height});
      await page.evaluate(([theme, zoom]) => {
        state.cfg.theme = theme;
        applyUiAppearance();
        applyZoom(zoom);
      }, [theme, zoom]);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(250);
      const metrics = await page.evaluate(() => {
        const rect = name => document.querySelector('.about-' + name).getBoundingClientRect();
        const scroll = document.querySelector('.about-scroll');
        return {
          art: rect('stage'), copy: rect('poster-copy'), heading: rect('poster-caption'),
          close: rect('close'), ok: document.querySelector('#aboutOk').getBoundingClientRect(),
          buttons: [...document.querySelectorAll('.about-action-base')].map(el=>el.getBoundingClientRect()),
          misaligned: [...document.querySelectorAll('.about-action-base > button')].filter(button => {
            const box = button.getBoundingClientRect();
            const label = button.querySelector('.ef-action-caption').getBoundingClientRect();
            const icon = button.querySelector('.ef-action-circle').getBoundingClientRect();
            return Math.abs(label.x + label.width / 2 - box.x - box.width / 2) > 1 ||
              Math.abs(label.y + label.height / 2 - box.y - box.height / 2) > 1 ||
              (icon.width && (icon.left < label.right || icon.right > box.right));
          }).map(button => button.id),
          scrollGap: scroll.scrollHeight - scroll.clientHeight,
          overflow: scroll.scrollWidth - scroll.clientWidth,
        };
      });
      const { art, copy, heading, close, overflow } = metrics;
      const tag = width + 'x' + height + '-' + zoom;
      await page.screenshot({path: '.test_tmp/about-' + tag + '.png'});
      assert(overflow <= 1 && close.right <= width + 1 && close.top >= 0, tag);
      assert.deepEqual(metrics.misaligned, [], tag);
      if (layout === 'classic' || layout === 'wide') assert(metrics.scrollGap <= 1, tag);
      if (layout === 'classic') {
        assert(copy.right <= art.left && heading.right <= art.left, tag);
        assert(heading.top >= copy.bottom && heading.bottom <= height, tag);
        if (width === 1024) {
          const [website, github, report, update, ok] = metrics.buttons;
          assert(website.y === github.y && report.y === update.y && website.bottom <= report.y, tag);
          assert(ok.x >= github.right && ok.y > website.y && ok.y < report.y, tag);
        }
      } else if (layout === 'tiny') {
        assert(art.right <= heading.left && art.bottom <= copy.top, tag);
      } else if (layout === 'portrait') {
        assert(art.bottom <= heading.top && heading.bottom <= copy.top, tag);
      } else {
        assert(art.right <= copy.left && heading.bottom <= copy.top, tag);
        assert(copy.top - heading.bottom < height * .06 && heading.left === copy.left, tag);
        assert(metrics.buttons.every(b => b.y === metrics.buttons[0].y), tag);
        // The poster must fill ordinary widescreens even at a low UI zoom.
        if (width / height < 2) assert(copy.right - art.left >= width * .89, tag);
        assert(art.height >= height * .49 && metrics.ok.height >= height * .06, tag);
      }
      assert(metrics.ok.bottom <= height && metrics.ok.top >= 0, tag);
    }
    await page.keyboard.press('Escape');
    await page.waitForSelector('.about-mask', {state: 'detached'});
    await page.waitForFunction(n => +document.querySelector('#efTerrain canvas').dataset.draws > n, +frozen);
    await page.waitForTimeout(900);
    const idle = await draws();
    await page.waitForTimeout(500);
    assert.equal(await draws(), idle);
    assert.deepEqual(errors, []);
    console.log('About: 10 layouts, modal pause/resume and idle rendering passed');
  } finally {
    await browser.close();
    server.close();
  }
})();
