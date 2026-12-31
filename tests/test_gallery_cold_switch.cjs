/* Real UI, isolated 415-model inventory. No user configuration, models or API. */
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const server=require('../scripts/preview_endfield_settings.cjs');
(async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const browser=await chromium.launch();
 try{
  const page=await browser.newPage({viewport:{width:1854,height:1061}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port+'/?models=masonry');
  await page.waitForFunction(()=>window.__ready&&state.models.length);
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
  const first=await page.evaluate(()=>[Math.round(performance.now()-galleryStart),document.querySelectorAll('#mmMasonry .ms-img').length]);
  assert(first[1]<415,'first thumbnail must not wait for all cards');
  await page.waitForFunction(()=>document.querySelector('#mmMasonry').dataset.rendering==='false');
  const checkWindow=async()=>{
    await page.waitForFunction(()=>{
      const host=document.querySelector('#mmMasonryViewport').getBoundingClientRect();
      const slots=[...document.querySelectorAll('#mmMasonry>.ms-card')];
      const shown=slots.filter(el=>{
        const r=el.getBoundingClientRect();
        return r.bottom>host.top+1&&r.top<host.bottom-1;
      });
      return shown.length>0&&shown.every(el=>el.querySelector('.ms-img')?.dataset.path===el.dataset.path&&
        el.dataset.modelVisible!=='false'&&el.querySelector('.ms-img')?.complete&&el.querySelector('.ms-img').naturalWidth>0&&
        el.querySelector('.ms-name')&&el.querySelector('[data-model-favorite]'));
    });
    const counts=await page.evaluate(()=>[document.querySelectorAll('#mmMasonry>.ms-card').length,
      document.querySelectorAll('#mmMasonry .ms-img').length,mmThumbNodes.size]);
    assert.equal(counts[0],415,'inventory slots lost');
    assert(counts[1]<150&&counts[2]<=counts[1],'offscreen subtrees or observers retained: '+counts);
  };
  await checkWindow();
  // A hover-only caption may be deferred, but must have its normal
  // wrapping and title measurements on pointer and keyboard reveal.
  const cards=page.locator('#mmMasonry>.ms-card[data-model-visible=true]');
  for(const [i,reveal] of [[0,'hover'],[1,'focus']]){
    const card=cards.nth(i);
    await card[reveal]();
    await card.locator('.ms-titles[data-name-room]').waitFor({state:'attached',timeout:2500});
  }
  await page.mouse.move(0,0);
  await page.evaluate(()=>document.activeElement.blur());
  // The pinned inner scroller must not clip the thumbnail preload band.
  await page.waitForFunction(()=>{
    const bottom=document.getElementById('mmMasonryViewport').getBoundingClientRect().bottom;
    return [...document.querySelectorAll('#mmMasonry .ms-card')].some(card=>{
      const top=card.getBoundingClientRect().top;
      const img=card.querySelector('img.ms-img');
      return top>bottom+10 && top<bottom+180 && img?.complete && img.naturalWidth>0;
    });
  },null,{timeout:5000});
  const visible=()=>page.waitForFunction(()=>{
    const host=document.querySelector('#mmMasonryViewport').getBoundingClientRect();
    return [...document.querySelectorAll('#mmMasonry .ms-card[data-model-visible=true]')].some(el=>{
      const r=el.getBoundingClientRect();
      return r.bottom>host.top+10&&r.top<host.bottom-10&&el.querySelector('img.ms-img')?.naturalWidth;
    });
  });
  await page.evaluate(()=>{
   const vp=document.querySelector('#mmMasonryViewport');vp.scrollTop=vp.scrollHeight*.26;
   window.cardsBefore=[...document.querySelector('#mmMasonry').children];
  });
  await visible();
  // A return to the same slot should reuse the loaded image, not
  // keep a hidden card subtree. Cache replacement must win immediately.
  const reused=await page.evaluate(()=>{
    const profile=document.documentElement.dataset.performanceProfile;
    const img=[...document.querySelectorAll('#mmMasonry .ms-img[src]')].find(n=>n.complete&&n.naturalWidth);
    const card=img.closest('.ms-card'),path=img.dataset.path,source=state.coverCache.get(path);
    const edge=mmCoverEdges.get(path);
    try{
      document.documentElement.dataset.performanceProfile='extreme';
      mmClearParked();
      unmountModelCard(card);
      const parked=!img.parentNode&&!card.firstChild&&mmParked.get(path)?.img===img&&mmParkedBytes>0;
      mountModelCard(card,true);
      const hit=card.querySelector('img.ms-img')===img&&img.complete&&img.naturalWidth>0&&!mmParkedBytes;
      unmountModelCard(card);
      mmInvalidateCover(path);
      const released=!mmParked.has(path)&&!mmParkedBytes&&!img.hasAttribute('src');
      state.coverCache.set(path,source);mmCoverEdges.set(path,edge);
      mountModelCard(card,true);
      const fresh=card.querySelector('img.ms-img')!==img;
      return [parked,hit,released,fresh];
    }finally{
      if(profile===undefined)delete document.documentElement.dataset.performanceProfile;
      else document.documentElement.dataset.performanceProfile=profile;
    }
  });
  assert.deepEqual(reused,[true,true,true,true]);
  // Pixel limits are independent of the URL cache. List nodes stay
  // connected; eviction must release only the offscreen source.
  const bounded=await page.evaluate(()=>{
    const profile=document.documentElement.dataset.performanceProfile;
    const items=[];
    try{
      const make=i=>{
        const img=new Image(),path='test-thumb-'+i;
        const src=state.coverCache.get(state.display[0].path);
        img.dataset.path=path;img.dataset.coverNear='false';
        img.src=src;state.coverCache.set(path,src);
        Object.defineProperties(img,{complete:{value:true},naturalWidth:{value:1024},naturalHeight:{value:1024}});
        items.push(img);return img;
      };
      mmClearParked();
      document.documentElement.dataset.performanceProfile='high';
      for(let i=0;i<9;i++)mmParkThumb(make(i),false);
      const bounded=mmParked.size===8&&mmParkedBytes===32*1024*1024&&!items[0].hasAttribute('src');
      mmParkThumb(items[1],true);
      const kept=mmTakeThumb(items[1].dataset.path);
      mmClearParked();
      document.documentElement.dataset.performanceProfile='low';
      return [bounded,kept===items[1]&&kept.hasAttribute('src'),!mmParkedBytes,!mmParkThumb(make(9),false)];
    }finally{
      for(const img of items)mmInvalidateCover(img.dataset.path);
      if(profile===undefined)delete document.documentElement.dataset.performanceProfile;
      else document.documentElement.dataset.performanceProfile=profile;
    }
  });
  assert.deepEqual(bounded,[true,true,true,true]);
  // The two request lanes share one ordering, without changing the
  // queue itself. A reversal must not keep prefetching toward the bottom.
  await page.evaluate(()=>mmSetView('grid'));
  await visible();
  const directions=await page.evaluate(()=>{
    const vp=document.getElementById('mmMasonryViewport');
    const saved=mmThumbQueue;
    const order=()=>[...mmPriorityThumbs(mmGridDirection())].map(pair=>pair[0]);
    try{
      mmThumbQueue=new Map([8,2,20].map(i=>[i,{dataset:{idx:String(i)}}]));
      const start=vp.scrollTop;
      const move=y=>{vp.scrollTop=y;vp.dispatchEvent(new Event('scroll'));};
      move(0);
      move(start+100);
      const down=order();
      move(start);
      return [down,order(),[...mmThumbQueue.keys()]];
    }finally{mmThumbQueue=saved;}
  });
  assert.deepEqual(directions,[[20,8,2],[2,8,20],[8,2,20]]);
  await page.waitForFunction(()=>mmGridDirection()===0);
  await page.evaluate(()=>mmSetView('masonry'));
  await visible();
  for(const view of ['grid','masonry','grid','masonry']){
   const change=await page.evaluate(view=>{
    const t=performance.now();mmSetView(view);
    const root=document.getElementById('mmMasonry');
    return {same:cardsBefore.every((card,i)=>card===root.children[i]),elapsed:Math.round(performance.now()-t)};
   },view);
   assert(change.same,'view switch recreated card nodes');
   await visible();
   assert(await page.evaluate(()=>document.querySelector('#mmMasonryViewport').scrollTop>0));
  }
  assert(await page.locator('#mmMasonry .ms-img[src]').count()<100,'all cache entries mounted');
  for(const fraction of [1,0,.65,0]){
    await page.evaluate(fraction=>{
      const viewport=document.getElementById('mmMasonryViewport');
      viewport.scrollTop=viewport.scrollHeight*fraction;
    },fraction);
    await visible();await checkWindow();
  }
  assert(await page.evaluate(()=>{
    const slot=document.querySelector('#mmMasonry [data-mm-deferred]');
    focusManagedRow(slot);
    const mounted=!!slot.querySelector('.ms-name')&&slot===document.activeElement;
    slot.blur();
    document.getElementById('mmMasonryViewport').scrollTop=0;
    return mounted;
  }),'history focus did not restore offscreen model');
  for(const [width,height,zoom,theme] of [
   [1854,1061,110,'dark_endfield'],[690,900,125,'light_endfield'],
   [520,780,100,'dark_endfield'],[1080,1920,150,'light_endfield'],
   [2560,820,85,'dark_endfield'],[1854,1061,110,'light_endfield']
  ]){
   await page.setViewportSize({width,height});
   await page.evaluate(({theme,zoom})=>{state.cfg.theme=theme;applyUiAppearance();applyZoom(zoom);},{theme,zoom});
   await page.waitForTimeout(420);await visible();
   const geometry=await page.evaluate(()=>{
    const root=document.getElementById('mmMasonry'),pane=root.getBoundingClientRect(),cols=mmMasonryColumns(root);
    const boxes=[...root.children].slice(0,cols).map(el=>el.getBoundingClientRect());
    return {cols,left:boxes[0].left-pane.left,right:pane.right-boxes.at(-1).right,
     aligned:boxes.every(r=>Math.abs(r.top-boxes[0].top)<2),overflow:root.scrollWidth-root.clientWidth};
   });
   console.log(width,height,zoom,geometry);
   assert(geometry.aligned&&geometry.cols>=2&&geometry.overflow<2);
   assert(Math.abs(geometry.right-geometry.left)<2,'empty strip on right edge');
   await page.screenshot({path:'.test_tmp/gallery-'+theme+'-'+width+'.png'});
  }
  await page.evaluate(()=>{
   state.models=state.models.slice(0,61);applyMmFilter();mmSetView('grid');mmSetView('list');mmSetView('masonry');
  });
  await page.waitForFunction(()=>document.querySelector('#mmMasonry').dataset.rendering==='false');
  assert.equal(await page.locator('#mmMasonry .ms-card').count(),61);
  await page.evaluate(()=>mmSetView('list'));
  await page.waitForFunction(()=>document.querySelector('#mmTable tbody').dataset.rendering==='false');
  await page.evaluate(async()=>{
   // The cover picker calls both refresh hooks. Only the active view owns the observer.
   await loadThumbs();await loadMasonryThumbs();
  });
  await page.waitForFunction(()=>document.querySelector('#mmTable img.thumb[src]')?.naturalWidth);
  assert(await page.evaluate(()=>mmThumbScope===document.querySelector('#mmTable tbody')));
  const paused=await page.evaluate(async()=>{
   const img=document.querySelector('#mmTable img.thumb[src]');
   img.removeAttribute('src');
   Object.defineProperty(document,'hidden',{value:true,configurable:true});
   mmThumbQueue.set(img.dataset.path,true);
   await mmPumpThumbs();
   const queued=mmThumbQueue.has(img.dataset.path);
   delete document.hidden;
   document.dispatchEvent(new Event('visibilitychange'));
   return queued;
  });
  assert(paused,'minimize discarded pending visible cover');
  await page.waitForFunction(()=>!mmThumbQueue.size&&document.querySelector('#mmTable img.thumb[data-cover-near=true]')?.naturalWidth);
  // Exercise the desktop two-pass loader using the same synthetic JPEGs.
  await page.evaluate(()=>{
    const original=api.call.bind(api);
    const preview=mmUseListPreview;
    window.detailReads=[];
    api.call=async(method,...args)=>{
      if(method!=='get_covers')return original(method,...args);
      const [paths,edge]=args;
      window.detailReads.push({paths,edge});
      return Object.fromEntries(paths.map(path=>[path,state.coverCache.get(path).split(',')[1].split('#')[0]]));
    };
    for(const row of state.display)mmCoverEdges.set(row.path,320);
    mmUseListPreview=()=>true;
    mmStartThumbs(document.querySelector('#mmTable tbody'));
    mmUseListPreview=preview;
  });
  await page.waitForFunction(()=>mmDetailRows.size&&[...mmDetailRows].every(
    row=>mmCoverEdges.get(row.dataset.path)===mmRequiredCoverEdge()));
  const detail=await page.evaluate(async()=>{
    const reads=window.detailReads;
    const upgraded=reads.length>0&&reads.every(r=>r.edge>320&&r.paths.length<=2);
    const offscreen=[...document.querySelectorAll('#mmTable tbody tr')].some(
      r=>!mmDetailRows.has(r)&&mmCoverEdges.get(r.dataset.path)===320);
    for(const r of mmDetailRows)mmCoverEdges.set(r.dataset.path,320);
    mmScheduleDetail();
    const count=reads.length;
    mmSetView('grid');
    await new Promise(done=>setTimeout(done,260));
    return [upgraded,offscreen,!mmDetailObserver&&!mmDetailRows.size,reads.length===count];
  });
  assert.deepEqual(detail,[true,true,true,true],'refine only settled visible rows, cancel on switch');
  // A partial reply is followed by a reversal. The next prefetch must not
  // keep walking the old FIFO order, even in the masonry view.
  const reversal=await page.evaluate(async()=>{
    const original=api.call,queue=mmThumbQueue,view=state.mmView,display=state.display;
    const travel=mmTravel,until=mmTravelUntil,lead=mmLead,screen=mmScreenRows,orders=[];
    try{
      const paths=['warm-8','warm-2','warm-20','warm-4'];
      state.mmView='masonry';
      mmThumbQueue=new Map(paths.map(p=>[p,{dataset:{idx:p.split('-')[1]}}]));
      mmLead=null;mmTravel=1;mmTravelUntil=performance.now()+1000;
      api.call=async(method,...args)=>{
        if(method!=='warm_gallery')return original.call(api,method,...args);
        const batch=args[0];
        orders.push(batch.slice());
        mmTravel=-1;
        return Object.fromEntries((orders.length===1?batch.slice(0,1):batch).map(p=>[p,null]));
      };
      await mmWarmLocalGallery(paths,320,mmPrefetchToken);
      // Keep a cold endpoint separate from the unrelated library prefix
      // even when the 180ms scroll direction has already expired.
      state.display=Array.from({length:40},(_,i)=>({path:'end-'+i}));
      mmTravelUntil=0;mmLead=39;mmScreenRows=12;
      await mmWarmLocalGallery(['end-0','end-39','end-37'],320,mmPrefetchToken);
      // A dense masonry projection can span more than a native window.
      // An overestimated leading row must not displace the true tail.
      mmScreenRows=40;
      await mmWarmLocalGallery(state.display.map(row=>row.path),320,mmPrefetchToken);
      // Return through gaps with a warm prefix. Do not pull the
      // prefix into this batch just because the warm paths are skipped.
      mmTravelUntil=performance.now()+1000;mmTravel=-1;mmLead=32;
      await mmWarmLocalGallery(['end-36','end-8','end-32','end-25'],320,mmPrefetchToken);
      return orders;
    }finally{
      api.call=original;mmThumbQueue=queue;state.mmView=view;state.display=display;
      mmTravel=travel;mmTravelUntil=until;mmLead=lead;mmScreenRows=screen;
    }
  });
  assert.deepEqual(reversal,[
    ['warm-20','warm-8','warm-4','warm-2'],['warm-2','warm-4','warm-8'],
    ['end-37','end-39'],['end-0'],
    Array.from({length:32},(_,i)=>'end-'+(39-i)),
    Array.from({length:8},(_,i)=>'end-'+(7-i)),
    ['end-32','end-25','end-8'],['end-36']
  ]);
  assert.deepEqual(errors,[]);
  console.log('PASS 415 cards / cached first image [ms,count]',first,'/ deep scroll / interrupted render / both themes');
 }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;server.close();});
