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
      const guide = p.locator('#btnRelayGuide');
      await guide.scrollIntoViewIfNeeded();
      const [g,apiButton] = await Promise.all([guide.boundingBox(),p.locator('#btnTestApi').boundingBox()]);
      assert.ok(g && apiButton && g.x+g.width<=apiButton.x+1 && Math.abs(g.y-apiButton.y)<3,
        JSON.stringify({g,apiButton}));
      assert.equal(await guide.locator('.ef-action-circle').count(),1);
      await p.evaluate(()=>{
        const orig = api.call;
        window.guideCalls = [];
        api.call = (name,...args)=>{
          if (name!=='open_url') return orig(name,...args);
          window.guideCalls.push(args);
          return new Promise(resolve=>{window.guideResolve=resolve;});
        };
      });
      await guide.focus();
      await p.keyboard.press('Enter');
      assert.ok(await guide.isDisabled());
      assert.deepEqual(await p.evaluate(()=>window.guideCalls),[
        ['https://github.com/ADVICEsama/CivitaiFreeTool/blob/main/worker/README.md']]);
      await p.evaluate(()=>guideResolve(false));
      await p.waitForFunction(()=>!document.querySelector('#btnRelayGuide').disabled &&
        document.getElementById('toast')?.textContent.includes('无法打开部署教程'));
      await guide.click();
      await p.evaluate(()=>guideResolve(true));
      assert.ok(await guide.isEnabled());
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
      const notices = await p.evaluate(()=>{
        const messages = [];
        document.getElementById('dlHistoryTab').click();
        window.__extDownloadStarted();
        if (document.getElementById('dlQueuePanel').hidden) throw Error('queue is still hidden');
        messages.push(document.getElementById('statusText').textContent);
        for(const [status,reason] of [['failed','HTTP 429'],['cancelled',''],['queued','']]){
          window.__extDownloadResult(status,reason);
          messages.push(document.getElementById('statusText').textContent);
        }
        return [messages,!!document.querySelector('#page-dlmanager.active'),!!document.getElementById('dnOk')];
      });
      assert.deepEqual(notices,[['正在解析下载请求…','未加入下载队列 · HTTP 429','已取消文件选择','已加入下载队列'],true,false]);
      await p.evaluate(()=>switchPage('settings'));
      await p.evaluate(()=>CFTI18n.apply('en'));
      assert.match(await p.locator('#setting-relay_key-help').textContent(),/Worker/);
      assert.equal((await guide.innerText()).trim(),'Setup guide');
      assert.deepEqual(errors,[]);
      await p.close();
      console.log('PASS',name,width,height,zoom);
    }
  } finally {await b.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
