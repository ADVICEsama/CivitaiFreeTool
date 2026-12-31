/* Requests run in the background, not in the short-lived popup. */
if (typeof importScripts === 'function') importScripts('tabs-common.js');
const ext = typeof browser !== 'undefined' ? browser : chrome;
const BRIDGE = 'http://127.0.0.1:47531';
const STORE = 'lastBatch';
let job = null, starting = false;
const ready = (async () => {
  const old = (await ext.storage.local.get(STORE))[STORE];
  if (old) {
    job = old;
    if (job.running) {
      job.running = false;
      for (const row of job.items) {
        if (row.status === 'sending') {row.status = 'uncertain'; row.msg = '提交中断，请先在 CFT 核对，避免重复下载';}
        else if (row.status === 'waiting') {row.status = 'failed'; row.msg = '尚未提交，可重新勾选';}
      }
      await save();
    }
  }
})();
function badge(text, color) {
  ext.action.setBadgeText({text}).catch(() => {});
  ext.action.setBadgeBackgroundColor({color}).catch(() => {});
}
async function save() { await ext.storage.local.set({[STORE]:job}); }
function outcome(state) {
  if (state === 'queued') return {status:'sent', msg:'已加入下载队列'};
  if (state === 'failed') return {status:'failed', msg:'未入队，可重新发送'};
  if (state === 'partial') return {status:'uncertain', msg:'部分文件需在 CFT 核对'};
  return {status:'uncertain', msg:state === 'pending' ? '正在等待 CFT 解析或选择文件' : '未收到确认，请在 CFT 核对后再发送'};
}
async function request(body, timeout) {
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(BRIDGE + '/api/download', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body), signal:ctrl.signal});
    const data = await res.json();
    if (!res.ok && !data.state && data.ok) throw new Error('inconsistent response');
    return data;
  } finally { clearTimeout(timer); }
}
async function post(row) {
  try {
    const data = await request({url:row.url, receipt:row.receipt}, 12000);
    if (data.state) return outcome(data.state);
    // Older asynchronous bridges only confirmed receipt, not enqueue.
    if (data.started) return outcome('unknown');
    return data.ok ? {status:'sent', msg:'已提交，在 CFT 查看解析结果'} : {status:'failed', msg:data.msg || 'CFT 未接受请求'};
  } catch (_) {
    return outcome('unknown');
  }
}
// Only query opaque IDs, never resubmit a URL after a timeout or worker restart.
async function reconcile(batch) {
  const rows = [...(batch.prior || []), ...batch.items].filter(r => r.status === 'uncertain' && r.receipt);
  let pending = false, changed = false;
  for (let i = 0; i < rows.length; i += 500) {
    const group = rows.slice(i, i + 500);
    let states;
    try { states = (await request({check:group.map(r=>r.receipt)}, 2000)).states; }
    catch (_) { break; }
    if (!states || job !== batch) break;
    for (const row of group) {
      if (row.status !== 'uncertain') continue;
      const state = states[row.receipt];
      if (state === 'pending') pending = true;
      else if (state === 'queued' || state === 'failed' || state === 'partial') {
        Object.assign(row, outcome(state));
        delete row.receipt;
        changed = true;
      }
    }
  }
  if (changed && job === batch) await save();
  return pending;
}
async function run() {
  try {
    for (const row of job.items) {
      row.receipt = globalThis.crypto?.randomUUID?.();
      row.status = 'sending'; await save();
      Object.assign(row, await post(row)); await save();
      badge(String(job.items.filter(r => r.status === 'sent').length), '#0a84ff');
    }
    for (const wait of [0, 150, 350, 750]) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      if (!await reconcile(job)) break;
    }
  } catch (_) {
    for (const row of job.items) {
      if (row.status === 'sending') {row.status = 'uncertain'; row.msg = '提交中断，请在 CFT 核对';}
      else if (row.status === 'waiting') {row.status = 'failed'; row.msg = '尚未提交';}
    }
  } finally {
    job.running = false; await save();
    const sent = job.items.filter(r => r.status === 'sent').length;
    badge(sent === job.items.length ? '✓' : '!', sent === job.items.length ? '#0a84ff' : '#c23d50');
    ext.action.setTitle({title:`已提交 ${sent}/${job.items.length}，点击图标查看结果`}).catch(() => {});
  }
}
async function start(urls) {
  await ready;
  if (starting || job?.running) return {ok:false, msg:'上一批正在提交，请稍候', job};
  starting = true;
  try {
    if (!Array.isArray(urls) || !urls.length || urls.length > 500) return {ok:false, msg:'请勾选 1–500 个模型页'};
    const links = urls.map(CftTabs.modelLink);
    if (links.some(v => !v)) return {ok:false, msg:'含无效模型链接，未发送任何页面'};
    if (job) await reconcile(job);
    const previous = [...(job?.prior || []), ...(job?.items || [])];
    const prior = previous.filter(r => r.status === 'uncertain' && r.receipt)
      .map(({key, receipt, status}) => ({key, receipt, status}));
    const completedKeys = [...new Set([...(job?.completedKeys || []), ...previous
      .filter(r => r.status === 'sent' || (r.status === 'uncertain' && !r.receipt)).map(r => r.key)])];
    const blocked = new Set([...completedKeys, ...prior.map(r => r.key)]);
    const items = [...new Map(links.map(v => [v.key, {...v,status:'waiting',msg:''}])).values()].filter(r=>!blocked.has(r.key));
    if(!items.length)return {ok:false,msg:'这些页面已提交或待核对；如确需再次发送，请先清除提交记录'};
    job = {id:Date.now().toString(), running:true, completedKeys, prior, items};
    await save();
    void run();
    return {ok:true,job};
  } finally {starting = false;}
}
ext.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== ext.runtime.id || !['cft-batch-start','cft-batch-status','cft-batch-clear'].includes(msg?.type)) return false;
  (async () => {
    await ready;
    if (msg.type === 'cft-batch-status' && job && !job.running && !starting) await reconcile(job);
    if (msg.type === 'cft-batch-clear') {
      if (starting || job?.running) return {ok:false,msg:'提交中不能清除记录'};
      job = null;
      await save();
      badge('', '#0a84ff');
      return {ok:true,job};
    }
    return msg.type === 'cft-batch-start' ? start(msg.urls) : {ok:true,job};
  })()
    .then(respond, () => respond({ok:false,msg:'扩展状态读取失败，请重新加载扩展'}));
  return true;
});
ext.runtime.onInstalled.addListener(() => {
  ext.contextMenus.removeAll(() => ext.contextMenus.create({id:'cft-dl', title:'发送到 CivitaiFreeTool', contexts:['page','link']}));
});
ext.contextMenus.onClicked.addListener(info => {
  if (info.menuItemId !== 'cft-dl') return;
  start([info.linkUrl || info.pageUrl]).then(r => {if (!r.ok) {badge('!','#c23d50');ext.action.setTitle({title:r.msg});}}).catch(() => badge('!','#c23d50'));
});
