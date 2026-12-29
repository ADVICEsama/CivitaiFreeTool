/* A real initialization stage, deliberately not a fabricated percentage. */
(()=>{'use strict';const stage=document.getElementById('startupStage');if(!stage)return;
let finished=false;
function finish(){
  document.removeEventListener('DOMContentLoaded',finish);
  window.removeEventListener('cft:controls-ready',finish);
  // Reserve only the settings heading, not the actual native buttons. Once
  // Windows replies, data-window-buttons takes precedence even on fallback.
  const cfg=typeof state==='undefined'?null:state.cfg;
  if(location.protocol==='file:'&&cfg&&cfg.integrated_titlebar!==false&&cfg.window_appearance!=='system'){
    document.getElementById('page-settings')?.setAttribute('data-compact-caption','');
  }
  finished=true;stage.hidden=true;clearTimeout(timer);
}
const timer=setTimeout(()=>{if(finished)return;const label=stage.querySelector('p');label.dataset.i18n='startup.slow';label.textContent=window.CFTI18n?.t('startup.slow')||'连接时间较长，可重试界面；后台下载不会因此被删除。';stage.querySelector('button').hidden=false;},15000);
stage.querySelector('button').onclick=()=>location.reload();
window.addEventListener('cft:ui-ready',()=>{
  // The HTTP bridge can return before the theme scripts. Reveal as soon as
  // controls have their final geometry; parsing is only a failure fallback.
  if(window.CFTEndfieldControls||document.readyState!=='loading')return finish();
  window.addEventListener('cft:controls-ready',finish,{once:true});
  document.addEventListener('DOMContentLoaded',finish,{once:true});
},{once:true});
window.addEventListener('beforeunload',()=>clearTimeout(timer),{once:true});
})();
