/* Real startup poster + production settings. Never read an installed user's profile. */
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const server = require('../scripts/preview_endfield_settings.cjs');

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1272, height:789}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(6000);
    const url = 'http://127.0.0.1:' + server.address().port;
    // Use just the fake bridge, without the preview's second navigation.
    const boot = (await (await page.request.get(url + '/__preview/boot.js')).text())
      .split('const previewReady=')[0] + '\nfixtureCfg.onboarding_done=true;';
    await page.route('**/__preview/boot.js', route => route.fulfill({contentType:'text/javascript', body:boot}));
    let resume;
    const delay = new Promise(resolve => { resume = resolve; });
    await page.route('**/endfield.js', async route => { await delay; await route.continue(); });
    await page.goto(url, {waitUntil:'commit'});
    try {
      await page.waitForFunction(() => window.__ready && document.querySelector('#settingsSearch'));
      assert(await page.locator('#startupStage').isVisible(), 'theme scripts still loading');
      await page.keyboard.press('Tab');
      assert(!await page.evaluate(() => !!document.activeElement.closest('.nav-wrap, main.content')),
        'keyboard must not reach covered controls');
    } finally { resume(); }
    await page.waitForLoadState('domcontentloaded');
    await page.locator('#startupStage').waitFor({state:'hidden'});
    await page.locator('#settingsSearch').fill('代理');
    assert(await page.locator('#settingsSearch').evaluate(el => document.activeElement === el));
    await page.unroute('**/endfield.js');

    // Exercise the same file: entry point as WebView2, delaying native confirmation.
    const file = pathToFileURL(path.join(__dirname, '../web/index.html')).href;
    await page.addInitScript({content:boot + '\nfixtureCfg.integrated_titlebar=!location.search;'});
    for (const integrated of [true,false]) {
      await page.goto(file + (integrated ? '' : '?standard'));
      await page.locator('#startupStage').waitFor({state:'hidden'});
      await page.evaluate(() => document.fonts.ready);
      const search = page.locator('#settingsSearch');
      const initial = await search.boundingBox();
      await page.evaluate(integrated => syncWindowControls({integrated}), integrated);
      assert.deepEqual(await search.boundingBox(), initial, 'heading height must not change');
      await page.evaluate(() => syncWindowControls({integrated:false}));
      assert.equal(await page.locator('#page-settings .title-row').evaluate(el => el.offsetHeight), 48,
        'native fallback must override the initial reservation');
    }
    assert.deepEqual(errors, []);
    console.log('PASS settings startup: early bridge, keyboard, native and standard caption, fallback');
  } finally { await browser.close(); server.close(); }
})().catch(error => { console.error(error); server.close(); process.exitCode = 1; });
