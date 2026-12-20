const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const server=require('../scripts/preview_endfield_settings.cjs');
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch();
  try{
    for(const [theme,width,zoom] of [['dark_endfield',1440,100],['light_endfield',780,125]]){
      const page=await browser.newPage({viewport:{width,height:900}});
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.goto('http://127.0.0.1:'+server.address().port+'/?models=masonry');
      await page.waitForFunction(()=>window.__ready);
      await page.evaluate(async ([theme,zoom])=>{
        state.cfg.theme=theme;
        document.documentElement.dataset.theme=theme;
        applyUiAppearance();applyZoom(zoom);
        const ds=document.documentElement.dataset;
        ds.uiAnimations='true';ds.performanceProfile='high';
        const check=(ok,msg)=>{if(!ok)throw Error(msg);};
        const mask=document.createElement('div');
        mask.className='rd-mask';
        mask.innerHTML='<section class="rename-dialog" role="dialog">Test</section>';
        document.body.append(mask);
        await Promise.resolve();
        const motion=CFTModalMotion;
        const first=motion.enter(mask);
        check(first===motion.enter(mask),'duplicate entry');
        const animations=mask.getAnimations({subtree:true}).filter(a=>a.id==='cft-dialog-enter');
        check(animations.length===2,'mask/panel missing');
        for(const a of animations){a.pause();a.currentTime=38;}
        const sample=()=>[mask,mask.firstElementChild].map(el=>Number(getComputedStyle(el).opacity));
        const start=sample(),exit=motion.hide(mask);
        check(sample().every((n,i)=>Math.abs(start[i]-n)<.01),'exit flash');
        await motion.enter(mask);
        check(await exit===false && !mask.inert && mask.style.display!=='none','old exit hid new dialog');
        await motion.remove(mask);
        check(!mask.isConnected,'dialog not removed');
        const fast=document.createElement('div');fast.className='rd-mask';document.body.append(fast);
        await motion.remove(fast);check(!fast.isConnected,'observer reopened dismissed dialog');
        switchPage('models');await Promise.resolve();
        switchPage('settings');await Promise.resolve();
        showSettingsCategory('advanced');
        const firstEntry=document.getAnimations().find(a=>a.id==='ef-page-enter');
        showSettingsCategory('advanced');
        check(firstEntry && document.getAnimations().includes(firstEntry),'replayed active tab');
        switchPage('models');await Promise.resolve();
        const entries=document.getAnimations().filter(a=>a.id==='ef-page-enter');
        check(entries.length && entries.every(a=>a.effect.target.closest('#page-models')),'stale page entry');
        mmSetView('list');mmSetView('grid');mmSetView('masonry');
        const count=id=>document.getAnimations().filter(a=>a.id===id).length;
        check(count('cft-reveal-models')===1,'stacked list animation');
        const toggle=document.querySelector('[data-menu=mmOrganizeMenu]');
        toggle.click();toggle.click();toggle.click();
        const menu=document.querySelector('#mmOrganizeMenu');
        check(menu.classList.contains('open') && menu.getAnimations().length===1,'menu replay');
        check(getComputedStyle(menu).clipPath==='none','menu targets clipped');
        ds.performanceProfile='low';await Promise.resolve();
        check(!count('cft-reveal-models')&&!count('ef-page-enter')&&!menu.getAnimations().length,'static mode');
        toggle.click();ds.performanceProfile='high';
        state.cfg.cache_original_images=true;
        const detail={name:'Test',path:'fixture-motion',covers:window.fixtureModelGallery.slice(0,2).map(b64=>({b64}))};
        check(detail.covers.length===2,'gallery fixture');
        await openImageViewer(detail,0);
        await Promise.all([loadViewerImage(1),loadViewerImage(0)]);
        check(imageViewer.index===0 && imageViewer.full && count('cft-reveal-preview')===1,'stale preview');
        setViewerZoom(2);
        check(imageViewer.zoomRaf,'zoom not started');
        ds.uiAnimations='false';
        await new Promise(requestAnimationFrame);
        check(!imageViewer.zoomRaf && imageViewer.zoom===2 && !count('cft-reveal-preview'),'zoom not settled');
        closeImageViewer();
        check(!document.querySelector('#ivImage'),'orphan preview');
      },[theme,zoom]);
      assert.deepEqual(errors,[]);
      await page.evaluate(async()=>{
        await openImageViewer({name:'Zoom',path:'fixture-zoom',covers:fixtureModelGallery.map(b64=>({b64}))});
        const z=imageViewer.zoom;
        document.querySelector('#ivPlus').click();
        if(imageViewer.zoom<=z||imageViewer.zoomRaf)throw Error('static zoom');
        closeImageViewer();
        document.documentElement.dataset.uiAnimations='true';
        const list=state.models;
        state.models=Array.from({length:180},(_,i)=>({...list[i%list.length],name:'Model '+i,path:'D:/Fixture/'+i+'.safetensors'}));
        state.cfg.model_pagination=false;
        applyMmFilter();
      });
      await page.waitForFunction(()=>document.querySelectorAll('#mmMasonry .ms-card[data-measured]').length===180);
      for(const pos of [1,.25,.8,0]){
        await page.evaluate(r=>{const vp=document.querySelector('#mmMasonryViewport');vp.scrollTop=r*(vp.scrollHeight-vp.clientHeight);},pos);
        await page.waitForTimeout(220);
        const seen=await page.evaluate(()=>{
          const vp=document.querySelector('#mmMasonryViewport');
          const {top,bottom}=vp.getBoundingClientRect();
          return [...vp.querySelectorAll('.ms-card')].filter(el=>{
            const r=el.getBoundingClientRect();return r.top<bottom-8&&r.bottom>top+8;
          }).map(el=>el.dataset.modelVisible==='true' && getComputedStyle(el).visibility==='visible' &&
            getComputedStyle(el).contentVisibility==='visible' && el.offsetHeight>20);
        });
        assert(seen.length>0 && seen.every(Boolean),'missing visible cards at '+pos);
      }
      assert.deepEqual(errors,[]);
      if(process.env.MOTION_SHOTS){
        const path=require('node:path');
        const shot=async name=>page.screenshot({path:path.join(process.env.MOTION_SHOTS,theme+'-'+name+'.png')});
        await page.evaluate(()=>{
          document.documentElement.dataset.uiAnimations='true';
          document.querySelector('[data-menu=mmOrganizeMenu]').click();
          for(const a of document.querySelector('#mmOrganizeMenu').getAnimations()){a.pause();a.currentTime=55;}
        });
        await shot('menu');
        await page.evaluate(async()=>{
          await openImageViewer({name:'Demo',path:'fixture-motion',covers:fixtureModelGallery.map(b64=>({b64}))},1);
          for(const a of document.getAnimations())if(a.id==='cft-reveal-preview'){a.pause();a.currentTime=55;}
        });
        await shot('preview');
        await page.evaluate(()=>{
          closeImageViewer();switchPage('settings');
        });
        await page.waitForTimeout(420);
        await page.evaluate(()=>{
          showSettingsCategory('advanced');
          for(const a of document.getAnimations()){
            if(a.id==='ef-page-enter'){a.pause();a.currentTime=170;}
            if(a.effect.target?.matches('.ef-settings-selection')){a.pause();a.currentTime=40;}
          }
        });
        await shot('page');
      }
      console.log('PASS',theme,width,zoom,'dialog reversal / page / menu / list / preview / static mode');
      await page.close();
    }
  }finally{await browser.close();server.close();}
})().catch(err=>{console.error(err);server.close();process.exitCode=1;});
