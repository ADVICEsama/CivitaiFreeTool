/* Stable inventory layout and opt-in numbered pages. Indices always refer to the full filtered inventory. */
(()=>{'use strict';
 let pageOffset=0,lastFilter='',saveTimer=0,layoutTimer=0,gridSize=220,nav,modeControl,sizeControl;
 const q=s=>document.querySelector(s),cfg=()=>typeof state!=='undefined'?state.cfg||{}:{},active=()=>q('#page-models.active');
 const clamp=(v,min,max,step)=>Math.max(min,Math.min(max,Math.round((Number(v)||min)/step)*step));
 function filterChanged(){const signature=JSON.stringify([q('#mmFilter')?.value.trim().toLowerCase(),state.mmTypeF,state.mmBaseF,state.mmAuthorF,state.mmFolderF,state.mmStF,state.mmPinnedOnly]);if(signature!==lastFilter){lastFilter=signature;state.mmPage=1;}}
 function scrollTop(){const locked=q('#page-models')?.classList.contains('mm-toolbar-locked'),host=locked?q('#mmMasonryViewport'):q('.content');if(host)host.scrollTop=0;}
 function refresh(reset=false){if(typeof state==='undefined')return;if(reset){state.mmPage=1;scrollTop();}if(active()&&typeof renderMm==='function')renderMm();}
 function syncSize(){if(sizeControl){sizeControl.hidden=state.mmView!=='grid';sizeControl.querySelector('input').value=gridSize;sizeControl.querySelector('output').textContent=gridSize+' px';}const s=q('#setting-model_grid_size');if(s)s.value=gridSize;const output=q('#setting-model_grid_size-output');if(output)output.textContent=gridSize+' px';}
 function setGridSize(value,save=false){const old=gridSize;gridSize=clamp(value||220,100,500,10);document.documentElement.style.setProperty('--model-grid-size',gridSize+'px');if(typeof state!=='undefined'&&state.cfg)state.cfg.model_grid_size=gridSize;syncSize();if(typeof syncModelImageSizeControl==='function')syncModelImageSizeControl();if(old!==gridSize&&state.mmView==='grid')scheduleLayout();if(save){clearTimeout(saveTimer);saveTimer=setTimeout(async()=>{try{if(await api.call('save_config',{model_grid_size:gridSize})===false)throw Error('save');if(typeof markSettingSaved==='function')markSettingSaved('model_grid_size');}catch{setStatus('方格大小保存失败');}},350);}}
 function pageRows(rows){const c=cfg(),enabled=!!c.model_pagination,size=clamp(c.model_page_size||60,12,240,12),total=Math.max(1,Math.ceil(rows.length/size));state.mmPage=Math.max(1,Math.min(total,Number(state.mmPage)||1));pageOffset=enabled?(state.mmPage-1)*size:0;renderNav(rows.length,total,size,enabled);syncSize();return enabled?rows.slice(pageOffset,pageOffset+size):rows;}
 function renderNav(count,total,size,enabled){if(!nav)return;nav.hidden=!enabled;modeControl.checked=enabled;q('#mmPageSize').value=size;const sizeWrap=q('#mmPageSize').closest('.cft-model-select');(sizeWrap||q('#mmPageSize')).hidden=!enabled;nav.replaceChildren();if(!enabled)return;const add=(label,page,current=false,disabled=false)=>{const b=document.createElement('button');b.type='button';b.className='mm-page-button';b.textContent=label;b.disabled=disabled;b.dataset.page=page;if(current)b.setAttribute('aria-current','page');b.setAttribute('aria-label',label==='‹'?'上一页':label==='›'?'下一页':'第 '+page+' 页');nav.append(b);};add('‹',state.mmPage-1,false,state.mmPage===1);const pages=new Set([1,total,...Array.from({length:5},(_,i)=>state.mmPage+i-2).filter(p=>p>0&&p<=total)]);let previous=0;[...pages].sort((a,b)=>a-b).forEach(p=>{if(previous&&p-previous>1){const dots=document.createElement('span');dots.textContent='…';nav.append(dots);}add(String(p),p,p===state.mmPage);previous=p;});add('›',state.mmPage+1,false,state.mmPage===total);const note=document.createElement('small');note.textContent=count?'共 '+count+' 个 · '+total+' 页':'没有匹配的模型';nav.append(note);}
 const observedCards=new WeakSet();
 const cardGeometry=new ResizeObserver(entries=>{
  if(state.mmView!=='masonry')return;
  for(const entry of entries){
   const card=entry.target;
   if(!card.isConnected||card.hasAttribute('data-mm-deferred')||!entry.contentRect.height)continue;
   const height=entry.borderBoxSize?.[0]?.blockSize||entry.contentRect.height;
   const span=Math.max(1,Math.ceil((height+12)/8));
   if(card.style.getPropertyValue('--mm-span')!==String(span))card.style.setProperty('--mm-span',span);
   const intrinsic='auto '+Math.round(entry.contentRect.height*1000)/1000+'px';
   if(card.style.containIntrinsicHeight!==intrinsic)card.style.containIntrinsicHeight=intrinsic;
   if(!card.hasAttribute('data-measured'))card.setAttribute('data-measured','');
  }
 });
 function observeCards(cards){for(const card of cards){if(!observedCards.has(card)){observedCards.add(card);cardGeometry.observe(card);}}}
 function releaseCards(cards){for(const card of cards){cardGeometry.unobserve(card);observedCards.delete(card);}}
 function relayout(){
  if(!active()||!['masonry','grid'].includes(state.mmView))return;
  const root=q('#mmMasonry');if(!root)return;
  if(state.mmView==='masonry'){root.dataset.stableColumns=String(mmMasonryColumns(root));}
 }
 function scheduleLayout(){if(layoutTimer)return;layoutTimer=requestAnimationFrame(()=>{layoutTimer=0;relayout();});}
 function setup(){const filters=q('.ef-model-filters'),views=q('#mmViewSeg');if(!filters||!views)return;const options=document.createElement('div');options.className='mm-pagination-options';options.innerHTML='<label><input id="mmPagination" type="checkbox"/>翻页</label><select id="mmPageSize" aria-label="每页模型数">'+[12,24,36,60,96,120,180,240].map(n=>'<option value="'+n+'">'+n+' / 页</option>').join('')+'</select>';filters.append(options);modeControl=q('#mmPagination');const persist=async patch=>{Object.assign(state.cfg,patch);refresh(true);try{if(await api.call('save_config',patch)===false)throw Error('save');}catch{setStatus('翻页设置保存失败');}};modeControl.onchange=()=>persist({model_pagination:modeControl.checked});q('#mmPageSize').onchange=e=>persist({model_page_size:Number(e.target.value)});nav=document.createElement('nav');nav.className='mm-pagination';nav.id='mmPaginationNav';nav.setAttribute('aria-label','模型页码');filters.append(nav);nav.onclick=e=>{const b=e.target.closest('[data-page]');if(!b||b.disabled)return;state.mmPage=Number(b.dataset.page);scrollTop();refresh();};setGridSize(cfg().model_grid_size||220);
  // The grid already fits the available track width, even at fractional zoom.
  let lastWidth=0;
  new ResizeObserver(([entry])=>{
   const width=entry.contentRect.width;
   if(!width||width===lastWidth)return;
   lastWidth=width;scheduleLayout();
  }).observe(q('#mmMasonry'));
  window.addEventListener('cft:model-card-size',scheduleLayout);window.addEventListener('cft:zoom',scheduleLayout);window.addEventListener('cft:page-changed',()=>{if(active())scheduleLayout();});}
 window.CFTModelManagement={ensureLayout:scheduleLayout,observeCards,releaseCards,pageRows,offset:()=>pageOffset,filterChanged,setGridSize,refresh};
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',setup,{once:true});else setup();
})();
