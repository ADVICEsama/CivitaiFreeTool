/* Opt in by binding wheel:open in the local shortcut catalog. Only existing
   non-destructive commands are reachable; no alternate action dispatcher. */
window.CFTWheel=(()=>{
  'use strict';
  const t=key=>CFTI18n.t('wheel.'+key);
  const model=[
    ['model:favorite','favorite','star'],['model:preview','preview','image'],
    ['model:next','next','chevron-down'],['model:select','check','check'],
    ['model:previous','previous','chevron-down'],['context:copy_name','copy','copy']
  ];
  const picture=[
    ['image:ivFit','fit','scan','#ivFit'],['image:ivPlus','enlarge','plus','#ivPlus'],
    ['image:next','next','chevron-down','.iv-next'],['image:ivActual','actual','ruler','#ivActual'],
    ['image:previous','previous','chevron-down','.iv-prev'],['image:ivMinus','shrink','minus','#ivMinus']
  ];
  const pages={download:'download',dlmanager:'list',models:'layers',updates:'update',reverse:'search',workflow:'workflow',settings:'settings'};
  const visible=el=>el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden';
  function blocked(){
    return [...document.querySelectorAll('#ctxMenu,#ivContext,#obMask,.rd-mask,.df-mask,.mm-menu.open,.folders-panel.open,[role=dialog],dialog[open],.large-model-open #detailMask')]
      .some(el=>visible(el)&&el!==imageViewer?.root&&!el.contains(imageViewer?.root||null));
  }
  function allowed(item){
    const [id,,,selector]=item;
    if(!commandRegistry.has(id)||shortcutRunning.has(id))return false;
    if(selector){
      const button=imageViewer?.root.querySelector(selector);
      return !!button&&!button.disabled&&button.getAttribute('aria-disabled')!=='true';
    }
    if(id.startsWith('page:'))return true;
    if(!state.display.length)return false;
    const row=currentShortcutModel();
    if(id==='model:previous')return !row||state.display.indexOf(row)>0;
    if(id==='model:next')return !row||state.display.indexOf(row)<state.display.length-1;
    return !!row;
  }
  let wheel=null,point=null;
  function valid(){
    return !blocked()&&state.cfg.shortcuts_enabled===true&&wheel.viewer===imageViewer&&
      wheel.page===document.querySelector('.nav-tab.active')?.dataset.page&&
      (imageViewer?wheel.image===imageViewer.index:wheel.page!=='models'||wheel.path===currentShortcutModel()?.path);
  }
  async function close(commit=false){
    if(!wheel)return;
    const {element,index,items,previous}=wheel;
    const item=items[index];
    const execute=commit&&item&&valid()&&allowed(item);
    wheel=null;
    element.remove();
    if(previous?.isConnected&&document.activeElement===document.body)previous.focus({preventScroll:true});
    if(!execute)return;
    const [id]=item;
    shortcutRunning.add(id);
    try{await commandRegistry.get(id).run();}
    catch{setStatus(t('failed'));}
    finally{shortcutRunning.delete(id);}
  }
  function choose(i){
    const {buttons,caption,element}=wheel;
    if(i>=0&&buttons[i].disabled)i=-1;
    if(wheel.index===i)return;
    wheel.index=i;
    buttons.forEach((b,n)=>b.classList.toggle('is-current',n===i));
    caption.textContent=i<0?t('cancel'):buttons[i].getAttribute('aria-label');
    if(i<0)element.removeAttribute('aria-activedescendant');
    else element.setAttribute('aria-activedescendant',buttons[i].id);
  }
  function sector(x,y){
    const {cx,cy,radius}=wheel;
    const dx=x-cx,dy=y-cy,d=Math.hypot(dx,dy)/radius;
    if(d<.43||d>1)return -1;
    return (Math.round(Math.atan2(dx,-dy)*3/Math.PI)+6)%6;
  }
  function open(e){
    if(wheel||blocked()||!e?.code||e.repeat||e.target.isContentEditable)return;
    const page=document.querySelector('.nav-tab.active')?.dataset.page;
    if(!pages[page])return;
    const items=imageViewer?picture:page==='models'?model:
      Object.entries(pages).filter(([id])=>id!==page).map(([id,icon])=>['page:'+id,'nav.'+id,icon]);
    const element=document.createElement('div');
    element.className='command-wheel';
    element.setAttribute('role','menu');
    element.setAttribute('aria-label',t('open'));
    element.tabIndex=-1;
    const caption=document.createElement('span');
    caption.className='wheel-caption';
    caption.setAttribute('aria-live','polite');
    element.append(caption);
    const buttons=items.map((item,i)=>{
      const [id,key,icon]=item;
      const b=document.createElement('button');
      b.type='button';b.id='wheel-sector-'+i;b.tabIndex=-1;
      b.setAttribute('role','menuitem');
      b.setAttribute('aria-label',id.startsWith('page:')?CFTI18n.t(key):t(key));
      b.disabled=!allowed(item);
      b.dataset.action=id;
      b.style.setProperty('--angle',i*60+'deg');
      b.innerHTML=_icon(icon);
      b.addEventListener('click',event=>{
        if(wheel?.element!==element)return;
        choose(event.detail?sector(event.clientX,event.clientY):i);
        close(true);
      });
      element.append(b);
      return b;
    });
    const previous=document.activeElement;
    if(element.showPopover)element.setAttribute('popover','manual');
    document.body.append(element);
    element.showPopover?.();
    const radius=element.getBoundingClientRect().width/2;
    const anchor=point||{x:innerWidth/2,y:innerHeight/2};
    const clamp=(n,length)=>Math.max(radius+6,Math.min(n,length-radius-6));
    const cx=clamp(anchor.x,innerWidth),cy=clamp(anchor.y,innerHeight);
    const zoom=Number(document.documentElement.style.zoom)||1;
    element.style.left=cx/zoom+'px';element.style.top=cy/zoom+'px';
    wheel={element,buttons,caption,items,page,viewer:imageViewer,image:imageViewer?.index,
      path:page==='models'?currentShortcutModel()?.path:null,code:e.code,previous,cx,cy,radius};
    choose(-1);
    element.focus({preventScroll:true});
  }
  window.addEventListener('pointermove',e=>{
    point={x:e.clientX,y:e.clientY};
    if(wheel)choose(sector(point.x,point.y));
  },{passive:true});
  window.addEventListener('pointerdown',e=>{
    if(wheel&&(e.button!==0||!wheel.element.contains(e.target)))close();
  },true);
  window.addEventListener('keydown',e=>{
    if(!wheel)return;
    e.stopImmediatePropagation();
    if(e.key==='Tab'){close();return;}
    e.preventDefault();
    if(e.key==='Escape'){close();return;}
    if(e.code===wheel.code)return;
    if(e.key==='Enter'||e.key===' '){close(true);return;}
    if(!['ArrowLeft','ArrowUp','ArrowRight','ArrowDown','Home','End'].includes(e.key))return;
    const dir=['ArrowLeft','ArrowUp','End'].includes(e.key)?-1:1;
    let i=['Home','End'].includes(e.key)||wheel.index<0?(dir===1?-1:0):wheel.index;
    for(let n=0;n<6;n++){
      i=(i+dir+6)%6;
      if(!wheel.buttons[i].disabled){choose(i);break;}
    }
  },true);
  window.addEventListener('keyup',e=>{
    if(!wheel||e.code!==wheel.code)return;
    e.preventDefault();e.stopImmediatePropagation();close(true);
  },true);
  for(const event of ['blur','resize','cft:page-changed','cft:zoom','cft:language-changed','cft:settings-exit'])
    window.addEventListener(event,()=>{point=null;close();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)close();});
  return {open};
})();
