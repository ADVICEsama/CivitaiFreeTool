/* Check the offline license in the real About panel with the isolated preview bridge. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const server = require('../scripts/preview_endfield_settings.cjs');
const license = fs.readFileSync(path.resolve(__dirname, '..', 'LICENSE'), 'utf8').trim();

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('https://**/*', r => r.abort());
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.waitForFunction(() => window.__ready && document.querySelector('.ef-preview-note'));
    for (const [width, height, zoom, theme, locale] of [
      [1280, 720, 100, 'dark_endfield', 'zh-CN'],
      [600, 960, 125, 'light_endfield', 'zh-TW'],
      [460, 580, 100, 'dark_endfield', 'en']
    ]) {
      await page.setViewportSize({width, height});
      await page.evaluate(([theme, zoom, locale]) => {
        state.cfg.theme = theme;
        applyUiAppearance();
        applyZoom(zoom);
        CFTI18n.apply(locale);
        document.querySelector('#aboutFloat').click();
      }, [theme, zoom, locale]);
      const body = page.locator('.about-license-text');
      await page.waitForSelector('#aboutDetailsToggle');
      await page.waitForFunction(() => document.querySelector('.about-signal b').textContent === CFTI18n.t('about.license.badge'));
      assert.equal(await body.textContent(), '');
      await page.locator('#aboutDetailsToggle').press('Enter');
      await body.waitFor({state: 'visible'});
      assert.equal((await body.textContent()).trim(), license);
      const summary = page.locator('.about-license-summary');
      assert.equal(await summary.textContent(), await page.evaluate(() => CFTI18n.t('about.license.summary')));
      assert.match(await summary.textContent(), /CFT-PL-2\.0/);
      if (locale === 'zh-CN') {
        assert.match(await summary.textContent(), /免费转载.*网盘.*官方原版/);
        assert.match(await summary.textContent(), /不得分发修改版/);
      }
      await page.waitForTimeout(320);
      await summary.evaluate(el => el.scrollIntoView({block:'start', behavior:'instant'}));
      await page.screenshot({path:'.test_tmp/license-summary-' + locale + '.png'});
      await body.evaluate(el => el.scrollIntoView({block:'start', behavior:'instant'}));
      assert(await page.locator('.about-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await page.screenshot({path:'.test_tmp/license-' + locale + '.png'});
      await page.keyboard.press('Escape');
      await body.waitFor({state:'detached'});
    }
    assert.deepEqual(errors, []);
    console.log('PASS offline LICENSE / localized About / dark, light and narrow windows');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(e => {console.error(e); server.close(); process.exitCode = 1;});
