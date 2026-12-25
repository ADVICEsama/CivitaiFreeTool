/* Task table widths are independent of model-list sizes and survive queue refreshes. */
function bindPersistedTableColumns(tableId, defaults, skipColumns=[], key=null) {
  const table=document.querySelector('#'+tableId);if(!table)return;key=key||'cft-columns-'+tableId+'-v1';
  const headers=[...table.querySelectorAll('thead th')];
  let saved={};try{saved=JSON.parse(localStorage.getItem(key)||'{}');}catch(_){}
  if(!saved||typeof saved!=='object'||Array.isArray(saved))saved={};
  const group=table.querySelector('colgroup')||document.createElement('colgroup');group.replaceChildren();
  headers.forEach((th,i)=>{const col=document.createElement('col');col.dataset.dlColumn=String(i);group.appendChild(col);th.dataset.dlColumn=String(i);});
  table.prepend(group);
  const columns=[...group.children];
  const stretch=true, primaryFlex=({dlTable:2,updTable:1,rpTable:1,dlHistoryTable:0})[tableId]??0,otherFlex=({dlTable:7,updTable:3,rpTable:4,dlHistoryTable:4})[tableId]??(columns.length-1);
  let flexColumn=primaryFlex;
  const page=table.closest('.page');
  let previous='';
  function apply(){
    if(page&&!page.classList.contains('active'))return;
    const available=table.parentElement.clientWidth;
    if(!available)return;
    const scale=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--type-scale'))||1;
    const signature=[available,scale,table.dataset.hasErrors,flexColumn,JSON.stringify(saved)].join('|');
    if(signature===previous)return;
    previous=signature;
    let total=0;const widths=[];
    columns.forEach((col,i)=>{
      const hidden=tableId==='dlTable'&&i===8&&table.dataset.hasErrors==='false';col.style.display='';
      const min=skipColumns.includes(i)?defaults[i]:60;
      let width=Number(saved[i]);if(!Number.isFinite(width)||width<min||width>2000)width=defaults[i]*scale;
      widths[i]=width;if(!hidden)total+=width;
    });
    if(stretch){
      // Default layout fits the viewport; explicitly dragged widths remain respected.
      if(["rpTable","dlHistoryTable"].includes(tableId) && !Object.keys(saved).length && available>0 && total>available){
        const mins=widths.map((_,i)=>skipColumns.includes(i)?defaults[i]*scale:60), minimum=mins.reduce((a,b)=>a+b,0);
        if(available>=minimum){const factor=(available-minimum)/Math.max(1,total-minimum);widths.forEach((w,i)=>widths[i]=mins[i]+(w-mins[i])*factor);total=available;}
      }
      widths[flexColumn]+=Math.max(0,available-total);total=Math.max(total,available);
      table.parentElement.style.overflowX=total>available+1?'auto':'hidden';
      if(tableId==='dlTable')headers[8].hidden=table.dataset.hasErrors==='false';
    }
    columns.forEach((col,i)=>col.style.width=Math.round(widths[i])+'px');
    if(tableId==='dlTable'){
      const showErrors=table.dataset.hasErrors!=='false';
      if(showErrors&&!columns[8].parentNode)group.append(columns[8]);
      else if(!showErrors&&columns[8].parentNode)columns[8].remove();
    }
    table.style.width=Math.floor(total)+'px';table.style.minWidth=Math.floor(total)+'px';
    // Explicitly resized widths drive both CSS-grid headers and task cells.
    // Defaults stay responsive; double-clicking the last saved handle restores them.
    if(['dlTable','dlHistoryTable'].includes(tableId)){
      const customized=Object.keys(saved).length>0,visible=tableId==='dlTable'?[widths[0],widths[1],widths[2],widths[7],widths[3],widths[4]]:widths.slice(0,5);
      if(customized){
        table.style.setProperty('--ef-transfer-columns',visible.map(w=>Math.round(w)+'px').join(' ')+(tableId==='dlTable'?' 84px 92px':''));
        table.style.setProperty('--ef-transfer-width',(visible.reduce((a,b)=>a+Math.round(b),0)+(tableId==='dlTable'?265:72))+'px');
      }else{table.style.removeProperty('--ef-transfer-columns');table.style.removeProperty('--ef-transfer-width');}
    }

  }
  const save=()=>{try{localStorage.setItem(key,JSON.stringify(saved));}catch(_){};};
  headers.forEach((th,i)=>{
    if(skipColumns.includes(i))return;
    const handle=document.createElement('span');handle.className='dl-col-resize';handle.title='拖动调整列宽；双击恢复默认';
    let drag=null;
    handle.addEventListener('pointerdown',e=>{
      if(e.button!==0)return;e.preventDefault();e.stopPropagation();
      const zoom=parseFloat(getComputedStyle(document.documentElement).zoom)||1;
      drag={x:e.clientX,width:th.getBoundingClientRect().width/zoom,zoom};
      if(stretch&&i===flexColumn)flexColumn=i===primaryFlex?otherFlex:primaryFlex;handle.setPointerCapture(e.pointerId);th.classList.add('resizing');
    });
    handle.addEventListener('pointermove',e=>{if(!drag)return;e.preventDefault();saved[i]=Math.max(60,Math.min(2000,drag.width+(e.clientX-drag.x)/drag.zoom));apply();});
    const end=()=>{if(drag){drag=null;th.classList.remove('resizing');save();}};
    handle.addEventListener('pointerup',end);handle.addEventListener('pointercancel',end);
    handle.addEventListener('dblclick',e=>{e.preventDefault();e.stopPropagation();delete saved[i];save();apply();});
    handle.addEventListener('click',e=>e.stopPropagation());th.appendChild(handle);
  });
  // The first ResizeObserver delivery is before paint. Do not force a
  // synchronous layout while parsing each hidden table during startup.
  new ResizeObserver(apply).observe(table.parentElement);
  new MutationObserver(apply).observe(table,{attributes:true,attributeFilter:['data-has-errors']});
  new MutationObserver(apply).observe(document.documentElement,{attributes:true,attributeFilter:['style']});
}
bindPersistedTableColumns('dlTable',[72,48,360,180,160,120,130,200,240],[0,1],'cft-download-column-widths-v1');
bindPersistedTableColumns('dlHistoryTable',[420,130,150,180,400]);
bindPersistedTableColumns('updTable',[36,380,180,250,180,160,200],[0]);
bindPersistedTableColumns('rpTable',[44,380,260,160,260,130],[0],'cft-columns-rpTable-v2');

