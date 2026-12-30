import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import relay from '../worker/civitai-relay.mjs';

const env = {SECRET:randomUUID(), CIVITAI_TOKEN:randomUUID()};
function send(path, init={}, config=env) {
  const headers = new Headers(init.headers);
  if (!headers.has('X-Relay-Key')) headers.set('X-Relay-Key',env.SECRET);
  return relay.fetch(new Request('https://relay.example.com'+path,{...init,headers}),config);
}
const version = {id:2,files:[{type:'Model',name:'a.safetensors',id:3},
  {type:'Model',name:'b.gguf',id:4}]};

test('private by default; health authenticates without forwarding', async t=>{
  t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected request');});
  assert.equal((await send('/health',{},{})).status,503);
  assert.equal((await send('/health',{},{...env,SECRET:env.CIVITAI_TOKEN})).status,503);
  assert.equal((await send('/health',{headers:{'X-Relay-Key':'wrong'}})).status,403);
  const ok = await send('/health');
  assert.equal(await ok.text(),'ok');
  assert.equal(ok.headers.get('X-Relay-Authenticated'),'1');
  assert.equal((await send('/api/models/2',{method:'POST'})).status,405);
  assert.equal((await send('/api/users/2')).status,404);
  assert.equal((await send('/download/2')).status,400);
  assert.equal(fetch.mock.callCount(),0);
});

test('metadata only goes to the fixed origin; preserve Retry-After', async t=>{
  t.mock.method(globalThis,'fetch',()=>new Response(null,{status:429,headers:{'Retry-After':'30'}}));
  for (const endpoint of ['/api/models/1','/api/model-versions/2']) {
    const res = await send(endpoint+'?token=ignored');
    assert.equal(res.status,429);
    assert.equal(res.headers.get('Retry-After'),'30');
    const [url,opts] = fetch.mock.calls.at(-1).arguments;
    assert.equal(url,'https://civitai.com'+endpoint.replace('/api/','/api/v1/'));
    assert.ok(opts.headers.get('Authorization')==='Bearer '+env.CIVITAI_TOKEN);
    assert.ok(!opts.headers.has('X-Relay-Key'));
  }
});

test('stream exact file, forward Range and HEAD, never send secrets to storage', async t=>{
  t.mock.method(globalThis,'fetch',url=>{
    if (String(url).includes('model-versions')) return Response.json(version);
    if (String(url).includes('/api/download/')) return Response.redirect('https://b2.civitai.com/object',302);
    return new Response('abc',{status:206,headers:{'Content-Range':'bytes 4-6/7','Content-Length':'3'}});
  });
  for (const method of ['GET','HEAD']) {
    const res = await send('/download/2?fileId=3',{method,headers:{Range:'bytes=4-'}});
    assert.equal(res.status,206);
    assert.equal(res.headers.get('Content-Range'),'bytes 4-6/7');
    assert.equal(await res.text(),method==='HEAD'?'':'abc');
    assert.equal(fetch.mock.calls.at(-2).arguments[0],'https://civitai.com/api/download/models/2?fileId=3');
    const [,opts] = fetch.mock.calls.at(-1).arguments;
    const h = new Headers(opts.headers);
    assert.equal(opts.method,method);
    assert.equal(h.get('Range'),'bytes=4-');
    assert.ok(!h.has('Authorization') && !h.has('X-Relay-Key'));
  }
});

test('allow Diffusion Model weights but reject attachments and non-Safetensors', async t=>{
  const files = [
    {id:5,type:'Diffusion Model',name:'weights.safetensors'},
    {id:6,type:'Training Data',name:'extra.safetensors'},
    {id:7,type:'Diffusion Model',name:'weights.gguf'},
  ];
  t.mock.method(globalThis,'fetch',url=>{
    if (String(url).includes('model-versions')) return Response.json({id:2,files});
    assert.equal(url,'https://civitai.com/api/download/models/2?fileId=5');
    return new Response('abc',{status:206,headers:{'Content-Range':'bytes 0-2/7'}});
  });
  const res = await send('/download/2?fileId=5',{headers:{Range:'bytes=0-2'}});
  assert.equal(res.status,206);
  assert.equal(await res.text(),'abc');
  for (const id of [6,7]) assert.equal((await send('/download/2?fileId='+id)).status,403);
  assert.equal(fetch.mock.callCount(),4);
});

test('reject unknown variants, unexpected storage and HTML', async t=>{
  t.mock.method(globalThis,'fetch',url=>String(url).includes('model-versions')
    ? Response.json(version) : Response.redirect('https://other.example.com/object',302));
  assert.equal((await send('/download/2?fileId=4')).status,403);
  assert.equal((await send('/download/2?fileId=999')).status,403);
  assert.equal((await send('/download/2?fileId=3')).status,502);
  assert.equal(fetch.mock.callCount(),4);
  fetch.mock.mockImplementation(url=>String(url).includes('model-versions')
    ? Response.json(version) : new Response('error',{headers:{'Content-Type':'text/html'}}));
  assert.equal((await send('/download/2?fileId=3')).status,502);
});
