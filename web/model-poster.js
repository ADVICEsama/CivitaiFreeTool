/* One render at a time. Both export paths consume the PNG that finished decoding. */
window.CFTPoster=(()=>{
  'use strict';
  let active=null,queue=Promise.resolve();
  const tr=k=>CFTI18n.t('poster.'+k);
  const node=(parent,tag,cls,text)=>{
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text!==undefined)el.textContent=text;
    parent.append(el);
    return el;
  };
  function open(detail,origin){
    if(active||!detail?.path)return;
    const path=detail.path,count=detail.covers?.length||0;
    const design={template:'index',ratio:'4:5',theme:state.cfg.model_share_theme==='light'?'light':'dark',
      index:0,x:50,y:50,zoom:100,terrain:true,cover:count>0,author:true,version:true,qr:true};
    const mask=node(document.body,'div','poster-mask');
    active=mask;
    const dialog=node(mask,'section','poster-dialog');
    dialog.setAttribute('role','dialog');
    dialog.setAttribute('aria-modal','true');
    dialog.setAttribute('aria-label',tr('title'));
    const head=node(dialog,'header','poster-heading');
    node(head,'h2','',tr('title'));
    const close=node(head,'button','icon-btn');
    close.type='button';close.setAttribute('aria-label',tr('close'));close.innerHTML=_icon('x');
    const body=node(dialog,'div','poster-workspace');
    const preview=node(body,'div','poster-preview');
    const picture=node(preview,'img');
    picture.alt=tr('title');picture.hidden=true;
    const controls=node(body,'fieldset','poster-controls');
    const group=(key,values,caption,parent=controls)=>{
      const field=node(parent,'fieldset','poster-group');
      node(field,'legend','',tr(key));
      for(const value of values){
        const label=node(field,'label');
        const input=node(label,'input');
        input.type='radio';input.name='poster-'+key;input.value=String(value);
        const property=key==='image'?'index':key;input.checked=value===design[property];
        node(label,'span','',caption(value));
        input.onchange=()=>{if(input.checked){design[property]=value;schedule();}};
      }
      return field;
    };
    group('template',['index','print'],tr);
    group('ratio',['16:9','1:1','4:5','9:16'],v=>v);
    group('theme',['dark','light'],v=>CFTI18n.t('share.'+v));
    const layers=node(controls,'fieldset','poster-layers');
    node(layers,'legend','',tr('layers'));
    for(const key of ['cover','terrain','author','version','qr']){
      const label=node(layers,'label');
      const input=node(label,'input');
      input.type='checkbox';input.name='poster-'+key;input.checked=design[key];
      input.disabled=key==='cover'&&!count;
      node(label,'span','',tr(key));
      input.onchange=()=>{design[key]=input.checked;crop.disabled=!design.cover;schedule();};
    }
    const crop=node(controls,'fieldset','poster-crop');
    crop.disabled=!count;
    if(count>1)group('image',Array.from({length:count},(_,i)=>i),v=>v+1,crop);
    for(const key of ['zoom','x','y']){
      const label=node(crop,'label');
      node(label,'span','',tr(key));
      const slider=node(label,'input');
      slider.type='range';slider.name='poster-'+key;
      slider.min=key==='zoom'?100:0;slider.max=key==='zoom'?250:100;slider.value=design[key];
      const value=node(label,'output','',slider.value+'%');
      slider.oninput=()=>{design[key]=Number(slider.value);value.textContent=slider.value+'%';schedule();};
    }
    const status=node(dialog,'div','poster-status');
    status.setAttribute('role','status');
    const footer=node(dialog,'footer','poster-actions');
    function button(key,icon){
      const b=node(footer,'button',key==='save'?'btn btn-primary':'btn',tr(key));
      b.type='button';b.dataset.actionIcon=icon;b.dataset.posterAction=key;
      return b;
    }
    const retry=button('retry','refresh'),copy=button('copy','copy'),save=button('save','download');
    retry.hidden=true;
    let generation=0,previewData=null,timer,exporting=false;
    function dispose(){
      if(active!==mask||exporting)return;
      active=null;generation++;clearTimeout(timer);
      window.removeEventListener('keydown',keyboard,true);
      mask.remove();
      if(origin?.isConnected)origin.focus({preventScroll:true});
      if(previewData)release(previewData);
    }
    function release(data){
      if(data?.token)return api.call('export_model_poster',data.token,'release').catch(()=>{});
    }
    function keyboard(e){
      e.stopImmediatePropagation();
      if(e.key==='Escape'){e.preventDefault();dispose();return;}
      if(e.key!=='Tab')return;
      const items=[...dialog.querySelectorAll('input:enabled,button:enabled')]
        .filter(el=>el.getClientRects().length&&(el.type!=='radio'||el.checked));
      if(!items.length){e.preventDefault();return;}
      if(!items.includes(document.activeElement)||document.activeElement===(e.shiftKey?items[0]:items.at(-1))){
        e.preventDefault();(e.shiftKey?items.at(-1):items[0]).focus();
      }
    }
    function report(message,error=false){
      status.textContent=message;
      status.classList.toggle('is-error',error);
    }
    function schedule(){
      clearTimeout(timer);
      const revision=++generation;
      const current=()=>active===mask&&generation===revision;
      save.disabled=copy.disabled=true;retry.hidden=true;
      preview.setAttribute('aria-busy','true');
      report(CFTI18n.t('share.working'));
      timer=setTimeout(()=>{
        queue=queue.then(async()=>{
          if(!current())return;
          let result;
          try{
            result=await api.call('preview_model_poster',path,{...design});
            if(!result?.ok||!result.b64||!result.token)throw Error();
            const next=new Image();
            next.src='data:image/png;base64,'+result.b64;
            await next.decode();
            if(!current()){await release(result);return;}
            previewData=result;
            picture.src=next.src;picture.hidden=false;
            const warnings=[];
            if(design.cover&&!result.cover)warnings.push(tr('noCover'));
            if(design.qr&&!result.link)warnings.push(CFTI18n.t('share.noLink'));
            report([next.naturalWidth+' × '+next.naturalHeight+' PNG',...warnings].join(' · '));
            save.disabled=copy.disabled=false;
          }catch{
            if(result?.ok)await release(result);
            if(!current())return;
            picture.hidden=true;retry.hidden=false;report(tr('error'),true);
          }finally{
            if(current())preview.setAttribute('aria-busy','false');
          }
        });
      },120);
    }
    async function output(action){
      if(exporting||!previewData||save.disabled)return;
      exporting=true;controls.disabled=copy.disabled=save.disabled=close.disabled=true;
      try{
        const result=await api.call('export_model_poster',previewData.token,action);
        if(result?.canceled){report(tr('canceled'));return;}
        if(result?.browser){
          const bytes=Uint8Array.from(atob(previewData.b64),c=>c.charCodeAt(0));
          const blob=new Blob([bytes],{type:'image/png'});
          if(action==='copy')await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
          else{
            const a=document.createElement('a');
            a.download='CFT-poster.png';a.href=URL.createObjectURL(blob);a.click();
            setTimeout(()=>URL.revokeObjectURL(a.href),60000);
            report(tr('requested'));return;
          }
        }else if(!result?.ok)throw Error();
        report(action==='copy'?CFTI18n.t('share.copied'):tr('saved'));
      }catch{retry.hidden=false;report(tr('error'),true);}
      finally{
        exporting=false;controls.disabled=copy.disabled=save.disabled=close.disabled=false;
        (action==='copy'?copy:save).focus({preventScroll:true});
      }
    }
    retry.onclick=schedule;save.onclick=()=>output('save');copy.onclick=()=>output('copy');
    close.onclick=dispose;
    window.addEventListener('keydown',keyboard,true);
    close.focus({preventScroll:true});
    window.CFTModalMotion?.enter(mask);
    schedule();
  }
  document.addEventListener('click',e=>{
    const b=e.target.closest('#dPoster');
    if(b)open(detailRow,b);
  });
  return {open};
})();
