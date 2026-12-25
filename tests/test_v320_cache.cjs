const {chromium}=require(process.env.PLAYWRIGHT_PATH),server=require('../scripts/preview_endfield_settings.cjs'),assert=require('node:assert/strict');
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const b=await chromium.launch();try{const p=await b.newPage({viewport:{width:1280,height:800}});await p.goto('http://127.0.0.1:'+server.address().port+'/?models=masonry');await p.waitForFunction(()=>window.__ready&&document.querySelector('#mmMasonry img.ms-img[data-path]')?.naturalWidth);
// The generic preview returns {} for get_covers. After the 700ms poll a
// fast re-scan could legitimately mark the image missing again. Simulate
// the file that has just been written and wait for its actual decoded pixels.
await p.evaluate(()=>{
  window.coverFixturePath=document.querySelector('#mmMasonry img.ms-img[data-path]').dataset.path;
  mmMissingCovers.add(coverFixturePath);
  state.coverCache.set(coverFixturePath,'data:image/jpeg;base64,broken');
  window.oldCall=api.call.bind(api);
  const canvas=document.createElement('canvas');
  canvas.width=64;canvas.height=96;
  window.savedCover=canvas.toDataURL('image/jpeg');
  api.call=async(n,...a)=>{
    if(n==='get_mm_progress')return {running:false,total:1,done:1,result:1,msg:'封面下载完成'};
    if(n==='get_covers'&&a[0].includes(coverFixturePath))
      return JSON.stringify({[coverFixturePath]:savedCover.split(',')[1]});
    return oldCall(n,...a);
  };
  pollMmProgress([coverFixturePath]);
});
await p.waitForFunction(()=>!mmMissingCovers.has(coverFixturePath)
  &&state.coverCache.get(coverFixturePath)===savedCover
  &&[...document.querySelectorAll('#mmMasonry img.ms-img')].some(img=>
    img.dataset.path===coverFixturePath&&img.src===savedCover&&img.naturalWidth===64));

await p.evaluate(()=>{api.call=oldCall;state.cfg.cache_original_images=true;clearViewerImageCache();window.networkImages=0;const c=document.createElement('canvas');c.width=800;c.height=1000;c.getContext('2d').fillRect(0,0,800,1000);window.localFull=c.toDataURL('image/png').split(',')[1];const original=api.call.bind(api);api.call=async(n,...args)=>{if(n==='get_gallery_cached')return {ok:true,full:{ok:true,b64:localFull,mime:'image/png',width:800,height:1000,cache_hit:true}};if(n==='get_cover_b64'){networkImages++;return original(n,...args);}return original(n,...args);};});await p.locator('#mmMasonry .ms-card').first().dblclick();await p.waitForFunction(()=>document.querySelector('#dMain')?.src.startsWith('blob:'));const requests=await p.evaluate(()=>networkImages);await p.locator('#dMain').click();await p.waitForFunction(()=>document.querySelector('#imageViewer')?.dataset.imageSource==='memory');assert.equal(await p.evaluate(()=>networkImages),requests);await p.keyboard.press('Escape');await p.evaluate(()=>closeDetail());
for(const [width,height,zoom] of [[1000,800,125],[1920,1080,100],[1000,800,100],[1920,1080,125]]){await p.setViewportSize({width,height});await p.evaluate(z=>applyZoom(z),zoom);await p.waitForTimeout(500);const metric=await p.locator('#mmMasonry').evaluate(e=>({columns:getComputedStyle(e).gridTemplateColumns.split(' ').length,width:e.clientWidth,card:parseFloat(getComputedStyle(e).gridTemplateColumns),gap:12}));assert(metric.columns>=Math.max(1,Math.floor((metric.width+metric.gap)/(metric.card+metric.gap)))-1,JSON.stringify(metric));}
console.log('PASS batch missing/broken cache invalidation / locally cached full image no extra download / repeated narrow-wide resize');}finally{await b.close();server.close();}})().catch(e=>{console.error(e);process.exitCode=1;server.close();});
