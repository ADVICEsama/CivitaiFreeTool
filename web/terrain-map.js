/* A single geographical scene behind all seven pages. Only its camera travels;
   page content and sidebar never inherit perspective or pointer transforms. */
(()=>{'use strict';
 const stations=Object.freeze([
  {id:'download',x:820,y:730,h:135,code:'01 / ACQUISITION'},
  {id:'dlmanager',x:1710,y:610,h:126,code:'02 / TRANSFER'},
  {id:'models',x:2630,y:850,h:145,code:'03 / ARCHIVE'},
  {id:'updates',x:2790,y:1760,h:138,code:'04 / VERSION'},
  {id:'reverse',x:1850,y:1940,h:130,code:'05 / IDENTIFY'},
  {id:'workflow',x:900,y:1770,h:143,code:'06 / WORKFLOW'},
  {id:'settings',x:1740,y:1260,h:150,code:'07 / SYSTEM'},
 ].map(Object.freeze));
 const world={minX:-2400,minY:-2400,w:8400,h:7440},roads=[[0,1],[1,2],[2,3],[3,4],[4,5],[5,0],[1,6],[3,6],[5,6]];
 // Low, wide ridges join the individual survey peaks into one non-tiled terrain.
 function elevation(x,y){
  let z=18+10*Math.sin(x/520+y/600)+8*Math.cos(y/380-x/700);
  for(let i=0;i<stations.length;i++){const n=stations[i],dx=(x-n.x)/(i===6?420:350),dy=(y-n.y)/(i%2?310:380);z+=(i===6?65:68+i%3*9)*Math.exp(-.5*(dx*dx+dy*dy));}
  return z+8*Math.sin(x/180+y/310)*Math.cos(y/215);
 }
 let sharedGeometry;
 function geometry(){
  if(sharedGeometry)return sharedGeometry;
  const step=40,nx=world.w/step+1,ny=world.h/step+1,heights=new Float32Array(nx*ny),lines=[];
  for(let y=0;y<ny;y++)for(let x=0;x<nx;x++)heights[y*nx+x]=elevation(world.minX+x*step,world.minY+y*step);
  // Visit each cell once, in the same row-major order as before. Only
  // levels in (min, max] can cross a cell; keep the exact interpolation,
  // saddle rule and segment order for identical strokes and animation.
  const bands=Array.from({length:33},()=>[]);
  for(let y=0;y<ny-1;y++)for(let x=0;x<nx-1;x++){
   const i=y*nx+x,a=heights[i],b=heights[i+1],c=heights[i+nx+1],d=heights[i+nx];
   const firstBand=Math.max(0,Math.floor((Math.min(a,b,c,d)+12)/5)+1);
   const lastBand=Math.min(bands.length-1,Math.floor((Math.max(a,b,c,d)+12)/5));
   for(let band=firstBand;band<=lastBand;band++){
    const segments=bands[band],level=band*5-12;
    const left=world.minX+x*step,top=world.minY+y*step;
    // Preserve edge order and interpolation, without constructing four
    // corner arrays and spreading points for each intersecting cell.
    const cross=[],right=left+step,bottom=top+step;
    if((a>=level)!==(b>=level))cross.push(left+(level-a)/(b-a)*step,top);
    if((b>=level)!==(c>=level))cross.push(right,top+(level-b)/(c-b)*step);
    if((c>=level)!==(d>=level))cross.push(right-(level-c)/(d-c)*step,bottom);
    if((d>=level)!==(a>=level))cross.push(left,bottom-(level-d)/(a-d)*step);
    if(cross.length===4)segments.push(cross);
    else if(cross.length===8){
     const high=(a+b+c+d)/4>=level;
     if(high===(a>=level))segments.push(cross.slice(0,4),cross.slice(4));
     else segments.push([cross[0],cross[1],cross[6],cross[7]],cross.slice(2,6));
    }
   }
  }
  for(const [band,segments] of bands.entries()){
   const level=band*5-12;
   if(segments.length)lines.push({z:level,major:(level-8)%20===0,segments});
  }
  // Roads follow the survey grid, with one diagonal turn rather than a 3D spline.
  const routes=roads.map(([a,b])=>{
   const p=stations[a],q=stations[b],dx=q.x-p.x,dy=q.y-p.y;
   const cut=Math.min(Math.abs(dx),Math.abs(dy));
   return [[p.x,p.y],[q.x-Math.sign(dx)*cut,q.y-Math.sign(dy)*cut],[q.x,q.y]];
  });
  // Spatial batches retain every original segment; cull only wholly offscreen batches.
  for(const line of lines){const tiles=new Map();for(const seg of line.segments){const key=Math.floor((seg[0]+seg[2])/800)+':'+Math.floor((seg[1]+seg[3])/800);let tile=tiles.get(key);if(!tile){tile={segments:[],minX:Infinity,maxX:-Infinity,minY:Infinity,maxY:-Infinity};tiles.set(key,tile);}tile.segments.push(seg);tile.minX=Math.min(tile.minX,seg[0],seg[2]);tile.maxX=Math.max(tile.maxX,seg[0],seg[2]);tile.minY=Math.min(tile.minY,seg[1],seg[3]);tile.maxY=Math.max(tile.maxY,seg[1],seg[3]);}line.tiles=[...tiles.values()];}
  return sharedGeometry={lines,routes};
 }
 function mount(host,{strength=.23,interactive=true,flow=true,fps=60,culling=true}={}){
  const canvas=document.createElement('canvas');canvas.className='ef-terrain-canvas';canvas.setAttribute('aria-hidden','true');canvas.dataset.mapStations=String(stations.length);host.append(canvas);
  const ctx=canvas.getContext('2d'),motion=matchMedia('(prefers-reduced-motion: reduce)'),scene=geometry();
  let width=0,height=0,enabled=true,disposed=false,draws=0,x=0,y=0,tx=0,ty=0,current='',trip=null;
  let workflowDetail=false,workflowHeld=false,workflowYaw=0,workflowTilt=51;
  let camera={x:1740,y:1260,z:elevation(1740,1260),zoom:1,reveal:0},target={...camera};
  let scale=1,offsetX=0,offsetY=0,pixelRatio=1.5;
  // Keep the pointer drift within a small overscan border. The geographic
  // viewport (including workflow hit testing) stays at its original size.
  const pad=host.id==='efTerrain'?10:0;
  if(pad)Object.assign(canvas.style,{width:'calc(100% + 20px)',height:'calc(100% + 20px)',margin:'-10px'});
  let dirty=true,focusX=0,focusY=0,shift='';
  const signals=new Map();
  function signal(page,active){
   active=!!active;
   if(!!signals.get(page)===active)return;
   signals.set(page,active);
   if(current===page)request();
  }
  function palette(){
   const style=getComputedStyle(document.documentElement);
   return dark()?style.getPropertyValue('--ef-yellow').trim()||'#ffef01':'#807500';
  }
  let accent;
  const dark=()=>document.documentElement.dataset.theme!=='light_endfield',canAnimate=()=>flow&&!(motion.matches||window.CFTMotion?.reduced());
  const ease=t=>1-Math.pow(1-t,3);
  function advance(now){if(!trip)return false;const t=Math.min(1,Math.max(0,(now-trip.at)/trip.duration)),v=ease(t);for(const k of ['x','y','z','zoom','reveal'])camera[k]=trip.start[k]+(target[k]-trip.start[k])*v;if(t===1){camera={...target};trip=null;}return !!trip;}
  function focusPage(id,{animate=true}={}){
   const station=stations.find(s=>s.id===id);if(!station||disposed)return false;
   if(current===id)return true;
   const now=performance.now(),first=!current;advance(now);current=id;target={x:station.x,y:station.y,z:elevation(station.x,station.y),zoom:id==='workflow'&&workflowDetail?2.2:1,reveal:id==='workflow'&&workflowDetail?1:0};
   if(first||!animate||!canAnimate()||!enabled||document.hidden){camera={...target};trip=null;}
   else trip={start:{...camera},at:now,duration:240};
   canvas.dataset.mapPage=id;canvas.dataset.activePillar=station.code.slice(0,2);canvas.dataset.mapSettled=String(!trip);request();return true;
  }
  function reference(X,Y,Z){const station=stations[5],tilt=51*Math.PI/180;X-=station.x;Y-=station.y;Z-=elevation(station.x,station.y);const depth=Y*Math.sin(tilt)+Z*Math.cos(tilt),p=2200/Math.max(620,2200-depth),s=Math.max(width/1430,height/1010)*1.15*2.2;return [width*(width<650?.61:.69)+X*p*s,height*.74+(Y*Math.cos(tilt)-Z*Math.sin(tilt))*p*s,p];}
  // The optional legacy workflow inspector owns its own projection. Never
  // project elevation, yaw or pointer tilt into the application background.
  function project(X,Y){return [offsetX+X*scale,offsetY+Y*scale,1];}
  function inspectorProject(X,Y,Z){
   const heading=workflowYaw*Math.PI/180,tilt=workflowTilt*Math.PI/180;
   X-=camera.x;Y-=camera.y;Z-=camera.z;
   const a=X*Math.cos(heading)-Y*Math.sin(heading),b=X*Math.sin(heading)+Y*Math.cos(heading);
   const p=2200/Math.max(620,2200-b*Math.sin(tilt)-Z*Math.cos(tilt));
   return [width*(width<650?.61:.69)+a*p*scale,height*.74+(b*Math.cos(tilt)-Z*Math.sin(tilt))*p*scale,p];
  }
  function tileVisible(tile){
   return !culling||!(offsetX+tile.maxX*scale<-2-pad||offsetX+tile.minX*scale>width+2+pad||
    offsetY+tile.maxY*scale<-2-pad||offsetY+tile.minY*scale>height+2+pad);
  }
  function trace(route){
   ctx.beginPath();
   route.forEach(([a,b],i)=>{const [u,v]=project(a,b);if(i)ctx.lineTo(u,v);else ctx.moveTo(u,v);});
   ctx.stroke();
  }
  function survey(now,station,active){
   const [u,v]=project(station.x,station.y);
   if(!inView([u,v],120))return;
   const running=active&&signals.get(current);
   const phase=canAnimate()?(now%1800)/1800:.42;
   ctx.save();
   ctx.globalAlpha*=active?1.7:.8;
   ctx.lineWidth=active?1.2:.8;
   const r=active?13:7;
   ctx.beginPath();ctx.arc(u,v,r,0,Math.PI*2);ctx.stroke();
   ctx.fillRect(u-2,v-2,4,4);
   for(const dir of [-1,1]){
    ctx.beginPath();ctx.moveTo(u+dir*(r-3),v);ctx.lineTo(u+dir*(r+5),v);
    ctx.moveTo(u,v+dir*(r-3));ctx.lineTo(u,v+dir*(r+5));ctx.stroke();
   }
   ctx.font=(active?'600 ':'400 ')+'9px sans-serif';ctx.fillText(station.code,u+19,v-9);
   if(running&&(current==='models'||current==='updates')){
    ctx.globalAlpha*=1-phase;ctx.beginPath();ctx.arc(u,v,20+phase*74,0,Math.PI*2);ctx.stroke();
   }else if(running&&current==='reverse'){
    const d=24+7*Math.cos(phase*Math.PI*2);
    for(const i of [-1,1])for(const j of [-1,1]){
     ctx.beginPath();ctx.moveTo(u+i*d,v+j*(d-8));ctx.lineTo(u+i*d,v+j*d);
     ctx.lineTo(u+i*(d-8),v+j*d);ctx.stroke();
    }
   }
   if(active){focusX=u;focusY=v;}
   ctx.restore();
  }
  const inView=(p,margin=40)=>p[0]>-margin&&p[0]<width+margin&&p[1]>-margin&&p[1]<height+margin;
  function draw(now=performance.now()){
   if(!width||!height||disposed||!enabled||document.hidden)return;
   const before=performance.now();draws++;ctx.clearRect(-pad,-pad,width+2*pad,height+2*pad);
   scale=Math.max(width/1430,height/1010)*1.15*camera.zoom;
   offsetX=width*(width<650?.61:.69)-camera.x*scale;
   offsetY=height*.74-camera.y*scale;
   const opacity=current==='workflow'?1-camera.reveal:1;
   ctx.globalAlpha=opacity;
   const rgb=dark()?'193,204,205':'43,55,54';
   if(opacity>0){
   ctx.fillStyle=`rgba(${rgb},${strength*.23})`;
   const pitch=Math.max(32,90*scale);
   for(let i=offsetX%pitch-pitch;i<width+pad;i+=pitch)for(let j=offsetY%pitch-pitch;j<height+pad;j+=pitch)ctx.fillRect(i,j,1.3,1.3);
   // Cache geometry, not a screen-sized bitmap. One transform applies to
   // the entire chart and keeps contour ink at a fixed CSS pixel weight.
   ctx.save();
   ctx.translate(offsetX,offsetY);ctx.scale(scale,scale);
   for(const line of scene.lines){
    ctx.strokeStyle=`rgba(${rgb},${strength*(line.major?.75:.37)})`;
    ctx.lineWidth=(line.major?1.1:.6)/scale;
    for(const tile of line.tiles){
     if(!tileVisible(tile))continue;
     if(!tile.path){
      tile.path=new Path2D();
      for(const [a,b,c,d] of tile.segments){tile.path.moveTo(a,b);tile.path.lineTo(c,d);}
     }
     ctx.stroke(tile.path);
    }
   }
   ctx.restore();
   }
   if(!accent)accent=palette();
   ctx.strokeStyle=ctx.fillStyle=accent;
   ctx.globalAlpha=strength*opacity*.52;ctx.lineWidth=.8;
   if(opacity>0){
    for(const route of scene.routes)trace(route);
    if(signals.get(current)&&(current==='download'||current==='dlmanager')){
     ctx.save();ctx.globalAlpha=strength*1.5;ctx.lineWidth=1.6;ctx.setLineDash([16,12]);
     ctx.lineDashOffset=canAnimate()?-(now%1400)/50:0;
     trace(scene.routes[0]);ctx.restore();
    }
    ctx.globalAlpha=strength*opacity;
    for(const station of stations)survey(now,station,station.id===current);
   }
   canvas.dataset.signal=signals.get(current)?current:'';
   ctx.globalAlpha=1;
   canvas.dataset.workflowReveal=camera.reveal.toFixed(3);canvas.dataset.surface=current==='workflow'&&workflowDetail?'city':'contours';canvas.dataset.contourOpacity=(current==='workflow'?1-camera.reveal:1).toFixed(3);canvas.dataset.workflowPillarOpacity=(current==='workflow'?1-Math.min(1,camera.reveal/.65):1).toFixed(3);
   if(current==='workflow'&&(workflowDetail||window.CftWorkflowGraph?.isFlat()&&window.CftWorkflowGraph?.isFull()))window.CftWorkflowGraph?.paintTerrain?.({project:inspectorProject,reference,elevation:()=>elevation(stations[5].x,stations[5].y)-50,station:stations[5],zoom:camera.zoom,reveal:camera.reveal,yaw:workflowYaw,tilt:workflowTilt,cameraX:camera.x,cameraY:camera.y,ctx,width,height});
   canvas.dataset.workflowYaw=String(workflowYaw);canvas.dataset.workflowTilt=String(workflowTilt);canvas.dataset.draws=String(draws);canvas.dataset.ready='true';canvas.dataset.cameraX=camera.x.toFixed(2);canvas.dataset.cameraY=camera.y.toFixed(2);canvas.dataset.cameraZoom=camera.zoom.toFixed(3);canvas.dataset.mapSettled=String(!trip);canvas.dataset.projection='plan';canvas.dataset.drawMs=(performance.now()-before).toFixed(1);
  }
  const overlay=':is(.rd-mask,.model-style-mask,.update-whitelist-mask,.performance-choice)';
  let covered=!!document.querySelector('body > '+overlay);
  host.toggleAttribute('data-covered',covered);
  function schedule(){if(!covered&&!disposed&&enabled&&!document.hidden&&!window.CFTMotion?.paused())CFTMotion.requestPaint(tick,fps);}
  function request(){dirty=true;schedule();}
  function tick(now){if(disposed||!enabled||document.hidden||window.CFTMotion?.paused())return;
   // A blurred modal would otherwise re-composite the whole desktop on every pointer event.
   if(covered)return;
   const delta=Math.min(80,Math.max(1,now-(tick.at||now-40)));tick.at=now;
   const cameraChanged=!!trip,travelling=advance(now),amount=1-Math.pow(.78,delta/(1000/24));x+=(tx-x)*amount;y+=(ty-y)*amount;
   const moving=Math.abs(tx-x)+Math.abs(ty-y)>.005;if(!moving){x=tx;y=ty;}
   const pulse=canAnimate()&&signals.get(current);
   if(dirty||cameraChanged||pulse){dirty=false;draw(now);}
   // Pointer-only frames reuse the raster, including when the mouse settles.
   const unit=devicePixelRatio||1;
   const dx=Math.round(x*9*unit)/unit,dy=Math.round(y*7*unit)/unit;
   const transform=dx||dy?'translate3d('+dx+'px,'+dy+'px,0)':'';
   if(shift!==transform){shift=transform;canvas.style.transform=transform;}
   const fx=(focusX+dx).toFixed(2),fy=(focusY+dy).toFixed(2);
   if(canvas.dataset.focusX!==fx)canvas.dataset.focusX=fx;
   if(canvas.dataset.focusY!==fy)canvas.dataset.focusY=fy;
   if(travelling||moving||pulse)schedule();
  }
  const modalObserver=new MutationObserver(records=>{
   if(!records.some(r=>[...r.addedNodes,...r.removedNodes].some(n=>n.matches?.(overlay))))return;
   covered=!!document.querySelector('body > '+overlay);
   host.toggleAttribute('data-covered',covered);
   if(covered)CFTMotion.cancelPaint(tick);else request();
  });
  modalObserver.observe(document.body,{childList:true});
  function settle(){camera={...target};trip=null;canvas.dataset.mapSettled='true';}
  function reset(){tx=ty=x=y=0;CFTMotion.cancelPaint(tick);tick.at=0;if(!canAnimate())settle();request();}
  function pointer(e){if(covered||workflowHeld||current==='workflow'&&workflowDetail||!interactive||(motion.matches||window.CFTMotion?.reduced())||!enabled||disposed||document.hidden||e.pointerType==='touch')return;
   const r=pad?{left:0,top:0,width,height}:host.getBoundingClientRect();
   tx=Math.max(-1,Math.min(1,(e.clientX-r.left)/Math.max(r.width,1)*2-1));
   ty=Math.max(-1,Math.min(1,(e.clientY-r.top)/Math.max(r.height,1)*2-1));schedule();
  }
  function resize(){
   const r=host.getBoundingClientRect(),dpr=Math.min(devicePixelRatio||1,pixelRatio);
   width=Math.round(r.width);height=Math.round(r.height);
   const w=Math.round((width+2*pad)*dpr),h=Math.round((height+2*pad)*dpr);
   if(canvas.width!==w)canvas.width=w;
   if(canvas.height!==h)canvas.height=h;
   ctx.setTransform(dpr,0,0,dpr,pad*dpr,pad*dpr);request();
  }
  function visibility(){if(document.hidden){CFTMotion.cancelPaint(tick);settle();}else reset();}
  window.addEventListener('cft:activity-changed',moveState);
  function moveState(){if(window.CFTMotion?.paused()){CFTMotion.cancelPaint(tick);}else request();}
  window.addEventListener('cft:window-moving',moveState);
  const sizeObserver=new ResizeObserver(resize);sizeObserver.observe(host);
  const themeObserver=new MutationObserver(()=>{accent=null;request();});themeObserver.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
  document.addEventListener('pointermove',pointer,{passive:true});document.documentElement.addEventListener('pointerleave',reset);document.addEventListener('visibilitychange',visibility);motion.addEventListener('change',reset);
  // The observer supplies initial dimensions without forcing layout in the parser.
  return {signal,focusPage,setWorkflowDetail(value){workflowDetail=!!value;if(workflowDetail){tx=ty=x=y=0;}if(current!=='workflow')return;const now=performance.now();advance(now);const station=stations[5],zoom=workflowDetail?2.2:1,reveal=workflowDetail?1:0;if(target.zoom===zoom&&target.reveal===reveal){request();return;}target={x:station.x,y:station.y,z:elevation(station.x,station.y),zoom,reveal};if(canAnimate()&&enabled&&!document.hidden)trip={start:{...camera},at:now,duration:260};else settle();request();},
   holdWorkflow(value){workflowHeld=!!value;if(workflowHeld){tx=x;ty=y;}request();},moveWorkflow({factor=1,dx=0,dy=0,fit=false,rotate=0,tilt=0}={}){if(current!=='workflow'||!workflowDetail)return;advance(performance.now());const n=stations[5];if(fit){workflowYaw=0;workflowTilt=51;camera={x:n.x,y:n.y,z:elevation(n.x,n.y),zoom:2.2,reveal:1};}else{workflowYaw=((workflowYaw+rotate+180)%360+360)%360-180;workflowTilt=Math.max(25,Math.min(70,workflowTilt+tilt));const a=inspectorProject(camera.x,camera.y,camera.z),b=inspectorProject(camera.x+1,camera.y,camera.z),c=inspectorProject(camera.x,camera.y+1,camera.z),ux=b[0]-a[0],uy=b[1]-a[1],vx=c[0]-a[0],vy=c[1]-a[1],det=ux*vy-uy*vx;if(Math.abs(det)>.001){camera.x-=(dx*vy-dy*vx)/det;camera.y-=(dy*ux-dx*uy)/det;}camera.zoom=Math.max(.8,Math.min(6,camera.zoom*factor));camera.reveal=1;}target={...camera};trip=null;request();},redraw:request,
   reset,setPixelRatio(value){const next=Math.max(1,Math.min(2,Number(value)||1.5));if(next===pixelRatio)return;pixelRatio=next;if(width&&height)resize();},setFlow(value){value=!!value;if(flow===value)return;flow=value;reset();},setInteractive(value){value=!!value;if(interactive===value)return;interactive=value;reset();},setFps(value){fps=Number(value)===0?0:Math.max(15,Math.min(360,Number(value)||60));canvas.dataset.frameLimit=String(fps);},setEnabled(value){value=!!value;if(enabled===value)return;enabled=value;if(!enabled){CFTMotion.cancelPaint(tick);settle();}else{settle();if(width&&height)resize();reset();}},
   destroy(){window.removeEventListener('cft:activity-changed',moveState);disposed=true;CFTMotion.cancelPaint(tick);sizeObserver.disconnect();modalObserver.disconnect();window.removeEventListener('cft:window-moving',moveState);themeObserver.disconnect();document.removeEventListener('pointermove',pointer);document.documentElement.removeEventListener('pointerleave',reset);document.removeEventListener('visibilitychange',visibility);motion.removeEventListener('change',reset);canvas.remove();}};
 }
 window.CFTTerrainMap={mount,stations};
})();
