/* Shared Endfield terrain. Planar contour drawing, no moving UI; bounded flow rendering while visible. */
(()=>{'use strict';
 const asset=new URL('terrain-contours.svg',document.currentScript.src).href;
 let geometry;
 function loadGeometry(){return geometry||(geometry=fetch(asset).then(r=>{if(!r.ok)throw Error('Terrain asset unavailable');return r.text();}).then(text=>{
   const doc=new DOMParser().parseFromString(text,'image/svg+xml');
   return [...doc.querySelectorAll('path[d]')].map((p,level)=>({level,segments:[...p.getAttribute('d').matchAll(/M([\d.-]+),([\d.-]+)L([\d.-]+),([\d.-]+)/g)].map(m=>m.slice(1).map(Number))})).filter(p=>p.segments.length);
 }));}
 function mount(host,{strength=1,interactive=true,flow=false,fps=24,cover=false}={}){
   const canvas=document.createElement('canvas');canvas.className='ef-terrain-canvas';canvas.setAttribute('aria-hidden','true');host.append(canvas);
   const ctx=canvas.getContext('2d'),motion=matchMedia('(prefers-reduced-motion: reduce)');
   let contours=[],width=0,height=0,enabled=true,visible=true,disposed=false,x=0,y=0,tx=0,ty=0,draws=0,phase=0;
   const dark=()=>host.dataset.palette==='dark'||(host.dataset.palette!=='light'&&document.documentElement.dataset.theme!=='light_endfield');
   let scale=1,originX=0,originY=0;
   function project(X,Y){
     return [originX+(X-600)*scale,originY+(Y-450)*scale];
   }
   function draw(){
     if(!width||!height||disposed)return;
     draws++;ctx.clearRect(0,0,width,height);
     const rgb=dark()?'193,204,205':'43,55,54';
     const drifting=flow&&!(motion.matches||window.CFTMotion?.reduced());
     scale=cover?Math.max(width/1100,height/800):Math.min(width/1200,height/900);
     originX=width*.5+x*7+(drifting?Math.sin(phase)*4:0);
     originY=height*.5+y*6+(drifting?Math.cos(phase)*3:0);
     ctx.fillStyle=`rgba(${rgb},${.22*strength})`;
     const step=Math.max(20,30*scale);
     for(let i=originX%step;i<width;i+=step)for(let j=originY%step;j<height;j+=step)ctx.fillRect(i,j,1.2,1.2);
     for(const {level,segments} of contours){
       ctx.beginPath();for(const [a,b,c,d] of segments){const p=project(a,b),q=project(c,d);ctx.moveTo(p[0],p[1]);ctx.lineTo(q[0],q[1]);}
       ctx.strokeStyle=`rgba(${rgb},${(level%5===0?.67:.37)*strength})`;ctx.lineWidth=level%5===0?1.25:.65;ctx.stroke();
     }
     // Print marks use a fixed screen radius, independent of the map scale.
     const pins=[project(225,260),project(705,490)];
     ctx.strokeStyle=accent;ctx.fillStyle=accent;ctx.lineWidth=1;ctx.globalAlpha=.75*strength;
     for(const [u,v] of pins){
       ctx.strokeRect(u-6,v-6,12,12);ctx.fillRect(u-1.5,v-1.5,3,3);
     }
     ctx.beginPath();ctx.moveTo(...pins[0]);ctx.lineTo(...pins[1]);ctx.stroke();ctx.globalAlpha=1;
     canvas.dataset.draws=String(draws);canvas.dataset.ready=String(contours.length>0);
   }
   function tick(now=performance.now()){if(disposed||document.hidden||!enabled||!visible||window.CFTMotion?.paused())return;
     const flowing=flow&&!(motion.matches||window.CFTMotion?.reduced());
     phase=now*.00013;
     x+=(tx-x)*.22;y+=(ty-y)*.22;
     const moving=Math.abs(tx-x)+Math.abs(ty-y)>=.002;
     if(!moving){x=tx;y=ty;}
     draw();if(moving||flowing)CFTMotion.requestPaint(tick,fps);
   }
   function request(){if(!disposed&&!document.hidden&&enabled&&visible)CFTMotion.requestPaint(tick,fps);}
   function reset(){tx=ty=x=y=0;CFTMotion.cancelPaint(tick);request();}
   function pointer(e){if(!visible||!interactive||(motion.matches||window.CFTMotion?.reduced())||!enabled||document.hidden||e.pointerType==='touch')return;const r=host.getBoundingClientRect();tx=Math.max(-1,Math.min(1,(e.clientX-r.left)/Math.max(r.width,1)*2-1));ty=Math.max(-1,Math.min(1,(e.clientY-r.top)/Math.max(r.height,1)*2-1));request();}
   let accent;
   function refreshPalette(){
     accent=dark()?getComputedStyle(document.documentElement).getPropertyValue('--ef-yellow').trim()||'#ffef01':'#807500';
     request();
   }
   refreshPalette();
   function resize(){const r=host.getBoundingClientRect();width=Math.round(r.width);height=Math.round(r.height);const dpr=Math.min(devicePixelRatio||1,Number(document.documentElement.dataset.terrainPixelRatio)||1.5);canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr);ctx.setTransform(dpr,0,0,dpr,0,0);request();}
   const intersection=new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting!==false;if(!visible){CFTMotion.cancelPaint(tick);}else request();});intersection.observe(host);
   window.addEventListener('cft:activity-changed',request);
   function configure(){resize();reset();}
   window.addEventListener('cft:config-saved',configure);
   window.addEventListener('cft:window-moving',request);
   const observer=new ResizeObserver(resize);observer.observe(host);
   const themeObserver=new MutationObserver(refreshPalette);themeObserver.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
   document.addEventListener('pointermove',pointer,{passive:true});document.documentElement.addEventListener('pointerleave',reset);document.addEventListener('visibilitychange',reset);motion.addEventListener('change',reset);
   loadGeometry().then(data=>{if(disposed)return;contours=data;request();}).catch(()=>{canvas.dataset.ready='error';});
   return {reset,setFlow(value){flow=!!value;reset();},setFps(value){fps=Math.max(1,Math.min(24,Number(value)||24));},setInteractive(value){interactive=!!value;reset();},setEnabled(value){enabled=!!value;if(!enabled){CFTMotion.cancelPaint(tick);}if(enabled){resize();request();}},
     destroy(){window.removeEventListener('cft:activity-changed',request);disposed=true;CFTMotion.cancelPaint(tick);observer.disconnect();intersection.disconnect();window.removeEventListener('cft:config-saved',configure);window.removeEventListener('cft:window-moving',request);themeObserver.disconnect();document.removeEventListener('pointermove',pointer);document.documentElement.removeEventListener('pointerleave',reset);document.removeEventListener('visibilitychange',reset);motion.removeEventListener('change',reset);canvas.remove();}};
 }
 window.CFTTerrain={mount};
})();
