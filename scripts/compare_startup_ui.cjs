// node scripts/compare_startup_ui.cjs <trusted baseline source directory>
// Compare geometry, font selection and animation declarations, not rasterized pixels.
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const path=require('node:path');
if(!process.argv[2])throw Error('Pass the baseline source directory');
const old=require(path.resolve(process.argv[2],'scripts/preview_endfield_settings.cjs'));
const fresh=require('./preview_endfield_settings.cjs');
if(old===fresh)throw Error('Two distinct checkouts required');
(async()=>{
 for(const srv of [old,fresh])await new Promise(r=>srv.listen(0,'127.0.0.1',r));
 const b=await chromium.launch();
 try{
 const pages=[], errors=[];
 for(const srv of [old,fresh]){
  const page=await b.newPage({viewport:{width:1854,height:1061}});
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto('http://127.0.0.1:'+srv.address().port+'/?models=masonry');
  await page.waitForFunction(()=>window.__ready&&state.models.length&&document.getElementById('startupStage').hidden);
  await page.evaluate(()=>{
   Object.assign(state.cfg,{model_pagination:false,model_toolbar_locked:true,masonry_card_width:140,masonry_info_mode:'fade',masonry_overlay_size:'full'});
   applyUiAppearance();applyZoom(110);applyModelToolbarLock();
   const rows=state.models,canvas=document.createElement('canvas');
   const covers=[180,300,380,500].map((height,i)=>{
    canvas.width=320;canvas.height=height;
    const ctx=canvas.getContext('2d');ctx.fillStyle=['#567064','#506577','#996852','#736589'][i];ctx.fillRect(0,0,320,height);
    ctx.fillStyle='#fff';ctx.font='30px sans-serif';ctx.fillText('CFT / 0'+(i+1),20,48);
    return canvas.toDataURL('image/jpeg');
   });
   state.models=Array.from({length:415},(_,i)=>{
    const path='D:/Synthetic/'+i+'.safetensors';
    state.coverCache.set(path,covers[i%4]+'#'+i);mmCoverEdges.set(path,1280);
    return {...rows[i%rows.length],path,name:'Demo '+i,civitai_name:'Model '+i};
   });
   window.galleryStart=performance.now();
   applyMmFilter();
  });
  await page.waitForFunction(()=>document.querySelector('#mmMasonry img.ms-img[src]')?.naturalWidth);

  await page.waitForFunction(()=>document.querySelector('#mmMasonry').dataset.rendering==='false');
  pages.push(page)
 }
 for(const [width,height,zoom,theme] of [[1854,1061,110,'dark_endfield'],[690,900,125,'light_endfield'],[520,780,100,'dark_endfield'],[1080,1920,150,'light_endfield'],[2560,820,85,'dark_endfield'],[1854,1061,110,'light_endfield']]){
  for(const page of pages){
   await page.setViewportSize({width,height});
   await page.evaluate(({theme,zoom})=>{state.cfg.theme=theme;applyUiAppearance();applyZoom(zoom)},{theme,zoom})
  }
  for (const v of ['masonry','grid','dlmanager','updates','reverse','download','workflow','settings']){
   await Promise.all(pages.map(p=>p.evaluate(v=>{if(document.querySelector('#page-settings.active'))captureSettingsBaseline();if(['masonry','grid'].includes(v)){switchPage('models');mmSetView(v)}else switchPage(v)},v)));
   await pages[0].waitForTimeout(750);
   const reports=[];
   for(const page of pages){
    let result=await page.evaluate(async v=>{const actual=document.querySelector('.page.active')?.id;if(actual!=='page-'+(['masonry','grid'].includes(v)?'models':v))throw Error('wrong page '+v+' '+actual);
     await document.fonts.ready;
     const selectors=['.nav-tab','.page.active .page-title','.page.active button','.page.active table thead th','#mmMasonry>.ms-card:nth-child(-n+24)'];
     const out=[];
     // Cards can have a decoded image below the toolbar-locked viewport.
     // Their buttons can lie inside the window but outside the scroll clip.
     const vp=document.querySelector('#mmMasonryViewport');
     const clip=vp && getComputedStyle(vp).overflowY!=='visible' ? vp.getBoundingClientRect() : null;
     for(const selector of selectors){
      const nodes=document.querySelectorAll(selector);
      for(const el of nodes){
       const s=getComputedStyle(el),r=el.getBoundingClientRect();
       if(!r.width||!r.height||r.top>innerHeight||r.bottom<0||s.visibility==='hidden')continue;
       if(clip&&vp.contains(el)&&(r.bottom<=clip.top||r.top>=clip.bottom))continue;
       out.push([el.id||el.tagName,Math.round(r.left),Math.round(r.top),el.offsetWidth,el.offsetHeight,s.fontFamily,s.fontSize,s.fontWeight,s.lineHeight,s.animationName,s.animationDuration,s.transitionDuration])
      }
     }
     return out
    },v)
    reports.push(result);
   }
   const [a,c]=reports,diff=a.findIndex((q,i)=>JSON.stringify(q)!==JSON.stringify(c[i]));
   if(diff>=0||a.length!==c.length){console.log(width,theme,v,'DIFF',a.length,c.length,diff,a[diff]?.slice(0,5),c[diff]?.slice(0,5));process.exitCode=1}
   else console.log(width,theme,v,'PASS',a.length)
  }
 }
 if(errors.length)throw Error(errors.join('; '));
 }finally{await b.close();old.close();fresh.close()}
})().catch(e=>{console.log(e);process.exitCode=1;old.close();fresh.close()})
