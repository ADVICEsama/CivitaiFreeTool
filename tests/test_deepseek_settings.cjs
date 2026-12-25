/* Real settings form with the isolated preview bridge. Never send a network translation. */
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const server = require('../scripts/preview_endfield_settings.cjs');

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1440,height:960}});
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://**/*', r => r.abort());
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.waitForFunction(() => window.__ready && document.querySelector('.ef-preview-note'));
    const prompt = '将模型简介译成简体中文，保留标题、段落、缩进和列表。\n\n版本、文件名、触发词及 <code> 标签内容原样保留。';
    await page.evaluate(value => {
      const original = api.call.bind(api);
      api.call = async (method, ...args) => {
        if (method === 'test_translation_service') {
          window.tested = args[0];
          return {ok:true,text:'你好'};
        }
        return original(method,...args);
      };
      switchPage('settings');
      Object.assign(state.cfg, {translation_provider:'deepseek', deepseek_prompt:value});
      buildSettingsForm();
      showSettingsCategory('translation');
    }, prompt);
    const input = page.locator('#setting-deepseek_prompt');
    const key = page.locator('#setting-deepseek_api_key');
    assert.equal(await key.getAttribute('type'), 'password');
    assert.equal(await input.inputValue(), prompt);
    assert.equal(await page.locator('#setting-translation_model').inputValue(), 'deepseek-flash');
    assert(!await page.locator('#setting-translation_api_key').isVisible());
    assert(!await page.locator('#settings-translation .bd-links').isVisible());
    await key.fill('fixture');
    await input.fill(prompt + '\n不要概括。');
    await page.locator('#btnTestBaidu').click();
    assert.equal(await page.evaluate(()=>window.tested.deepseek_prompt), prompt + '\n不要概括。');
    assert(await page.evaluate(()=>tested.deepseek_api_key === 'fixture' && !('translation_api_key' in tested)));
    await page.evaluate(() => {
      const select = document.querySelector('#setting-translation_provider');
      for (const provider of ['custom','baidu','mymemory','deepseek']) {
        select.value=provider;
        select.dispatchEvent(new Event('change',{bubbles:true}));
        if (provider!=='deepseek' && 'deepseek_api_key' in CFTTranslation.testFields()) throw Error('wrong key');
      }
    });
    await page.locator('#btnSaveSettings').click();
    await page.waitForFunction(()=>typeof fixtureCfg.deepseek_prompt==='string');
    assert.equal(await page.evaluate(()=>fixtureCfg.deepseek_prompt), prompt + '\n不要概括。');
    assert.equal(await input.inputValue(), prompt + '\n不要概括。');
    assert.equal(await input.locator('code').count(), 0);
    for (const [width,height,zoom,theme,locale] of [
      [1440,960,100,'dark_endfield','zh-CN'], [1280,800,80,'light_endfield','en'],
      [640,960,125,'light_endfield','zh-TW'], [780,1060,150,'dark_endfield','de']
    ]) {
      await page.setViewportSize({width,height});
      await page.evaluate(([theme,zoom,locale])=>{
        state.cfg.theme=theme; applyUiAppearance(); applyZoom(zoom);
        CFTI18n.apply(locale); window.dispatchEvent(new Event('cft:language-changed'));
      },[theme,zoom,locale]);
      await input.focus();
      await input.evaluate(el => el.scrollIntoView({block:'center', behavior:'instant'}));
      await page.waitForTimeout(350);
      assert.equal(await input.inputValue(), prompt + '\n不要概括。');
      assert(await input.evaluate(el=>{
        const r=el.getBoundingClientRect(), panel=el.closest('.settings-panels').getBoundingClientRect();
        return el.matches(':focus') && r.width>140 && r.left>=panel.left-1 && r.right<=panel.right+1;
      }), 'prompt bounds '+width);
      await page.screenshot({path:'.test_tmp/deepseek-'+width+'.png'});
    }
    assert.deepEqual(errors,[]);
    console.log('PASS DeepSeek settings / unsaved test / isolated key / multiline save / four layouts');
  } finally {await browser.close(); server.close();}
})().catch(e=>{console.error(e); process.exitCode=1; server.close();});