// Drag the handle, not the row checkbox / cover. Hold refresh while a drag is active.
(()=>{
 const body=document.querySelector('#dlTable tbody');let dragged='';
 body.addEventListener('dragstart',e=>{const handle=e.target.closest('.dl-drag-handle');if(!handle)return;dragged=handle.closest('tr').dataset.taskId;dlDragging=true;e.dataTransfer.setData('application/x-cft-task',dragged);e.dataTransfer.effectAllowed='move';});
 body.addEventListener('dragover',e=>{if(!dragged)return;const row=e.target.closest('tr[data-task-id]');if(!row)return;e.preventDefault();e.dataTransfer.dropEffect='move';body.querySelectorAll('.dl-drop-target').forEach(r=>r.classList.remove('dl-drop-target'));row.classList.add('dl-drop-target');});
 body.addEventListener('drop',async e=>{const row=e.target.closest('tr[data-task-id]');if(!dragged||!row)return;e.preventDefault();const source=dragged,target=row.dataset.taskId;dragged='';
  if(source===target){dlDragging=false;body.querySelectorAll('.dl-drop-target').forEach(r=>r.classList.remove('dl-drop-target'));return;}
  const bounds=row.getBoundingClientRect(),after=e.clientY>bounds.top+bounds.height/2;
  const ids=[...body.querySelectorAll('tr[data-task-id]')].map(r=>r.dataset.taskId).filter(id=>id!==source);const index=ids.indexOf(target);if(index>=0)ids.splice(index+(after?1:0),0,source);else ids.push(source);
  try{const r=await api.call('set_download_order',ids);setStatus(r?.msg||'队列顺序已更新');}catch(_){setStatus('排序失败，请刷新后重试');}finally{dlDragging=false;body.querySelectorAll('.dl-drop-target').forEach(r=>r.classList.remove('dl-drop-target'));dlRefresh();}
 });
 body.addEventListener('dragend',()=>{dragged='';dlDragging=false;body.querySelectorAll('.dl-drop-target').forEach(r=>r.classList.remove('dl-drop-target'));});
})();
