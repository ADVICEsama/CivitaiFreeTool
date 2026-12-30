// Cloudflare module Worker for one owner's CFT. No public fallback, arbitrary URLs or query credentials.
const origin = 'https://civitai.com';
const failure = (status, message, retry) => Response.json({error: message},
  {status, headers:{'Cache-Control':'no-store', ...(retry ? {'Retry-After':retry} : {})}});

function upstreamError(res) {
  if (res.body) res.body.cancel().catch(()=>{});
  return failure([401,403,404,416,429].includes(res.status) ? res.status : 502,
    'Upstream refused request', res.headers.get('Retry-After'));
}

async function api(path, token, range) {
  const headers = new Headers({'Accept-Encoding':'identity'});
  if (token) headers.set('Authorization','Bearer '+token);
  if (range) headers.set('Range',range);
  return fetch(origin+path, {headers, redirect:'manual'});
}

function stream(res, head) {
  if (![200,206].includes(res.status) || /html|json/i.test(res.headers.get('Content-Type')||'')) {
    return upstreamError(res);
  }
  const headers = new Headers({'Cache-Control':'private, no-store','Content-Type':'application/octet-stream'});
  for (const name of ['Content-Length','Content-Range','Accept-Ranges','Content-Disposition','ETag']) {
    if (res.headers.has(name)) headers.set(name,res.headers.get(name));
  }
  if (head && res.body) res.body.cancel().catch(()=>{});
  return new Response(head ? null : res.body,{status:res.status,headers});
}

async function download(request, versionId, fileId, token) {
  if (!/^[1-9]\d*$/.test(fileId || '')) return failure(400,'Missing fileId');
  const range = request.headers.get('Range');
  if (range && !/^bytes=\d+-\d*$/.test(range)) return failure(416,'Invalid Range');
  const info = await api('/api/v1/model-versions/'+versionId,token);
  if (info.status !== 200) return upstreamError(info);
  const version = await info.json();
  const file = version.files?.find(f=>String(f.id)===fileId);
  if (String(version.id)!==versionId || !['Model','Diffusion Model'].includes(file?.type) || !/\.safetensors$/i.test(file.name))
    return failure(403,'Not a Safetensors model file');
  const head = request.method === 'HEAD';
  let res = await api('/api/download/models/'+versionId+'?fileId='+fileId,token,range);
  if ([301,302,303,307,308].includes(res.status)) {
    const location = res.headers.get('Location');
    if (res.body) res.body.cancel().catch(()=>{});
    if (!location || !location.startsWith('https://')) return failure(403,'Download unavailable');
    const url = new URL(location);
    const storage = ['b2.civitai.com','b2-large.civitai.com'].includes(url.hostname)
      || url.hostname.endsWith('.r2.cloudflarestorage.com');
    if (!storage || url.username || url.password || url.port) return failure(502,'Unsupported storage');
    // Signed storage URLs must never receive either credential.
    const headers = {'Accept-Encoding':'identity'};
    if (range) headers.Range = range;
    res = await fetch(url, {headers,redirect:'manual',method:request.method});
  }
  return stream(res,head);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol !== 'https:') return failure(400,'HTTPS required');
    if (!/^[!-~]{24,512}$/.test(env.SECRET || '') || env.SECRET===env.CIVITAI_TOKEN)
      return failure(503,'Configure an independent relay secret');
    if (request.headers.get('X-Relay-Key')!==env.SECRET) return failure(403,'Forbidden');
    if (!['GET','HEAD'].includes(request.method)) return failure(405,'Method not allowed');
    if (url.pathname==='/health') return new Response('ok',{headers:{
      'Cache-Control':'no-store','X-Relay-Authenticated':'1'}});
    try {
      const model = url.pathname.match(/^\/api\/(models|model-versions)\/([1-9]\d*)$/);
      if (model && request.method==='GET') {
        const res = await api('/api/v1/'+model[1]+'/'+model[2],env.CIVITAI_TOKEN);
        if (res.status!==200 || !/application\/json/i.test(res.headers.get('Content-Type')||''))
          return upstreamError(res);
        return new Response(res.body,{headers:{'Content-Type':'application/json','Cache-Control':'private, no-store'}});
      }
      const file = url.pathname.match(/^\/download\/([1-9]\d*)$/);
      if (file) return await download(request,file[1],url.searchParams.get('fileId'),env.CIVITAI_TOKEN);
      return failure(404,'Unknown endpoint');
    } catch {
      return failure(502,'Could not reach upstream');
    }
  }
};
