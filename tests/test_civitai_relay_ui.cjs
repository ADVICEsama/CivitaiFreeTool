const path = require('node:path'), {pathToFileURL} = require('node:url');
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const server = require('../scripts/preview_endfield_settings.cjs');

(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const b = await chromium.launch();
  try {
    const boot = (await (await fetch('http://127.0.0.1:'+server.address().port+'/__preview/boot.js')).text()).split('const previewReady=')[0];
    for (const [name,width,height,zoom] of [['dark',1440,900,100],['light',800,775,125]]) {
      const p = await b.newPage({viewport:{width,height}, reducedMotion:'reduce'});
      p.setDefaultTimeout(5500);
      const errors = [];
      p.on('pageerror',e=>errors.push(e.message));
      const cfg = {default_page:'settings',onboarding_done:true,theme:name+'_endfield',
        integrated_titlebar:true,ui_zoom:zoom,api_key:'',relay_enabled:false,relay_url:'',relay_key:''};
      await p.addInitScript({content:boot+'\nObject.assign(fixtureCfg,'+JSON.stringify(cfg)+');'});
      await p.goto(pathToFileURL(path.join(__dirname,'../web/index.html')).href);
      await p.waitForFunction(()=>window.__ready && document.getElementById('startupStage').hidden);
      await p.evaluate(()=>{syncWindowControls({integrated:true,maximized:false});showSettingsCategory('network');});
      await p.waitForTimeout(380);
      const field = k=>p.locator('#setting-relay_'+k);
      await field('url').waitFor();
      assert.equal(await field('key').getAttribute('type'),'password');
      assert.equal(await field('enabled').isChecked(),false);
      assert.match(await p.locator('#setting-relay_key-help').textContent(), /SECRET/);
      assert.equal(await p.evaluate(()=>hasModelRelay()),false);
      if (process.env.CFT_RELAY_SHOTS)
        await p.screenshot({path:path.join(process.env.CFT_RELAY_SHOTS,name+'.png')});
      await field('enabled').evaluate(el=>el.click());
      await field('url').fill('http://relay.example.com');
      await p.evaluate(()=>saveSettings());
      assert.equal(await p.evaluate(()=>document.activeElement.id),'setting-relay_url');
      await field('url').fill('https://relay.example.com');
      await p.evaluate(()=>saveSettings());
      assert.equal(await p.evaluate(()=>document.activeElement.id),'setting-relay_key');
      await field('key').fill(await p.evaluate(()=>crypto.randomUUID()));
      await p.evaluate(()=>saveSettings());
      assert.deepEqual(await p.evaluate(()=>[hasModelRelay(),hasCivitaiKey(),...CIVITAI_LOCKED_PAGES.map(
        id=>document.getElementById('page-'+id).classList.contains('api-key-locked'))]),[true,false,false,false,true,true]);
      await p.evaluate(()=>CFTI18n.apply('en'));
      assert.match(await p.locator('#setting-relay_key-help').textContent(),/Worker/);
      assert.deepEqual(errors,[]);
      await p.close();
      console.log('PASS',name,width,height,zoom);
    }
  } finally {await b.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
