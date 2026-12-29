/* The same integrated caption and application zoom as the desktop host. */
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const server = require('../scripts/preview_endfield_settings.cjs');

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch();
  try {
    const fixture = await fetch('http://127.0.0.1:' + server.address().port + '/__preview/boot.js');
    const boot = (await fixture.text()).split('const previewReady=')[0];
    const file = pathToFileURL(path.join(__dirname, '../web/index.html')).href;
    for (const [width,height,zoom,theme] of [
      [980,720,125,'light'], [620,760,100,'dark'], [480,715,125,'light'],
      [1440,900,80,'light'], [1920,1080,150,'dark']
    ]) {
      const page = await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.setDefaultTimeout(5000);
      const cfg = {default_page:'settings',onboarding_done:true,integrated_titlebar:true,
        theme:theme + '_endfield',ui_zoom:zoom};
      await page.addInitScript({content:boot + '\nObject.assign(fixtureCfg,' + JSON.stringify(cfg) + ');'});
      await page.goto(file);
      await page.locator('#startupStage').waitFor({state:'hidden'});
      await page.evaluate(() => document.fonts.ready);
      const box = s => page.locator(s).first().boundingBox();
      const near = (a,b,what) => assert(Math.abs(a-b) < 1, what + ': ' + a + ' vs ' + b);
      const center = b => b.x + b.width/2;
      const search = await box('#settingsSearch');
      await page.evaluate(() => syncWindowControls({integrated:true,maximized:false}));
      assert.deepEqual(await box('#settingsSearch'),search);
      const caption = await box('#windowControls');
      const language = page.locator('#settingsLanguagePicker .ef-select-trigger');
      const trigger = await language.boundingBox();
      const logs = await box('#openLogs');
      const rail = await box('.settings-nav');
      assert(Math.min(trigger.y,logs.y) >= caption.y+caption.height, 'native caption clearance');
      near(logs.x+logs.width,rail.x+rail.width,'log action right edge');
      near(logs.height,trigger.height,'consistent tools');
      assert(await language.locator('span').evaluate(el => el.scrollWidth <= el.clientWidth+1),
        'bilingual language must fit');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1));
      if (width <= 980) {
        const axis = center(await box('#navTabs .nav-tab'));
        near(center(await box('.nav-logo')),axis,'logo');
        near(center(await box('#aboutFloat svg')),axis,'about');
      }
      const icon = page.locator('label[for=settingsSearch]');
      const hit = await icon.boundingBox();
      assert(hit.x >= search.x-1 && hit.x+hit.width <= search.x+search.width,
        'search icon must be inside the field');
      near(hit.y+hit.height/2,search.y+search.height/2,'search icon axis');
      assert(Math.min(trigger.y,logs.y)-caption.y-caption.height >= 8, 'window gap');
      assert(rail.y-Math.max(trigger.y+trigger.height,logs.y+logs.height) >= 10, 'rail gap');
      await icon.click();
      assert(await page.locator('#settingsSearch').evaluate(el => document.activeElement === el));
      const input = page.locator('#settingsForm input[data-key=api_key]');
      const eye = page.locator('#settingsForm [data-eye=api_key]');
      const key = await input.boundingBox(), reveal = await eye.boundingBox();
      const directory = await box('#settingsForm [data-key=download_dir]');
      near(key.y,reveal.y,'key top');
      near(key.height,reveal.height,'key height');
      near(key.x+key.width,reveal.x,'field divider');
      near(reveal.x+reveal.width,directory.x+directory.width,'right edge');
      await input.focus();
      await page.keyboard.press('Tab');
      assert(await eye.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
      await page.keyboard.press('Space');
      assert.equal(await input.getAttribute('type'),'text');
      await page.keyboard.press('Enter');
      assert.equal(await input.getAttribute('type'),'password');
      await language.focus();
      await page.keyboard.press('Enter');
      await page.locator('#efSettingsSelectMenu').waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#efSettingsSelectMenu').count(),0);
      assert.deepEqual(errors,[]);
      console.log('PASS',width,height,zoom,theme);
      await page.close();
    }
  } finally { await browser.close(); server.close(); }
})().catch(error => { console.error(error); server.close(); process.exitCode = 1; });
