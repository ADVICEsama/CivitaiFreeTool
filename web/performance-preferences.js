/* One-time upgrade choice. Only UI preferences change; no task/model/network settings. */
(()=>{'use strict';const root=document.documentElement,revision=1;let dialog=null,saving=false,timer=0;
 const presets={extreme:{performance_profile:'extreme',ui_animations:true,pause_effects_while_dragging:false,endfield_parallax:true,effects_fps_limit:0,terrain_pixel_ratio:2},high:{performance_profile:'high',ui_animations:true,pause_effects_while_dragging:true,endfield_parallax:true,effects_fps_limit:60,terrain_pixel_ratio:1.5},balanced:{performance_profile:'balanced',ui_animations:true,pause_effects_while_dragging:true,endfield_parallax:true,effects_fps_limit:30,terrain_pixel_ratio:1},low:{performance_profile:'low',ui_animations:false,pause_effects_while_dragging:true,endfield_parallax:false,effects_fps_limit:30,terrain_pixel_ratio:1}};
 const profileName=name=>({full:'high',static:'low'})[name]||name;
 let backgroundMode='foreground';
 const paused=()=>backgroundMode==='hidden'||root.dataset.nativeWindowMoving==='true'&&root.dataset.pauseDragEffects!=='false';
 const effectiveFps=value=>backgroundMode==='background'?Math.min(Number(value)||360,10):Number(value);
 // Only decorative canvases use this clock. Business timers run independently.
 const pending=new Map(), lastPaint=new WeakMap();
 let raf=0,wake=0,wakeAt=Infinity,painting=false;
 function stopClock(){
  if(raf)cancelAnimationFrame(raf);
  if(wake)clearTimeout(wake);
  raf=wake=0;wakeAt=Infinity;
 }
 function dueAt(fn,rate){
  const limit=effectiveFps(rate);
  return limit>0&&lastPaint.has(fn)?lastPaint.get(fn)+1000/limit:0;
 }
 function schedulePaint(){
  if(painting)return;
  if(!pending.size||paused()||document.hidden){stopClock();return;}
  if(raf)return;
  let next=Infinity;
  for(const [fn,rate] of pending)next=Math.min(next,dueAt(fn,rate));
  if(wake&&wakeAt<=next)return;
  if(wake)clearTimeout(wake);
  wake=0;wakeAt=Infinity;
  // Sleep between sparse background frames instead of polling every display refresh.
  const wait=next-performance.now()-12;
  if(wait>4){
   wakeAt=next;
   wake=setTimeout(()=>{wake=0;wakeAt=Infinity;schedulePaint();},wait);
  }else raf=requestAnimationFrame(paint);
 }
 function paint(now){
  raf=0;
  if(paused()||document.hidden)return;
  painting=true;
  try{
   for(const [fn,rate] of [...pending]){
    if(!pending.has(fn))continue;
    const due=dueAt(fn,rate);
    if(now+.6<due)continue;
    pending.delete(fn);
    const interval=1000/effectiveFps(rate);
    lastPaint.set(fn,due&&now-due<interval*.5?due:now);
    try{fn(now);}catch(error){console.error('CFT visual frame',error);}
   }
  }finally{painting=false;schedulePaint();}
 }
 function requestPaint(fn,rate){
  pending.set(fn,rate);schedulePaint();
 }
 function cancelPaint(fn){
  pending.delete(fn);lastPaint.delete(fn);schedulePaint();
 }
 window.addEventListener('cft:window-moving',schedulePaint);
 const backgroundAnimations=new Set();
 function syncActivity(){
  const hidden=document.hidden||root.dataset.nativeWindowHidden==='true';
  const focused=root.dataset.nativeWindowActive===undefined?document.hasFocus():root.dataset.nativeWindowActive==='true';
  const next=hidden?'hidden':focused?'foreground':'background';
  if(next===backgroundMode)return;
  backgroundMode=next;root.dataset.effectActivity=next;stopClock();schedulePaint();
  if(next!=='foreground'){for(const a of document.getAnimations()){if(a.playState==='running'&&a.effect?.getComputedTiming().endTime===Infinity){backgroundAnimations.add(a);a.pause();}}}
  else {for(const a of backgroundAnimations){if(!reduced()&&!paused()&&a.playState==='paused'&&a.effect?.target?.isConnected)a.play();}backgroundAnimations.clear();}
  window.dispatchEvent(new CustomEvent('cft:activity-changed',{detail:{mode:next}}));
 }
 document.addEventListener('visibilitychange',syncActivity);
 window.addEventListener('focus',syncActivity);window.addEventListener('blur',syncActivity);
 window.addEventListener('cft:native-activity',syncActivity);
 window.addEventListener('cft:ui-ready',syncActivity);
 const motionPreference=matchMedia('(prefers-reduced-motion: reduce)');
 const reduced=()=>root.dataset.uiAnimations==='false'||root.dataset.performanceProfile==='low'||motionPreference.matches;
 // Short, non-blocking reveals only on explicit changes, never on scroll or data refresh.
 const reveals=new Map();
 function cancelReveal(channel){
   reveals.get(channel)?.cancel();
   reveals.delete(channel);
 }
 function reveal(channel,target){
   cancelReveal(channel);
   if(!target?.isConnected||!target.animate||reduced()||document.hidden||root.dataset.endfield!=='true')return;
   const animation=target.animate([{opacity:.74},{opacity:1}],{
     id:'cft-reveal-'+channel,duration:130,easing:'cubic-bezier(.2,.8,.2,1)'
   });
   reveals.set(channel,animation);
   animation.onfinish=animation.oncancel=()=>{
     if(reveals.get(channel)===animation)reveals.delete(channel);
   };
 }
 function settleReveals(){
   if(reduced()||document.hidden)for(const channel of reveals.keys())cancelReveal(channel);
 }
 motionPreference.addEventListener('change',settleReveals);
 document.addEventListener('visibilitychange',settleReveals);
 new MutationObserver(settleReveals).observe(root,{attributes:true,attributeFilter:['data-performance-profile','data-ui-animations']});
 function sync(cfg){window.cftEffectsFpsLimit=Number(cfg.effects_fps_limit??60);root.dataset.pauseDragEffects=String(cfg.pause_effects_while_dragging!==false);root.dataset.uiAnimations=String(cfg.ui_animations!==false);root.dataset.performanceProfile=cfg.performance_profile||'custom';root.dataset.terrainPixelRatio=String(cfg.terrain_pixel_ratio||1.5);if(reduced())for(const a of document.getAnimations()){if(a.playState!=='running')continue;try{const end=a.effect?.getComputedTiming().endTime;if(Number.isFinite(end))a.finish();else a.pause();}catch{}}}
 async function savePatch(patch){saving=true;try{const ok=await api.call('save_config',patch);if(!ok)throw Error('save');Object.assign(state.cfg,patch);sync(state.cfg);applyUiAppearance();window.CFTEndfield?.reset();window.dispatchEvent(new CustomEvent('cft:config-saved',{detail:patch}));for(const [k,v] of Object.entries(patch)){const e=document.querySelector('#settingsForm [data-key="'+k+'"]');if(e){e.type==='checkbox'?e.checked=!!v:e.value=v;if(typeof markSettingSaved==='function')markSettingSaved(k);}}window.CFTEndfieldSettings?.refresh();setStatus('性能设置已保存');return true;}catch{for(const k of Object.keys(patch)){const e=document.querySelector('#settingsForm [data-key="'+k+'"]');if(e)e.type==='checkbox'?e.checked=state.cfg[k]!==false:e.value=state.cfg[k]??'custom';}setStatus('性能设置保存失败，原设置未改变');return false;}finally{saving=false;}}
 let saveQueue=Promise.resolve();function applyPatch(patch){const result=saveQueue.then(()=>savePatch(patch));saveQueue=result.catch(()=>{});return result;}
 const applyProfile=async name=>(name=profileName(name),presets[name])?applyPatch({...presets[name],performance_prompt_version:revision}):applyPatch({performance_profile:'custom',performance_prompt_version:revision});
 function close(){if(!dialog)return;const e=dialog;dialog=null;if(reduced()){e.remove();return;}e.classList.add('performance-closing');setTimeout(()=>e.remove(),180);}
 function open(){if(dialog)return;const origin=document.activeElement;let selected=profileName(state.cfg.performance_profile);if(!presets[selected])selected='balanced';dialog=document.createElement('div');dialog.id='performanceChoice';dialog.className='performance-choice';
 const choices=[['extreme','01','极致','跟随屏幕刷新率','完整动画 · 高精度背景'],['high','02','高','背景上限 60 FPS','完整动画 · 拖窗时暂缓动效'],['balanced','03','均衡','背景上限 30 FPS','保留动效 · 降低背景绘制负担'],['low','04','低','关闭界面动画','静态外观 · 不影响下载与视频']];
 dialog.innerHTML=`<section role="dialog" aria-modal="true" aria-labelledby="performanceTitle" tabindex="-1"><div class="performance-art" aria-hidden="true"></div><div class="performance-scroll"><header class="performance-head"><img class="performance-wordmark" src="about-wordmark.svg" alt="CivitaiFreeTool 下载器"><small>DISPLAY / PERFORMANCE <strong>01</strong></small></header><div class="performance-intro"><small>YOUR DEVICE / YOUR EXPERIENCE</small><h2 id="performanceTitle">流畅与细节，由你选择 <span>↗</span></h2><p>升级后的首次选择。之后可在「设置 → 性能」调整；保留当前设置不会改变已有配置。</p></div><img class="performance-character" src="about-character-v1.png" alt="" aria-hidden="true"><div class="performance-options" role="radiogroup" aria-label="性能档位">${choices.map(([id,no,title,fps,desc])=>`<button type="button" role="radio" aria-checked="${selected===id}" data-performance="${id}"><small>${no} / ${id.toUpperCase()}</small><b>${title}${id==='balanced'?'<em>推荐</em>':''}</b><strong>${fps}</strong><span>${desc}</span></button>`).join('')}</div><p class="performance-note">极致档不锁 60 帧，实际帧率取决于屏幕、设备与 WebView；所有档位均保留下载和模型功能。</p><p class="performance-error" role="status"></p></div><footer class="performance-actions"><div class="about-action-base"><button type="button" class="btn" id="performanceKeep" data-performance="keep">保留当前设置</button></div><div class="about-action-base"><button type="button" class="btn btn-primary" id="performanceApply" data-performance="apply">应用所选档位</button></div></footer></section>`;document.body.append(dialog);
 dialog.addEventListener('click',async e=>{const b=e.target.closest('[data-performance]');if(!b||saving)return;const name=b.dataset.performance;if(presets[name]){selected=name;dialog.querySelectorAll('[role=radio]').forEach(e=>e.setAttribute('aria-checked',String(e.dataset.performance===selected)));return;}const current=dialog,buttons=[...current.querySelectorAll('button')];buttons.forEach(e=>e.disabled=true);const ok=name==='keep'?await applyPatch({performance_prompt_version:revision}):await applyProfile(selected);if(ok){close();origin?.isConnected&&origin.focus();}else{current.querySelector('.performance-error').textContent='保存失败，请重试；原配置已保留。';buttons.forEach(e=>e.disabled=false);}});
 dialog.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();dialog.querySelector('[data-performance="keep"]').click();}if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)&&e.target.matches('[role=radio]')){e.preventDefault();const radios=[...dialog.querySelectorAll('[role=radio]')],i=radios.indexOf(e.target),next=radios[(i+(['ArrowLeft','ArrowUp'].includes(e.key)?-1:1)+radios.length)%radios.length];next.click();next.focus();}if(e.key==='Tab'){const buttons=[...dialog.querySelectorAll('button:not(:disabled)')];if(!buttons.length)return;const i=buttons.indexOf(document.activeElement);e.preventDefault();buttons[(i+(e.shiftKey?-1:1)+buttons.length)%buttons.length].focus();}});dialog.querySelector('[data-performance="'+selected+'"]').focus();}
 function maybe(){if(typeof state==='undefined'||!state.cfg||state.cfg.performance_prompt_version>=revision||dialog)return;const ob=document.querySelector('#obMask');if(ob&&getComputedStyle(ob).display!=='none')return;if(document.querySelector('.font-picker-mask,.update-whitelist-mask,.model-style-mask'))return;open();}
 function schedule(){clearTimeout(timer);timer=setTimeout(maybe,350);}
 const dragAnimations=new Set();
 window.addEventListener('cft:window-moving',()=>{if(paused()){for(const a of document.getAnimations()){if(a.playState==='running'){dragAnimations.add(a);a.pause();}}}else{for(const a of dragAnimations){if(!reduced()&&a.playState==='paused'&&a.effect?.target?.isConnected)a.play();}dragAnimations.clear();}});
 const ob=document.querySelector('#obMask');if(ob)new MutationObserver(schedule).observe(ob,{attributes:true,attributeFilter:['style','class','hidden']});
 window.CFTMotion={requestPaint,cancelPaint,reduced,paused,effectiveFps,activity:()=>backgroundMode,sync,applyPatch,applyProfile,open,presets,reveal,cancelReveal};window.addEventListener('cft:ui-ready',schedule);
 document.addEventListener('mousedown',e=>{if(e.button!==0||root.dataset.windowButtons!=='true'||!e.target.closest?.('.pywebview-drag-region')||e.target.closest('button,input,select,textarea,a,[role=button]'))return;e.preventDefault();e.stopImmediatePropagation();api.call('window_begin_move').then(r=>{if(r?.ok===false)setStatus(r.msg||'原生拖动暂不可用');}).catch(()=>setStatus('原生拖动失败，请重试'));},true);window.addEventListener('cft:config-saved',()=>{sync(state.cfg);schedule();});
})();
