/* Sample the real short-tap timeline, independent of the test machine's frame rate. */
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const server = require('../scripts/preview_endfield_settings.cjs');

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/?models=masonry`);
    await page.waitForFunction(() => window.__ready);
    await page.evaluate(() => {
      savedApiKeyPresent = true;
      refreshApiKeyGates();
      // Observe after the shared capture handler, without firing any business action.
      document.addEventListener('click', e => {
        const b = e.target.closest('[data-tap-probe]');
        if (!b) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const a = b.getAnimations({subtree:true}).find(a => a.id === 'cft-button-tap');
        if (a) { a.pause(); a.currentTime = 0; }
      }, true);
    });
    for (const [name, selectors] of [
      ['settings', ['#btnSaveSettings', '#btnTestApi', '#openLogs', '.settings-tab:not(.active)']],
      ['models', ['.ef-model-icon-strip button:enabled']],
      ['download', ['#urlRows button.icon-btn:visible:enabled']]
    ]) {
      await page.evaluate(n => switchPage(n), name);
      await page.waitForTimeout(400);
      for (const selector of selectors) {
        const b = page.locator(selector).first();
        await b.evaluate(el => el.dataset.tapProbe = '');
        await b.hover();
        await page.waitForTimeout(220);
        const box = await b.boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForTimeout(200); // let any :active transitions settle
        const samples = await b.evaluate(el => {
          const a = el.getAnimations({subtree:true}).find(a => a.id === 'cft-button-tap');
          if (!a) return null;
          const css = getComputedStyle(a.effect.target);
          const frames = [0,16,32,48,80,160].map(t => {
            a.currentTime = t;
            return [+css.scale, +css.opacity];
          });
          a.cancel();
          delete el.dataset.tapProbe;
          return {duration:a.effect.getTiming().duration, frames};
        });
        assert(samples, 'No tap: ' + selector);
        assert.equal(samples.duration, 160);
        const [start, first, second, dip, release, end] = samples.frames;
        assert.deepEqual(dip, [.88,.75], selector + ' should bottom out at 48ms');
        assert(first[0] <= .94 && second[0] <= .94 && release[0] > dip[0], selector);
        assert.deepEqual(start, end, selector + ' should return to hover');
        assert.deepEqual(await b.boundingBox(), box, selector);
        console.log('PASS', selector);
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
})().catch(e => { console.error(e); server.close(); process.exitCode = 1; });
