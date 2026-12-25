/* Only clipped model names animate. Offscreen names and hidden pages are paused. */
(()=>{
  const selectors='.ms-name,.ms-sub,#mmTable .ml-1,#mmTable .ml-2,.upd-nm,.rp-fname,#dlTable .c-file>div:first-child,#dlHistoryTable .history-file-name,#dlHistoryTable .history-model';
  const records=new Map(),phases=new Map(),measurements=new WeakMap(),areas=new Set(),motion=matchMedia('(prefers-reduced-motion: reduce)');let scheduled=false;const observedNames=new Set(),nearNames=new Set();
  const schedule=()=>{if(!scheduled){scheduled=true;requestAnimationFrame(refresh);}};
  let inventoryDirty=true;
  const rescan=()=>{inventoryDirty=true;schedule();};
  const discover=new IntersectionObserver(entries=>{for(const e of entries)e.isIntersecting?nearNames.add(e.target):nearNames.delete(e.target);schedule();},{rootMargin:'180px'});
  const resize=new ResizeObserver(schedule);
  const visible=new IntersectionObserver(entries=>{for(const e of entries){const r=records.get(e.target);if(r)r.visible=e.isIntersecting;}schedule();});
  function options(){
    const cfg=state.cfg||{},bounded=(key,fallback,min,max)=>{const n=Number(cfg[key]??fallback);return Number.isFinite(n)?Math.max(min,Math.min(max,n)):fallback;};
    const speed=bounded('name_scroll_speed',70,10,240),start=bounded('name_scroll_start_pause',350,0,5000),end=bounded('name_scroll_end_pause',250,0,5000);
    return {speed,start,end,signature:[speed,start,end].join(':')};
  }
  // Measure all near-viewport labels together. Per-name append/read/remove
  // cycles used to force a complete layout for every newly exposed card.
  function layoutFullNames(full,zoom,names){
    if(!full)return;
    const nearby=new Set(),batch=[],probes=document.createDocumentFragment();
    for(const name of names){
      const area=name.closest('.ms-titles');
      if(area)nearby.add(area);
    }
    for(const area of nearby){
      if(!areas.has(area)){areas.add(area);resize.observe(area);}
      const title=area.querySelector('.ms-name'),local=area.querySelector('.ms-sub'),height=area.clientHeight;
      if(!title||!height)continue;
      const remote=title.dataset.civitaiName==='true',el=remote?local:title;
      const item={area,title,local,height,remote,el};
      batch.push(item);
      if(remote){
        const css=getComputedStyle(title),sub=local&&getComputedStyle(local);
        const pad=parseFloat(css.paddingTop)+parseFloat(css.paddingBottom);
        const reserve=sub?(parseFloat(sub.lineHeight)||20)+parseFloat(sub.paddingTop)+parseFloat(sub.paddingBottom):0;
        item.lines=String(Math.max(1,Math.floor((height-reserve-pad)/(parseFloat(css.lineHeight)||22))));
      }
      if(!el)continue;
      const css=getComputedStyle(el),text=el.querySelector('.name-scroll-text')?.textContent||el.textContent;
      const width=Math.max(1,el.clientWidth-parseFloat(css.paddingLeft)-parseFloat(css.paddingRight));
      item.pad=parseFloat(css.paddingTop)+parseFloat(css.paddingBottom);
      item.key=[text,width,css.font,css.lineHeight,css.letterSpacing,css.textIndent,item.pad].join('|');
      const cached=measurements.get(el);
      if(cached?.key===item.key){item.wrap=cached.height;continue;}
      const probe=item.probe=document.createElement('div');probe.textContent=text;
      Object.assign(probe.style,{position:'absolute',visibility:'hidden',pointerEvents:'none',width:width+'px',font:css.font,lineHeight:css.lineHeight,letterSpacing:css.letterSpacing,textIndent:css.textIndent,whiteSpace:'normal',overflowWrap:'anywhere',padding:'0',margin:'0'});
      probes.append(probe);
    }
    for(const {title,lines} of batch)if(lines&&title.style.getPropertyValue('--ms-title-lines')!==lines)title.style.setProperty('--ms-title-lines',lines);
    if(probes.childElementCount)document.body.append(probes);
    for(const item of batch){
      if(item.probe){
        item.wrap=item.probe.getBoundingClientRect().height/zoom+item.pad;
        measurements.set(item.el,{key:item.key,height:item.wrap});
      }
      if(item.el)item.mode=String(item.wrap<=item.height-(item.remote?item.title.getBoundingClientRect().height/zoom:0)+1);
    }
    for(const {probe,el,mode} of batch){
      probe?.remove();
      if(el&&el.dataset.localWrap!==mode)el.dataset.localWrap=mode;
    }
    for(const item of batch){
      const {title,local}=item;
      const group=title.getBoundingClientRect().height/zoom+(local?local.getBoundingClientRect().height/zoom:0);
      item.room=String((item.height-group)/2>26);
    }
    for(const {area,room} of batch)if(area.dataset.nameRoom!==room)area.dataset.nameRoom=room;
  }
  function syncInventory(){
    inventoryDirty=false;
    for(const el of observedNames)if(!el.isConnected){discover.unobserve(el);observedNames.delete(el);nearNames.delete(el);}
    const candidates=document.querySelectorAll(selectors);for(const el of candidates)if(!observedNames.has(el)){observedNames.add(el);discover.observe(el);}
    for(const area of areas)if(!area.isConnected){resize.unobserve(area);areas.delete(area);}
    for(const [el,r] of records)if(!el.isConnected){if(r.animation){phases.set(r.key,{time:r.animation.currentTime||0,when:performance.now(),signature:r.signature});if(phases.size>256)phases.delete(phases.keys().next().value);}r.animation?.cancel();resize.unobserve(el);visible.unobserve(el);records.delete(el);}
  }
  // Large hover galleries can have hundreds of invisible title boxes.
  // Prepare them on reveal, using the very same measurements and keyframes.
  // Keep them prepared through fade-out, until the virtual card unmounts.
  const prepared=new WeakSet();
  function activeNames(){
    const root=document.getElementById('mmMasonry');
    if(!root||root.childElementCount<=96||!['fade','slide'].includes(document.documentElement.dataset.masonryInfo))return nearNames;
    const names=[];
    for(const el of nearNames){
      if(!prepared.has(el)){
        const card=el.closest('#mmMasonry>.ms-card');
        if(card&&!card.matches(':hover,:focus-within,.checked'))continue;
        prepared.add(el);
      }
      names.push(el);
    }
    return names;
  }
  function refresh(){
    scheduled=false;
    if(document.querySelector('#page-models.active #mmMasonry[data-rendering=true]'))return;
    if(inventoryDirty)syncInventory();
    const names=activeNames();
    const full=document.documentElement.dataset.masonryInfo!=='always'&&document.documentElement.dataset.masonryOverlay==='full',zoom=parseFloat(document.documentElement.style.zoom||getComputedStyle(document.documentElement).zoom)||1;
    layoutFullNames(full,zoom,names);
    names.forEach(el=>{
      if(!el.isConnected)return;
      if(full&&el.matches('.ms-name[data-civitai-name=true],.ms-name[data-local-wrap=true],.ms-sub[data-local-wrap=true]')){
        const old=records.get(el);if(old?.kind==='wrap')return;
        old?.animation?.cancel();const viewport=el.querySelector('.name-scroll-viewport');if(viewport)viewport.replaceWith(document.createTextNode(viewport.textContent));
        el.classList.remove('has-name-scroll');if(!el.title)el.title=el.textContent.trim();records.set(el,{kind:'wrap',visible:false,animation:null});resize.observe(el);return;
      }
      if(records.get(el)?.kind==='wrap'){resize.unobserve(el);visible.unobserve(el);records.delete(el);}
      if(el.querySelector('.name-scroll-viewport'))return;
      const texts=[...el.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE),name=texts.map(n=>n.textContent).join('').trim();if(!name)return;
      const viewport=document.createElement('span'),text=document.createElement('span');viewport.className='name-scroll-viewport';text.className='name-scroll-text';text.textContent=name;viewport.append(text);
      texts[0].before(viewport);texts.forEach(n=>n.remove());el.classList.add('has-name-scroll');if(!el.title)el.title=name;
      const owner=el.closest('[data-path],[data-task-id],[data-history-id]'),key=(owner?.dataset.path||owner?.dataset.taskId||owner?.dataset.historyId||'')+'|'+name;const old=records.get(el);old?.animation?.cancel();records.set(el,{kind:'scroll',viewport,text,key,visible:false,distance:0,animation:null});resize.observe(el);visible.observe(el);
    });
    const prefs=options(),activity=window.CFTMotion?.activity?.();
    const suspended=document.hidden||(activity&&activity!=='foreground');
    // Read before toggling .running or starting animations: either can
    // invalidate layout for the next name in a newly mounted row.
    const distances=new Map();
    if(!suspended)for(const el of names){
      const r=records.get(el);
      if(!r||r.kind==='wrap'||!r.visible)continue;
      distances.set(r,Math.max(0,Math.ceil(r.text.getBoundingClientRect().width/zoom-r.viewport.clientWidth)));
    }
    for(const [el,r] of records){
      if(r.kind==='wrap')continue;
      if(r.signature!==prefs.signature){const changed=r.signature!==undefined;r.animation?.cancel();r.animation=null;r.signature=prefs.signature;if(changed)phases.delete(r.key);r.viewport.classList.remove('running');}
      if(!distances.has(r)){
        if(r.animation?.playState==='running')r.animation.pause();
        continue;
      }
      const distance=distances.get(r);
      if(distance!==r.distance||(motion.matches||window.CFTMotion?.reduced())){r.animation?.cancel();r.animation=null;r.distance=distance;r.viewport.classList.remove('running');}
      if(distance<=2||(motion.matches||window.CFTMotion?.reduced())||!r.visible||document.hidden){r.animation?.pause();continue;}
      if(!r.animation){
        r.viewport.classList.add('running');const duration=Math.max(1,prefs.start+distance/prefs.speed*1000+prefs.end);
        r.animation=r.text.animate([{transform:'translateX(0)',offset:0},{transform:'translateX(0)',offset:prefs.start/duration},{transform:`translateX(-${distance}px)`,offset:1-prefs.end/duration},{transform:`translateX(-${distance}px)`,offset:1}],{duration,iterations:Infinity,easing:'linear'});const phase=phases.get(r.key);if(phase&&phase.signature===prefs.signature&&performance.now()-phase.when<5000)r.animation.currentTime=phase.time+performance.now()-phase.when;phases.delete(r.key);
      }else if(r.animation.playState==='paused'&&!window.CFTMotion?.paused?.())r.animation.play();
    }
  }
  new MutationObserver(changes=>{
    for(const r of changes){
      if(r.target.closest?.('.name-scroll-viewport'))continue;
      if(r.target.matches?.(selectors)){schedule();continue;}
      if([...r.addedNodes,...r.removedNodes].some(n=>n.nodeType===1&&(n.matches(selectors)||n.querySelector(selectors)))){
        rescan();break;
      }
    }
  }).observe(document.body,{childList:true,subtree:true,characterData:true});
  window.addEventListener('cft:model-layout-ready',rescan);
  const gallery=document.getElementById('mmMasonry');
  if(gallery){
    gallery.addEventListener('focusin',schedule);
    gallery.addEventListener('transitionrun',e=>{if(e.target.matches('.ms-info'))schedule();});
    new MutationObserver(changes=>{
      if(changes.some(e=>e.target.matches('.ms-card.checked')))schedule();
    }).observe(gallery,{subtree:true,attributes:true,attributeFilter:['class']});
  }
  window.addEventListener('cft:activity-changed',schedule);
  new MutationObserver(schedule).observe(document.documentElement,{attributes:true,attributeFilter:['style','data-theme','data-masonry-info','data-masonry-overlay']});
  document.addEventListener('visibilitychange',schedule);motion.addEventListener('change',schedule);window.addEventListener('cft:zoom',schedule);window.addEventListener('cft:name-scroll-options',schedule);
  document.addEventListener('pointerover',e=>{const card=e.target.closest('.ms-card');if(!card||card.contains(e.relatedTarget))return;for(const [el,r] of records)if(card.contains(el)&&r.animation)r.animation.currentTime=0;schedule();});
  // Portaled menus aren't children of the page's scroller. Use their own scroll
  // when possible, otherwise continue scrolling the visible model list.
  document.addEventListener('wheel',e=>{
    if(e.ctrlKey||e.metaKey||e.altKey||e.shiftKey||e.defaultPrevented)return;
    const menu=e.target.closest('.mm-menu,.ctx-menu,#mmFoldersPanel');if(!menu)return;
    for(let el=e.target;el&&el!==menu.parentElement;el=el.parentElement){
      const css=getComputedStyle(el),max=el.scrollHeight-el.clientHeight;
      if(/auto|scroll/.test(css.overflowY)&&max>1&&((e.deltaY>0&&el.scrollTop<max-1)||(e.deltaY<0&&el.scrollTop>1)))return;
    }
    const locked=document.body.classList.contains('model-toolbar-locked');
    const scroller=locked?document.querySelector(state.mmView!=='list'?'#mmMasonryViewport':'#mmTableWrap'):document.querySelector('.content');
    if(scroller&&scroller.scrollHeight>scroller.clientHeight){e.preventDefault();const zoom=parseFloat(getComputedStyle(document.documentElement).zoom)||1;scroller.scrollTop+=e.deltaY*(e.deltaMode===1?18:e.deltaMode===2?scroller.clientHeight:1)/zoom;}
  },{passive:false});
  schedule();
})();
