/* Only an explicit expansion hashes a local model. Drafts never enter detailRow,
   language replacement, share payloads, localStorage or sidecar metadata. */
window.CFTArchive=(()=>{
  'use strict';
  const drafts=new Map();
  const t=key=>CFTI18n.t('archive.'+key);
  const limits={tags:1000,notes:16000,parameters:8000,combinations:8000,workflows:16000,examples:16000};
  const node=(tag,parent,text)=>{
    const el=document.createElement(tag);
    if(text!==undefined)el.textContent=text;
    parent.append(el);
    return el;
  };
  function mount(footer,path){
    const root=document.createElement('details');
    root.className='personal-archive';
    footer.before(root);
    const summary=node('summary',root);
    summary.innerHTML=_icon('file');
    node('span',summary,t('title'));
    const status=node('p',root,t('local'));
    status.setAttribute('role','status');
    const holder=node('div',root);
    let loaded=false,busy=false;
    function tell(key,error=false){
      status.textContent=t(key);
      status.classList.toggle('archive-error',error);
    }
    function action(parent,key,icon){
      const b=node('button',parent,t(key));
      b.type='button';b.dataset.actionIcon=icon;
      b.className=key==='save'?'btn btn-primary':'btn';
      return b;
    }
    async function load(){
      if(busy||loaded||!root.open)return;
      busy=true;
      tell('loading');
      try{
        const result=await api.call('get_personal_archive',path);
        if(!root.isConnected)return;
        if(!result?.ok){tell(result?.error==='unavailable'?'unavailable':'failed',true);return;}
        render(result);
        loaded=true;
      }catch{tell('failed',true);}
      finally{busy=false;}
    }
    root.addEventListener('toggle',load);
    function render(record){
      const identity=record.token.slice(0,record.token.lastIndexOf(':'));
      const draft=drafts.get(identity);
      const fields={...(draft?.fields||record.fields)};
      let token=draft?.token||record.token;
      const form=node('fieldset',holder);
      form.className='archive-grid';
      const rating=node('fieldset',form);
      node('legend',rating,t('rating'));
      for(let i=0;i<=5;i++){
        const label=node('label',rating);
        const radio=node('input',label);
        radio.type='radio';radio.name='archive-rating';radio.checked=fields.rating===i;
        radio.value=i;
        node('span',label,String(i));
      }
      for(const [key,max] of Object.entries(limits)){
        const label=node('label',form);
        node('span',label,t(key));
        const control=node(key==='tags'?'input':'textarea',label);
        control.className='input';control.name=key;control.maxLength=max;
        control.value=fields[key];control.autocomplete='off';
        control.spellcheck=false;
        if(key==='notes')label.className='archive-notes';
      }
      const actions=node('div',holder);
      actions.className='archive-actions';
      actions.append(status);
      const id=node('code',actions,'SHA-256 / '+identity.slice(0,12).toUpperCase());
      id.title=identity;
      const save=action(actions,'save','check');
      const conflict=()=>{
        tell('conflict',true);
        save.disabled=true;
        const reload=action(actions,'reload','refresh');
        reload.onclick=()=>{
          drafts.delete(identity);holder.before(status);holder.replaceChildren();loaded=false;
          load();
        };
      };
      save.disabled=!draft;
      tell(draft?'draft':'local');
      let stale=token!==record.token;
      if(stale)conflict();
      form.addEventListener('input',e=>{
        const input=e.target;
        if(input.type==='radio')fields.rating=Number(input.value);
        else if(Object.hasOwn(limits,input.name))fields[input.name]=input.value;
        else return;
        drafts.set(identity,{fields,token});
        if(!stale){save.disabled=false;tell('draft');}
      });
      save.onclick=async()=>{
        if(busy||stale)return;
        busy=true;save.disabled=true;form.disabled=true;
        tell('saving');
        try{
          const result=await api.call('save_personal_archive',path,token,{...fields});
          if(result?.ok){
            const pending=drafts.get(identity);
            if(pending===draft||pending?.fields===fields)drafts.delete(identity);
            token=result.token;
            tell('saved');
          }else if(result?.error==='conflict'){stale=true;conflict();}
          else throw Error();
        }catch{tell('failed',true);save.disabled=false;}
        finally{busy=false;form.disabled=false;}
      };
    }
  }
  return {mount};
})();
