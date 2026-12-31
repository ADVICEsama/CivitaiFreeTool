/* CivitaiFreeTool 前端逻辑（完整版） */
"use strict";

// ---------- js_api 封装 ----------
// ============ 浏览器模式适配（A/C 方案）：把 window.pywebview.api 映射到本地 HTTP RPC ============
// 后端 browser_bridge 提供 /api/rpc 与界面文件服务；pywebview 窗口模式下这段不生效
// （那时 window.pywebview 已由 pywebview 注入）。界面出问题不会拖死下载任务——
// 页面只是"显示器"，后端（exe）独立常驻。
(function () {
  if (window.pywebview && window.pywebview.api) return;
  if (!(location.protocol === "http:" || location.protocol === "https:")) return;
  window.__browserMode = true;
  window.pywebview = {
    api: new Proxy({}, {
      get: function (_t, name) {
        if (typeof name !== "string") return undefined;
        return async function () {
          const args = Array.prototype.slice.call(arguments);
          const res = await fetch("/api/rpc", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ method: name, args: args }),
          });
          const data = await res.json().catch(function () { return {}; });
          if (data && data.error) throw new Error(data.error);
          return data ? data.result : null;
        };
      },
    }),
  };
  // 心跳：让后端知道页面还在（设置里的「关页面后自动退出」依赖它）
  setInterval(function () { fetch("/api/heartbeat").catch(function () {}); }, 2000);
})();

// 前端错误也写进后端日志（error.log），出问题时可以查
window.addEventListener("error", (e) => {
  try { api.call("log_ui_error", String(e.message || e.error || "?"), String(e.filename || ""), String(e.lineno || ""), String((e.error && e.error.stack) || "")).catch(() => {}); } catch (err) { /* 忽略 */ }
});
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason || {};
  try { api.call("log_ui_error", "未处理的 Promise 拒绝: " + String(r.message || r), "", "", String(r.stack || "")).catch(() => {}); } catch (err) { /* 忽略 */ }
});

const api = {
  call(method, ...args) {
    if(typeof guardCivitaiAction === "function" && !guardCivitaiAction(method,args))return Promise.resolve(["rp_start","dl_action","rp_add_paths"].includes(method)?false:{ok:false,started:false,requires_api_key:true,msg:"请先填写并保存 Civitai API Key"});
    const result=window.pywebview.api[method](...args);
    if(method==='save_config')return Promise.resolve(result).then(ok=>{if(ok)window.dispatchEvent(new CustomEvent('cft:config-saved',{detail:args[0]}));return ok;});
    return result;
  },
};

// ---------- 工具 ----------
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function fmtSize(n) {
  n = Number(n || 0);
  if (!n) return "-";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return i === 0 ? n + " B" : n.toFixed(1) + " " + u[i];
}

function fmtTime(ts) {
  if (!ts) return "-";
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function short(s, n = 40) {
  s = String(s == null ? "" : s);
  return s.length > n ? s.slice(0, n) + "…" : s;
}

// 界面缩放（实时应用 + 防抖保存）
// 用 html 根元素 zoom：Chromium 对根缩放会重排视口逻辑尺寸，
// 全宽布局（无 max-width 居中）随之自适应，无水平偏移、无空白
// 注意：root zoom 不改变 vh/vw（布局视口恒定），.content 高度需反向补偿，
// 否则缩放后高度不足（下半空白）或溢出（放大裁切）
let zoomTimer = null;
function syncLayoutBreakpoints(z) {
  const data = document.documentElement.dataset;
  const width = innerWidth / z, height = innerHeight / z;
  const portrait = height > width;
  const narrow = width < 960 || (portrait && width < 1280) || (height < 590 && width < 1140);
  data.portraitLayout = String(portrait);
  data.wideLayout = String(width >= 1800 && width / height >= 2);
  data.compactLayout = String(width < 1080 || narrow);
  data.narrowLayout = String(narrow);
  const hideInspector = narrow || innerWidth <= 900;
  if (hideInspector && data.hideInspector !== "true" &&
      document.body?.matches(".models-workspace.model-detail-open:not(.large-model-open)")) closeDetail();
  data.hideInspector = String(hideInspector);
  data.shortLayout = String(height < 590);
}
function applyZoom(v) {
  v = Math.max(60, Math.min(200, Math.round(v)));
  const z = v / 100;
  const content = document.querySelector(".content");
  if (z === 1) {
    document.documentElement.style.zoom = "";
    if (content) content.style.height = "";
  } else {
    document.documentElement.style.zoom = z;
    if (content) content.style.height = "calc(100vh / " + z + ")";
  }
  document.documentElement.style.setProperty("--ui-zoom-factor", String(z));
  document.documentElement.style.setProperty("--app-height", "calc(100vh / " + z + ")");
  syncLayoutBreakpoints(z);
  if (state && state.cfg) state.cfg.ui_zoom = v;
  window.dispatchEvent(new Event("cft:zoom"));
}
document.addEventListener("wheel", (e) => {
  if (e.altKey && !e.ctrlKey && !e.metaKey && state.mmView === "list" && e.target.closest && e.target.closest("#mmTableWrap, #mmListSizeControl, #mmViewList")) {
    e.preventDefault(); setModelListSize(Number(state.cfg.model_list_size || 3) + (e.deltaY < 0 ? 1 : -1), true); return;
  }
  if (e.altKey && !e.ctrlKey && e.target.closest && e.target.closest("#mmMasonry, #mmImageSizeControl, #mmViewMasonry, #mmViewGrid")) {
    e.preventDefault(); if(state.mmView==='grid')window.CFTModelManagement?.setGridSize(Number(state.cfg.model_grid_size||220)+(e.deltaY<0?20:-20),true);else setMasonrySize(Number(state.cfg.masonry_card_width || 220) + (e.deltaY < 0 ? 20 : -20), true); return;
  }
  if (!e.ctrlKey) return;
  e.preventDefault();
  const cur = Number((state && state.cfg && state.cfg.ui_zoom) || 100);
  applyZoom(cur + (e.deltaY < 0 ? 5 : -5));
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(async () => {
    try { if (state && state.cfg) await api.call("save_config", state.cfg); } catch (err) {}
  }, 600);
}, { passive: false });

function setStatus(t) {
  const text = String(t ?? "");
  $("#statusText").textContent = text;
  if (text && text !== toastLastStatus) { toastLastStatus = text; showToast(text); }
  if (!text) toastLastStatus = "";
}

// 底部中心胶囊与左下角状态同步；重复轮询不延长提示，不拦截鼠标。
let toastTimer = null, toastHideTimer = null, toastFrame = 0, toastLastStatus = "";
function positionToast() {
  const t = document.getElementById("toast"); if (!t) return;
  const actions = document.getElementById("settingsActions"), z = Number(document.documentElement.style.zoom) || 1;
  // On other pages the settings footer has no box. Asking for its geometry
  // after a status update forces layout of all newly mounted model cards.
  const rect = actions?.closest(".page.active") ? actions.getBoundingClientRect() : null;
  const bottom = rect && actions.getClientRects().length && rect.top < innerHeight ? Math.max(24, innerHeight - rect.top + 12) : 24;
  t.style.bottom = bottom / z + "px";
}
window.addEventListener("resize", positionToast);
window.addEventListener("cft:zoom", positionToast);
function showToast(msg) {
  const text = String(msg ?? "");
  if (!text) return;
  let t = document.getElementById("toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    t.setAttribute("aria-hidden", "true"); // 状态栏保留文本，避免读屏重复播报。
    document.body.appendChild(t);
  }
  clearTimeout(toastTimer); clearTimeout(toastHideTimer); cancelAnimationFrame(toastFrame);
  t.textContent = text;
  t.style.display = "block";
  positionToast();
  toastFrame = requestAnimationFrame(() => { t.style.opacity = "1"; });
  toastTimer = setTimeout(() => {
    t.style.opacity = "0";
    toastHideTimer = setTimeout(() => { t.style.display = "none"; }, 300);
  }, 2600);
}

function confirmBox(msg) {
  // 自定义确认弹窗（原生 confirm 显示地址栏太丑）
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.className = "rd-mask";
    const dlg = document.createElement("div");
    dlg.className = "rename-dialog";
    dlg.style.width = "420px";
    dlg.innerHTML =
      '<div class="rd-title">确认操作</div>' +
      '<div style="font-size:calc(13px * var(--type-scale, 1));color:var(--text);line-height:1.7;word-break:break-all">' + esc(msg) + "</div>" +
      '<div class="rd-actions">' +
      ((state.cfg && state.cfg.confirm_buttons_flip)
        ? '<button class="btn" id="cfCancel">取消</button><button class="btn btn-danger" id="cfOk">确定</button>'
        : '<button class="btn btn-danger" id="cfOk">确定</button><button class="btn" id="cfCancel">取消</button>') +
      "</div>";
    document.body.appendChild(mask);
    document.body.appendChild(dlg);
    const close = () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); };
    $("#cfCancel", dlg).addEventListener("click", () => { close(); resolve(false); });
    mask.addEventListener("click", () => { close(); resolve(false); });
    $("#cfOk", dlg).addEventListener("click", () => { close(); resolve(true); });
  });
}

// 与 confirmBox 相同，但**不转义**（传已拼好的富文本；会 resolve {ok:true, root} 便于往里面塞缩略图）
function confirmBoxRaw(html, title) {
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.className = "rd-mask";
    const dlg = document.createElement("div");
    dlg.className = "rename-dialog";
    dlg.style.width = "560px";
    dlg.innerHTML =
      '<div class="rd-title">' + (title || "确认操作") + "</div>" +
      '<div style="font-size:calc(13px * var(--type-scale, 1));color:var(--text);line-height:1.7">' + html + "</div>" +
      '<div class="rd-actions">' +
      ((state.cfg && state.cfg.confirm_buttons_flip)
        ? '<button class="btn" id="cfCancel">取消</button><button class="btn btn-danger" id="cfOk">确定</button>'
        : '<button class="btn btn-danger" id="cfOk">确定</button><button class="btn" id="cfCancel">取消</button>') +
      "</div>";
    document.body.appendChild(mask);
    document.body.appendChild(dlg);
    const close = () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); };
    $("#cfCancel", dlg).addEventListener("click", () => { close(); resolve(false); });
    mask.addEventListener("click", () => { close(); resolve(false); });
    $("#cfOk", dlg).addEventListener("click", () => { CFTModalMotion.remove(mask); resolve({ ok: true, root: dlg }); });
  });
}

// 批量把封面塞进某个容器里的 img.dd-thumb（查重/确认弹窗用；失败静默）
async function loadDdThumbs(rootEl, paths, size) {
  try {
    const list = (paths || []).filter(Boolean);
    if (!list.length) return;
    const json = await api.call("get_covers", list, size || 96);
    const covers = JSON.parse(json || "{}");
    rootEl.querySelectorAll("img.dd-thumb").forEach((img) => {
      const b64 = covers[img.dataset.path];
      if (b64) img.src = "data:image/jpeg;base64," + b64;
    });
  } catch (e) { /* 缩略图失败不影响功能 */ }
}

// 复制到剪贴板（走后端 Win32；WebView2 file:// 下 navigator.clipboard 不可用）
window.__copyText = async function (t) {
  try { return (await api.call("copy_text", String(t == null ? "" : t))) !== false; }
  catch (e) { return false; }
};

// 报错一键复制：点下载管理里标了 .err-copy 的报错单元格、或点批量下载的解析日志区，直接复制去搜
document.addEventListener("click", function (e) {
  let txt = "";
  const cell = e.target && e.target.closest ? e.target.closest("td.err-copy") : null;
  if (cell) {
    txt = (cell.textContent || "").trim();
  } else if (e.target && e.target.id === "parseLog") {
    txt = (e.target.textContent || "").trim();
  } else {
    return;
  }
  if (!txt) return;
  window.__copyText(txt).then(function (ok) {
    setStatus(ok ? "已复制报错到剪贴板，可直接搜索" : "复制失败（可手动选中复制）");
  });
});

// ---------- 状态 ----------
// Keep the same data-URI memory budget without walking every cached cover
// after every bridge batch. Updates and invalidations also use this Map.
class CoverCache extends Map {
  bytes = 0;
  set(path, src) {
    this.bytes += (src.length - (this.get(path)?.length || 0)) * 2;
    return super.set(path, src);
  }
  delete(path) {
    this.bytes -= (this.get(path)?.length || 0) * 2;
    return super.delete(path);
  }
  clear() { this.bytes = 0; super.clear(); }
}
const state = {
  cfg: null,
  models: [],
  display: [],
  mmChecked: new Set(),
  coverCache: new CoverCache(),   // 前端封面缓存（path → dataURI）：重绘时同步填充，删除/刷新不再闪屏
  mmSel: new Set(),
  mmSort: { col: "name", rev: false },
  mmTypeF: "", mmBaseF: "", mmStF: "", mmFolderF: "", mmAuthorF: "",   // Metro 筛选：底模 / 更新状态 / 文件夹 / 作者
  mmUpdOnly: false, mmPinnedOnly:false,          // 只看有更新的模型（更新检测筛选）
  mmUpdItems: null,          // 更新检测结果（path → 记录），「更新」页面用
  mmUpdCheckedAt: 0,
  updBatches: [], updBatchId: "current", updProgress: null,
  updSel: new Set(),         //「更新」页面勾选的文件
  updPick: {},               //「更新」页面每行下拉选中的目标版本 {path: versionId}
  updQ: "", updBase: "", updState: "", updSortKey: "date",
  updPer: 50, updPage: 1,
  updSortRev: true,          // 表头排序方向（点击切换）
  updCtxPath: "",            //「更新」页面右键/··· 的目标
  updBatchBusy: false,       // 批量更新进行中（防重复点击）
  mmLastSel: -1,
  mmView: "list",
  rpRunning: false,
  dlTimer: null,
  dlTasks: [],
  dlThumbs: {},   // 下载管理列表缩略图缓存（filename → base64）
};

// ---------- 页面切换 ----------
// Keep sorting and pinned-only membership stable until the next navigation/filter.
let mmFavoriteSnapshot = null;
function mmFavoriteForOrder(path) {
  return mmFavoriteSnapshot ? mmFavoriteSnapshot.has(normalizedModelPath(path)) : isModelFavorite(path);
}
function switchPage(name) {
  if (name === "settings" && window.__ready && !$("#settingsSearch")) buildSettingsForm();
  const returningToModels = name === "models" && !$("#page-models.active");
  if (name !== "settings" && typeof settingsHaveChanges === "function" && settingsHaveChanges()) {requestSettingsLeave(()=>switchPage(name));return;}
  if(typeof refreshApiKeyGates === "function")refreshApiKeyGates();
  if (name !== "models") {fmClose();window.CFTMotion?.cancelReveal?.('models');}
  if (name !== "models" && $("#detailMask").style.display === "flex") closeDetail();
  $$(".nav-tab").forEach((t) => t.classList.toggle("active", t.dataset.page === name));
  $$(".page").forEach((p) => p.classList.toggle("active", p.id === "page-" + name));
  if (typeof syncModelInspector === "function") syncModelInspector(name === "models");
  // The native theme, font and window frame are applied by applyUiAppearance, not navigation.
  if (returningToModels && mmFavoriteSnapshot) {
    mmFavoriteSnapshot = null;
    applyMmFilter();
  }
  if (name === "models") mmScanIfNeeded();
  if (name === "reverse" && window.__ready) rpRefresh();
  if (name === "download") refreshDlTarget();
  if (name === "updates") renderUpdatesPage();
  if (name === "dlmanager" && typeof refreshDownloadHistory === "function") {refreshDownloadHistory();dlRefresh();}
  window.dispatchEvent(new CustomEvent("cft:page-changed",{detail:{page:name}}));
}
let navWheelDelta=0,navWheelLast=0,navWheelDirection=0,navWheelEventAt=0;
$('#navTabs').title='滚轮上下切换页面；Ctrl + 滚轮仍调整界面缩放';
// Wheel navigation covers the entire reserved sidebar, including its utilities.
$('.nav-wrap').addEventListener('wheel',e=>{
  if(e.ctrlKey || e.metaKey || e.altKey || !e.deltaY || Math.abs(e.deltaX)>Math.abs(e.deltaY) || !window.__ready)return;
  e.preventDefault();
  const now=performance.now(),direction=Math.sign(e.deltaY),tabs=[...document.querySelectorAll('#navTabs .nav-tab')];
  if(now-navWheelEventAt>240 || direction!==navWheelDirection)navWheelDelta=0;
  navWheelEventAt=now;navWheelDirection=direction;navWheelDelta+=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?innerHeight:1);
  if(Math.abs(navWheelDelta)<48 || now-navWheelLast<180)return;
  const active=tabs.findIndex(t=>t.classList.contains('active')),next=Math.max(0,Math.min(tabs.length-1,active+direction));
  navWheelDelta=0;navWheelLast=now;
  if(next!==active){switchPage(tabs[next].dataset.page);tabs[next].scrollIntoView({block:'nearest'});}
},{passive:false});
$("#navTabs").addEventListener("click", (e) => {
  const b = e.target.closest(".nav-tab");
  if (b) switchPage(b.dataset.page);
});

// ================= 批量下载 =================
function addUrlRow(url) {
  const row = document.createElement("div");
  row.className = "url-row";
  row.innerHTML =
    '<input class="input" placeholder="https://civitai.red/models/12345"/>' +
    '<button class="icon-btn" title="新建"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg></button>' +
    '<button class="icon-btn" title="删除"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>';
  const inp = row.querySelector("input");
  if (url) inp.value = url;
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addUrlRow(); } });
  // 粘贴多行链接自动拆分为多条（剪贴板常见多个 URL）
  inp.addEventListener("paste", (e) => {
    const text = ((e.clipboardData || window.clipboardData) || {}).getData
      ? (e.clipboardData || window.clipboardData).getData("text") : "";
    if (!text || text.indexOf("\n") < 0) return;  // 单行走默认粘贴
    e.preventDefault();
    const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.length) return;
    inp.value = lines[0];
    for (let i = 1; i < lines.length; i++) addUrlRow(lines[i]);
  });
  row.querySelectorAll(".icon-btn")[0].addEventListener("click", () => addUrlRow());
  row.querySelectorAll(".icon-btn")[1].addEventListener("click", () => {
    row.remove();
    if (!$("#urlRows").children.length) addUrlRow();
  });
  $("#urlRows").appendChild(row);
  inp.focus();
}

$("#btnPaste").addEventListener("click", async () => {
  const txt = await api.call("get_clipboard");
  const lines = String(txt || "").split(/[\r\n]+/).map((x) => x.trim()).filter((x) => x.startsWith("http"));
  if (!lines.length) { setStatus("剪贴板中没有链接"); return; }
  addUrlRow();
  const last = document.querySelector("#urlRows .url-row:last-child input");
  if (last) last.value = lines[0];
  for (let i = 1; i < lines.length; i++) addUrlRow(lines[i]);
  setStatus("已从剪贴板粘贴 " + lines.length + " 条链接");
});
$("#btnClearUrls").addEventListener("click", () => {
  $("#urlRows").innerHTML = "";
  addUrlRow();
});
// 提交解析不等于已入队。
function showDlNotice() {
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog";
  dlg.style.width = "380px";
  dlg.innerHTML =
    '<div class="rd-title">' + esc(CFTI18n.t("download.resolving")) + '</div>' +
    '<div style="font-size:calc(13px * var(--type-scale, 1));color:var(--text-dim);line-height:1.8">请求已提交解析；多文件版本将在本页弹窗选择，请等待结果，无需重复点击「解析」。</div>' +
    '<div class="rd-actions"><button class="btn btn-primary" id="dnOk">知道了</button></div>';
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  const timer = setTimeout(close, 4000);
  function close() { clearTimeout(timer); CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); }
  $("#dnOk", dlg).addEventListener("click", close);
  mask.addEventListener("click", close);
}

// Do not cover a pending file chooser with an acknowledgement dialog.
window.__extDownloadStarted = function () {
  switchPage("dlmanager");
  if ($("#dlQueuePanel")?.hidden) $("#dlQueueTab").click();
  setStatus(CFTI18n.t("download.resolving"));
};
window.__extDownloadResult = function (status, reason) {
  const label = CFTI18n.t("download." + status);
  setStatus(reason ? label + " · " + reason : label);
  if (status === "queued" || status === "partial") dlRefresh();
};

$("#btnParse").addEventListener("click", async () => {  const urls = $$("#urlRows .url-row input").map((i) => i.value.trim()).filter(Boolean);
  if (!urls.length) { setStatus("请先输入链接"); return; }
  // 立即跳转到下载管理页，并禁用按钮防止重复点击（用户反馈：等待期重复点击导致重复下载同一模型）
  switchPage("dlmanager");
  showDlNotice();
  const btn = $("#btnParse");
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = "解析中...";
  try {
  // 分流：HuggingFace 走文件选择；C 站图片页走批量模型下载；其余走 civitai 解析
  const imgUrls = urls.filter((u) => /civitai\.(red|com)\/images\//i.test(u));
  const hfUrls = urls.filter((u) => /huggingface\.co/i.test(u));
  const cvUrls = urls.filter((u) => !/huggingface\.co/i.test(u) && !/civitai\.(red|com)\/images\//i.test(u));
  if (cvUrls.length) {
    const r = await api.call("parse_urls", cvUrls);
    if (r && r.started) {
      setStatus("解析中 0/" + cvUrls.length);
      pollParse();
    }
  }
  for (const u of hfUrls) {
    try {
      const res = JSON.parse((await api.call("hf_list_files", u)) || "{}");
      if (!res.ok) { setStatus("HF 解析失败: " + (res.msg || "")); continue; }
      showHfDialog(res);
    } catch (e) { setStatus("HF 解析失败: " + e); }
  }
  for (const u of imgUrls) {
    try {
      setStatus("图片页解析中...");
      const res = JSON.parse((await api.call("download_image_models", u)) || "{}");
      if (!res.ok) { setStatus("图片解析失败: " + (res.msg || "")); continue; }
      showImgDlResult(res);
      dlRefresh();
    } catch (e) { setStatus("图片解析失败: " + e); }
  }
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
});

// ===== 图片页模型批量下载结果弹窗 =====
function showImgDlResult(r) {
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog";
  dlg.style.width = "520px";
  dlg.style.maxHeight = "80vh";
  dlg.style.overflow = "auto";
  const detail = (r.detail || []).map((d) =>
    '<div class="wf-model"><span class="wf-model-ref">' + esc(d.name) + '（' + esc(d.type || "-") + "）</span>" +
    (d.status === "add"
      ? '<span class="wf-model-path">已加入下载队列</span>'
      : '<span class="wf-model-miss">本地已存在，跳过</span>') +
    "</div>").join("");
  dlg.innerHTML =
    '<div class="rd-title">图片页模型批量下载</div>' +
    '<div class="wf-info">图片共使用 ' + r.total + ' 个模型 · 新增 ' + r.added + ' · 已存在跳过 ' + r.skipped + "</div>" +
    '<div class="wf-nodes" style="margin-top:8px">' + (detail || '<div class="wf-empty">无可用模型</div>') + "</div>" +
    '<div class="rd-actions"><button class="btn btn-primary" id="imgDlOk">知道了</button></div>';
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  const close = () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); };
  $("#imgDlOk", dlg).addEventListener("click", close);
  mask.addEventListener("click", close);
}

// ===== HuggingFace 文件选择弹窗 =====
let hfCtx = null;
function showHfDialog(info) {
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog";
  dlg.style.width = "560px";
  dlg.style.maxHeight = "80vh";
  dlg.style.overflow = "auto";
  const files = info.files || [];
  dlg.innerHTML =
    '<div class="rd-title">' + esc(info.repo) + "（" + files.length + " 个文件）</div>" +
    '<div class="hf-list">' + files.slice(0, 300).map((f, i) =>
      '<label class="hf-item"><input type="checkbox" class="hf-cb" data-i="' + i + '" ' +
      (/\.(safetensors|ckpt|pt|pth|bin|onnx|gguf|sft)$/i.test(f.path) ? "checked" : "") + "/> " +
      '<span class="hf-path">' + esc(f.path) + "</span>" +
      '<span class="hf-size">' + (f.size ? fmtSize(f.size) : "") + "</span></label>"
    ).join("") + "</div>" +
    '<div class="rd-actions">' +
    '<button class="btn" id="hfAll">全选</button>' +
    '<button class="btn" id="hfNone">全不选</button>' +
    '<button class="btn btn-primary" id="hfOk">下载所选</button></div>';
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  hfCtx = info;
  $("#hfAll").addEventListener("click", () => document.querySelectorAll(".hf-cb").forEach((c) => { c.checked = true; }));
  $("#hfNone").addEventListener("click", () => document.querySelectorAll(".hf-cb").forEach((c) => { c.checked = false; }));
  $("#hfOk").addEventListener("click", async () => {
    const sel = [];
    document.querySelectorAll(".hf-cb:checked").forEach((c) => sel.push(files[Number(c.dataset.i)].path));
    const close = () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); hfCtx = null; };
    close();
    if (!sel.length) { setStatus("未选择任何文件"); return; }
    const r = await api.call("hf_enqueue", info.repo, info.rev, sel);
    setStatus("已加入下载队列 " + (r && r.added ? r.added : 0) + " 个文件");
    dlRefresh();
  });
  mask.addEventListener("click", () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); hfCtx = null; });
}

function pollParse() {
  const t = setInterval(async () => {
    const s = await api.call("get_parse_state");
    if (s && s.items) {
      const log = $("#parseLog");
      log.textContent = s.items.map((i) => (i.ok ? "[OK] " : "[失败] ") + (i.url || "") + " " + (i.msg || "")).join("\n");
      setStatus("解析中 " + s.done + "/" + s.total);
      if (s.finished || !s.running) {
        clearInterval(t);
        const paid = (s.items || []).filter((i) => i.paid);
        const ok = (s.items || []).filter((i) => i.ok).length;
        setStatus("解析完成，共加入 " + ok + " 个任务" + (paid.length ? "；" + paid.length + " 个需付费" : ""));
        if (paid.length) showPaidDialog(paid);
        dlRefresh();
        if (ok > 0) switchPage("dlmanager");
      }
    }
  }, 800);
}

// 付费/Early Access 模型处理弹窗
function showPaidDialog(items) {
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog";
  dlg.style.width = "540px";
  const rows = items.map((it) => {
    const remain = it.deadline ? Math.max(1, Math.ceil((it.deadline - Date.now() / 1000) / 86400)) : 7;
    return '<div class="paid-row" data-url="' + esc(it.url) + '" data-deadline="' + (it.deadline || 0) + '">' +
      '<div style="font-weight:600">需付费（Early Access）</div>' +
      '<div style="font-size:calc(12px * var(--type-scale, 1));color:var(--text-dim);word-break:break-all">' + esc(it.url) + "</div>" +
      '<div style="font-size:calc(12px * var(--type-scale, 1));margin:4px 0 8px">约 ' + remain + ' 天后免费 —— <button class="btn btn-tiny paid-dl">仍要下载</button></div></div>';
  }).join("");
  dlg.innerHTML =
    '<div class="rd-title">以下模型需要付费或尚未公开</div>' +
    '<div style="max-height:260px;overflow:auto;font-size:calc(13px * var(--type-scale, 1));line-height:1.8">' + rows + "</div>" +
    '<div class="rd-actions"><button class="btn" id="paidClose">知道了</button></div>';
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  const close = () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); };
  mask.addEventListener("click", close);
  $("#paidClose").addEventListener("click", close);
  dlg.querySelectorAll(".paid-dl").forEach((b) => b.addEventListener("click", async () => {
    const row = b.closest(".paid-row");
    setStatus("正在加入下载队列 …");
    const r = await api.call("dl_enqueue_url", row.dataset.url);
    b.textContent = "已提交";
    b.disabled = true;
    if (r && r.started) pollParse();
  }));
}

// ================= 下载目标文件夹（下载页选择 / 设置里预设） =================
async function refreshDlTarget() {
  const el = $("#dlTargetPath");
  if (!el) return;
  try {
    const t = JSON.parse((await api.call("get_download_target")) || "{}");
    if (t.target) {
      el.textContent = t.target;
      el.classList.add("dl-target-set");
    } else {
      el.textContent = "默认下载目录：" + (t.default || "（未设置）");
      el.classList.remove("dl-target-set");
    }
  } catch (e) { /* 忽略 */ }
}

// 从模型目录树里选文件夹（数据源与模型管理页同源：get_folders）
async function pickFolderModal(options = {}) {
  if(document.querySelector(".folder-picker"))return "";
  let data = {};
  try { data = JSON.parse((await api.call("get_folders")) || "{}"); }
  catch (e) { setStatus("读取分类目录失败，请检查模型目录设置后重试"); return ""; }
  const makeRows = info => {
    const root=String(info.root||""),sep=root.includes("\\")||/^[a-z]:/i.test(root)?"\\":"/";
    const out=root && info.exists!==false?[{path:root,label:"模型目录根目录（直接放根下）",depth:0}]:[];
    const walk=(nodes,depth)=>(nodes||[]).forEach(n=>{if(out.length)out.push({path:root.replace(/[\\/]$/,"")+sep+String(n.path||"").replace(/[\\/]/g,sep),label:n.name,depth:depth+1});walk(n.children,depth+1);});
    walk(info.tree||[],0);return out;
  };
  let rows=makeRows(data);
  const key=path=>normalizedModelPath(path).replace(/\/$/,"");
  const inside=(path,parent)=>key(path)===key(parent)||key(path).startsWith(key(parent)+"/");
  const statuses=new Map();
  const checkFolder=async path=>{
    const result=await api.call("folder_picker_status",[path]);
    if(Array.isArray(result))result.forEach(r=>statuses.set(key(r.path),r));
    return statuses.get(key(path))||{exists:rows.some(r=>key(r.path)===key(path)),valid:rows.some(r=>key(r.path)===key(path))};
  };

  const mask = document.createElement("div");
  mask.className = "rd-mask ef-folder-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog folder-picker ef-folder-band";
  dlg.setAttribute("role", "dialog");
  dlg.setAttribute("aria-modal", "true");
  dlg.setAttribute("aria-labelledby", "fpTitle");
  dlg.innerHTML =
    '<div class="fp-heading"><div class="rd-title" id="fpTitle">' + esc(options.title||"选择下载落地的文件夹") + '</div><button class="btn btn-tiny" id="fpReset">重置尺寸</button></div>' +
    '<p class="fp-hint">模型与 json / 封面一起保存。窗口大小自动适配，也可拖动右下角调整。</p>' +
    '<div class="fp-toolbar"><input class="input" type="search" id="fpSearch" aria-label="搜索分类名称或路径" placeholder="搜索分类名称或路径…"/><span id="fpCount" aria-live="polite"></span></div>' +
    '<div class="fp-view-options"><label><input type="checkbox" id="fpShowPaths"/>显示详细路径</label><span>星标置顶；中键取消收藏，右键管理记录</span></div>' +
    '<div id="fpFavorites" class="fp-favorites" aria-label="收藏文件夹"></div>' +
    '<div id="fpList" role="listbox" aria-label="分类文件夹" tabindex="0"></div>' +
    '<div class="fp-footer"><div class="fp-selected"><span>' + (options.anyFolder?'移动到':'保存到') + '</span><div id="fpSelected"></div></div>' +
    '<div class="rd-actions">' + (options.anyFolder?'<button class="btn" id="fpBrowse">其他文件夹…</button>':'') + '<button class="btn" id="fpCancel">取消</button><button class="btn btn-primary" id="fpOk">确定</button></div></div>';
  if(document.documentElement.dataset.endfield==='true'){
    const layout=document.createElement('div');layout.className='fp-layout';
    const browser=document.createElement('section');browser.className='fp-browser';browser.setAttribute('aria-label','分类目录');
    const choice=document.createElement('aside');choice.className='fp-choice';
    const listHeading=document.createElement('h3');listHeading.className='fp-list-heading';listHeading.textContent='模型目录与分类';browser.append(listHeading);
    browser.append(dlg.querySelector('.fp-toolbar'),dlg.querySelector('.fp-view-options'),dlg.querySelector('#fpList'));
    const selected=dlg.querySelector('.fp-selected');selected.classList.add('fp-path-summary');dlg.querySelector('.fp-footer').before(selected);const favoritesTitle=document.createElement('h3');favoritesTitle.textContent='常用文件夹';choice.append(favoritesTitle,dlg.querySelector('#fpFavorites'));
    const right=document.createElement('div');right.className='fp-right';right.append(choice);
    const modelCard=document.createElement('section');modelCard.className='fp-model-card';modelCard.setAttribute('aria-label','当前模型信息');
    const copy=document.createElement('div');copy.className='fp-model-copy';const model=options.model||null;
    const kicker=document.createElement('small');kicker.textContent='MODEL / 保存对象';const name=document.createElement('h3');name.textContent=model?(model.modelName||model.filename||'当前模型'):'下载目标';copy.append(kicker,name);
    const details=document.createElement('dl');for(const [label,value] of model?[['文件',model.filename],['版本',model.versionName],['大小',model.total?fmtSize(model.total):null],['状态',({downloading:'下载中',pending:'等待中',paused:'已暂停',retrying:'等待重试',done:'已完成',error:'失败',canceled:'已取消'})[model.status]],['当前目录',model.dest_dir]]:[['范围','后续添加的下载任务'],['提示','从任务或历史记录打开，可查看对应模型与缓存封面']]){if(!value)continue;const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=value;details.append(dt,dd);}copy.append(details);
    const cover=document.createElement('div');cover.className='fp-model-cover';const empty=document.createElement('span');empty.textContent=model?'暂无缓存封面':'未指定单个模型';cover.append(empty);
    const setCover=value=>{if(!value||!dlg.isConnected)return;const img=document.createElement('img');img.alt='当前模型缩略图';img.src='data:image/jpeg;base64,'+value;cover.replaceChildren(img);};
    modelCard.append(copy,cover);right.append(modelCard);layout.append(browser,right);selected.before(layout);
    dlg._loadModelCover=()=>{if(options.cover)setCover(options.cover);else if(options.loadCover)Promise.resolve().then(options.loadCover).then(setCover).catch(()=>{});};
    const actions=dlg.querySelector('.rd-actions');for(const button of [...actions.children]){const base=document.createElement('div');base.className='font-action-base fp-action-base';button.before(base);base.append(button);}
    dlg.querySelector('.fp-hint').textContent='左侧选择分类，右侧快速访问常用文件夹。底部确认保存路径；取消不会更改目录。';
    dlg.querySelector('#fpReset').remove();
  }
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  dlg._loadModelCover?.();
  let pickerTerrain=null;
  if(document.documentElement.dataset.endfield==='true'&&window.CFTTerrain){const host=document.createElement('div');host.className='fp-terrain';host.setAttribute('aria-hidden','true');dlg.prepend(host);pickerTerrain=CFTTerrain.mount(host,{strength:.14,interactive:false,flow:state.cfg?.endfield_parallax!==false,cover:true});}
  const previousFocus = document.activeElement;
  const currentTarget = options.target || (state.cfg && state.cfg.download_target_dir);
  let sel = (rows.find((r) => r.path === currentTarget) || rows[0] || {}).path || "";
  const list = $("#fpList", dlg);
  const folded = new Set(Array.isArray(state.cfg.folder_picker_folded) ? state.cfg.folder_picker_folded : []);
  const favorites = new Set(Array.isArray(state.cfg.folder_picker_favorites) ? state.cfg.folder_picker_favorites : []);
  let showPaths = state.cfg.folder_picker_show_paths === true;
  dlg.dataset.showPaths = String(showPaths);
  const savePicker = async values => {
    Object.assign(state.cfg, values);
    if('folder_picker_show_paths' in values){const input=$('[data-key="folder_picker_show_paths"]');if(input)input.checked=values.folder_picker_show_paths;}
    try{if(!await api.call("save_config",values))throw Error("save");return true;}catch(_){setStatus("文件夹偏好保存失败，请重试");return false;}
  };
  const folderName = path => String(path).replace(/[\\/]$/,"").split(/[\\/]/).pop() || "模型目录";
  const favoritesBar = $("#fpFavorites",dlg);
  const renderFavorites = () => {
    favoritesBar.innerHTML = Array.from(favorites).map(path => {
      const status=statuses.get(key(path)),missing=status?!status.exists:!rows.some(r=>key(r.path)===key(path));
      return '<button type="button" class="fp-favorite-chip'+(path===sel?' selected':'')+(missing?' is-missing':'')+'" data-favorite-pick="'+esc(path)+'" data-missing="'+missing+'" title="'+esc(path+(missing?' · 目录失效；中键取消收藏 / 右键删除记录':' · 中键取消收藏 / 右键管理'))+'">'+esc(folderName(path))+'</button>';
    }).join('') || '<span class="fp-favorites-empty">点击目录后的星标，收藏常用角色文件夹</span>';
  };
  const parents = new Map(), branches = new Set(), stack = [];
  const buildParents=()=>{parents.clear();branches.clear();stack.length=0;rows.forEach(row=>{while(stack.length&&stack.at(-1).depth>=row.depth)stack.pop();if(stack.length){parents.set(row.path,stack.at(-1).path);branches.add(stack.at(-1).path);}stack.push(row);});};
  buildParents();
  let visible = rows;
  const mark = () => {
    list.querySelectorAll(".fp-item").forEach((d) => {
      const on = d.dataset.path === sel;
      d.classList.toggle("selected", on);
      d.setAttribute("aria-selected", String(on));
    });
    $("#fpSelected", dlg).textContent = ((showPaths || document.documentElement.dataset.endfield==='true') ? sel : folderName(sel)) || "请先在设置中配置模型目录";
    $("#fpSelected", dlg).title = sel;
    renderFavorites();
    const status=statuses.get(key(sel));$("#fpOk", dlg).disabled = !sel || !!(status && (!status.exists || (!options.anyFolder && !status.valid)));
  };
  const render = () => {
    const q = $("#fpSearch", dlg).value.trim().toLocaleLowerCase();
    visible = rows.filter((r) => {
      if (q) return (r.label + " " + r.path).toLocaleLowerCase().includes(q);
      let parent = parents.get(r.path);
      while (parent) { if (folded.has(parent)) return false; parent = parents.get(parent); }
      return true;
    });
    list.innerHTML = visible.map((r) =>
      '<div class="fp-item" role="option" data-path="' + esc(r.path) + '" title="' + esc(r.path) + '" style="--fp-depth:' + (q ? 0 : Math.min(r.depth, 10)) + '">' +
      '<div class="fp-name">' + (branches.has(r.path) ? '<button type="button" class="fp-fold" data-fold="' + esc(r.path) + '" aria-label="折叠或展开 ' + esc(r.label) + '" aria-expanded="' + (!folded.has(r.path)) + '" data-open="' + (!folded.has(r.path)) + '">' + _icon('chevron-down') + '</button>' : '<span class="fp-fold-space"></span>') + _icon("folder") + '<span class="fp-folder-label">' + esc(r.label) + '</span><button type="button" class="fp-star" data-favorite="' + esc(r.path) + '" aria-label="' + (favorites.has(r.path)?'取消收藏':'收藏') + ' ' + esc(r.label) + '" aria-pressed="' + favorites.has(r.path) + '">' + _icon('star') + '</button></div>' +
      '<div class="fp-path" title="' + esc(r.path) + '">' + esc(r.path) + "</div></div>").join("") ||
      '<div class="fp-empty">' + (rows.length ? "没有匹配的分类；清空搜索可查看全部" : "尚未配置模型目录，请前往设置添加") + "</div>";
    $("#fpCount", dlg).textContent = visible.length + " / " + rows.length + " 个目录";
    // 搜索仅过滤显示，保留已选目标，并在底部完整展示，防止误改保存位置。
    mark();
  };
  $("#fpShowPaths",dlg).checked = showPaths;
  $("#fpShowPaths",dlg).addEventListener("change",e=>{
    showPaths=e.target.checked;dlg.dataset.showPaths=String(showPaths);savePicker({folder_picker_show_paths:showPaths});mark();
  });
  const refreshRows=async()=>{try{data=JSON.parse((await api.call("get_folders"))||"{}");rows=makeRows(data);buildParents();if(dlg.isConnected)render();}catch(_){setStatus("目录刷新失败，请重试");}};
  const removeRecord=async path=>{
    try{
      const result=await api.call("forget_folder_record",path);if(!result?.ok){setStatus(result?.msg||"记录删除失败，请重试");return;}
      Object.assign(state.cfg,result.preferences||{});
      if('download_target_dir' in (result.preferences||{})){const field=document.querySelector('[data-key="download_target_dir"]');if(field){field.value=state.cfg.download_target_dir;markSettingSaved('download_target_dir');}}
      favorites.clear();(state.cfg.folder_picker_favorites||[]).forEach(p=>favorites.add(p));folded.clear();(state.cfg.folder_picker_folded||[]).forEach(p=>folded.add(p));
      if(result.missing){rows=rows.filter(r=>!inside(r.path,path));buildParents();if(inside(sel,path))sel=rows[0]?.path||"";}
      if(dlg.isConnected)render();refreshDlTarget();setStatus(result.msg||"已移除记录");
    }catch(_){setStatus("记录删除失败，请重试");}
  };
  const unFavorite=async path=>{
    const before=Array.from(favorites),scroll=list.scrollTop;favorites.delete(path);render();list.scrollTop=scroll;
    if(!await savePicker({folder_picker_favorites:Array.from(favorites)})){favorites.clear();before.forEach(p=>favorites.add(p));state.cfg.folder_picker_favorites=before;if(dlg.isConnected)render();}
  };
  favoritesBar.addEventListener("pointerdown",e=>{if(e.button===1&&e.target.closest('[data-favorite-pick]'))e.preventDefault();});
  favoritesBar.addEventListener("auxclick",e=>{const chip=e.target.closest('[data-favorite-pick]');if(e.button!==1||!chip)return;e.preventDefault();unFavorite(chip.dataset.favoritePick);});
  favoritesBar.addEventListener("click",async e=>{
    const chip=e.target.closest("[data-favorite-pick]");if(!chip)return;
    try{const status=await checkFolder(chip.dataset.favoritePick);if(!dlg.isConnected)return;if(!status.exists||(!options.anyFolder&&!status.valid)){renderFavorites();setStatus("目录已失效；可以中键取消收藏，或右键删除记录");return;}
      sel=chip.dataset.favoritePick;mark();list.querySelector('[data-path="'+CSS.escape(sel)+'"]')?.scrollIntoView({block:'nearest'});
    }catch(_){setStatus("目录状态读取失败，请重试");}
  });
  const menu=document.createElement('div');menu.id='fpContext';menu.className='ctx-menu fp-context';menu.setAttribute('role','menu');menu.style.display='none';document.body.appendChild(menu);
  const hideMenu=()=>menu.style.display='none';
  const outsideMenu=e=>{if(!e.target.closest('#fpContext'))hideMenu();};document.addEventListener('pointerdown',outsideMenu);
  const context=async e=>{
    const target=e.target.closest('[data-favorite-pick],.fp-item');if(!target)return;e.preventDefault();const path=target.dataset.favoritePick||target.dataset.path;
    try{const status=await checkFolder(path);if(!dlg.isConnected)return;
      menu.innerHTML='<button class="ctx-item" role="menuitem" data-fp-act="open">'+_icon('folder')+'打开文件夹所在位置</button><button class="ctx-item ctx-danger" role="menuitem" data-fp-act="remove" '+(!favorites.has(path)&&status.exists?'disabled':'')+'>'+_icon('trash')+'删除'+(status.exists?'收藏':'失效记录')+'</button><div class="fp-context-note">只清理记录，不删除磁盘目录或模型</div>';
      menu.dataset.path=path;menu.style.display='block';const z=Number(document.documentElement.style.zoom)||1;menu.style.left=e.clientX/z+'px';menu.style.top=e.clientY/z+'px';const rect=menu.getBoundingClientRect();menu.style.left=Math.max(8,Math.min(e.clientX,innerWidth-rect.width-8))/z+'px';menu.style.top=Math.max(8,Math.min(e.clientY,innerHeight-rect.height-8))/z+'px';
    }catch(_){setStatus("目录状态读取失败，请重试");}
  };
  favoritesBar.addEventListener('contextmenu',context);list.addEventListener('contextmenu',context);
  menu.addEventListener('click',async e=>{const action=e.target.closest('[data-fp-act]');if(!action||action.disabled)return;const path=menu.dataset.path;hideMenu();if(action.dataset.fpAct==='remove')return removeRecord(path);try{const result=await api.call('open_folder_location',path);setStatus(result?.ok?'已打开目录所在位置':result?.msg||'目录打开失败');}catch(_){setStatus('目录打开失败，请重试');}});
  window.addEventListener('resize',hideMenu);window.addEventListener('cft:zoom',hideMenu);
  api.call('folder_picker_status',Array.from(new Set([...favorites,sel].filter(Boolean)))).then(result=>{if(Array.isArray(result)){result.forEach(r=>statuses.set(key(r.path),r));if(dlg.isConnected)render();}}).catch(()=>{});
  list.addEventListener("click", (e) => {
    const star=e.target.closest("[data-favorite]");
    if(star){
      const path=star.dataset.favorite;favorites.has(path)?favorites.delete(path):favorites.add(path);
      savePicker({folder_picker_favorites:Array.from(favorites)});
      const scroll=list.scrollTop;render();list.scrollTop=scroll;
      list.querySelector('[data-favorite="'+CSS.escape(path)+'"]')?.focus();return;
    }
    const toggle = e.target.closest("[data-fold]");
    if (toggle) {
      const path = toggle.dataset.fold;
      folded.has(path) ? folded.delete(path) : folded.add(path);
      savePicker({folder_picker_folded:Array.from(folded)});
      render();
        if (!folded.has(path)) {
          list.querySelectorAll('.fp-item').forEach((row) => {
            const p = row.dataset.path || '';
            if (p !== path && (p.startsWith(path + '/') || p.startsWith(path + '\\'))) row.classList.add('fp-row-enter');
          });
        }
        list.querySelector('[data-fold="' + CSS.escape(path) + '"]')?.focus();
      return;
    }
    const it = e.target.closest(".fp-item");
    if (!it) return;
    sel = it.dataset.path;
    mark();
  });
  $("#fpSearch", dlg).addEventListener("input", render);
  render();
  const clampRatio = (v, fallback) => Number.isFinite(Number(v)) ? Math.max(0.2, Math.min(0.96, Number(v))) : fallback;
  const savedSize = (state.cfg && state.cfg.folder_picker_size) || {};
  let preferred = { width: clampRatio(savedSize.width, 0.72), height: clampRatio(savedSize.height, 0.78) };
  const fit = () => {
    const z = Number(document.documentElement.style.zoom) || 1;
    const maxW = Math.max(1, (window.innerWidth - 24) / z);
    const maxH = Math.max(1, (window.innerHeight - 24) / z);
    dlg.style.minWidth = Math.min(420, maxW) + "px";
    dlg.style.minHeight = Math.min(300, maxH) + "px";
    dlg.style.maxWidth = maxW + "px";
    dlg.style.maxHeight = maxH + "px";
    dlg.style.width = Math.min(maxW, Math.max(420, window.innerWidth * preferred.width / z)) + "px";
    dlg.style.height = Math.min(maxH, Math.max(300, window.innerHeight * preferred.height / z)) + "px";
    dlg.dataset.small = maxH < 390 || maxW < 540 ? "true" : "false";
  };
  const remember = () => {
    const rect = dlg.getBoundingClientRect();
    preferred = { width: rect.width / window.innerWidth, height: rect.height / window.innerHeight };
  };
  dlg.addEventListener("pointerup", remember);
  $("#fpReset", dlg)?.addEventListener("click", () => { preferred = { width: 0.72, height: 0.78 }; fit(); });
  window.addEventListener("resize", fit);
  window.addEventListener("cft:zoom", fit);
  fit();
  $("#fpSearch", dlg).focus();
  return new Promise((resolve) => {
    let closed = false;
    const close = (value = "") => {
      if (closed) return;
      closed = true;
      remember();
      if (state.cfg) state.cfg.folder_picker_size = preferred;
      // 只保存尺寸字段，不顺带提交设置页尚未保存的改动。
      api.call("save_config", { folder_picker_size: preferred }).catch(() => {});
      window.removeEventListener("resize", fit);
      window.removeEventListener("cft:zoom", fit);
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("pointerdown",outsideMenu);window.removeEventListener("resize",hideMenu);window.removeEventListener("cft:zoom",hideMenu);menu.remove();
      pickerTerrain?.destroy();CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      resolve(value);
    };
    const keydown = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if(menu.style.display!=="none")hideMenu();else close(); }
      else if (e.key === "Tab") {
        const buttons = [...dlg.querySelectorAll("button:not(:disabled), input, [tabindex='0']"),...menu.querySelectorAll("button:not(:disabled)")].filter(el=>el.getClientRects().length);
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && document.activeElement === list && visible.length) {
        e.preventDefault();
        const i = visible.findIndex((r) => r.path === sel);
        sel = visible[Math.max(0, Math.min(visible.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))].path;
        mark();
        const selected = list.querySelector(".selected");
        if (selected) selected.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && document.activeElement === list && sel) { e.preventDefault(); finishSelection(); }
    };
    document.addEventListener("keydown", keydown, true);
    mask.addEventListener("click", () => close());
    $("#fpCancel", dlg).addEventListener("click", () => close());
    let confirming=false;
    const finishSelection=async()=>{if(!sel||confirming)return;confirming=true;$('#fpOk',dlg).disabled=true;try{const status=await checkFolder(sel);if(closed)return;if(!status.exists||(!options.anyFolder&&!status.valid)){setStatus('目标目录已失效，请重新选择；收藏仍可中键取消或右键删除');await refreshRows();return;}close(sel);}catch(_){setStatus('目录状态读取失败，请重试');}finally{confirming=false;if(!closed)mark();}};
    $("#fpOk", dlg).addEventListener("click",finishSelection);
    $('#fpBrowse',dlg)?.addEventListener('click',async()=>{const path=await api.call('pick_dir');if(path){sel=path;mark();}});
  });
}

async function applyDownloadTarget(p) {
  const r = JSON.parse((await api.call("set_download_target", p)) || "{}");
  if (r.ok) {
    state.cfg.download_target_dir = p || "";
    setStatus(r.msg || (p ? "下载将直接保存到：" + p : "已恢复为默认下载目录"));
    await refreshDlTarget();
  } else {
    setStatus(r.msg || "设置失败");
  }
  return r.ok;
}

if ($("#btnDlTarget")) $("#btnDlTarget").addEventListener("click", async () => {
  const p = await pickFolderModal();
  if (p) await applyDownloadTarget(p);
});
if ($("#btnDlTargetReset")) $("#btnDlTargetReset").addEventListener("click", () => applyDownloadTarget(""));

// ================= SHA256 查重 =================
function fmtBytes(n) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  n = Number(n) || 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n + " B" : n.toFixed(1) + " " + u[i]);
}

let mmDedupeSnapshot = null;
async function mmDedupeFlow() {
  if (document.querySelector('.dedup-dialog')) return;
  const paths = (state.display || []).filter(row => state.mmChecked.has(row.path)).map(row => row.path);
  try { const saved = await api.call('get_dedupe_result'); if(saved?.completed_at) mmDedupeSnapshot=saved; } catch (_) {}
  const saved=mmDedupeSnapshot;
  showDedupeDialog(saved?.groups || [],saved?.model_groups || [],{paths,completedAt:saved?.completed_at});
}

function fmtDate(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

async function showDedupeDialog(groups, modelGroups, options={}) {
  groups = groups || [];
  modelGroups = modelGroups || [];
  const totalDups = groups.reduce((s, g) => s + g.dups.length, 0);
  const sizeA = groups.reduce((s, g) => s + g.dups.reduce((x, d) => x + (d.size || 0), 0), 0);
  const totalOlds = modelGroups.reduce((s, g) => s + (g.olds || []).length, 0);
  const sizeB = modelGroups.reduce((s, g) => s + (g.olds || []).reduce((x, o) => x + (o.size || 0), 0), 0);
  const thumb = (p) => '<img class="dd-thumb" data-path="' + esc(p) + '" alt=""/>';

  const secA = groups.length ? (
    '<div class="dedup-sec">完全相同（同哈希 · ' + groups.length + " 组 · " + totalDups + " 个副本）</div>" +
    '<div class="dd-hint">同名同内容只留一份：默认勾选的是「多余的副本」，会移入回收站（可还原）。</div>' +
    groups.map((g, gi) =>
      '<div class="dedup-group">' +
      '<div class="dedup-keep">' + thumb(g.keep) + '<div class="dd-text">保留 <b>' + esc(g.keep_name) + "</b>" +
      '<div class="dedup-dir">' + esc(g.keep_dir) + "</div></div></div>" +
      g.dups.map((d, di) =>
        '<label class="dedup-dup">' + thumb(d.path) +
        '<input type="checkbox" data-g="' + gi + '" data-d="' + di + '" checked/> ' +
        '<div class="dd-text"><span>' + esc(d.name) + "</span>" +
        '<div class="dedup-dir">' + esc(d.dir) + " · " + fmtBytes(d.size) + "</div></div></label>").join("") +
      "</div>").join("")) : "";

  const secB = modelGroups.length ? (
    '<div class="dedup-sec">同模型多版本（' + modelGroups.length + " 组 · 旧版 " + totalOlds + " 个 · 约 " + fmtBytes(sizeB) + "）</div>" +
    '<div class="dd-hint">同一个模型存了多个版本：<b>默认已帮你勾上「旧版」</b>（点下面「旧版共存」就能全部不删）；' +
    "每条都能看缩略图 + 点 去 C 站核对到底是哪一版。</div>" +
    modelGroups.map((g, gi) =>
      '<div class="dedup-group">' +
      '<div class="dedup-keep">' + thumb(g.keep.path) + '<div class="dd-text"><b>' + esc(g.model_name || g.model_id) + "</b> " +
      '<a href="#" class="dd-link" data-url="' + esc(g.url) + '">模型 C 站页面</a>' +
      (g.count > 2 ? '<span style="color:var(--text-dim)"> · 共 ' + g.count + " 个版本</span>" : "") +
      '<div class="dedup-dir">保留（最新） ' + esc(g.keep.ver || g.keep.name) + " · " + esc(g.keep.base || "-") +
      " · " + fmtBytes(g.keep.size) + (g.keep.mtime ? " · " + fmtDate(g.keep.mtime) : "") +
      ' <a href="#" class="dd-link" data-url="' + esc(g.keep.url) + '">这一版</a></div></div></div>' +
      g.olds.map((o, oi) =>
        '<label class="dedup-dup">' + thumb(o.path) +
        '<input type="checkbox" data-mg="' + gi + '" data-o="' + oi + '" checked/> ' +
        '<div class="dd-text"><span>旧版 ' + esc(o.ver || o.name) + "</span>" +
        '<div class="dedup-dir">' + esc(o.base || "-") + " · " + fmtBytes(o.size) + (o.mtime ? " · " + fmtDate(o.mtime) : "") +
        (o.copies > 1 ? " · 另有同名副本 " + o.copies + " 份（在上一节里）" : "") + "</div>" +
        '<div class="dedup-dir">' + esc(o.dir) + ' · <a href="#" class="dd-link" data-url="' + esc(o.url) + '">这一版</a></div></div></label>').join("") +
      "</div>").join("")) : "";

  let dlg=document.querySelector('.dedup-dialog'),mask=document.querySelector('.dedup-mask');
  const fresh=!dlg;
  if(fresh){mask=document.createElement('div');mask.className='rd-mask dedup-mask';dlg=document.createElement('section');dlg.className='rename-dialog dedup-dialog';}
  dlg.setAttribute('role','dialog');dlg.setAttribute('aria-modal','true');dlg.setAttribute('aria-labelledby','ddTitle');
  dlg._events?.abort();dlg._events=new AbortController();
  const signal=dlg._events.signal;
  const alive=()=>dlg.isConnected&&!dlg.inert&&!signal.aborted;
  const paths=options.paths || (state.display || []).filter(row=>state.mmChecked.has(row.path)).map(row=>row.path);
  const text=key=>esc(CFTI18n.t('models.dedupe.'+key));

  dlg.innerHTML =
    '<div class="dedup-contours" aria-hidden="true"></div><header class="dedup-header"><div><small>COLLECTION / DUPLICATE REVIEW</small><h2 id="ddTitle">'+text('title')+'</h2></div><button type="button" class="dedup-close" id="ddExit" aria-label="'+esc(CFTI18n.t('models.close'))+'">'+_icon('x')+'</button></header>'+
    '<div class="dedup-run"><div><strong>'+text('scope')+' '+paths.length+'</strong><p>'+text('selectionOnly')+'</p></div><button class="btn btn-primary" id="ddStart" data-action-icon="scan">'+text('start')+'</button></div>'+
    '<p id="ddProgress" role="status">'+(options.completedAt ? text('previous')+' · '+esc(new Date(options.completedAt*1000).toLocaleString()) : text('empty'))+'</p>'+
    '<div class="dedup-results"><div class="rd-title">查重结果：' + groups.length + " 组完全相同 + " + modelGroups.length + " 组同模型多版本（可清理约 " + fmtBytes(sizeA + sizeB) + "）</div>" +
    '<div class="dd-hint" style="border:1px solid var(--border);border-radius:8px;padding:6px 8px;margin-bottom:8px">' +
    "<b>勾选 = 移入回收站</b>（可在回收站还原，不会真删）。「<b>删旧留新</b>」= 把所有旧版都勾上；「<b>旧版共存</b>」= 全部取消勾选、什么都不删。</div>" +
    '<div class="dedup-result-list">' + (secA + secB || '<p class="dedup-empty">'+text(options.completedAt?'noDuplicates':'empty')+'</p>') + "</div></div>" +
    '<div class="rd-actions dedup-actions"><div class="dedup-selection" role="group" aria-label="选择待清理文件">' +
    [['ddSelAll','models.dedupe.all','check'],['ddSelNone','models.dedupe.clear','x'],['ddOldsAll','models.dedupe.latest','refresh'],['ddCoexist','models.dedupe.keep','folder']].map(([id,key,icon])=>'<button type="button" class="btn dedup-selection-action" id="'+id+'" data-action-icon="'+icon+'" data-i18n="'+key+'">'+esc(CFTI18n.t(key))+'</button>').join('') +
    '</div><div class="dedup-confirm"><button class="btn" id="ddClose">关闭</button>' +
    '<button class="btn btn-danger" id="ddDel">移入回收站</button></div></div>';
  if(fresh){document.body.appendChild(mask);document.body.appendChild(dlg);}
  const close = () => { dlg._events?.abort();clearInterval(dlg._poll);CFTModalMotion.remove(mask);CFTModalMotion.remove(dlg); };
  if(fresh)mask.addEventListener('click',close);
  $('#ddClose',dlg).addEventListener('click',close);$('#ddExit',dlg).addEventListener('click',close);
  $('#ddStart',dlg).disabled=!paths.length;
  if(!paths.length)$('#ddProgress',dlg).textContent+=' · '+CFTI18n.t('models.dedupe.selectFirst');
  let polling=false;
  const poll=async()=>{
    if(!alive()||polling)return;
    polling=true;
    try{
      const progress=await api.call('get_mm_progress');if(!alive()||!progress||progress.operation!=='dedupe')return;
      $('#ddProgress',dlg).textContent=(progress.msg||'')+' '+(progress.done||0)+' / '+(progress.total||0);
      if(progress.running)return;
      clearInterval(dlg._poll);dlg._poll=null;
      const saved=await api.call('get_dedupe_result');if(!alive())return;
      mmDedupeSnapshot=!progress.cache_warning&&saved?.completed_at?saved:{groups:progress.result||[],model_groups:progress.model_groups||[],completed_at:Date.now()/1000};
      showDedupeDialog(mmDedupeSnapshot.groups,mmDedupeSnapshot.model_groups,{paths,completedAt:mmDedupeSnapshot.completed_at});
    }finally{polling=false;}
  };
  const observe=()=>{clearInterval(dlg._poll);dlg._poll=setInterval(()=>poll().catch(()=>{if(alive())$('#ddProgress',dlg).textContent=CFTI18n.t('models.dedupe.failed');}),800);};
  $('#ddStart',dlg).addEventListener('click',async()=>{
    const start=$('#ddStart',dlg);start.disabled=true;
    try{
      const result=await api.call('mm_dedupe',paths);if(!alive())return;
      if(!result?.started){$('#ddProgress',dlg).textContent=result?.msg||CFTI18n.t('models.dedupe.failed');start.disabled=!paths.length;return;}
      dlg.setAttribute('aria-busy','true');$('#ddDel',dlg).disabled=true;$('#ddProgress',dlg).textContent=CFTI18n.t('models.dedupe.running');observe();
    }catch(_){if(alive()){$('#ddProgress',dlg).textContent=CFTI18n.t('models.dedupe.failed');start.disabled=!paths.length;}}
  });
  dlg.removeAttribute('aria-busy');
  if(fresh)api.call('get_mm_progress').then(progress=>{if(!alive()||progress?.operation!=='dedupe'||!progress.running)return;$('#ddStart',dlg).disabled=true;$('#ddDel',dlg).disabled=true;dlg.setAttribute('aria-busy','true');observe();}).catch(()=>{});
  dlg.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();close();}if(event.key==='Tab'){const items=[...dlg.querySelectorAll('button,input,a[href]')].filter(el=>!el.disabled&&el.getClientRects().length);const first=items[0],last=items.at(-1);if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}},{signal:dlg._events.signal});
  if(fresh)$('#ddExit',dlg).focus({preventScroll:true});
  dlg.querySelectorAll(".dd-link").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    api.call("open_url", a.dataset.url);
  }));
  function updCount() {
    let n = 0;
    dlg.querySelectorAll("input[type=checkbox]:checked").forEach((c) => {
      if (c.dataset.mg !== undefined || c.dataset.g !== undefined) n++;
    });
    $("#ddDel", dlg).textContent = n ? "移入回收站（" + n + " 个）" : "移入回收站";
    $('#ddDel',dlg).disabled=!n || dlg.getAttribute('aria-busy')==='true';
  }
  dlg.addEventListener("change", updCount,{signal:dlg._events.signal});
  $("#ddSelAll", dlg).addEventListener("click", () => { dlg.querySelectorAll("input[type=checkbox]").forEach((c) => (c.checked = true)); updCount(); });
  $("#ddSelNone", dlg).addEventListener("click", () => { dlg.querySelectorAll("input[type=checkbox]").forEach((c) => (c.checked = false)); updCount(); });
  $("#ddOldsAll", dlg).addEventListener("click", () => { dlg.querySelectorAll("input[data-mg]").forEach((c) => (c.checked = true)); updCount(); setStatus("已勾选全部旧版：确认后只保留每个模型的最新版"); });
  $("#ddCoexist", dlg).addEventListener("click", () => { dlg.querySelectorAll("input[data-mg]").forEach((c) => (c.checked = false)); updCount(); setStatus("已取消全部旧版勾选：新旧版本都保留"); });
  updCount();
  // 缩略图（有封面的才显示，失败不影响）
  const allPaths = [];
  groups.forEach((g) => { allPaths.push(g.keep); (g.dups || []).forEach((d) => allPaths.push(d.path)); });
  modelGroups.forEach((g) => { allPaths.push(g.keep.path); (g.olds || []).forEach((o) => allPaths.push(o.path)); });
  loadDdThumbs(dlg, allPaths);

  $("#ddDel", dlg).addEventListener("click", async () => {
    const picked = [];
    dlg.querySelectorAll("input[type=checkbox]:checked").forEach((c) => {
      if (c.dataset.mg !== undefined && c.dataset.mg !== "") {
        const g = modelGroups[Number(c.dataset.mg)];
        const o = g && g.olds[Number(c.dataset.o)];
        if (o) picked.push({ path: o.path, name: o.name, dir: o.dir, ver: o.ver, size: o.size });
      } else if (c.dataset.g !== undefined && c.dataset.g !== "") {
        const g = groups[Number(c.dataset.g)];
        const d = g && g.dups[Number(c.dataset.d)];
        if (d) picked.push({ path: d.path, name: d.name, dir: d.dir, size: d.size });
      }
    });
    if (!picked.length) { setStatus("没有勾选任何要清理的文件"); return; }
    // 带缩略图 + 排版的确认框（confirmBox 会转义 HTML，所以这里用不转义的版本）
    const totalSize = picked.reduce((s, d) => s + (d.size || 0), 0);
    const rows = picked.map((d) =>
      '<div class="cf-row">' + thumb(d.path) + '<div class="dd-text">' +
      "<b>" + esc(d.name) + "</b>" + (d.ver ? ' <span style="color:var(--warn,#d29922)">旧版 ' + esc(d.ver) + "</span>" : " <span style='color:var(--text-dim)'>重复副本</span>") +
      '<div class="dedup-dir">' + esc(d.dir) + (d.size ? " · " + fmtBytes(d.size) : "") + "</div></div></div>").join("");
    const ok = await confirmBoxRaw(
      '<div style="font-size:calc(12px * var(--type-scale, 1));color:var(--text-dim);margin-bottom:6px">以下 <b>' + picked.length +
      "</b> 个文件将移入回收站（可还原，不会真正删除）：</div>" +
      '<div style="max-height:300px;overflow:auto">' + rows + "</div>",
      "清理重复 / 旧版模型（" + picked.length + " 个" + (totalSize ? " · 约 " + fmtBytes(totalSize) : "") + "）");
    if (!ok) return;
    if (ok.root) loadDdThumbs(ok.root, picked.map((d) => d.path));
    if (ok.root) ok.root.remove();          // 关掉确认框（否则清理完它还挂在屏幕上）
    await close();
    const r0 = await api.call("mm_dedupe_delete", picked.map((d) => d.path));
    if (!r0 || !r0.ok) { setStatus((r0 && r0.msg) || "清理失败"); return; }
    setStatus(r0.msg || "开始清理…");
    const timer = setInterval(async () => {
      const p = await api.call("get_mm_progress");
      if (!p) return;
      if (p.running) { setStatus(p.msg || "正在清理…"); return; }
      clearInterval(timer);
      setStatus(p.msg || "清理完成");
      if (Array.isArray(p.result) && p.result.length) {
        infoBox('<div style="font-size:calc(12px * var(--type-scale, 1));line-height:1.8">' +
          p.result.map((f) => "· <b>" + esc(f.file) + "</b>：" + esc(f.msg)).join("<br/>") +
          "</div>", "这些没能清理（可在资源管理器里手动删除）");
      }
      await api.call("scan_models");
      pollMmScan();
    }, 700);
  });
}

if ($("#mmDedupe")) $("#mmDedupe").addEventListener("click", mmDedupeFlow);

// ================= 下载管理 =================
// Keep row identity stable while polling: progress updates must not restart light/exit
// animations, lose keyboard focus or rebuild every capsule and cover on each tick.
function syncDownloadRows(tbody,markup){
  const buffer=document.createElement('tbody');buffer.innerHTML=markup;
  const existing=new Map([...tbody.querySelectorAll(':scope>tr[data-task-id]')].map(row=>[row.dataset.taskId,row]));
  const wanted=[];
  for(const fresh of [...buffer.children]){
    const id=fresh.dataset.taskId,old=existing.get(id);let row=fresh;
    if(old){
      row=old;row.dataset.efProgress=fresh.dataset.efProgress;row.dataset.efComplete=fresh.dataset.efComplete;row.dataset.efStatus=fresh.dataset.efStatus;row.dataset.fn=fresh.dataset.fn;row.style.setProperty('--ef-progress',fresh.style.getPropertyValue('--ef-progress'));row.classList.toggle('sel-row',fresh.classList.contains('sel-row'));
      [...fresh.children].forEach((cell,i)=>{const current=row.children[i],source=cell.outerHTML;if(i===0&&current){const input=current.querySelector('input'),newInput=cell.querySelector('input');if(input&&newInput)input.setAttribute('aria-label',newInput.getAttribute('aria-label'));current._downloadSource=source;return;}if(!current||current._downloadSource!==source){cell._downloadSource=source;if(current)current.replaceWith(cell);else row.append(cell);}});
    }else for(const cell of fresh.children)cell._downloadSource=cell.outerHTML;
    wanted.push(row);existing.delete(id);
  }
  for(const stale of existing.values())stale.remove();
  wanted.forEach((row,i)=>{if(tbody.children[i]!==row)tbody.insertBefore(row,tbody.children[i]||null);});
}
let dlDragging=false,dlRefreshRequest=0;
async function dlRefresh() {
  if(dlDragging)return;
  try {
    const request=++dlRefreshRequest;
    const tasks = await api.call("get_tasks");
    if(request!==dlRefreshRequest||dlDragging)return;
    state.dlTasks = tasks || [];
    const transferring=state.dlTasks.some(task=>task.status==='downloading');
    window.CFTEndfield?.signal('download',transferring);
    window.CFTEndfield?.signal('dlmanager',transferring);
    const presentedTasks=window.CFTDownloadPresentation?.prepareTasks(state.dlTasks)||state.dlTasks;
    state.dlPresentedCount=presentedTasks.length;
    if(!document.querySelector('#page-dlmanager.active')||document.hidden){
      if(typeof updateDownloadQueueCount==='function')updateDownloadQueueCount();
      maybeAskRestricted(tasks||[]);maybeAskMove(tasks||[]);return;
    }
    $("#dlTable").dataset.hasErrors=state.dlTasks.some(t=>t.error)?"true":"false";
    const tbody = $("#dlTable tbody");
    const selPaths = new Set(Array.from(tbody.querySelectorAll("tr.sel-row")).map((tr) => tr.dataset.taskId));
    const rowsHtml = presentedTasks.map((t) => {
      const st = t.hash_mismatch ? (t.manual_binding ? "已关联 · 校验不一致" : "已下载 · 校验不一致") : { pending: "等待中", downloading: "下载中", retrying: "等待重试", done: "已完成", paused: "已暂停", error: "失败", canceled: "已取消" }[t.status] || t.status;
      const prog = Math.max(0,Math.min(100,t.status === "done" ? 100 : Number(t.progress)||0)).toFixed(1) + "%";
      const speed = t.speed ? (t.speed / 1048576).toFixed(1) + " MB/s" : "";
      const size = t.total ? fmtSize(t.downloaded) + " / " + fmtSize(t.total) : fmtSize(t.downloaded);
      const thumb = (state.dlThumbs[t.id] || state.dlThumbs[t.filename]) ? '<img class="thumb" src="data:image/jpeg;base64,' + (state.dlThumbs[t.id] || state.dlThumbs[t.filename]) + '" alt=""/>' : '<span class="thumb thumb-empty"></span>';
      const errCell = t.error
        ? "<td class='c-err err-copy' title='点击复制完整报错'>" + esc(t.error) + "</td>"
        : "<td class='c-err'></td>";
      // 「保存到」列：显示该任务会落在哪（未单独指定时显示全局目标）；点一下可单独换
      const destFull = t.dest_dir || "";
      const effFull = destFull || (state.cfg ? (state.cfg.download_target_dir || state.cfg.download_dir || "") : "");
      const md = (state.cfg && state.cfg.models_dir) || "";
      let destShow = effFull;
      if (md && effFull && effFull.toLowerCase().indexOf(md.toLowerCase()) === 0) {
        destShow = effFull.slice(md.length).replace(/^[\\/]+/, "");
      }
      const destTip = (destFull ? destFull : (effFull + "\n（全局目标）")) + "\n点击选择该文件的保存文件夹";
      const destLeaf = String(destShow || effFull || "未设置").replace(/[\\/]$/, "").split(/[\\/]/).pop();
      const destCell = "<td class='c-dest cell-dest' data-task='" + esc(t.id) + "' title='" + esc(destTip) + "'><button type='button' class='dest-picker' aria-label='保存到 " + esc(destLeaf) + "'>" + _icon("folder") + "<span>" + esc(destLeaf) + "</span>" + _icon("chevron-down") + "</button>" + "</td>";
      return '<tr data-ef-progress="'+Math.max(0,Math.min(100,t.status==='done'?100:Number(t.progress)||0))+'" data-ef-complete="'+String(t.status==='done'&&!t.hash_mismatch)+'" data-ef-status="'+esc(t.status)+'" style="--ef-progress:'+Math.max(0,Math.min(100,t.status==='done'?100:Number(t.progress)||0))+'%" data-task-id="'+esc(t.id)+'" tabindex="0" aria-selected="'+String(selPaths.has(t.id))+'" data-fn="' + esc(t.filename) + '" class="' + (selPaths.has(t.id) ? "sel-row" : "") + '">' +
        '<td class="dl-check-col"><span class="dl-check-controls"><button type="button" class="dl-drag-handle" draggable="true" aria-label="拖动调整下载顺序" data-tip="拖动排序：前面的等待任务优先，不中断当前下载">'+ '<svg class="ic dl-grip" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="8" cy="6" r="1.7"/><circle cx="16" cy="6" r="1.7"/><circle cx="8" cy="12" r="1.7"/><circle cx="16" cy="12" r="1.7"/><circle cx="8" cy="18" r="1.7"/><circle cx="16" cy="18" r="1.7"/></svg>' +'</button></span></td>' + "<td class='c-thumb'>" + thumb + "</td><td class='c-file'><div>" + esc(t.filename) + "</div>" +
        (effFull ? '<div class="file-subpath" title="' + esc(effFull + (/[/\\]$/.test(effFull) ? "" : (effFull.includes("\\") || /^[a-z]:/i.test(effFull) ? "\\" : "/")) + t.filename) + '">' +
          esc(effFull + (/[/\\]$/.test(effFull) ? "" : (effFull.includes("\\") || /^[a-z]:/i.test(effFull) ? "\\" : "/")) + t.filename) + "</div>" : "") +
        "</td>" + destCell + "<td class='dl-task-status' data-ef-state='" + esc(t.hash_mismatch ? "error" : t.status) + "'>" + esc(st) + (t.hash_mismatch && !t.manual_binding ? '<button type="button" class="btn btn-tiny" data-bind-download="' + esc(t.id) + '" data-tip="仅关联已保存的 C站信息，不修改文件、不代表通过校验">' + _icon('file') + '关联模型信息</button>' : '') + (["done", "error", "canceled"].includes(t.status) ? '<button class="btn btn-tiny task-archive" data-archive-task="' + esc(t.id) + '">' + _icon("clock") + '移入历史</button>' : "") + "</td><td>" + esc(prog) + "</td>" +
        "<td>" + esc(speed) + "</td><td>" + esc(size) + "</td>" + errCell + "</tr>";
    }).join("");
    syncDownloadRows(tbody,rowsHtml);
    syncDlSelection();
    loadDlThumbs(state.dlTasks || []);
    if (typeof updateDownloadQueueCount === "function") updateDownloadQueueCount();
    // 下载受限（Early Access/付费）→ 弹窗选择
    maybeAskRestricted(tasks || []);
    // 下载完成 → 询问移动分类（ask_move_after_download 开启且本次会话未询问过）
    maybeAskMove(tasks || []);
  } catch (e) { /* 未就绪 */ }
}

// 下载管理列表缩略图：按文件名缓存，已加载的不重复请求（get_covers 传模型文件路径自动找同目录封面）
const _dlThumbLoading = new Set();
async function loadDlThumbs(tasks) {
  const todo = tasks.filter(t=>!state.dlThumbs[t.id] && !_dlThumbLoading.has(t.id)).slice(0,40);
  if (!todo.length) return;
  todo.forEach(t=>_dlThumbLoading.add(t.id));
  try {
    const result=await api.call("get_task_thumbnails",todo.map(t=>t.id));
    const covers=typeof result==='string'?JSON.parse(result):result||{};
    const done=todo.filter(t=>!covers[t.id] && t.status==='done' && t.dest_dir);
    if(done.length){
      const cached=JSON.parse(await api.call('get_covers',done.map(t=>t.dest_dir+'\\'+t.filename),512)||'{}');
      done.forEach(t=>{const b=cached[t.dest_dir+'\\'+t.filename];if(b)covers[t.id]=b;});
    }
    for(const task of todo)if(covers[task.id]){
      state.dlThumbs[task.id]=covers[task.id];
      const row=$('#dlTable tbody tr[data-task-id="'+CSS.escape(task.id)+'"]');
      if(row){const img=document.createElement('img');img.className='thumb';img.alt='';img.src='data:image/jpeg;base64,'+covers[task.id];row.querySelector('.c-thumb').replaceChildren(img);}
    }
  }catch(_){}finally{todo.forEach(t=>_dlThumbLoading.delete(t.id));}
}

// 下载受限（C 站限制）弹窗选择：花费积分重试 / 加入待办并移除 / 浏览器打开
const _restrictAsked = new Set();
function maybeAskRestricted(tasks) {
  if (_restrictAsking) return;
  const t = (tasks || []).find((x) =>
    x.status === "error" && (x.error || "").includes("暂不可下载") && !_restrictAsked.has(x.id));
  if (!t) return;
  _restrictAsked.add(t.id);
  _restrictAsking = true;
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog";
  dlg.style.width = "480px";
  dlg.innerHTML =
    '<div class="rd-title">模型下载受限（Early Access / 付费）</div>' +
    '<div style="font-size:calc(12px * var(--type-scale, 1));color:var(--text-dim);word-break:break-all">' + esc(t.filename || "") + "</div>" +
    '<div style="font-size:calc(12px * var(--type-scale, 1));color:var(--text-dim);margin:4px 0 10px">该模型在 C 站暂不可直接下载。若有积分可先在浏览器购买解锁，或等待模型公开后再重试。</div>' +
    '<div class="rd-actions">' +
    '<button class="btn btn-primary" id="rkRetry">花费积分/重试下载</button>' +
    '<button class="btn" id="rkSite">浏览器打开</button></div>';
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  const close = () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); _restrictAsking = false; };
  mask.addEventListener("click", close);
  $("#rkRetry").addEventListener("click", async () => {
    close();
    await api.call("dl_action", "retry", [t.filename]);
    dlRefresh();
  });
  $("#rkSite").addEventListener("click", () => {
    const url = t.url || ("https://" + (state.cfg.site_domain || "civitai.red") + "/models/" + (t.filename || ""));
    api.call("open_url", url);
  });

}
let _restrictAsking = false;

// 下载完成移动询问（每个任务仅询问一次）
const _moveAsked = new Set();
let _moveAsking = false;
function maybeAskMove(tasks) {
  if (_moveAsking || !(state.cfg && state.cfg.ask_move_after_download)) return;
  // 已在下载页/设置里选了「下载目标文件夹」→ 下载完成会自动归位，不再弹窗询问
  if (state.cfg && (state.cfg.download_target_dir || "").trim()) return;
  const done = tasks.find((t) => t.status === "done" && t.dest_dir && !_moveAsked.has(t.id));
  if (!done) return;
  _moveAsked.add(done.id);
  _moveAsking = true;
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog";
  dlg.innerHTML =
    '<div class="rd-title">下载完成：' + esc(done.filename) + "</div>" +
    '<div style="display:flex;gap:14px;align-items:flex-start">' +
    '<div id="mvThumb" style="width:112px;height:112px;border-radius:12px;background:var(--surface2);display:flex;align-items:center;justify-content:center;overflow:hidden;flex-shrink:0;border:1px solid var(--border)"><span style="font-size:calc(30px * var(--type-scale, 1))"></span></div>' +
    '<div style="flex:1;min-width:0">' +
    '<div style="font-size:calc(13px * var(--type-scale, 1));color:var(--text-dim);line-height:1.8">是否移动到分类文件夹？（主文件与 json/封面等附属一起移动）</div>' +
    '<div class="rd-actions" style="margin-top:10px">' +
    '<button class="btn" id="mvNo">不移动</button>' +
    '<button class="btn btn-primary" id="mvYes">选择文件夹</button></div>' +
    "</div></div>";
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  const close = () => { clearTimeout(mvTimer); CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); _moveAsking = false; };
  // 左侧显示模型缩略图（同目录 preview.png 封面；封面下载是后台任务，可能稍后才落盘，最多重试 4 次）
  let mvTries = 0;
  let mvTimer = null;
  (function loadMvThumb() {
    api.call("get_covers", [done.dest_dir + "\\" + done.filename], 112).then((json) => {
      try {
        const covers = JSON.parse(json || "{}");
        const b64 = Object.values(covers)[0];
        if (b64) {
          $("#mvThumb", dlg).innerHTML = '<img src="data:image/jpeg;base64,' + b64 + '" style="width:100%;height:100%;object-fit:cover"/>';
          return;
        }
      } catch (e) { /* 忽略 */ }
      // 封面还没落盘：等 2.5s 后重试（最多 4 次，约 10s 内追上封面下载；弹窗关闭则停止）
      if (mvTries < 4 && document.body.contains(dlg)) {
        mvTries++;
        mvTimer = setTimeout(loadMvThumb, 2500);
      }
    }).catch(() => { /* 无封面保持占位 */ });
  })();
  $("#mvNo", dlg).addEventListener("click", close);
  mask.addEventListener("click", close);
  $("#mvYes", dlg).addEventListener("click", async () => {
    const dir = await pickFolderModal();   // 应用内文件夹树（与模型管理同源），不用系统弹窗
    close();
    if (!dir) return;
    const res = await api.call("move_file_to", done.dest_dir + "\\" + done.filename, dir);
    setStatus(res && res.msg ? res.msg : "移动完成");
    dlRefresh();
  });
}

async function bindDownloadInfo(taskId) {
  setStatus('正在读取本地文件并核对哈希…');
  const report = await api.call('inspect_download_binding',taskId);
  if(!report?.ok){setStatus(report?.msg||'无法关联该文件');return;}
  const html = '<p>将本地文件关联到 <b>'+esc(report.model_name)+'</b> · '+esc(report.version_name)+'</p>' +
    '<p class="binding-warning">文件未通过官方 SHA256 校验。此操作仅保存名称、版本和封面等来源信息，不能保证它与官方模型一致，也不改变文件。</p>' +
    '<dl class="binding-hashes"><dt>官方 SHA256</dt><dd>'+esc(report.expected_sha256)+'</dd><dt>本地实际 SHA256</dt><dd>'+esc(report.actual_sha256)+'</dd></dl>';
  document.querySelectorAll('.tip-float').forEach(tip=>{tip.style.display='none';});
  const accepted = await confirmBoxRaw(html,'仅关联信息（校验仍未通过）');
  if(!accepted)return;
  accepted.root.remove();
  const result = await api.call('bind_download_metadata',taskId,report.actual_sha256,true);
  setStatus(result?.msg||'关联失败');
  await dlRefresh();await refreshDownloadHistory();
  if(result?.ok)mmScan();
}

$("#dlTable tbody").addEventListener("click", async (e) => {
  const binding = e.target.closest("[data-bind-download]");
  if(binding){e.stopPropagation();try{await bindDownloadInfo(binding.dataset.bindDownload);}catch(_){setStatus('关联失败，请重新打开窗口检查；未更改校验结果');}return;}
  const archive = e.target.closest("[data-archive-task]");
  if (archive) {
    e.stopPropagation();
    const result = await api.call("archive_download_task", archive.dataset.archiveTask);
    setStatus(result?.msg || "已移入历史");
    await dlRefresh(); await refreshDownloadHistory(); return;
  }
  // 「保存到」列：给这一个任务单独选文件夹（应用内文件夹树，不用系统弹窗）
  const destCell = e.target.closest(".cell-dest");
  if (destCell) {
    const tid = destCell.dataset.task,task=(state.dlTasks||[]).find(t=>t.id===tid);
    const p = await pickFolderModal({target:task?.dest_dir,model:task,cover:state.dlThumbs[tid],loadCover:async()=>{const result=await api.call('get_task_thumbnails',[tid]);const covers=typeof result==='string'?JSON.parse(result):result;return covers?.[tid];}});
    if (!p) return;
    const r = await api.call("set_task_target", tid, p);
    setStatus((r && r.msg) || "已更新保存位置");
    dlRefresh();
    return;
  }
  const tr = e.target.closest("tr");
  if (!tr) return;
  if(e.target.closest('button,.dl-drag-handle,.err-copy'))return;
  tr.classList.toggle("sel-row");
  syncDlSelection();
});

function dlSel() {
  return Array.from($$("#dlTable tbody tr.sel-row")).map((r) => r.dataset.fn);
}

function dlSelectedIds(){return Array.from(document.querySelectorAll('#dlTable tbody tr.sel-row')).map(r=>r.dataset.taskId);}
function syncDlSelection(){const rows=[...document.querySelectorAll('#dlTable tbody tr[data-task-id]')],count=rows.filter(r=>r.classList.contains('sel-row')).length;rows.forEach(r=>r.setAttribute('aria-selected',String(r.classList.contains('sel-row'))));for(const id of ['dlStartSel','dlPauseSel','dlRetrySel','dlRemoveSel']){const b=document.getElementById(id);if(b)b.disabled=!count;}const hint=document.querySelector('.ef-transfer-selection-hint');if(hint)hint.textContent=count?'已选 '+count+' / '+rows.length+' 项':'点击任务选择，可多选 · 右键快捷操作';}
$('#dlTable tbody').addEventListener('keydown',e=>{const row=e.target.closest('tr[data-task-id]');if(!row||e.target!==row||![' ','Enter'].includes(e.key))return;e.preventDefault();row.classList.toggle('sel-row');syncDlSelection();});
async function dlAct(action) {
  if (["start","pause","retry","remove"].includes(action) && !dlSelectedIds().length) {setStatus("请先点击选择下载任务");return;}
  if(action==="remove" && !(await confirmBox("移除选中任务并清理未完成的 .part？已完成模型和历史保留。")))return;
  const result = await api.call("dl_action", action, null, ["start_all","pause_all","remove_all","clear_done","remove_completed","save"].includes(action) ? null : dlSelectedIds());
  if (action === "save") setStatus(result ? "任务及历史已保存" : "记录保存失败，请检查目录写入权限");
  dlRefresh();
}
$("#dlStartSel").addEventListener("click", () => dlAct("start"));
$("#dlPauseSel").addEventListener("click", () => dlAct("pause"));
$("#dlRetrySel").addEventListener("click", () => dlAct("retry"));
$("#dlRemoveSel").addEventListener("click", () => dlAct("remove"));
// Download context actions target the right-clicked task ID, never the previous selection.
let dlContextTaskId = null;
$("#dlTable tbody").addEventListener("contextmenu", (e) => {
  const tr = e.target.closest("tr");
  if (!tr) return;
  const t = (state.dlTasks || []).find((x) => x.id === tr.dataset.taskId);
  if (!t) return;
  e.preventDefault();
  dlContextTaskId = t.id;
  const menu = $("#ctxMenu");
  menu.classList.add("ef-download-context");
  menu.innerHTML =
    '<button class="ctx-item" data-act="dl_start">'+_icon('play')+'开始 / 继续</button>'+
    '<button class="ctx-item" data-act="dl_pause">'+_icon('pause')+'暂停此任务</button>'+
    '<button class="ctx-item" data-act="dl_retry">'+_icon('refresh')+'重试此任务</button><hr class="ctx-sep"/>'+
    '<button class="ctx-item" data-act="dl_folder" data-tip="打开资源管理器并选中该文件">打开所在文件夹</button>' +
    '<button class="ctx-item" data-act="dl_copy" data-tip="复制当前文件名">复制文件名</button>' +
    '<button class="ctx-item" data-act="dl_site" data-tip="在浏览器打开该模型在 C 站的主页">打开C站</button>' +
    '<hr class="ctx-sep"/><button class="ctx-item danger" data-act="dl_remove" data-tip="取消此任务，停止写入后清理未完成 .part；已完成模型与历史保留">' + _icon("trash") + '移除此任务</button>';
  menu.style.display = "block";
  const zf = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  menu.style.left = (e.clientX / zf) + "px";
  menu.style.top = (e.clientY / zf) + "px";
  const mr = menu.getBoundingClientRect();
  if (mr.right > window.innerWidth) menu.style.left = Math.max(0, (window.innerWidth - mr.width) / zf) + "px";
  if (mr.bottom > window.innerHeight) menu.style.top = Math.max(0, (window.innerHeight - mr.height) / zf) + "px";
});
$("#ctxMenu").addEventListener("click", async (e) => {
  const item = e.target.closest("[data-act^=dl_]");
  if (!item) return;
  const t = (state.dlTasks || []).find((x) => x.id === dlContextTaskId);
  $("#ctxMenu").style.display = "none";
  const act = item.dataset.act;
  if (!t) return;
  if(['dl_start','dl_pause','dl_retry'].includes(act)){await api.call('dl_action',act.slice(3),null,[t.id]);await dlRefresh();
  } else if (act === "dl_remove") {
    if(!(await confirmBox("移除此任务："+t.filename+"？未完成的 .part 会在写入停止后清理；已完成模型与历史保留。")))return;
    const result=await api.call("remove_download_task",t.id);
    setStatus(result?.msg||"任务已移除");await dlRefresh();await refreshDownloadHistory();
  } else if (act === "dl_copy") {
    await window.__copyText(t.filename);
    setStatus("文件名已复制: " + t.filename);
  } else if (act === "dl_folder") {
    const full = (t.dest_dir ? t.dest_dir + "\\" : "") + t.filename;
    const r = JSON.parse(await api.call("open_in_folder", full) || "{}");
    setStatus((r && r.ok) ? "已打开所在文件夹" : ((r && r.msg) || "文件不存在或已被移动"));
  } else if (act === "dl_site") {
    const url = t.url || ("https://" + (state.cfg.site_domain || "civitai.red") + "/models/" + t.filename);
    api.call("open_url", url);
  }
});

// ================= 模型管理 =================
function mmScanIfNeeded() {
  if(!state.models.length && !$("#mmScan").disabled)mmScan({initial:true});
  else mmResumeCovers();
}

function mmResumeCovers(){
  if(document.hidden||!$('#page-models.active'))return;
  if(mmThumbQueue.size)mmPumpThumbs();
  if(mmDetailObserver)mmScheduleDetail();
  if(mmPrefetchPaused&&!mmScanPolling)mmPrefetchAllCovers();
}
document.addEventListener('visibilitychange',mmResumeCovers);

let mmScanRequest = false, mmScanPolling = false;
async function mmScan(options) {
  if (mmScanRequest || mmScanPolling) return;
  if (!window.__ready) { setStatus('初始化中，请稍候 ...'); return; }
  mmScanRequest = true; mmResetCoverRequests(); setStatus('正在扫描 ...');
  try { await api.call('scan_models',options?.initial===true); pollMmScan(); }
  catch (e) { setStatus('扫描未开始，请重试'); }
  finally { mmScanRequest = false; }
}
function pollMmScan() {
  if (mmScanPolling) return;
  mmScanPolling = true;
  window.CFTEndfield?.signal('models',true);
  (async()=>{try{
    for (;;) {
      // Wake immediately on completion. Older bridges may ignore the wait.
      const pollStart=performance.now();
      const status = await api.call('get_scan_state',350);
      if (!status) throw Error('scan state');
      if (status.running) {
        if(status.msg)setStatus(status.msg);
        const remaining=350-(performance.now()-pollStart);
        if(remaining>0)await new Promise(resolve=>setTimeout(resolve,remaining));
        continue;
      }
      const rows = JSON.parse((await api.call('get_scan_rows')) || '[]');
      if (!Array.isArray(rows)) throw Error('scan rows');
      state.models = rows;
      updateHistoryRequest=null;
      const favorites=status.model_favorites??(await api.call('get_config'))?.model_favorites;
      if(favorites)state.cfg.model_favorites=favorites;
      const alive=new Set(rows.map(r=>r.path));for(const set of [state.mmChecked,state.mmSel])for(const p of set)if(!alive.has(p))set.delete(p);
      // Scan rows carry just the badge. Fetch version histories only where used.
      if(rows.length && !Object.hasOwn(rows[0],'upd')){
        await ensureUpdateHistory(true); // older browser bridge
      }else{
        state.mmUpdItems=null;
        if($('#page-updates.active'))renderUpdatesPage();
      }
      applyMmFilter(); setStatus(status.msg || '扫描完成：'+rows.length+' 个模型'); $('#mmCount').textContent=rows.length+' 个'; try{mmPrefetchAllCovers();}catch(_){}
      break;
    }
  }catch(e){setStatus('读取扫描结果失败，请重试');}finally{mmScanPolling=false;window.CFTEndfield?.signal('models',false);}})();
}

function renderMm() {
  setMasonrySize((state.cfg || {}).masonry_card_width, false);
  setModelListSize((state.cfg || {}).model_list_size, false);
  let rows = state.display.slice();
  if (state.mmSort.col) {
    const c = state.mmSort.col;
    rows.sort((a, b) => {
      let x, y;
      if (c === "size") { x = a.size || 0; y = b.size || 0; }
      else if (c === "mtime") { x = a.mtime || 0; y = b.mtime || 0; }
      else if (c === "name") { x = a.name.toLowerCase(); y = b.name.toLowerCase(); }
      else { x = String(a[c] || "").toLowerCase(); y = String(b[c] || "").toLowerCase(); }
      return x < y ? -1 : x > y ? 1 : 0;
    });
    if (state.mmSort.rev) rows.reverse();
  }
  rows.sort((a,b)=>Number(mmFavoriteForOrder(b.path))-Number(mmFavoriteForOrder(a.path)));
  applyModelToolbarLock();
  state.display = rows.slice();  // 同步排序后的显示顺序（shift 区间 / data-idx 依赖）
  rows = window.CFTModelManagement?.pageRows(rows) || rows;
  window.CFTModelCards?.configureView(state.mmView);
  if (state.mmView === "masonry" || state.mmView === "grid") {
    renderMasonry(rows);
    return;
  }
  ++mmMasonryRenderVersion;
  if($('#mmMasonry').dataset.rendering==='true')mmViewKeys.delete($('#mmMasonry'));
  $('#mmMasonry').dataset.rendering='false';
  // 切回列表时恢复容器显示
  $("#mmTableWrap").style.display = "block";
  $("#mmMasonry").style.display = "none";
  const root = (state.cfg && state.cfg.models_dir) || "";
  const tbody = $("#mmTable tbody");
  const listKey=mmViewStamp(rows);if(mmViewKeys.get(tbody)===listKey&&tbody.dataset.rendering==='false'&&tbody.children.length){
    mmSyncCachedSelection(tbody);mmApplyCols();
    if(mmThumbScope!==tbody)mmStartThumbs(tbody);
    return;
  }
  mmViewKeys.set(tbody,listKey);
  const rowHtml = (r, i) => {
    const rel = root ? r.path.replace(root.replace(/\\/g, "/"), "").replace(/^\//, "") : r.path;
    return '<tr '+(window.CFTModelCards?.cardAttributes(r)||'')+' data-idx="' + (i+(window.CFTModelManagement?.offset()||0)) + '" data-path="' + esc(r.path) + '" class="' + (state.mmChecked.has(r.path) ? "sel-row" : "") + (normalizedModelPath(state.historyFocusPath)===normalizedModelPath(r.path)?" history-focus":"") + '">' +
      "<td class='c-name' data-col='name'><div class='ml-wrap'>" +
        '<span class="ml-cover" aria-hidden="true"><img data-idx="' + (i+(window.CFTModelManagement?.offset()||0)) + '" data-path="' + esc(r.path) + '" class="thumb ml-thumb" alt=""/></span>' +
        (r.upd && r.upd.has_update ? modelUpdateBadge(r.upd,'mm-upd') : "") +
        '<div class="ml-txt">' +
          '<div class="ml-1" data-tip="' + esc((r.civitai_name || r.name) + "\n" + String(r.name || "")) + '">' + (isModelFavorite(r.path)?window.CFTModelCards.favoriteIcon():"")+esc(r.civitai_name || r.name) + "</div>" +
          ((r.civitai_name && r.name && String(r.civitai_name) !== String(r.name)) ? '<div class="ml-2" data-tip="本地文件名">' + esc(r.name) + "</div>" : "") +
          ((r.author || (r.info && r.info.creator)) ? '<div class="ml-3">作者 ' + esc(r.author || (r.info && r.info.creator)) + "</div>" : "") +
        '<div class="ml-summary">'+Object.entries({type:r.type_filter||r.type,base:r.base,ver:r.ver,size:fmtSize(r.size)}).filter(([,value])=>value).map(([key,value])=>'<span class="summary-'+key+'">'+esc(value)+'</span>').join("")+'</div></div></div></td>' +
      "<td class='c-name' data-col='cname' data-tip='' >" + esc(r.civitai_name || "-") + "</td>" +
      "<td data-col='type'>" + esc(r.type || "-") + "</td><td data-col='base'>" + esc(r.base || "-") + "</td>" +
      "<td class='c-ver' data-col='ver'>" + esc(r.ver || "-") + "</td>" +
      "<td data-col='update'>" + ((r.upd && (r.upd.has_update || r.upd.other_base)) ? '<span class="st-mini upd">' + _icon("alert") + '有更新</span>' : (r.upd ? '<span class="st-mini ok">' + _icon("check") + '已最新</span>' : '<span class="st-mini none">未检查</span>')) + "</td>" +
      "<td data-col='hash'>" + esc(r.hash || "-") + "</td>" +
      "<td data-col='size'>" + fmtSize(r.size) + "</td><td class='c-time' data-col='mtime'>" + fmtTime(r.mtime) + "</td>" +
      "<td class='c-path' data-col='path' data-full='" + esc(rel.replace(/[^\\/]+$/, "")) + "' data-tip='" + esc(r.path) + "'>" + esc(short(rel.replace(/[^\\/]+$/, ""), 26) || "\\") + "</td></tr>";
  };
  const _scT=$('#mmTableWrap').scrollTop;
  const listVersion=mmMasonryRenderVersion;let listOffset=0;tbody.replaceChildren();tbody.dataset.rendering='true';if(rows.length>32){const height=({1:42,2:58,3:78})[document.documentElement.dataset.modelListSize]||78;tbody.style.minHeight=(rows.length*(height+8)+25)+'px';}mmStartThumbs(tbody);
  const appendRows=()=>{if(listVersion!==mmMasonryRenderVersion||state.mmView!=='list')return;const end=Math.min(rows.length,listOffset+20),part=document.createElement('tbody');part.innerHTML=rows.slice(listOffset,end).map((r,i)=>rowHtml(r,listOffset+i)).join('');const created=[...part.children];tbody.append(...created);const hidden=new Set(JSON.parse($('#mmTable').dataset.hiddenColumns||'[]'));for(const row of created){for(const td of row.querySelectorAll('[data-col]'))if(hidden.has(td.dataset.col))td.style.display='none';mmObserveThumbs(row);}listOffset=end;
    if(listOffset<rows.length)requestAnimationFrame(appendRows);else{tbody.dataset.rendering='false';tbody.style.minHeight='';window.dispatchEvent(new Event('cft:model-layout-ready'));if($('#mmTableWrap'))$('#mmTableWrap').scrollTop=_scT;}
  };appendRows();
  tbody.querySelectorAll("td[data-col]:not([data-col=sel]):not([data-col=name]):not([data-col=path])").forEach(td=>td.title=td.textContent.trim());
  $("#mmCheckLabel").textContent = "已勾选 " + state.mmChecked.size + " 个";
  mmApplyCols();
}

// Reuse inventory thumbnails and send only small, visible batches over the bridge.
let updateCovers=null;
function loadUpdThumbs(){
  updateCovers?.disconnect();
  const pending=new Set();
  let busy=false;
  async function drain(observer){
    if(busy)return;
    busy=true;
    try{
      while(pending.size&&observer===updateCovers){
        const imgs=[...pending].slice(0,4);
        imgs.forEach(img=>pending.delete(img));
        try{
          const raw=await api.call('get_covers',[...new Set(imgs.map(img=>img.dataset.path))],256);
          const covers=typeof raw==='string'?JSON.parse(raw):raw;
          for(const img of imgs){
            const data=covers?.[img.dataset.path];
            if(data&&img.isConnected&&observer===updateCovers)img.src='data:image/jpeg;base64,'+data;
          }
        }catch{} // Cover errors never block the results.
        await new Promise(requestAnimationFrame);
      }
    }finally{busy=false;}
  }
  updateCovers=new IntersectionObserver((entries,observer)=>{
    if(observer!==updateCovers)return;
    for(const {target:img,isIntersecting} of entries){
      if(!isIntersecting){pending.delete(img);continue;}
      const src=state.coverCache.get(img.dataset.path);
      if(src)img.src=src;
      else if(!img.hasAttribute('src'))pending.add(img);
    }
    drain(observer);
  },{rootMargin:'200px'});
  for(const img of document.querySelectorAll('#updTable img:is(.upd-cov,.upd-thumb)[data-path]'))updateCovers.observe(img);
}

const mmMissingCovers=new Set(),mmCoverEdges=new Map();
// A URL cache alone cannot put an already loaded <img> back on screen.
// Keep just the image, never the detached card tree. List rows already
// exist in the DOM, so their images can stay in place until eviction.
const mmParked=new Map();
let mmParkedBytes=0;
function mmTakeThumb(path){
  const item=mmParked.get(path);
  if(!item)return;
  mmParked.delete(path);
  mmParkedBytes-=item.bytes;
  return item.img;
}
function mmDropThumb(path){
  const img=mmTakeThumb(path);
  if(img?.dataset.coverNear==='false')img.removeAttribute('src');
}
function mmClearParked(){
  for(const path of mmParked.keys())mmDropThumb(path);
}
function mmParkThumb(img,detach){
  const plan=mmPlan();
  if(plan!==MM_PROFILE_PLAN.extreme&&plan!==MM_PROFILE_PLAN.high)return false;
  const path=img.dataset.path,bytes=img.naturalWidth*img.naturalHeight*4;
  if(!img.complete||!bytes||img.getAttribute('src')!==state.coverCache.get(path))return false;
  const budget=(plan===MM_PROFILE_PLAN.extreme?64:32)*1024*1024;
  if(bytes>budget)return false;
  // The initial slots can receive both exit notifications. Moving
  // the same image from a row to a detached slot must keep its source.
  if(mmParked.get(path)?.img===img)mmTakeThumb(path);
  else mmDropThumb(path);
  if(detach){img.remove();img.dataset.coverNear='false';}
  mmParked.set(path,{img,bytes});
  mmParkedBytes+=bytes;
  while(mmParkedBytes>budget||mmParked.size>256)mmDropThumb(mmParked.keys().next().value);
  return true;
}
function mmInvalidateCover(path){
  mmDropThumb(path);
  state.coverCache.delete(path);
  mmMissingCovers.delete(path);
  mmCoverEdges.delete(path);
  mmCoverReads.delete(path);
  mmWarming.delete(path);
}
// Mount at the same boundary as the normal card visibility observer.
const mmCardWindowMargin={rootMargin:'220px',scrollMargin:'160px 0px'};
let mmThumbObserver=null,mmThumbQueue=new Map(),mmThumbNodes=new Map(),mmThumbBusy=false;
function mmRequiredCoverEdge(){const zoom=Number(document.documentElement.style.zoom)||1,dpr=Math.max(1,devicePixelRatio||1),width=state.mmView==='list'?Math.max(1024,($('#mmTableWrap')?.clientWidth||1200)*.65):Number(state.cfg.masonry_card_width||320);return Math.min(1280,Math.max(320,Math.ceil(width*zoom*dpr/64)*64));}
function mmApplyThumb(path,source,phase){for(const img of mmThumbNodes.get(path)||[]){if(!img.isConnected||img.dataset.coverNear!=='true')continue;const wrap=img.closest('.ms-img-wrap');if(source&&img.getAttribute('src')!==source){img.onload=()=>{if(wrap)wrap.dataset.ph='ok';};img.onerror=()=>{if(img.getAttribute('src')!==source||state.coverCache.get(path)!==source)return;img.removeAttribute('src');mmInvalidateCover(path);if(wrap)wrap.dataset.ph='fail';
      if(source.startsWith('file:')&&img.isConnected&&img.dataset.coverNear==='true'){
        mmThumbQueue.set(path,img.closest('.ms-card,tr[data-path]'));void mmPumpThumbs();
      }};img.src=source;}if(wrap)wrap.dataset.ph=phase;}}
function mmTrimCoverCache(){
  const {cacheEntries,cacheMB}=mmPlan(), cache=state.coverCache;
  while(cache.size && (cache.size>cacheEntries || cache.bytes>cacheMB*1024*1024)){
    const key=cache.keys().next().value;
    mmDropThumb(key);
    cache.delete(key);
    mmCoverEdges.delete(key);
  }
}
// Visible rows and background prefetch share an in-flight read. A replacement,
// rescan or higher-resolution request supersedes the old response, even on error.
const mmCoverReads=new Map(),mmWarming=new Set();
function mmResetCoverRequests(){
  mmClearParked();
  ++mmPrefetchToken;
  clearTimeout(mmDetailTimer);++mmDetailGeneration;
  mmCoverReads.clear();mmWarming.clear();
  mmMissingCovers.clear();
}
async function mmReadCovers(paths,edge,next=[]){
  const waiting=new Set(),batch=[];
  for(const path of new Set(paths)){
    if(state.coverCache.has(path)){
      mmApplyThumb(path,state.coverCache.get(path),'ok');
      if((mmCoverEdges.get(path)||0)>=edge)continue;
    }
    if(mmMissingCovers.has(path))continue;
    const read=mmCoverReads.get(path);
    if(read&&read.edge>=edge)waiting.add(read.promise);
    else batch.push(path);
  }
  if(batch.length){
    const read={edge};
    for(const path of batch)mmCoverReads.set(path,read);
    read.promise=(async()=>{
      try{
        // Only the requested paths cross back over the bridge. Let native
        // decoders use otherwise idle time on the next few thumbnails.
        // Warm only rows outside the current gallery request. Keep the
        // native look-ahead available to cover the other side of a jump.
        const warm=edge<=512 && (mmPlan()===MM_PROFILE_PLAN.extreme||mmPlan()===MM_PROFILE_PLAN.high);
        if(warm&&mmWarming.size)next=next.filter(path=>!mmWarming.has(path));
        const raw=warm&&next.length ? await api.call('get_covers',batch,edge,next)
                                    : await api.call('get_covers',batch,edge);
        const covers=typeof raw==='string'?JSON.parse(raw||'{}'):raw;
        if(!covers||typeof covers!=='object'||Array.isArray(covers))throw Error();
        for(const path of batch){
          if(mmCoverReads.get(path)!==read)continue;
          if(covers[path]){
            const src='data:image/jpeg;base64,'+covers[path];
            state.coverCache.delete(path);
            state.coverCache.set(path,src);
            mmCoverEdges.set(path,edge);
            mmApplyThumb(path,src,'ok');
          }else if(!state.coverCache.has(path)){
            mmMissingCovers.add(path);
            mmApplyThumb(path,null,'none');
          }
        }
        mmTrimCoverCache();
      }catch{
        for(const path of batch)if(mmCoverReads.get(path)===read&&!state.coverCache.has(path))mmApplyThumb(path,null,'fail');
      }finally{
        for(const path of batch)if(mmCoverReads.get(path)===read)mmCoverReads.delete(path);
      }
    })();
    waiting.add(read.promise);
  }
  await Promise.all(waiting);
}
// Keep fast list sweeps off the full-width JPEG bridge. Reuse the native
// thumbnail cache first, then refine only the rows still visible at rest.
let mmDetailObserver=null,mmDetailTimer=0,mmDetailGeneration=0;
const mmDetailRows=new Set();
function mmUseListPreview(){
  const plan=mmPlan();
  return location.protocol==='file:'&&state.display.length>=24&&
    (plan===MM_PROFILE_PLAN.extreme||plan===MM_PROFILE_PLAN.high);
}
function mmPreviewEdge(){return mmDetailObserver?320:mmRequiredCoverEdge();}
function mmScheduleDetail(){
  clearTimeout(mmDetailTimer);
  const generation=++mmDetailGeneration;
  if(!mmDetailObserver||!mmDetailRows.size)return;
  mmDetailTimer=setTimeout(async()=>{
    const active=()=>generation===mmDetailGeneration&&!document.hidden&&state.mmView==='list'&&$('#page-models.active');
    if(!active())return;
    if(mmThumbBusy||mmThumbQueue.size){mmScheduleDetail();return;}
    const edge=mmRequiredCoverEdge();
    const paths=[...mmDetailRows].map(row=>row.dataset.path).filter(p=>state.coverCache.has(p)&&(mmCoverEdges.get(p)||0)<edge);
    for(let i=0;i<paths.length&&active();i+=2)await mmReadCovers(paths.slice(i,i+2),edge);
  },160);
}
// Visible reads follow the leading edge. Background reads can look one
// decode round trip further ahead without growing the worker queue.
let mmLead=null,mmScreenRows=0,mmTravel=0,mmTravelUntil=0;
for(const host of [$('#mmMasonryViewport'),$('#mmTableWrap'),$('.content')]){
  if(!host)continue;
  let last=0,when=0;
  host.addEventListener('scroll',()=>{
    const top=host.scrollTop;
    if(top!==last&&$('#page-models.active')){
      if(mmDetailObserver)mmScheduleDetail();
      const now=performance.now(),dt=now-when;
      mmTravel=Math.sign(top-last);
      mmTravelUntil=now+180;
      mmLead=null;
      // Forecast only continuous sweeps in the pinned inventory. Do not
      // project scrollbar jumps, paged results or the outer page scroller.
      if(host.id&&when&&dt>0&&dt<160&&!state.cfg?.model_pagination){
        const height=host.clientHeight,delta=top-last;
        if(height&&Math.abs(delta)<height&&Math.abs(delta)/dt>height/1800){
          const extent=host.scrollHeight;
          const leading=top+(mmTravel>0?height:0);
          // Dense grids can show more than a full native request. Give
          // the last screen time to drain before direction reverses.
          mmScreenRows=Math.ceil(height/extent*state.display.length);
          const speed=delta/dt,end=mmTravel>0?extent:0;
          // Allow one extra decode pass for the last screen on dense views.
          // This changes which paths are warmed, never the request budget.
          // More than two forecast batches on a waterfall screen:
          // cover the extra rows before their final heights are known.
          const extra=state.mmView==='masonry'?Math.max(0,mmScreenRows-64):0;
          const terminalMs=Math.min(1550,720+mmScreenRows*14)+Math.min(800,extra*24);
          // The start of the list is normally cached. On return, keep
          // looking just in front of the viewport instead of jumping to zero.
          const target=mmTravel<0?leading+speed*160:
            (end-leading)/speed<terminalMs?end:leading+speed*460;
          mmLead=Math.max(0,Math.min(state.display.length-1,Math.floor(target/extent*state.display.length)));
        }
      }
      when=now;
    }
    last=top;
  },{passive:true});
}
function mmGridDirection(){
  return performance.now()<mmTravelUntil?mmTravel:0;
}
function mmPriorityThumbs(direction){
  if(!direction)return mmThumbQueue;
  // Read each DOM index once rather than on every sort comparison.
  return Array.from(mmThumbQueue,([path,card])=>[path,card,Number(card?.dataset?.idx??-1)])
    .sort((a,b)=>direction*(b[2]-a[2]));
}
async function mmPumpThumbs(){
  if(mmThumbBusy)return;
  mmThumbBusy=true;
  try{
    while(mmThumbQueue.size){
      // A minimized WebView can keep its intersections; no new observer event
      // is guaranteed on restore. Leave the remaining visible reads queued.
      if(!$('#page-models.active')||document.hidden)break;
      // Prefer cards already in the paint window to speculative rows.
      // The visibility observer supplies this flag without a forced layout.
      const near=[],ahead=[];
      const direction=mmGridDirection();
      const candidates=mmPriorityThumbs(direction);
      for(const [path,card] of candidates){
        (card?.dataset?.modelVisible==='false'?ahead:near).push(path);
        if(near.length===4)break;
      }
      const batch=near.concat(ahead).slice(0,4);
      const upcoming=new Set();
      let last=-1;
      for(const path of batch){
        const idx=Number(mmThumbQueue.get(path)?.dataset?.idx);
        if(Number.isInteger(idx))last=last>=0&&direction<0?Math.min(last,idx):Math.max(last,idx);
        mmThumbQueue.delete(path);
      }
      for(const [path] of candidates){
        if(!mmThumbQueue.has(path))continue;
        upcoming.add(path);
        if(upcoming.size===8)break;
      }
      // When cold decoding keeps up, a scroll may reveal just one card.
      // Pass the following slots in the current sorted/filtered order.
      if(last>=0&&state.mmView!=='list'){
        const next=direction<0?state.display.slice(Math.max(0,last-8),last).reverse():state.display.slice(last+1,last+9);
        for(const row of next){
          if(upcoming.size>=8)break;
          if(!state.coverCache.has(row.path)&&!mmMissingCovers.has(row.path))upcoming.add(row.path);
        }
      }
      // A bridge read already yields to WebView2. Only yield an extra
      // frame for a burst of synchronous memory hits, not after every I/O.
      const start=performance.now();
      await mmReadCovers(batch,mmPreviewEdge(),[...upcoming]);
      if(mmThumbQueue.size&&performance.now()-start<2)await new Promise(requestAnimationFrame);
    }
  }finally{mmThumbBusy=false;if(mmDetailObserver)mmScheduleDetail();}
}
// Only near-viewport images get a src. A cached data URL is not a reason
// to ask the browser to parse/decode every cover in the entire inventory.
let mmThumbScope=null;
function mmQueueNearThumb(img,card,edge){
  const path=img.dataset.path;
  if(mmTakeThumb(path)===img&&img.getAttribute('src')!==state.coverCache.get(path)){
    img.removeAttribute('src');
  }
  img.dataset.coverNear='true';
  if(state.coverCache.has(path))mmApplyThumb(path,state.coverCache.get(path),'ok');
  if(!mmMissingCovers.has(path)&&(!state.coverCache.has(path)||(mmCoverEdges.get(path)||0)<edge))mmThumbQueue.set(path,card);
}
function mmObserveThumbs(scope,mountedNear=false){
  for(const img of scope.querySelectorAll('img.ms-img[data-path],img.thumb[data-path]')){
    // Source assignment is already limited to the observer window. A
    // second browser lazy gate would defer decoding until after scrolling.
    img.loading='eager';img.decoding='async';
    const path=img.dataset.path;
    if(!mmThumbNodes.has(path))mmThumbNodes.set(path,new Set());
    mmThumbNodes.get(path).add(img);
    const card=img.closest('.ms-card,tr[data-path]')||img;
    // The slot observer already confirmed this card is inside the exact
    // same preload band. Start cold reads now as well as applying hot hits.
    if(mountedNear)mmQueueNearThumb(img,card,mmRequiredCoverEdge());
    else if(img.dataset.coverNear==='true')delete img.dataset.coverNear;
    // The virtual slot observer owns both entry and exit at this margin.
    if(!mountedNear)mmThumbObserver.observe(card);
    mmDetailObserver?.observe(card);
  }
}
function mmStartThumbs(scope){
  mmClearParked();
  mmThumbObserver?.disconnect();mmThumbQueue.clear();
  mmLead=null;mmScreenRows=0;mmTravelUntil=0;
  mmDetailObserver?.disconnect();mmDetailObserver=null;mmDetailRows.clear();
  mmScheduleDetail();
  if(scope.id!=='mmMasonry'&&mmUseListPreview()){
    mmDetailObserver=new IntersectionObserver((entries,observer)=>{
      if(observer!==mmDetailObserver)return;
      for(const e of entries){
        if(e.isIntersecting)mmDetailRows.add(e.target);else mmDetailRows.delete(e.target);
      }
      mmScheduleDetail();
    });
  }
  mmThumbNodes=new Map();mmThumbScope=scope;
  mmThumbObserver=new IntersectionObserver((entries,observer)=>{
    if(observer!==mmThumbObserver)return;
    let edge;
    for(const e of entries){
      const img=e.target.querySelector('img.ms-img[data-path],img.thumb[data-path]');
      if(!img||!img.isConnected)continue;
      const path=img.dataset.path;
      if(!e.isIntersecting){
        img.dataset.coverNear='false';
        mmThumbQueue.delete(path);
        if(!img.hasAttribute('src')||!$('#page-models.active'))continue;
        if(img.classList.contains('ms-img')&&img.naturalWidth&&img.naturalHeight)img.style.aspectRatio='auto '+img.naturalWidth+'/'+img.naturalHeight;
        img.onload=img.onerror=null;
        if(!mmParkThumb(img,false))img.removeAttribute('src');
        continue;
      }
      if(img.dataset.coverNear==='true')continue;
      edge??=mmPreviewEdge();
      mmQueueNearThumb(img,e.target,edge);
    }
    mmPumpThumbs();
  // rootMargin alone is clipped by the inner scroller when the toolbar is
  // pinned. Cards share the slot window; short list rows need a longer lead.
  },scope.id==='mmMasonry'?mmCardWindowMargin:mmDetailObserver?
     {rootMargin:'720px 0px',scrollMargin:'720px 0px'}:{rootMargin:'250px',scrollMargin:'160px 0px'});
  mmObserveThumbs(scope);
}
async function loadThumbs(start){if(!start&&state.mmView==='list')mmStartThumbs($('#mmTable tbody'));}

// ===== 全量封面预取 + 首次启动自动扫描 =====
// 原管线只给视口附近的卡片加载封面，滚动离开还会把 src 去掉，
// 所以远一点的卡片永远是空的。这里在扫描完成后按批把【全部】模型的封面取回来放进缓存。
let mmPrefetchToken = 0,mmPrefetchPaused=false;

// ===== 按性能档位控制封面预取频率和缓存预算 =====
const MM_PROFILE_PLAN = {
  // 离屏图像的复用另受像素预算约束。
  extreme:  { prefetch: true,  batch: 32, gap: 8,  cacheEntries: 4096, cacheMB: 256 },
  high:     { prefetch: true,  batch: 24, gap: 12, cacheEntries: 2048, cacheMB: 192 },
  balanced: { prefetch: true,  batch: 16, gap: 24, cacheEntries: 512,  cacheMB: 48 },
  low:      { prefetch: false, batch: 8,  gap: 32, cacheEntries: 256,  cacheMB: 64 },
};
function mmPlan(){
  const name = document.documentElement.dataset.performanceProfile || '';
  return MM_PROFILE_PLAN[name] || MM_PROFILE_PLAN.high;
}
function mmAllCoverPaths(){
  const rows = (Array.isArray(state.display) && state.display.length) ? state.display : (state.models || []);
  return rows.map(r => r && r.path).filter(Boolean);
}

// On the Windows file host, let native workers fill the thumbnail cache
// without blocking the visible queue or returning large base64 responses.
async function mmWarmLocalGallery(todo,edge,token){
  let done=0;
  const remaining=new Set(todo);
  while(remaining.size){
    if(token!==mmPrefetchToken)return {cancelled:true,done};
    if(document.hidden||!$('#page-models.active')){mmPrefetchPaused=true;return {paused:true,done};}
    // Re-evaluate priority every delivery. A scrollbar jump or a reversal
    // must not wait behind the entire prefix of the library.
    const batch=new Set();
    // Don't lose the last screen when the scroll timer expires before the
    // next cold batch. The next motion or view change resets the forecast.
    const endpoint=mmLead===0?-1:mmLead===state.display.length-1?1:0;
    const direction=mmGridDirection()||endpoint;
    // Spend a bounded part of the existing native batch on the incoming
    // edge. Foreground get_covers still serves the current viewport first.
    const returning=direction<0&&mmLead!==null;
    if(returning){
      // Visible reads take the nearest rows. Skip hot gaps in travel order
      // so a mostly warm screen doesn't send the other lane to the prefix.
      // A deep jump in a very large library must not scan every row.
      // Wide grids can expose several batches all at once at the top.
      // Keep the whole final viewport eligible, including skipped rows.
      const top=mmScreenRows>64?mmScreenRows-1:0;
      const first=Math.min(Math.max(mmLead,top),state.display.length-1);
      for(let i=first;i>=0&&i>first-512&&batch.size<24;i--){
        const path=state.display[i].path;
        if(!remaining.has(path))continue;
        if((mmCoverEdges.get(path)||0)>=edge)remaining.delete(path);
        else batch.add(path);
      }
    }else if(direction&&mmLead!==null&&(mmThumbQueue.size>=8||mmDetailObserver||endpoint)){
      // Visible reads start at the leading edge. At a boundary work
      // from the other side of the screen to avoid duplicating them.
      const span=endpoint?Math.min(128,Math.max(32,mmScreenRows)):32;
      // Deferred masonry slots underestimate the final heights. Their
      // screen estimate can cover several batches. Fill the true tail first
      // so padded slots above the last screen cannot starve its last cards.
      const tailFirst=endpoint===1&&state.mmView==='masonry'&&span>32;
      for(let i=0;i<span&&batch.size<32;i++){
        const offset=endpoint&&!tailFirst?span-1-i:i;
        const path=state.display[mmLead-direction*offset]?.path;
        if(!path||!remaining.has(path))continue;
        if((mmCoverEdges.get(path)||0)>=edge)remaining.delete(path);
        else batch.add(path);
      }
    }
    // When the forecast reaches an endpoint, finish that screen before
    // adding unrelated rows. Otherwise small files in the library prefix
    // can displace the last, more expensive covers on every delivery.
    if((!endpoint&&!returning)||!batch.size){
      const candidates=mmPriorityThumbs(direction);
      for(const [path,card] of candidates){
        if(card?.dataset?.modelVisible!=='false'&&remaining.has(path))batch.add(path);
        if(batch.size>=32)break;
      }
      if(candidates!==mmThumbQueue){
        for(const [path] of candidates){
          if(remaining.has(path))batch.add(path);
          if(batch.size>=56)break;
        }
      }
      for(const path of remaining){
        if((mmCoverEdges.get(path)||0)>=edge){remaining.delete(path);continue;}
        batch.add(path);
        if(batch.size>=64)break;
      }
    }
    if(!batch.size)break;
    for(const path of batch)mmWarming.add(path);
    const result=await api.call('warm_gallery',[...batch],edge);
    if(token!==mmPrefetchToken)return {cancelled:true,done};
    if(!result||typeof result!=='object'||!Object.keys(result).some(p=>batch.has(p)))throw Error('Native gallery unavailable');
    const currentEdge=mmPreviewEdge();
    for(const path of batch){
      if(!mmWarming.delete(path)){remaining.delete(path);continue;}
      if(!Object.hasOwn(result,path))continue; // Still decoding.
      remaining.delete(path);
      const src=result[path];
      if(typeof src!=='string'||!src.startsWith('file:')||mmCoverReads.get(path)?.edge>edge||
          (mmCoverEdges.get(path)||0)>=edge)continue;
      // This path is ready even if another item in the foreground batch
      // is slow. Its older bridge reply must not replace the local URL.
      mmCoverReads.delete(path);
      state.coverCache.set(path,src);
      if(currentEdge<=edge)mmThumbQueue.delete(path);
      mmCoverEdges.set(path,edge);
      mmMissingCovers.delete(path);
      mmApplyThumb(path,src,'ok');
      done++;
    }
    mmTrimCoverCache();
  }
  return {total:todo.length,done};
}
async function mmPrefetchAllCovers(){
  const token = ++mmPrefetchToken;
  mmWarming.clear();
  mmPrefetchPaused=false;
  const plan = mmPlan();
  if(!plan.prefetch)return {total:0,skipped:'profile'};
  if(document.hidden||!$('#page-models.active')){mmPrefetchPaused=true;return {paused:true};}
  const edge=mmPreviewEdge(),all=mmAllCoverPaths().slice(0,plan.cacheEntries);
  const todo=all.filter(p=>(!state.coverCache.has(p)||(mmCoverEdges.get(p)||0)<edge)&&!mmMissingCovers.has(p));
  if(location.protocol==='file:'&&edge<=512&&todo.length>=24&&
     (plan===MM_PROFILE_PLAN.extreme||plan===MM_PROFILE_PLAN.high)&&
     typeof window.pywebview?.api?.warm_gallery==='function'){
    try{return await mmWarmLocalGallery(todo,edge,token);}
    catch{if(token!==mmPrefetchToken)return {cancelled:true};mmWarming.clear();}
  }
  let done=0;
  // Large base64 bridge replies block WebView2. Visible reads always run first.
  const size=Math.min(plan.batch,4);
  for(let i=0;i<todo.length;i+=size){
    if(i===0)await new Promise(resolve=>setTimeout(resolve,80));
    while(mmThumbBusy||mmThumbQueue.size){
      await new Promise(resolve=>setTimeout(resolve,40));
      if(token!==mmPrefetchToken||document.hidden||!$('#page-models.active'))break;
    }
    if(token!==mmPrefetchToken)return {cancelled:true,done,total:todo.length};
    if(document.hidden||!$('#page-models.active')){mmPrefetchPaused=true;return {paused:true,done,total:todo.length};}
    const batch=todo.slice(i,i+size);
    // Reserve the same single bridge lane as the visible queue. If an
    // intersection arrives during this read, drain it before the next batch.
    mmThumbBusy=true;
    try{await mmReadCovers(batch,edge,todo.slice(i+size,i+size+8));}
    finally{
      mmThumbBusy=false;
      if(mmThumbQueue.size)void mmPumpThumbs();
    }
    done+=batch.length;
    if(done<todo.length)await new Promise(r=>setTimeout(r,plan.gap));
  }
  return { total: all.length, done };
}

// 首次打开（本地还没有扫描结果）时自动扫描一次，并把进度写在左下角状态栏
let mmAutoScanDone = false;
async function mmAutoScanIfEmpty(){
  if(mmAutoScanDone || mmScanRequest || mmScanPolling) return;
  mmAutoScanDone = true;
  if(state.cfg && state.cfg.onboarding_done === false) return;   // 引导未完成时不打扰
  const rows = Array.isArray(state.models) ? state.models : [];
  if(rows.length){
    mmPrefetchAllCovers();                                       // 有缓存：直接补封面
    return;
  }
  setStatus('正在自动扫描模型 ...');
  await mmScan();
}

// 切性能档位后立即生效：调下限、换批大小，必要时重新预取
let mmPlanSnapshot = null;
function mmSyncPlanOnProfileChange(){
  const name = document.documentElement.dataset.performanceProfile || '';
  if(name === mmPlanSnapshot) return;
  mmPlanSnapshot = name;
  mmClearParked();
  mmTrimCoverCache();                              // 换到低档时把缓存收回来
  mmPrefetchAllCovers(); // Also cancel pending batches when switching to low.
}
window.addEventListener('cft:config-saved', () => setTimeout(mmSyncPlanOnProfileChange, 250));
window.addEventListener('cft:ui-ready', () => {
  setTimeout(() => { mmAutoScanIfEmpty(); }, 700);
});
// ===== 表头列宽拖拽（v2.1.74 重做）=====
// 规则：拖动某列右缘的分隔线 → 调整【该列】；若该列是"模型信息"（弹性 auto 列），则调整它右边那一列。
// 这样：拖「基础」左边的线 = 调「基础」（分隔线归属直觉一致）；宽度增减由弹性列自动吸收 → 表格永远铺满、右侧不留空。
// 宽度按列名存 localStorage（mm_col_w2），mmApplyCols 重建 colgroup 后自动恢复；双击分隔线 = 重置该列。
(function () {
  let drag = null;
  const KEY = "mm_col_w2";
  const flexName = () => $("#mmTable").dataset.mmFlex || "name"; // 路径优先弹性，路径隐藏时名称兜底
  function thOf(colName) { return document.querySelector('#mmTable th[data-col="' + colName + '"]'); }
  function colOf(colName) { return document.querySelector('#mmTable col.c-' + colName); }
  function visibleNext(th) {
    let el = th.nextElementSibling;
    while (el && el.style.display === "none") el = el.nextElementSibling;
    return (el && el.dataset && el.dataset.col) ? el : null;
  }
  function targetOf(th) {                  // 分隔线（th 右缘）对应目标列：默认左列；左列是弹性列时取右列
    if (th.dataset.col === "sel") return null; // 选择格不是信息列，不能拖成宽列。
    if (th.dataset.col !== flexName()) return th;
    const nx = visibleNext(th);
    return (nx && nx.dataset.col !== flexName()) ? nx : null;
  }
  function applyWidth(colName, px) {
    const v = Math.round(px) + "px";
    const col = colOf(colName); if (col) col.style.width = v;
    const th = thOf(colName); if (th) th.style.width = v;
  }
  function saveWidths() {
    let out = {}; try { out = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch (_) {}
    delete out.sel;
    document.querySelectorAll("#mmTable col[class^='c-']").forEach((c) => {
      const name = c.className.replace(/^c-/, "");
      if (name === "sel" || name === flexName()) return;
      if (c.style.width) out[name] = c.style.width; else delete out[name];
    });
    try { localStorage.setItem(KEY, JSON.stringify(out)); } catch (e) { }
    window.mmApplyCols();
  }
  function restoreWidths() {
    let w = {};
    try { w = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch (e) { }
    Object.keys(w).forEach((k) => { const px=parseFloat(w[k]); if (k !== "sel" && k !== flexName() && Number.isFinite(px) && px >= 50) applyWidth(k, px); });
  }
  document.addEventListener("mousemove", (e) => {
    if (!drag) return;
    const zf = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    const w = Math.max(50, drag.startW + (e.clientX - drag.startX) / zf);
    applyWidth(drag.col, w);
  });
  document.addEventListener("mouseup", () => {
    if (!drag) return;
    const th = thOf(drag.col); if (th) th.classList.remove("resizing");
    saveWidths();
    drag = null;
  });
  function bindResize() {
    document.querySelectorAll("#mmTable th[data-col]").forEach((th) => {
      if (th.querySelector(".col-resize")) return;
      const hd = document.createElement("div");
      hd.className = "col-resize";
      hd.addEventListener("mousedown", (e) => {
        const tg = targetOf(th);
        if (!tg) return;                      // 弹性列两侧（无法定宽）→ 不响应
        e.preventDefault(); e.stopPropagation();
        const targetTh = thOf(tg.dataset.col);
        drag = { col: tg.dataset.col, startX: e.clientX,
                 startW: targetTh ? targetTh.getBoundingClientRect().width / (parseFloat(getComputedStyle(document.documentElement).zoom)||1) : 100 };
        tg.classList.add("resizing");
      });
      hd.addEventListener("dblclick", () => { // 双击 = 重置该列宽度
        const tg = targetOf(th);
        if (!tg) return;
        const col = colOf(tg.dataset.col); if (col) col.style.width = "";
        if (tg) tg.style.width = "";
        saveWidths();
      });
      th.appendChild(hd);
    });
    restoreWidths();
  }
  // 表格渲染后重新绑定（renderMm 调用 mmApplyCols 后）
  const origApply = window.mmApplyCols;
  window.mmApplyCols = function () {
    if (origApply) origApply();
    bindResize();
  };
})();

// 表头 点击 = 全选/取消全选
$("#mmTable thead").addEventListener("click", (e) => {
  const th = e.target.closest("th[data-col=sel]");
  if (!th) return;
  const allSel = state.display.length > 0 && state.display.every((r) => state.mmChecked.has(r.path));
  if (allSel) state.mmChecked.clear();
  else state.display.forEach((r) => state.mmChecked.add(r.path));
  th.innerHTML = '<span class="cbox' + (allSel ? " on" : "") + '"></span> 全选';
  $("#mmCheckLabel").textContent = "已勾选 " + state.mmChecked.size + " 个";
  state.display.forEach((r) => {
    const tr2 = document.querySelector('#mmTable tbody tr[data-path="' + CSS.escape(r.path) + '"]');
    const c2 = tr2 && tr2.querySelector(".cell-sel");
    if (c2) c2.innerHTML = state.mmChecked.has(r.path) ? '<span class="cbox on"></span>' : '<span class="cbox"></span>';
  });
});

// ===== 模型列表列显隐（右键表头） =====
const MM_COLS = [["sel", "勾选"], ["thumb", "缩略图"], ["name", "模型信息"], ["cname", "C站模型名"],
                 ["type", "类型"], ["base", "基础模型"], ["ver", "版本"], ["update", "更新"],
                 ["hash", "哈希"], ["size", "大小"], ["mtime", "下载时间"], ["path", "路径"]];
// 列宽以内容用途为单位；只让一个可见列弹性，避免 fixed 布局把空白均摊给勾选格。
function mmSizeColumns(hidden) {
  const table = $("#mmTable"), scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--type-scale")) || 1;
  const widths = {sel:40,name:({1:160,2:220,3:280})[Number(state.cfg.model_list_size)||3]||280,cname:180,type:56,base:88,ver:72,update:80,hash:140,size:80,mtime:136,path:120};
  const flex = hidden.has("path") ? "name" : "path"; table.dataset.mmFlex = flex;
  let saved = {}; try { saved = JSON.parse(localStorage.getItem("mm_col_w2") || "{}"); } catch (_) {}
  let minimum = 0;
  for (const [key, width] of Object.entries(widths)) table.style.setProperty("--mm-col-"+key, width * scale + "px");
  document.querySelectorAll("#mmTable thead th[data-col]").forEach(th => {
    const key=th.dataset.col; if(key===flex || key==="sel") th.style.width="";
    if(hidden.has(key)) return;
    const custom=parseFloat(saved[key]);
    minimum += key!==flex && key!=="sel" && Number.isFinite(custom) && custom>=50 ? custom : (widths[key]||80)*scale;
  });
  table.style.minWidth = Math.ceil(minimum) + "px";
}
function mmApplyCols() {
  let hidden = [];
  const DEFAULT_HIDDEN = ["cname", "hash"];   // 只收起「C站模型名」「哈希」；大小/时间/路径都保留（信息密度优先）
  try {
    // v2 迁移：早期版本默认藏得太多（fixed 布局下会留下空槽 → 右侧一片空白），升级时重置一次
    if (localStorage.getItem("mm_hidden_cols_v") !== "3") {
      hidden = DEFAULT_HIDDEN.slice();
      localStorage.setItem("mm_hidden_cols", JSON.stringify(hidden));
      localStorage.setItem("mm_hidden_cols_v", "3");
    } else {
      hidden = JSON.parse(localStorage.getItem("mm_hidden_cols") || "[]");
    }
  } catch (e) { hidden = DEFAULT_HIDDEN.slice(); }
  const hs = new Set(hidden);
  $('#mmTable').dataset.hiddenColumns=JSON.stringify([...hs]);
  // 档位只调整模型信息单元格；类型/基础/版本/更新/大小/时间/路径依用户列设置保留。
  // 表头与数据行必须用同一份清单、同步隐藏（否则表头 A 位置/数据 B 位置）
  document.querySelectorAll("#mmTable thead [data-col], #mmTable tbody [data-col]").forEach((el) => {
    el.style.display = hs.has(el.dataset.col) ? "none" : "";
  });
  // ★ 关键根因修复（2026-09 用无头浏览器实测量出来的，勿改回）：
  //   CSS 表格里 display:none 的单元格会让后续单元格"左移"，错误占用 <colgroup> 的列槽
  //   → 列宽整体错位、表格尾部无列覆盖 → 右侧出现固定空白（实测 1280 宽下 237px）。
  //   正确做法：<colgroup> 只重建"可见列"的 <col>（class 与 CSS 的 col.c-* 规则同源），
  //   让可见单元格与 <col> 一一对应；弹性列（c-name = auto）随之吃掉全部剩余宽度 → 永远铺满。
  const cg = document.querySelector("#mmTable colgroup");
  const ths = Array.from(document.querySelectorAll("#mmTable thead th"));
  if (cg) {
    cg.innerHTML = ths.filter((th) => !hs.has(th.dataset.col))
      .map((th) => '<col class="c-' + th.dataset.col + '"/>').join("");
  }
  // 「缩略图」是伪列（缩略图在模型信息单元格里，没有独立 <col>）：用表上的 class 控制
  const tbl = document.getElementById("mmTable");
  if (tbl) {tbl.classList.toggle("no-thumb", hs.has("thumb")); mmSizeColumns(hs);}
}
$("#mmTable thead").addEventListener("contextmenu", (e) => {
  e.preventDefault();
  let hidden = [];
  try { hidden = JSON.parse(localStorage.getItem("mm_hidden_cols") || "[]"); } catch (e) {}
  const hs = new Set(hidden);
  const menu = $("#ctxMenu");
  menu.innerHTML = '<div class="ctx-item" style="font-weight:600;cursor:default">显示列</div>' +
    MM_COLS.map(([c, label]) =>
      '<div class="ctx-item" data-col="' + c + '">' + (hs.has(c) ? '<span class="cbox"></span> ' : '<span class="cbox on"></span> ') + esc(label) + "</div>").join("");
  menu.style.display = "block";
  const zf2 = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  menu.style.left = (e.clientX / zf2) + "px";
  menu.style.top = (e.clientY / zf2) + "px";
  for (let k = 0; k < 4; k++) {
    const got = menu.getBoundingClientRect();
    const dx = e.clientX - got.left;
    const dy = e.clientY - got.top;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) break;
    menu.style.left = (parseFloat(menu.style.left) + dx) + "px";
    menu.style.top = (parseFloat(menu.style.top) + dy) + "px";
  }
  const mr = menu.getBoundingClientRect();
  if (mr.right > window.innerWidth) menu.style.left = Math.max(0, (window.innerWidth - mr.width) / zf2) + "px";
  if (mr.bottom > window.innerHeight) menu.style.top = Math.max(0, (window.innerHeight - mr.height) / zf2) + "px";
});
$("#ctxMenu").addEventListener("click", (e) => {
  const item = e.target.closest("[data-col]");
  if (!item || !item.dataset.col) return;
  let hidden = [];
  try { hidden = JSON.parse(localStorage.getItem("mm_hidden_cols") || "[]"); } catch (e) {}
  const hs = new Set(hidden);
  if (hs.has(item.dataset.col)) hs.delete(item.dataset.col); else hs.add(item.dataset.col);
  localStorage.setItem("mm_hidden_cols", JSON.stringify(Array.from(hs)));
  mmApplyCols();
  $("#ctxMenu").style.display = "none";
});
// 「显示列」等右键面板：点击面板外或按 Esc 关闭（此前只能靠再次切换列才会关，用户反馈"关不掉"）
document.addEventListener("click", (e) => {
  const m = $("#ctxMenu");
  if (m && m.style.display === "block" && e.target && !(e.target.closest && e.target.closest("#ctxMenu"))) m.style.display = "none";
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { const m = $("#ctxMenu"); if (m) m.style.display = "none"; }
});
// 渲染后应用列显隐（在 renderMm 列表分支后调用）

// ===== 瀑布流视图 =====
// Model update markers share the same unboxed, bold corner language as Favorite.
function modelUpdateBadge(update,className){
  const name=window.CFTI18n.t('models.update.available');
  return '<a href="#" class="'+className+' model-update-marker" data-url="'+esc(update.url||'')+'" data-i18n-aria-label="models.update.available" aria-label="'+esc(name)+'" title="'+esc(updTip(update))+'">'+_icon('update','ef-model-update-icon')+'</a>';
}

function modelCardHtml(r,i,options={}){
    const checked = options.checked ? "checked" : "";
    return '<div class="ms-card' + (checked ? " checked" : "") + (!options.selectionOnly&&normalizedModelPath(state.historyFocusPath)===normalizedModelPath(r.path)?' history-focus':'') + '" '+(window.CFTModelCards?.cardAttributes(r)||'')+' role="'+(options.role||'option')+'" aria-'+(options.role==='checkbox'?'checked':'selected')+'="'+!!checked+'" tabindex="0" data-idx="' + i + '" data-path="' + esc(r.path) + '" aria-label="' + esc(String(r.name || "") + " · " + String(r.path || "")) + '"' + (options.deferred?' data-mm-deferred':'') + '>' +
      (options.deferred ? "" : modelCardBody(r,i,options)) + "</div>";
}
function modelCardBody(r,i,options={}){
    const _cn = String(r.civitai_name || "").trim();
    const _disp = _cn || String(r.name || "");
    const _sub = (_cn && _cn !== r.name) ? String(r.name || "") : "";
    const _meta = [r.base, r.type].filter(Boolean).map((x) => short(String(x), 16)).join(" · ");
    const _meta2 = options.selectionOnly&&!r.path?'未在本地模型库中':[r.ver ? short(String(r.ver), 16) : "", fmtSize(r.size)].filter(Boolean).join(" · ");
    return (options.decoration??(window.CFTModelCards?.cardDecoration(r)||'')) +
      _msTag(r) +
      (!options.selectionOnly && r.upd && r.upd.has_update ? modelUpdateBadge(r.upd,'ms-upd') : "") +
      '<div class="ms-img-wrap" data-ph="loading"><img class="ms-img" data-idx="' + i + '" data-path="' + esc(r.path) + '" alt=""/><span class="model-underlight" aria-hidden="true"></span></div>' +
      '<div class="ms-info"><div class="ms-titles"><div class="ms-name" data-civitai-name="' + (_cn ? 'true' : 'false') + '">' + (isModelFavorite(r.path)?window.CFTModelCards.favoriteIcon():'') + esc(_disp) + "</div>" +
      (_sub ? '<div class="ms-sub">' + esc(_sub) + "</div>" : "") +
      '</div><div class="ms-footer">' +
      (r.author ? '<div class="ms-author" title="' + esc(r.author) + '">作者：' + esc(r.author) + '</div>' : '') +
      '<div class="ms-meta">' + esc(_meta || (r.type || "-")) + "</div>" +
      '<div class="ms-size">' + esc(_meta2 || fmtSize(r.size)) + "</div></div></div>";
}

let mmMasonryRenderVersion=0;
function mmMasonryColumns(root){
 const columns=getComputedStyle(root).gridTemplateColumns;
 return columns&&columns!=='none'?columns.split(' ').length:1;
}
const mmViewKeys=new WeakMap();
let mmFilterRevision=0;let mmFilterSignature=null;
// 缓存键只放真正影响卡片外观的字段；has_cover / mtime / type_filter 也要放，
// 否则换封面或替换文件后不会重绘。
function mmViewStamp(rows){return mmFilterRevision+'|'+(state.historyFocusPath||'')+'|'+(window.CFTModelManagement?.offset()||0)+'|'+JSON.stringify(rows.map(r=>[r.path,r.name,r.civitai_name,r.base,r.ver,r.size,r.author,r.type,!!r.upd,r.upd?.other_base,r.upd?.has_update,r.upd?.latest_name,r.upd?.latest_base,r.upd?.behind,r.upd?.url,r.has_cover,r.mtime,r.type_filter,r.hash,r.info?.creator]))+'|'+JSON.stringify(Object.fromEntries(Object.entries(state.cfg||{}).filter(([k])=>k.startsWith('model_')||k.startsWith('masonry_'))));}
function mmSyncCachedSelection(root){for(const card of root.querySelectorAll('.ms-card')){const on=state.mmChecked.has(card.dataset.path);card.classList.toggle('checked',on);if(card.getAttribute("aria-selected")!==String(on))card.setAttribute("aria-selected",String(on));}for(const row of root.querySelectorAll('tr[data-path]'))row.classList.toggle('sel-row',state.mmChecked.has(row.dataset.path));$('#mmCheckLabel').textContent='已勾选 '+state.mmChecked.size+' 个';}
function renderMasonry(rows) {
  $('#mmTableWrap').style.display='none';
  const root=$('#mmMasonry'),key=mmViewStamp(rows);
  root.style.display='grid';
  root.dataset.renderedView=state.mmView;
  // Grid and waterfall have identical markup. Never discard a populated
  // viewport (or interrupt its pending batches) just to change CSS tracks.
  if(mmViewKeys.get(root)===key && root.children.length){
    mmSyncCachedSelection(root);
    if(mmThumbScope!==root)mmStartThumbs(root);
    window.CFTModelManagement?.ensureLayout();
    return;
  }
  const viewport=$('#mmMasonryViewport'),restore=root.childElementCount?viewport.scrollTop:0;
  const version=++mmMasonryRenderVersion,base=window.CFTModelManagement?.offset()||0;
  mmViewKeys.set(root,key);
  mmCardWindow?.disconnect();
  mmCardWindow=mmWindowEnabled&&rows.length>96?createCardWindow(root):null;
  window.CFTModelManagement?.releaseCards(root.children);
  root.replaceChildren();
  window.CFTModelCards?.observeCards();
  mmStartThumbs(root);
  root.dataset.rendering='true';
  // Overlap the first small bridge read with layout. Only the observer can
  // assign image sources, so a resize, filter or page change stays safe.
  if (!restore && rows.length && mmPlan().prefetch && !document.hidden && $('#page-models.active')) {
    for(const row of rows.slice(0,4))mmThumbQueue.set(row.path,true);
    void mmPumpThumbs();
  }
  let offset=0;
  const append=()=>{
    if(version!==mmMasonryRenderVersion||state.mmView==='list')return;
    const start=performance.now(),parts=[];
    const deferred=!!mmCardWindow && offset>=24;
    do{
      if(offset>=rows.length)break;
      const row=rows[offset];
      parts.push(modelCardHtml(row,base+offset,{checked:state.mmChecked.has(row.path),deferred}));
      offset++;
    }while(parts.length<(deferred?64:24)&&performance.now()-start<3);
    const template=document.createElement('template');
    template.innerHTML=parts.join('');
    const cards=[...template.content.children];
    mmObserveThumbs(template.content);
    root.append(template.content);
    if(!deferred)window.CFTModelManagement?.observeCards(cards);
    if(mmCardWindow){
      for(const card of cards)mmCardWindow.observe(card);
    }else window.CFTModelCards?.observeCards(cards);
    root.dataset.renderedCount=String(offset);
    if(offset<rows.length){requestAnimationFrame(append);return;}
    root.dataset.rendering='false';
    window.CFTModelManagement?.ensureLayout();
    window.dispatchEvent(new Event('cft:model-layout-ready'));
    if(restore&&!viewport.scrollTop)viewport.scrollTop=restore;
  };
  append();
  $('#mmCheckLabel').textContent='已勾选 '+state.mmChecked.size+' 个';
}
async function loadMasonryThumbs(start){if(!start&&state.mmView!=='list')mmStartThumbs($('#mmMasonry'));}

// Keep the real CSS grid slots, tab order, selection and measured row spans.
// Only the expensive subtrees live in a scrolling window. Never retain a
// detached fragment of every card or read all bounding boxes on scroll.
const mmWindowEnabled=window.CFT_VIRT_DISABLE!==true&&!/[?&]novirtual=1/.test(location.search);
let mmCardWindow=null;
const mmSlotRatios=new WeakMap();
function mountModelCard(card,mountedNear=false){
  if(!card.hasAttribute('data-mm-deferred'))return;
  const i=Number(card.dataset.idx),row=state.display[i];
  if(!row||row.path!==card.dataset.path)return;
  // Keep the slot span through the first layout, until its real image
  // has a natural size. Otherwise a cold mount goes from 13 to 40 to 13.
  if(state.mmView==='masonry'&&!card.style.getPropertyValue('--mm-span')){
    card.style.setProperty('--mm-span',document.documentElement.dataset.masonryInfo==='always'?23:13);
  }
  card.innerHTML=modelCardBody(row,i);
  card.removeAttribute('data-mm-deferred');
  const saved=mmTakeThumb(row.path);
  if(saved&&!saved.isConnected&&saved.getAttribute('src')===state.coverCache.get(row.path)){
    saved.dataset.idx=String(i);
    card.querySelector('.ms-img').replaceWith(saved);
  }
  const ratio=mmSlotRatios.get(card);
  // Reserve the measured space before decode, then let the browser
  // use the intrinsic ratio without a second inline style write.
  if(ratio)card.querySelector('.ms-img').style.aspectRatio='auto '+ratio;
  window.CFTModelManagement?.observeCards([card]);
  mmObserveThumbs(card,mountedNear);
}
function unmountModelCard(card){
  if(card.hasAttribute('data-mm-deferred')||card.contains(document.activeElement))return;
  const img=card.querySelector('.ms-img'),path=card.dataset.path;
  if(!img)return;
  if(img.naturalWidth&&img.naturalHeight)mmSlotRatios.set(card,img.naturalWidth+'/'+img.naturalHeight);
  else if(img.style.aspectRatio)mmSlotRatios.set(card,img.style.aspectRatio.replace(/^auto /,''));
  img.onload=img.onerror=null;
  mmParkThumb(img,true);
  mmThumbObserver.unobserve(card);
  const nodes=mmThumbNodes.get(path);
  nodes?.delete(img);
  if(!nodes?.size){mmThumbNodes.delete(path);mmThumbQueue.delete(path);}
  window.CFTModelManagement?.releaseCards([card]);
  card.setAttribute('data-mm-deferred','');
  card.replaceChildren();
}
function createCardWindow(root){
  return new IntersectionObserver((entries,observer)=>{
    if(observer!==mmCardWindow||mmThumbScope!==root||!$('#page-models.active'))return;
    for(const entry of entries){
      if(entry.target.parentNode!==root)continue;
      // Set visibility with the slot change, not in a second callback
      // that would cascade new styles through the just-mounted subtree.
      const card=entry.target;
      if(entry.isIntersecting){
        card.dataset.modelVisible='true';
        mountModelCard(card,true);
      }else{
        unmountModelCard(card);
        card.dataset.modelVisible='false';
      }
    }
    // One pump per notification rather than per mount.
    if(mmThumbQueue.size)void mmPumpThumbs();
  },mmCardWindowMargin);
}
$('#mmMasonry').addEventListener('focusin',e=>{
  const card=e.target.closest('.ms-card');
  if(card)mountModelCard(card);
});

$("#mmViewToggle").addEventListener("click", () => {
  state.mmView = state.mmView === "masonry" ? "list" : "masonry";
  $("#mmViewToggle").textContent = state.mmView === "masonry" ? "列表视图" : "瀑布流";
  try { syncViewSeg(); } catch (e) { /* 忽略 */ }
  renderMm();
});
// Keep the card stationary during a double-click; selection feedback stays immediate.
let mmDetailClickTimer=null;
function mmCancelDetailPreview(){clearTimeout(mmDetailClickTimer);mmDetailClickTimer=null;}
function mmQueueDetailPreview(path){
  mmCancelDetailPreview();
  if (document.documentElement.dataset.hideInspector === "true") return;
  mmDetailClickTimer=setTimeout(()=>{
    mmDetailClickTimer=null;
    if ($('#page-models.active') && !document.body.classList.contains('large-model-open') &&
        document.documentElement.dataset.hideInspector !== "true") showModelDetail(path,"",{preview:true});
  },300);
}
document.addEventListener('keydown',e=>{if(e.key==='Escape')mmCancelDetailPreview();});
// 瀑布流：单击卡片打开详情；勾选走卡片角标按钮
$("#mmMasonry").addEventListener("click", (e) => {
  const favorite=e.target.closest("[data-model-favorite]");
  if(favorite){toggleModelFavorite(favorite.dataset.modelFavorite);return;}
  const chk = e.target.closest(".ms-check");
  if (chk) {
    const card = chk.closest(".ms-card");
    const r = card && state.display[Number(card.dataset.idx)];
    if (!r) return;
    if (state.mmChecked.has(r.path)) state.mmChecked.delete(r.path);
    else state.mmChecked.add(r.path);
    chk.innerHTML = state.mmChecked.has(r.path) ? '<span class="cbox on"></span>' : '<span class="cbox"></span>';
    card.classList.toggle("checked", state.mmChecked.has(r.path));
    $("#mmCheckLabel").textContent = "已勾选 " + state.mmChecked.size + " 个";
    return;
  }
  const card = e.target.closest(".ms-card");
  if (!card) return;
  if(e.detail>1){mmCancelDetailPreview();return;}
  const p = card.dataset.path;
  const cardChk = card.querySelector(".ms-check");
  if (state.mmChecked.has(p)) state.mmChecked.delete(p);
  else state.mmChecked.add(p);
  card.classList.toggle("checked", state.mmChecked.has(p));
  card.setAttribute("aria-selected",String(state.mmChecked.has(p)));state.mmSel=new Set(state.mmChecked);
  if (cardChk) cardChk.innerHTML = state.mmChecked.has(p) ? '<span class="cbox on"></span>' : '<span class="cbox"></span>';
  $("#mmCheckLabel").textContent = "已勾选 " + state.mmChecked.size + " 个";
  mmQueueDetailPreview(p);
});
$("#mmMasonry").addEventListener("contextmenu",e=>{
  const card=e.target.closest('.ms-card');if(!card)return;mmCancelDetailPreview();
  showModelContextMenu(e,state.display.find(r=>r.path===card.dataset.path));
});

// 列表：单击主体勾选并更新详情；勾选格 / Ctrl / Shift 保留独立批量选择
$("#mmTable tbody").addEventListener("click", (e) => {
  const tr = e.target.closest("tr");
  if (!tr) return;
  const path = tr.dataset.path;
  const checkboxClick=!!e.target.closest(".cell-sel");
  if(e.detail>1 && !checkboxClick){mmCancelDetailPreview();return;}
  const idx = Number(tr.dataset.idx);
  let targets = [path];
  if (e.shiftKey) {
    const base = state.mmLastSel >= 0 ? state.mmLastSel : 0;
    const a = Math.min(base, idx), b = Math.max(base, idx);
    targets = state.display.slice(a, b + 1).map((r) => r.path);
  } else if (e.ctrlKey || e.metaKey) {
    // ctrl 单击：单独切换当前行
    const cur = state.mmChecked.has(path);
    cur ? state.mmChecked.delete(path) : state.mmChecked.add(path);
    state.mmLastSel = idx;
    targets.forEach((p) => {
      const tr2 = document.querySelector('#mmTable tbody tr[data-path="' + CSS.escape(p) + '"]');
      if (tr2) tr2.classList.toggle("sel-row", state.mmChecked.has(p));
    });
    state.mmSel = new Set(state.mmChecked);
    $("#mmCheckLabel").textContent = "已勾选 " + state.mmChecked.size + " 个";
    return;
  }
  const allChecked = targets.every((p) => state.mmChecked.has(p));
  targets.forEach((p) => allChecked ? state.mmChecked.delete(p) : state.mmChecked.add(p));
  state.mmLastSel = idx;
  targets.forEach((p) => {
    const tr2 = document.querySelector('#mmTable tbody tr[data-path="' + CSS.escape(p) + '"]');
    if (tr2) {
      tr2.classList.toggle("sel-row", state.mmChecked.has(p));
      const cell2 = tr2.querySelector(".cell-sel");
      if (cell2) cell2.innerHTML = state.mmChecked.has(p) ? '<span class="cbox on"></span>' : '<span class="cbox"></span>';
    }
  });
  state.mmSel = new Set(state.mmChecked);
  $("#mmCheckLabel").textContent = "已勾选 " + state.mmChecked.size + " 个";
  if(!e.shiftKey && !checkboxClick)mmQueueDetailPreview(path);
});

// 筛选
let mmFilterTimer = null;
// 统一过滤：关键词 + 「只看有更新」
function applyMmFilter() {
  // 只有过滤条件本身变化时才让缓存键失效。
  // 以前每次调用都 ++mmFilterRevision，导致"数据没变的重复扫描"也要把
  // 362 张卡片整体重建一遍（实测卡顿 700~860ms）。
  const signature = [
    ($("#mmFilter").value || "").trim().toLowerCase(),
    state.mmTypeF, state.mmBaseF, state.mmAuthorF, state.mmFolderF, state.mmStF,
    !!state.mmPinnedOnly, !!state.mmUpdOnly,
    !!(state.cfg || {}).model_pagination, Number((state.cfg || {}).model_page_size || 0),
  ].join("\u0001");
  if (signature !== mmFilterSignature) {
    mmFavoriteSnapshot = null;
    mmFilterSignature = signature;
    ++mmFilterRevision;

  }
  const kw = $("#mmFilter").value.trim().toLowerCase();
  window.CFTModelManagement?.filterChanged();
  let rows = state.models;
  if (state.mmPinnedOnly) rows = rows.filter(r=>mmFavoriteForOrder(r.path));
  if (kw) {
    rows = rows.filter((r) =>
      (r.name || "").toLowerCase().includes(kw) ||
      (r.civitai_name || "").toLowerCase().includes(kw) ||
      (r.path || "").toLowerCase().includes(kw));
  }
  if (state.mmFolderF) {
    // 相对文件夹路径（Lora/风格）对绝对模型路径做"目录段"匹配；统一斜杠与大小写
    const _fp = String(state.mmFolderF).toLowerCase().replace(/^[\/]+|[\/]+$/g, "");
    rows = rows.filter((r) => {
      const p2 = String(r.path || "").replace(/\\/g, "/").toLowerCase();
      return p2.indexOf("/" + _fp + "/") >= 0 || p2.indexOf("/" + _fp) === p2.length - _fp.length - 1;
    });
  }
  if (state.mmTypeF) rows = rows.filter(r => String(r.type_filter || r.type || "Unknown").toLowerCase() === state.mmTypeF.toLowerCase());
  if (state.mmBaseF) rows = rows.filter((r) => String(r.base || "") === state.mmBaseF);
  if (state.mmAuthorF) rows = rows.filter((r) => String(r.author || "") === state.mmAuthorF);
  if (state.mmStF) {
    rows = rows.filter((r) => {
      if(state.mmStF==="nocover")return r.has_cover===false;
      const u = r.upd || {};
      const st = u.has_update ? "upd" : (r.upd ? (u.other_base ? "other" : "latest") : "none");
      return st === state.mmStF;
    });
  }
  state.display = rows.slice();
  // Selection belongs to the current visible result, never hidden rows.
  const visible=new Set(state.display.map(r=>r.path));
  for(const selected of [state.mmChecked,state.mmSel])for(const path of selected)if(!visible.has(path))selected.delete(path);
  state.mmLastSel=null;
  renderMm();
  fillMmBaseOptions();
  fillMmFolderOptions();
  fillMmAuthorOptions();
  $("#mmUpdOnly")?.classList.toggle("active",!!state.mmPinnedOnly);$("#mmUpdOnly")?.setAttribute("aria-pressed",String(!!state.mmPinnedOnly));
  if (state.mmPinnedOnly) setStatus(CFTI18n.t("models.pinned")+" · "+state.display.length);
}
$("#mmFilter").addEventListener("input", () => {
  clearTimeout(mmFilterTimer);
  mmFilterTimer = setTimeout(applyMmFilter, 200);
});
$("#mmFilterClear").addEventListener("click", () => { $("#mmFilter").value = ""; applyMmFilter(); });
if ($("#mmUpdOnly")) $("#mmUpdOnly").addEventListener("click", () => {
  state.mmPinnedOnly = !state.mmPinnedOnly;
  $("#mmUpdOnly").classList.toggle("active", !!state.mmPinnedOnly);
  applyMmFilter();
});

// ===== 更新检测：按钮 + 徽标 =====
function updTip(u) {
  if (!u) return "";
  const parts = ["有新版"];
  if (u.latest_name) parts.push(u.latest_name);
  if (u.latest_base) parts.push("（" + u.latest_base + "）");
  if (u.behind > 1) parts.push("· 落后 " + u.behind + " 个版本");
  parts.push("· 点击去 C 站看新版（不会自动下载）");
  return parts.join(" ");
}
let updateHistoryRequest=null;
async function ensureUpdateHistory(force=false){
  if(!force && state.mmUpdItems)return;
  if(!updateHistoryRequest){
    const inventory=state.models;
    const request=api.call('get_model_updates').then(u=>{
      if(updateHistoryRequest===request&&inventory===state.models&&u?.items)applyUpdatePayload(u);
    }).catch(()=>{}).finally(()=>{if(updateHistoryRequest===request)updateHistoryRequest=null;});
    updateHistoryRequest=request;
  }
  await updateHistoryRequest;
}
function applyUpdatePayload(u){
  if(!u||!u.items)return;
  updateHistoryRequest=null;
  applyUpdatesToRows(u.items);state.mmUpdCheckedAt=u.checked_at||0;
  state.updBatches=Array.isArray(u.batches)?u.batches.filter(b=>b&&b.id&&b.items&&typeof b.items==="object"&&!Array.isArray(b.items)):[];
  if(_updHistorical()&&!state.updBatches.some(b=>b.id===state.updBatchId)){state.updBatchId="current";state.updSel.clear();}
  window.CFTUpdates?.sync();
}
function _updHistorical(){return state.updBatchId&&state.updBatchId!=="current";}
function _updActiveItems(){
  if(_updHistorical())return state.updBatches.find(b=>b.id===state.updBatchId)?.items||{};
  if(state.updProgress?.running){const result={};for(const path of new Set([...(state.updProgress.paths||[]),...Object.keys(state.updProgress.items||{})])){const old=state.mmUpdItems?.[path]||{},row=state.models.find(r=>r.path===path)||{};result[path]=state.updProgress.items?.[path]||{model_name:old.model_name||row.civitai_name||row.name,local_name:old.local_name||row.ver,local_base:old.local_base||row.base,author:old.author||row.author,checked_at:0};}return result;}
  if(state.updBatches[0])return Object.fromEntries(Object.keys(state.updBatches[0].items).filter(path=>Object.hasOwn(state.mmUpdItems||{},path)).map(path=>[path,state.mmUpdItems[path]]));
  return state.mmUpdItems||{};
}
function applyUpdatesToRows(items) {
  if (!items) return;
  state.mmUpdItems = items;          // 供「更新」页面使用
  for (const r of state.models) {
    const it = items[r.path];
    r.upd = it || null;
  }
}
async function mmCheckUpdatesFlow(force, paths) {
  const r = await api.call("mm_check_updates", !!force, (paths && paths.length) ? paths : null);
  if (!r || !r.started) {
    if (r && r.recent) {
      const ok = await confirmBox(r.msg + "<br/><br/>要现在强制重新检查一遍吗？<br/>（约 200 个模型，需要 1~2 分钟）");
      if (ok) return mmCheckUpdatesFlow(true);
    } else {
      setStatus((r && r.msg) || "检查更新未开始");
    }
    return;
  }
  window.CFTEndfield?.signal('updates',true);state.updCheckPolling=true;state.updBatchId="current";state.updSel.clear();state.updProgress={running:true,done:0,newer:0,total:r.total||0,checked_at:r.checked_at||Date.now()/1000,paths:r.paths||paths||[],items:{}};window.CFTUpdates?.sync();if($("#page-updates.active"))renderUpdatesPage();
  setStatus("检查更新中 0/" + (r.total || "?") + " …");
  const timer = setInterval(async () => {
    const p = await api.call("get_mm_update_state");
    if (!p) return;
    window.CFTEndfield?.signal('updates',p.running);state.updProgress=p;window.CFTUpdates?.sync();
    if(p.running&&$("#page-updates.active"))renderUpdatesPage();
    if (p.running) {
      setStatus("检查更新中 " + (p.done || 0) + "/" + (p.total || 0) + " · 已发现 " + (p.newer || 0) + " 个有更新（再点一次按钮可停止）");
      ["#updCheck", "#mmCheckUpd"].forEach((sel) => {
        const b = $(sel);
        if (b) { b.textContent = sel==="#updCheck"?"停止检查":"停止检查（" + (p.done || 0) + "/" + (p.total || 0) + "）"; b.classList.add("is-busy"); }
      });
      return;
    }
    clearInterval(timer);state.updCheckPolling=false;
    ["#updCheck", "#mmCheckUpd"].forEach((sel) => {
      const b = $(sel);
      if (b) { b.textContent = "检查更新"; b.classList.remove("is-busy"); }
    });
    const wlSkip = p.wl_skipped ? "（已按白名单跳过 " + p.wl_skipped + " 个）" : "";
    setStatus((p.msg || "检查完成") + wlSkip);
    try {
      const u = await api.call("get_model_updates");
      if (u && u.items) {
        applyUpdatePayload(u);
        if (state.models.length) applyMmFilter();
        if ($("#page-updates") && $("#page-updates").classList.contains("active")) {
          renderUpdatesPage();                    // 正在「更新」页面 → 直接刷新列表
        } else {
          showUpdateResults(u.items);             // 其它页面 → 弹结果窗
        }
      }
    } catch (e) { /* 忽略 */ }
  }, 800);
}

// 检查更新结果窗口：列出「有同底模新版」的模型，每条可去 C 站
// ================= 更新页面（紧凑数据表 + 版本下拉 / 批量更新 / 白名单） =================
function _updBase(p) { return String(p || "").replace(/\\/g, "/").split("/").pop() || ""; }
function _updDir(p) { const a = String(p || "").replace(/\\/g, "/").split("/"); a.pop(); return a.join("/"); }

// 语义化版本比较：v1 < v1.1 < v1.2 < v1.10 < v2（绝不按字符串序排）
function _verKey(name) {
  const parts = String(name || "").match(/\d+|[A-Za-z]+/g) || [];
  return parts.slice(0, 10).map((p) => (/^\d+$/.test(p) ? [0, Number(p), ""] : [1, 0, p.toLowerCase()]));
}
function _verCmp(a, b) {
  const ka = _verKey(a), kb = _verKey(b);
  const n = Math.max(ka.length, kb.length);
  for (let i = 0; i < n; i++) {
    const x = ka[i] || [-1, 0, ""], y = kb[i] || [-1, 0, ""];   // 段数少的（v1）排在前（v1 < v1.1）
    if (x[0] !== y[0]) return x[0] - y[0];
    if (x[1] !== y[1]) return x[1] - y[1];
    if (x[2] !== y[2]) return x[2] < y[2] ? -1 : 1;
  }
  return 0;
}

function _updState(it) {
  if (it && it.has_update) return { k: "upd", t: _icon("alert") + "有更新", cls: "green" };
  if (it && it.other_base) return { k: "other", t: _icon("layers") + "仅换底模", cls: "mut" };
  if (it && it.unknown) return { k: "unknown", t: _icon("info") + "无法判定", cls: "gray" };
  if (it && !it.checked_at) return { k: "todo", t: _icon("info") + "未检查", cls: "gray" };
  return { k: "latest", t: _icon("check") + "已是最新", cls: "blue" };
}

// 更新页状态选项卡：与列表徽章共用同一套状态色令牌；再点当前项 = 取消筛选
const UPD_ST_DEF = [["", "全部"], ["upd", "有更新"], ["latest", "已是最新"], ["other", "仅换底模"], ["unknown", "无法判定"], ["todo", "未检查"]];
function renderUpdTabs(baseRows) {
  const host = $("#updTabs");
  if (!host) return;
  const cnt = { "": (baseRows || []).length };
  (baseRows || []).forEach((x) => { const k = _updState(x.it).k; cnt[k] = (cnt[k] || 0) + 1; });
  host.innerHTML = UPD_ST_DEF.map(([k, t]) => {
    const on = state.updState === k ? " on" : "";
    const dot = k ? '<span class="dot ' + k + '"></span>' : "";
    return '<button type="button" class="upd-tab' + on + '" data-st="' + k + '" role="tab" aria-selected="' + (on ? "true" : "false") + '">' +
      dot + t + ' <span class="n">' + (cnt[k] || 0) + "</span></button>";
  }).join("");
  host.querySelectorAll(".upd-tab").forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.st || "";
    state.updState = (state.updState === k) ? "" : k;   // 再点当前筛选 = 取消
    state.updPage = 1;
    renderUpdatesPage();
  }));
}

// 该行的「可选版本」清单：优先用后端 ver_list（含当前/推荐），老缓存退化到只知最新版
function _updVers(x) {
  const it = x.it || {};
  let vl = (it.ver_list || []).slice();
  if (!vl.length && it.has_update) {
    vl = [{ id: String(it.latest_version || ""), name: it.latest_name || ("ID " + (it.latest_version || "?")),
            date: String(it.latest_date || "").slice(0, 10), current: false }];
  }
  vl.sort((a, b) => _verCmp(b.name, a.name));          // 语义化倒序：v3, v1.1, v1, v0.9
  const rec = it.has_update ? String(it.latest_version || "") : "";
  return { list: vl, rec };
}

// 版本选择控件：Metro 直角按钮 + 门户菜单（列出全部同底模版本）
function vselHtml(x, list, rec, sel, selEntry) {
  const cur = String(x.path);
  const label = selEntry ? ((String(selEntry.id) === String(rec) ? '<span class="v-star">★</span> ' : "") + esc(selEntry.name || sel)) : "选择版本";
  const items = list.map((v) => {
    const isRec = String(v.id) === String(rec);
    const isCur = !!v.current;
    return '<div class="vitem' + (String(v.id) === String(sel) ? " on" : "") + '" data-vpath="' + esc(cur) + '" data-vid="' + esc(v.id) + '">' +
      '<span class="v-name">' + (isRec ? '<span class="v-star">★</span> ' : "") + esc(v.name || ("ID " + v.id)) +
      (isCur ? '<span class="v-cur">当前版本</span>' : "") + "</span>" +
      '<span class="v-date">' + esc(String(v.date || "").slice(0, 10)) + "</span></div>";
  }).join("");
  const site = x.it && x.it.url
    ? '<div class="mm-sep-h"></div><div class="vitem vopen" data-vsite="' + esc(x.it.url) + '">打开 C 站查看全部版本 →</div>'
    : "";
  return '<span class="btn-group vsel-wrap">' +
    '<button class="vsel-btn" data-vsel="' + esc(cur) + '" data-tip="选择要更新到的版本（推荐版本默认选中）">' +
    '<span class="vsel-label">' + label + '</span>' + _icon("chevron-down") + "</button>" +
    '<div class="mm-menu vmenu">' + items + site + "</div></span>";
}

function _updRowHtml(x) {
  const it = x.it || {};
  const historical=_updHistorical();
  const st = _updState(it);
  const isUpd = !!it.has_update;
  const { list, rec } = _updVers(x);
  const sel = state.updPick[x.path] || rec || (list.length ? String(list[0].id) : "");
  const selEntry = list.find((v) => String(v.id) === String(sel)) || null;
  const curName = it.local_name || "";
  const date = String(it.latest_date || it.local_date || "").slice(0, 10);

  // 版本清单直接由 vselHtml() 渲染（自定义门户菜单，列出全部版本）

  // 降级判断：选中的版本比当前版本旧（按发布日期；没有日期就用语义化版本名兜底）
  const curEntry = list.find((v) => v.current) || null;
  const selIsCurrent = !!(selEntry && selEntry.current);
  let isDown = false;
  if (selEntry && !selIsCurrent) {
    const sd = selEntry.date || "", cd = (curEntry && curEntry.date) || "";
    if (sd && cd) isDown = sd < cd;
    else if (selEntry.name && curName) isDown = _verCmp(selEntry.name, curName) < 0;
  }
  const actLabel = isDown ? "降级" : "更新";
  const actTip = isDown
    ? "回退到这一版（比你当前用的旧）：新版会下到旧版所在文件夹；当前这份文件保留或删除由设置决定"
    : "下载这一版到旧版所在文件夹；旧版保留或删除由设置决定";
  return '<tr class="' + (state.updSel.has(x.path) ? "is-sel" : "") + (isUpd ? "" : " is-flat") + '" data-path="' + esc(x.path) + '" data-mid="' + esc(it.model_id || "") +
    '" data-mname="' + esc(it.model_name || "") + '" data-update-state="'+st.k+'">' +
    '<td class="c-info"><div class="upd-info">' +
      '<img class="dd-thumb upd-thumb" data-path="' + esc(x.path) + '" alt=""/>' +
      '<div class="upd-meta">' +
        '<div class="upd-nm" data-tip="' + esc(it.model_name || _updBase(x.path)) + '">' + esc(it.model_name || _updBase(x.path)) + "</div>" +
        '<div class="upd-sub2">' + (it.author ? "作者：" + esc(it.author) + " ｜ " : "") + (it.local_base ? "底模：" + esc(it.local_base) : "") + (it.model_type ? " ｜ " + esc(it.model_type) : "") + "</div>" +
        '<div class="upd-sub2 upd-dim file-subpath" data-tip="' + esc(x.path) + '">' + esc(_updBase(x.path)) + " ｜ " + esc(_updDir(x.path)) + "</div>" +
      "</div></div></td>" +
    '<td class="c-cur"><span class="ver-badge" data-tip="' + esc(it.local_name || "") + '">' + esc(curName || "未知") + "</span>" +
      (!curName && it.local_version ? '<div class="upd-dim upd-id">ID ' + esc(it.local_version) + "</div>" : "") + "</td>" +
    '<td class="c-ver">' + (list.length ? (historical?'<span class="upd-past-version">'+esc(selEntry?.name||sel)+'</span>':vselHtml(x, list, rec, sel, selEntry)) : '<span class="upd-dim">—</span>') + "</td>" +
    '<td class="c-date">' + esc(date || "—") + "</td>" +
    '<td class="c-st"><span class="st-badge ' + st.cls + '">' + st.t + "</span></td>" +
    '<td class="c-act"><div class="upd-acts2">' +
      ((!historical && !selIsCurrent && sel) ? '<button class="btn btn-tiny upd-go' + (isDown ? " is-down" : " btn-primary") + '" data-path="' + esc(x.path) + '" data-vid="' + esc(sel) + '" data-tip="' + actTip + '">' + actLabel + "</button>" : "") +
      (it.url ? '<a href="#" class="upd-site" data-url="' + esc(it.url) + '" data-tip="在浏览器打开 C 站页面"><img class="thumb upd-cov" data-path="' + esc(x.path) + '" alt=""/></a>' : "") +
      '<button type="button" class="icon-btn upd-detail" aria-label="查看模型信息" data-path="' + esc(x.path) + '">' + _icon('info') + '</button>' +
      '<button type="button" class="icon-btn upd-more" aria-label="更多模型操作" data-path="' + esc(x.path) + '" data-tip="更多：打开文件夹 / 复制路径 / 不再提醒">···</button>' +
    "</div></td></tr>";
}

function _updLibraryRows() {
  const items = _updActiveItems();
  if(state.updResultsCleared&&!Object.keys(items).length)return [];
  if(_updHistorical()||state.updBatches.length||state.updProgress?.running)return Object.entries(items).map(([path,it])=>({path,it}));
  const union = Object.assign({}, items);
  for (const r of (state.models || [])) {         // 扫到、有 C 站信息、但还没检查过的 → 补一条「未检查」行
    if (r && r.path && r.modelId && !union[r.path]) {
      union[r.path] = { model_name: r.civitai_name || "", local_name: r.versionName || "",
                        local_base: r.base || "", model_type: r.type || "", author: r.author || "" };
    }
  }
  return Object.entries(union).map(([path, it]) => ({ path, it: it || {} }));
}
function _updFilterRows() {
  let rows = _updLibraryRows();
  const q = String(state.updQ || "").trim().toLowerCase();
  if (state.updBase) rows = rows.filter((x) => String(x.it.local_base || "") === state.updBase);
  if (q) rows = rows.filter((x) => ((x.it.model_name || "") + " " + x.path + " " + (x.it.local_name || "") + " " + (x.it.author || "")).toLowerCase().includes(q));
  renderUpdTabs(rows);                                                    // 计数：底模/搜索过滤后、状态过滤前的行
  if (state.updState) rows = rows.filter((x) => _updState(x.it).k === state.updState);
  const sk = state.updSortKey || "date";
  const rev = !!state.updSortRev;
  // 各列默认方向：date/ver 默认"新的多者在前"(降序)，其余默认升序
  // 说明：比较器一律按升序写，rev=true 时才 reverse()
  const ST_RANK = { upd: 0, other: 1, unknown: 2, todo: 3, latest: 4 };   // 有更新在前
  const cmp = (a, b) => {
    if (sk === "name") {
      const x = String(a.it.model_name || _updBase(a.path)), y = String(b.it.model_name || _updBase(b.path));
      return x.localeCompare(y, "zh") || String(a.path).localeCompare(b.path);
    }
    if (sk === "cur") {
      return _verCmp(String(a.it.local_name || ""), String(b.it.local_name || "")) || String(a.path).localeCompare(b.path);
    }
    if (sk === "ver") {
      const x = (a.it.ver_list || []).length, y = (b.it.ver_list || []).length;
      return (x - y) || String(a.path).localeCompare(b.path);          // 升序；"多的在前"是默认方向(rev)
    }
    if (sk === "state") {
      return (ST_RANK[_updState(a.it).k] ?? 9) - (ST_RANK[_updState(b.it).k] ?? 9)
        || String(a.path).localeCompare(b.path);
    }
    const x = String(a.it.latest_date || a.it.local_date || ""), y = String(b.it.latest_date || b.it.local_date || "");
    return x.localeCompare(y) || String(a.path).localeCompare(b.path);  // 升序；"新的在前"是默认方向(rev)
  };
  rows.sort(cmp);
  if (rev) rows.reverse();
  return rows;
}

function _updPagerHtml(pages, page) {
  if (pages <= 1) return "";
  const btn = (p, label, dis) => '<button class="pg' + (p === page ? " on" : "") + '" data-p="' + p + '"' + (dis ? " disabled" : "") + ">" + label + "</button>";
  const out = [btn(page - 1, "‹", page <= 1)];
  const win = [];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - page) <= 1) win.push(p);
    else if (win[win.length - 1] !== "…") win.push("…");
  }
  win.forEach((p) => { out.push(p === "…" ? '<span class="pg-dot">…</span>' : btn(p, p, false)); });
  out.push(btn(page + 1, "›", page >= pages));
  return out.join("");
}

async function renderUpdatesPage() {
  const tbody = $("#updTbody");
  if (!tbody) return;
  if (!state.mmUpdItems) await ensureUpdateHistory();
  const items = state.mmUpdItems || {};
  const all = _updFilterRows();
  const visible=new Set(all.map(x=>x.path));for(const p of state.updSel)if(!visible.has(p)||_updHistorical())state.updSel.delete(p);
  const per = Number(state.updPer || 50);
  const pages = Math.max(1, Math.ceil(all.length / per));
  state.updPage = Math.min(Math.max(1, state.updPage || 1), pages);
  const pageRows = all.slice((state.updPage - 1) * per, state.updPage * per);

  // 底模下拉
  const bases = Array.from(new Set(_updLibraryRows().map(x=>x.it).map((it) => String((it || {}).local_base || "")).filter(Boolean))).sort();
  const bsel = $("#updBase");
  if (bsel) bsel.innerHTML = '<option value="">全部底模</option>' + bases.map((b) => '<option value="' + esc(b) + '"' + (b === state.updBase ? " selected" : "") + ">" + esc(b) + "</option>").join("");

  // 顶部统计
  const nUpd = Object.values(_updActiveItems()).filter((it) => it && it.has_update).length;
  const ca = state.mmUpdCheckedAt ? new Date(state.mmUpdCheckedAt * 1000).toLocaleString() : "还没检查过";
  const libraryTotal=_updLibraryRows().length;
  const cnt = $("#updCount");
  if (cnt) cnt.innerHTML = "可更新 <b class=\"warn\">" + nUpd + "</b> ｜ 共 " + libraryTotal + " 个 ｜ 上次检查 " + esc(ca);

  // 表体 + 空态
  const empty = $("#updEmpty");
  if (!all.length) {
    tbody.innerHTML = "";
    if (empty) {
      empty.style.display = "block";
      empty.textContent = _updLibraryRows().length
        ? "当前筛选下没有匹配条目，可清空搜索或切回「全部」。"
        : state.updProgress?.running ? "本批检查正在进行，结果会逐项显示。"
        : _updHistorical() ? "该批次没有仍在当前模型目录中的记录。历史快照不会触发下载。"
        : state.updBatches.length ? "本批没有可展示的版本记录。可能已停止、请求失败或来源未返回版本；可重新检查。"
        : "还没有检查结果，点击顶部「检查更新」开始；不会自动下载模型。";
    }
  } else {
    if (empty) empty.style.display = "none";
    // Polling must not destroy a pressed button, cover hover, or an open version menu.
    const existing=new Map([...tbody.children].map(row=>[row.dataset.path,row]));
    const desired=new Set(pageRows.map(x=>x.path));
    for(const row of [...tbody.children])if(!desired.has(row.dataset.path)){row.querySelectorAll('.vsel-wrap').forEach(box=>box._menu?.remove());row.remove();}
    let cursor=tbody.firstElementChild;
    for(const item of pageRows){
      const html=_updRowHtml(item),signature=html.replace(/class="(?:is-sel)?( is-flat)?"/,'class="$1"');let row=existing.get(item.path);
      if(!row||row._updateHtml!==signature){
        const interacting=row&&(row.matches(':hover')||row.contains(document.activeElement)||row.querySelector('.vsel-wrap.open,.upd-go:disabled'));
        if(!interacting){const t=document.createElement('template');t.innerHTML=html;const next=t.content.firstElementChild;next._updateHtml=signature;if(row){row.querySelectorAll('.vsel-wrap').forEach(box=>box._menu?.remove());row.replaceWith(next);}else tbody.append(next);if(cursor===row)cursor=next;row=next;_updBind(row);}
      }
      row.classList.toggle('is-sel',state.updSel.has(item.path));row.setAttribute('aria-selected',String(state.updSel.has(item.path)));
      if(!state.updProgress?.running&&row!==cursor)tbody.insertBefore(row,cursor);
      cursor=row.nextElementSibling;
    }
    loadUpdThumbs();
  }

  // 表头排序指示
  try {
    const sk2 = state.updSortKey || "date", rv = !!state.updSortRev;
    document.querySelectorAll("#updTable thead th.sortable").forEach((th) => {
      const on = th.dataset.key === sk2;
      th.classList.toggle("on", on);
      const sp = th.querySelector(".th-sort");
      if (sp) sp.textContent = on ? (rv ? " ▼" : " ▲") : "";
    });
    const sel = $("#updSort");
    if (sel) {
      const map = { date: "date", name: "name", state: "state" };
      if (map[sk2]) sel.value = map[sk2];
    }
  } catch (e) { /* 忽略 */ }

  // 底栏
  const st1 = $("#updStat");
  if (st1) st1.textContent = "共 " + all.length + " 个模型" + (all.length !== libraryTotal ? "（筛选中，总 " + libraryTotal + "）" : "");
  _updSyncSel();
  const pg = $("#updPager");
  if (pg) pg.innerHTML = _updPagerHtml(pages, state.updPage);
  window.CFTUpdates?.sync();
}

function _updSyncSel() {
  const n = state.updSel.size;
  const el = $("#updSelInfo");
  if (el) el.innerHTML = "已选 <b>" + n + "</b> 个";
  const b = $("#updDlSel");
  if (b) { (b.querySelector(".ef-action-caption") || b).textContent = n ? "批量更新（" + n + "）" : "批量更新"; b.disabled = !n||!!_updHistorical(); }
  const allCk = $("#updAll");
  if (allCk) {
    allCk.disabled=!!_updHistorical();
    const boxes = Array.from(document.querySelectorAll("#updTbody .upd-cb"));
    const on = boxes.filter((c) => c.checked).length;
    allCk.checked = boxes.length > 0 && on === boxes.length;
    allCk.indeterminate = on > 0 && on < boxes.length;
  }
}

// 下拉换版本时实时重算按钮：更新到 X / 降级到 X；选回当前版本则隐藏按钮
function _updSyncRowButton(tr, path, vid) {
  const it = (state.mmUpdItems || {})[path] || {};
  const { list } = _updVers({ path, it });
  const e = list.find((x) => String(x.id) === String(vid)) || null;
  const cur = list.find((x) => x.current) || null;
  const isCur = !!(e && e.current);
  let isDown = false;
  if (e && !isCur) {
    const sd = e.date || "", cd = (cur && cur.date) || "";
    if (sd && cd) isDown = sd < cd;
    else if (e.name && it.local_name) isDown = _verCmp(e.name, it.local_name) < 0;
  }
  let btn = tr.querySelector(".upd-go");
  if (isCur || !e) { if (btn) btn.remove(); return; }
  if (!btn) {
    const acts = tr.querySelector(".upd-acts2");
    if (!acts) return;
    btn = document.createElement("button");
    btn.className = "btn btn-tiny upd-go";
    btn.dataset.path = path;
    acts.insertBefore(btn, acts.firstChild);
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const oldTxt = btn.textContent;
      btn.disabled = true;
      btn.textContent = "加入队列…";
      const r = await api.call("mm_download_version", btn.dataset.path, btn.dataset.vid);
      btn.textContent = (r && r.ok) ? "已加入" : ((r && r.msg) || "失败");
      setStatus((r && r.msg) || "");
      setTimeout(() => { btn.disabled = false; btn.textContent = oldTxt; }, 1800);
    });
  }
  btn.dataset.vid = vid;
  btn.textContent = isDown ? "降级" : "更新";
  btn.title=(isDown?"降级到 ":"更新到 ")+(e.name||vid);
  btn.classList.toggle("is-down", isDown);
  btn.classList.toggle("btn-primary", !isDown);
}

function _updBind(tbody) {
  (tbody.matches('tr[data-path]')?[tbody]:tbody.querySelectorAll('tr[data-path]')).forEach(tr=>{
    const info=tr.querySelector('.upd-info');if(!info)return;
    info.tabIndex=0;info.setAttribute('role','button');info.setAttribute('aria-label','选择模型');
    const open=()=>showModelDetail(tr.dataset.path);
    const toggle=()=>{if(_updHistorical())return;const path=tr.dataset.path;state.updSel.has(path)?state.updSel.delete(path):state.updSel.add(path);tr.classList.toggle('is-sel',state.updSel.has(path));tr.setAttribute('aria-selected',String(state.updSel.has(path)));_updSyncSel();};
    tr.addEventListener('click',e=>{if(e.target.closest('button,a,input,select,.vbox'))return;toggle();});
    info.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();toggle();}});
  });

  tbody.querySelectorAll(".upd-cb").forEach((cb) => cb.addEventListener("change", () => {
    const p = cb.dataset.path;
    if (cb.checked) state.updSel.add(p); else state.updSel.delete(p);
    const tr = cb.closest("tr");
    if (tr) tr.classList.toggle("is-sel", cb.checked);
    _updSyncSel();
  }));
  tbody.querySelectorAll(".upd-vsel").forEach((sel) => sel.addEventListener("change", () => {
    const p = sel.dataset.path;
    const it = (state.mmUpdItems || {})[p] || {};
    const v = sel.value;
    if (v === "__site") {
      api.call("open_url", it.url || "");
      sel.value = state.updPick[p] || String(it.latest_version || "");
      return;
    }
    state.updPick[p] = v;
    const tr2 = sel.closest("tr");
    if (tr2) _updSyncRowButton(tr2, p, v);
  }));
  tbody.querySelectorAll(".upd-go").forEach((b) => b.addEventListener("click", async (e) => {
    e.stopPropagation();
    const old = b.textContent;
    b.disabled = true;
    b.textContent = "加入队列…";
    const r = await api.call("mm_download_version", b.dataset.path, b.dataset.vid);
    b.textContent = (r && r.ok) ? "已加入" : ((r && r.msg) || "失败");
    setStatus((r && r.msg) || "");
    setTimeout(() => { b.disabled = false; b.textContent = old; }, 1800);
  }));
  tbody.querySelectorAll(".chip-go, .upd-site").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault();
    if (a.dataset.url) api.call("open_url", a.dataset.url);
  }));
  tbody.querySelectorAll('.upd-detail').forEach(b=>b.addEventListener('click',e=>{e.stopPropagation();showModelDetail(b.dataset.path);}));
  tbody.querySelectorAll(".upd-more").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    _updCtxMenu(b.dataset.path, b);
  }));
  (tbody.matches("tr")?[tbody]:tbody.querySelectorAll("tr")).forEach((tr) => tr.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    _updCtxMenu(tr.dataset.path, null, e.clientX, e.clientY);
  }));
}

function _updCtxMenu(path, anchor, cx, cy) {
  const it = _updActiveItems()[path] || {};
  state.updCtxPath = path;
  const menu = $("#ctxMenu");
  document.body.append(menu);
  menu.innerHTML =
    '<button type="button" class="ctx-item" data-act="upd_detail">查看模型信息</button>' +
    (!_updHistorical() && it.has_update ? '<button type="button" class="ctx-item" data-act="upd_dl" data-tip="把下拉里选中的版本加入下载队列">更新到选中版本</button>' : "") +
    '<button type="button" class="ctx-item" data-act="upd_wl" data-tip="以后不再提示这个模型的更新（按模型记入白名单；对已最新的模型也有效）">不再提醒更新（加入白名单）</button>' +
    (it.url ? '<button type="button" class="ctx-item" data-act="upd_site2" data-tip="在浏览器打开 C 站页面">打开 C 站页面</button>' : "") +
    '<button type="button" class="ctx-item" data-act="upd_folder" data-tip="打开资源管理器并选中该文件">打开所在文件夹</button>' +
    '<button type="button" class="ctx-item" data-act="upd_copy" data-tip="复制文件完整路径">复制文件路径</button>';
  if(_updHistorical())menu.querySelector('[data-act="upd_wl"]')?.remove();
  menu.style.display = "block";
  const zf = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    menu.style.left = (r.left / zf) + "px";
    menu.style.top = ((r.bottom + 4) / zf) + "px";
  } else {
    menu.style.left = ((cx || 0) / zf) + "px";
    menu.style.top = ((cy || 0) / zf) + "px";
  }
  const mr = menu.getBoundingClientRect();
  if (mr.right > window.innerWidth) menu.style.left = Math.max(8, (window.innerWidth - mr.width - 8) / zf) + "px";
  if (mr.bottom > window.innerHeight) menu.style.top = Math.max(8, (window.innerHeight - mr.height - 8) / zf) + "px";
}

$("#ctxMenu").addEventListener("click", async (e) => {
  const item = e.target.closest("[data-act^=upd_]");
  if (!item) return;
  $("#ctxMenu").style.display = "none";
  const p = state.updCtxPath || "";
  const it = _updActiveItems()[p] || {};
  const act = item.dataset.act;
  if (act === "upd_detail") {
    showModelDetail(p);
  } else if (act === "upd_dl") {
    if(_updHistorical())return;
    const { rec } = _updVers({ path: p, it });
    const vid = state.updPick[p] || rec;
    const r = await api.call("mm_download_version", p, vid);
    setStatus((r && r.msg) || "");
  } else if (act === "upd_wl") {
    if(_updHistorical())return;
    const r = await api.call("add_update_whitelist", it.model_id || "", it.model_name || "");
    setStatus((r && r.msg) || "已加入白名单");
    if (state.mmUpdItems) delete state.mmUpdItems[p];
    state.updSel.delete(p);
    for (const rw of state.models) if (rw.path === p) rw.upd = null;
    renderUpdatesPage();
    renderMm();
  } else if (act === "upd_site2") { if (it.url) api.call("open_url", it.url); }
  else if (act === "upd_folder") {
    const r = JSON.parse(await api.call("open_in_folder", p) || "{}");
    setStatus((r && r.ok) ? "已打开所在文件夹" : ((r && r.msg) || "文件不存在或已被移动"));
  } else if (act === "upd_copy") {
    await window.__copyText(p);
    setStatus("路径已复制: " + p);
  }
});

// 批量更新：逐条按各自下拉选中的版本入队（每条几百毫秒，带进度）
async function updBatchDownload(paths) {
  if(!state.mmUpdItems)await ensureUpdateHistory();
  if(_updHistorical()){setStatus("历史批次只读，请切回当前批次下载更新");return;}
  const items = state.mmUpdItems || {};
  const picks = [];
  (paths || []).forEach((p) => {
    const it = items[p] || {};
    if (!it.has_update) return;
    const { rec } = _updVers({ path: p, it });
    picks.push({ path: p, vid: state.updPick[p] || rec, name: it.model_name || _updBase(p) });
  });
  if (!picks.length) { setStatus("勾选的条目里没有「有更新」的（先点「检查更新」）"); return; }
  const keepTxt = (state.cfg && state.cfg.update_keep_old === "delete") ? "旧版将移入回收站" : "旧版保留";
  const ok = await confirmBoxRaw(
    "将把以下 <b>" + picks.length + "</b> 个模型更新到各自选择的版本（新版下到旧版所在文件夹）：<br/>" +
    '<div class="dedup-dir" style="max-height:200px;overflow:auto">' +
    picks.slice(0, 40).map((x) => "· " + esc(x.name) + " → " + esc(((_updVers({ path: x.path, it: items[x.path] }).list.find((v) => String(v.id) === String(x.vid)) || {}).name) || x.vid)).join("<br/>") +
    (picks.length > 40 ? "<br/>… 等 " + picks.length + " 个" : "") + "</div>" +
    '<div class="dedup-dir">' + keepTxt + "（设置里可改）。</div>",
    "确认批量更新");
  if (!ok) return;
  if (ok.root) ok.root.remove();          // 关掉确认框（confirmBoxRaw 只收遮罩，内容框要调用方自己收）
  const btn = $("#updDlSel");
  if (state.updBatchBusy) return;
  state.updBatchBusy = true;
  if (btn) btn.disabled = true;
  let done = 0, skip = 0, fail = 0;
  for (const x of picks) {
    setStatus("批量更新 " + (done + skip + fail + 1) + "/" + picks.length + "：" + x.name);
    try {
      const r = await api.call("mm_download_version", x.path, x.vid);
      if (r && r.ok) done++;
      else if (r && r.skipped) skip++;
      else fail++;
    } catch (e) { fail++; }
  }
  state.updBatchBusy = false;
  if (btn) btn.disabled = false;
  setStatus("批量更新完成：入队 " + done + " 个" + (skip ? "，跳过 " + skip + " 个（已在队列或已存在）" : "") +
            (fail ? "，失败 " + fail + " 个" : "") + " —— 已跳到「下载管理」");
  renderUpdatesPage();
  switchPage("dlmanager");                // 自动跳到下载管理页看进度
  if (typeof dlRefresh === "function") dlRefresh();
}

// 批量忽略（加入更新白名单）
async function updBatchIgnore(paths) {
  const items = state.mmUpdItems || {};
  const list = (paths || []).filter((p) => (items[p] || {}).model_id);
  if (!list.length) { setStatus("没有可忽略的条目"); return; }
  const ok = await confirmBoxRaw("把选中的 <b>" + list.length + "</b> 个模型加入<b>更新白名单</b>？<br/>以后检查更新会直接跳过它们（可在「白名单」里移出）。", "不再提醒更新");
  if (!ok) return;
  if (ok.root) ok.root.remove();          // 关掉确认框
  let n = 0;
  for (const p of list) {
    const it = items[p] || {};
    try { await api.call("add_update_whitelist", it.model_id || "", it.model_name || ""); n++; } catch (e) { /* 单个失败继续 */ }
    if (state.mmUpdItems) delete state.mmUpdItems[p];
    state.updSel.delete(p);
  }
  setStatus("已忽略 " + n + " 个模型的更新提醒");
  renderUpdatesPage();
  renderMm();
}

async function updWhitelistDialog(){return window.CFTUpdateWhitelist?.open();}

// 工具栏 / 底栏交互（一次性绑定）
$('#updSync').addEventListener('click',async()=>{
 const button=$('#updSync');button.disabled=true;setStatus('正在同步本地模型与更新记录…');
 try{
  const r=await api.call('sync_local_model_updates');
  if(r?.ok){state.models=JSON.parse(await api.call('get_scan_rows')||'[]');const u=await api.call('get_model_updates');applyUpdatePayload(u||{items:{}});applyMmFilter();state.updPage=1;await renderUpdatesPage();}
  setStatus(r?.msg||'同步未返回结果');
 }catch(_){setStatus('同步失败，原更新记录保留');}finally{button.disabled=false;}
});
if ($("#updCheck")) $("#updCheck").addEventListener("click", async () => {
  const st = await api.call("get_mm_update_state").catch(() => null);
  if (st && st.running) {                       // 正在检查 → 再点一次 = 停止
    const r = await api.call("cancel_mm_op");
    setStatus((r && r.msg) || "已请求停止检查");
    return;
  }
  const sel = [...state.updSel];                // 有勾选 → 只检查勾选的这几个
  if (sel.length) { setStatus("只检查勾选的 " + sel.length + " 个模型…"); mmCheckUpdatesFlow(true, sel); return; }
  state.updResultsCleared=false;mmCheckUpdatesFlow(false);
});
if ($("#updWl")) $("#updWl").addEventListener("click", updWhitelistDialog);
if ($("#updDlSel")) $("#updDlSel").addEventListener("click", () => updBatchDownload([...state.updSel]));
if ($("#updAll")) $("#updAll").addEventListener("change", (e) => {
  const on = e.target.checked;
  document.querySelectorAll("#updTbody .upd-cb").forEach((cb) => {
    cb.checked = on;
    const p = cb.dataset.path;
    if (on) state.updSel.add(p); else state.updSel.delete(p);
    const tr = cb.closest("tr");
    if (tr) tr.classList.toggle("is-sel", on);
  });
  _updSyncSel();
});
if ($("#updSearch")) {
  let tmr = null;
  $("#updSearch").addEventListener("input", (e) => {
    clearTimeout(tmr);
    const v = e.target.value;
    tmr = setTimeout(() => { state.updQ = v; state.updPage = 1; renderUpdatesPage(); }, 200);
  });
}
if ($("#updBase")) $("#updBase").addEventListener("change", (e) => { state.updBase = e.target.value; state.updPage = 1; renderUpdatesPage(); });
// 状态筛选已改为 #updTabs 选项卡（点击逻辑在 renderUpdTabs 内绑定）
if ($("#updSort")) $("#updSort").addEventListener("change", (e) => { state.updSortKey = e.target.value; state.updSortRev = (e.target.value === "date"); state.updPage = 1; renderUpdatesPage(); });   // 下拉只有 时间/名称/状态，方向与表头一致
if ($("#updPer")) $("#updPer").addEventListener("change", (e) => { state.updPer = Number(e.target.value) || 50; state.updPage = 1; renderUpdatesPage(); });
// 表头点击排序：同一列再点一次切换升/降序
(function bindUpdHeaderSort() {
  const thead = document.querySelector("#updTable thead");
  if (!thead) return;
  thead.addEventListener("click", (e) => {
    const th = e.target.closest("th.sortable");
    if (!th) return;
    const key = th.dataset.key || "";
    if (!key) return;
    const DEF_REV = { date: true, ver: true };    // 这两列默认"新的/多者在前"
    if (state.updSortKey === key) state.updSortRev = !state.updSortRev;
    else {
      state.updSortKey = key;
      state.updSortRev = !!DEF_REV[key];
    }
    state.updPage = 1;
    renderUpdatesPage();
  });
})();

if ($("#updPager")) $("#updPager").addEventListener("click", (e) => {
  const b = e.target.closest("button.pg");
  if (!b || b.disabled) return;
  state.updPage = Number(b.dataset.p) || 1;
  renderUpdatesPage();
});

// 纯提示弹窗：只有一个「知道了」，点它就关（修"关不掉的弹窗"）
function infoBox(html, title) {
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog";
  dlg.style.width = "560px";
  dlg.innerHTML =
    '<div class="rd-title">' + (title || "提示") + '<span class="dlg-x" id="ibX" title="关闭（Esc）">' + _icon("x") + "</span></div>" +
    '<div class="ib-body" style="font-size:calc(13px * var(--type-scale, 1));color:var(--text);line-height:1.7">' + html + "</div>" +
    '<div class="rd-actions"><button class="btn btn-primary" id="ibOk">知道了</button></div>';
  const onKey = (e) => { if (e.key === "Escape") close(); };
  const close = () => { document.removeEventListener("keydown", onKey); CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); };
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  document.addEventListener("keydown", onKey);
  mask.addEventListener("click", close);
  const ok = dlg.querySelector("#ibOk");
  if (ok) ok.addEventListener("click", close);
  const bx = dlg.querySelector("#ibX");
  if (bx) bx.addEventListener("click", close);
  mask.addEventListener("click", close);
  return close;
}

async function showUpdateResults(items) {
  const rows = Object.entries(items || {}).filter(([, it]) => it && it.has_update);
  const others = Object.entries(items || {}).filter(([, it]) => it && it.other_base);
  if (!rows.length && !others.length) { setStatus("检查完成：没有发现有更新的模型 "); return; }
  const dlg = document.createElement("div");
  dlg.className = "rd-mask";
  const box = document.createElement("div");
  box.className = "rename-dialog";
  box.style.width = "700px";
  const rowHtml = (r) => {
    const it = r[1];
    const nm = r[0].replace(/\\/g, "/").split("/").pop();
    return '<div class="cf-row"><img class="dd-thumb" data-path="' + esc(r[0]) + '" alt=""/>' +
      '<div class="dd-text"><b>' + esc(nm) + "</b>" +
      (it.has_update
        ? ' <span style="color:var(--warn,#d29922)">有新版</span>'
        : ' <span style="color:var(--text-dim)">换底模（未计入）</span>') +
      '<div class="dedup-dir">你本地：' + esc(it.local_base || "-") + " ｜ " +
      (it.has_update ? "同底模最新：" : "最新版：") + esc(it.latest_base || "-") +
      (it.latest_name ? " · " + esc(it.latest_name) : "") +
      (it.latest_date ? " · " + esc(String(it.latest_date).slice(0, 10)) : "") +
      (it.behind > 1 ? " · 落后 " + it.behind + " 个版本" : "") +
      (it.unknown ? esc(it.msg || "") : "") + "</div>" +
      (it.has_update && (it.newer_list || []).length
        ? '<div class="upd-t3">更新后可用：' + it.newer_list.map((v) =>
            '<span class="upd-chip"><a href="#" class="chip-go" data-url="' + esc(v.url || "") + '">' + esc(v.name || v.id) +
            (v.date ? ' <i>' + esc(v.date) + "</i>" : "") + '</a><a href="#" class="chip-dl" data-path="' + esc(r[0]) +
            '" data-vid="' + esc(v.id) + '" data-tip="只下载这一版"></a></span>').join(" ") + "</div>"
        : "") +
      (it.url ? '<a href="#" class="dd-link" data-url="' + esc(it.url) + '">去 C 站看新版</a>' : "") +
      (it.has_update ? ' <button class="btn btn-tiny upd-one" data-path="' + esc(r[0]) + '">更新</button>' : "") +
      "</div></div>";
  };
  box.innerHTML =
    '<div class="rd-title">检查更新：' + rows.length + " 个模型有同底模新版" + (others.length ? "（另有 " + others.length + " 个只换了底模）" : "") + "</div>" +
    '<div class="dd-hint">只列出「<b>和你所用底模相同</b>」的新版本；换了底模的（如 Anima→Krea）单列在下面，<b>不算更新</b>。' +
    "点 去 C 站看新版，或直接点「更新」把新版加入下载队列；模型列表里这些条目已标 ，可用「有更新」筛选。</div>" +
    '<div style="max-height:360px;overflow:auto">' +
    rows.map(rowHtml).join("") +
    (others.length ? '<div class="dedup-sec">最新版换了底模（仅供参考，未计入更新）</div>' + others.map(rowHtml).join("") : "") +
    "</div>" +
    '<div class="rd-actions">' +
    (rows.length ? '<button class="btn btn-primary" id="updAll">全部更新（' + rows.length + "）</button>" : "") +
    '<button class="btn" id="updClose">关闭</button>' +
    '<button class="btn" id="updFilter">只看这些模型</button></div>';
  document.body.appendChild(dlg);
  document.body.appendChild(box);
  const close = () => { CFTModalMotion.remove(dlg); CFTModalMotion.remove(box); };
  dlg.addEventListener("click", close);
  $("#updClose", box).addEventListener("click", close);
  $("#updFilter", box).addEventListener("click", () => {
    close();
    state.mmStF="upd";$("#mmStF").value="upd";
    applyMmFilter();
    setStatus("已筛选出有更新的模型");
  });
  box.querySelectorAll(".dd-link").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    api.call("open_url", a.dataset.url);
  }));
  box.querySelectorAll(".chip-go").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (a.dataset.url) api.call("open_url", a.dataset.url);
  }));
  box.querySelectorAll(".chip-dl").forEach((a) => a.addEventListener("click", async (e) => {
    e.preventDefault();
    setStatus("正在解析这一版并加入下载队列…");
    const r = await api.call("mm_download_version", a.dataset.path, a.dataset.vid);
    setStatus((r && r.msg) || "完成");
  }));
  const allBtn = $("#updAll", box);
  if (allBtn) allBtn.addEventListener("click", async () => { close(); await mmUpdateFlow(null); });
  box.querySelectorAll(".upd-one").forEach((b) => b.addEventListener("click", async () => {
    b.disabled = true;
    b.textContent = "…";
    await mmUpdateFlow([b.dataset.path]);
    b.textContent = "已加入";
    b.disabled = false;
  }));
  loadDdThumbs(box, rows.concat(others).map((r) => r[0]));
}
if ($("#mmCheckUpd")) $("#mmCheckUpd").addEventListener("click", async () => {
  const st = await api.call("get_mm_update_state").catch(() => null);
  if (st && st.running) {
    const r = await api.call("cancel_mm_op");
    setStatus((r && r.msg) || "已请求停止检查");
    return;
  }
  const sel = [...state.mmChecked];             // 勾了模型就只查勾选的
  if (sel.length) { setStatus("只检查勾选的 " + sel.length + " 个模型…"); mmCheckUpdatesFlow(true, sel); return; }
  mmCheckUpdatesFlow(false);
});

// ===== 更新选中：把勾选（或结果窗里指定）的「有新版」模型加入下载队列 =====
async function mmUpdateFlow(paths) {
  const r = await api.call("mm_update_models", paths && paths.length ? paths : null);
  if (!r || !r.ok) { setStatus((r && r.msg) || "没有可更新的模型"); return false; }
  setStatus(r.msg || "开始更新…");
  const timer = setInterval(async () => {
    const p = await api.call("get_mm_progress");
    if (!p) return;
    if (p.running) { setStatus("更新中 " + (p.done || 0) + "/" + (p.total || 0) + (p.msg ? " · " + p.msg : "")); return; }
    clearInterval(timer);
    setStatus(p.msg || "更新完成");
    if (Array.isArray(p.result) && p.result.length) {
      infoBox("<div style='font-size:calc(12px * var(--type-scale, 1));line-height:1.9'>" +
        p.result.map((f) => "· <b>" + esc(f.file) + "</b>：" + esc(f.msg)).join("<br/>") +
        "</div>", "这些没能加入下载队列");
    }
  }, 800);
  return true;
}
async function mmUpdateSelectedFlow() {
  const paths = state.display.filter((r) => state.mmChecked.has(r.path) && r.upd && r.upd.has_update).map((r) => r.path);
  if (!paths.length) {
    setStatus("没有勾选「有新版」的模型：先点「检查更新」，再用「有更新」筛出来并全选");
    return;
  }
  const ok = await confirmBoxRaw(
    "<div style='font-size:calc(13px * var(--type-scale, 1));line-height:1.8'>将下载以下 <b>" + paths.length + "</b> 个模型的<b>新版</b>：" +
    "<div style='max-height:200px;overflow:auto;margin-top:6px'>" +
    paths.map((p) => "· " + esc(p.replace(/\\/g, "/").split("/").pop())).join("<br/>") + "</div>" +
    "<div style='font-size:calc(12px * var(--type-scale, 1));color:var(--text-dim);margin-top:6px'>新版会下到旧版所在文件夹；<b>旧版文件不会被动</b>（要清理可用「查重」的删旧留新）。</div></div>",
    "更新选中的 " + paths.length + " 个模型");
  if (!ok) return;
  if (ok.root) ok.root.remove();
  await mmUpdateFlow(paths);
}
if ($("#openLogs")) $("#openLogs").addEventListener("click", async () => {
  const r = await api.call("open_logs_dir");
  setStatus((r && r.msg) || "已打开日志文件夹");
});

if ($("#mmGoUpdates")) $("#mmGoUpdates").addEventListener("click", () => {
  state.updState = "upd";                 // 默认只看「有更新」
  state.updQ = "";
  state.updPage = 1;
  switchPage("updates");                  // switchPage 内部会调 renderUpdatesPage（含 tabs 刷新）                  // switchPage 内部会调 renderUpdatesPage
});

if ($("#mmUpdDl")) $("#mmUpdDl").addEventListener("click", () => {
  // 模型管理页的「更新选中」：把勾选里有新版的交给新的批量更新流程（版本按更新页每行的下拉选择）
  const paths = state.display.filter((r) => state.mmChecked.has(r.path) && r.upd && r.upd.has_update).map((r) => r.path);
  if (!paths.length) { setStatus("没有勾选「有新版」的模型：先点「检查更新」，再勾选带 的条目"); return; }
  updBatchDownload(paths);
});
// 点卡片/列表里的 → 打开 C 站新版页面（不会下载）
document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest(".ms-upd, .mm-upd");
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  if (a.dataset.url) {
    api.call("open_url", a.dataset.url);
    setStatus("已打开 C 站新版页面（下载需自己决定）");
  }
}, true);

// 排序（点击表头）
$$("#mmTable th[data-sort]").forEach((th) => {
  th.addEventListener("click", () => {
    const c = th.dataset.sort;
    if (state.mmSort.col === c) state.mmSort.rev = !state.mmSort.rev;
    else state.mmSort = { col: c, rev: false };
    renderMm();
  });
});

let mmMoving=false;
async function moveCheckedModels(){
  if(mmMoving)return;
  const paths=state.display.filter(r=>state.mmChecked.has(r.path)).map(r=>r.path);if(!paths.length){setStatus('请先勾选要批量移动的模型');return;}
  mmMoving=true;$('#mmMoveTo').disabled=true;
  try{
    const operation=await api.call('get_mm_progress');if(operation?.running){setStatus('已有模型操作正在进行，请稍后批量移动');return;}
    const dir=await pickFolderModal({title:'选择批量移动目标文件夹',anyFolder:true});if(!dir)return;
    const confirmation=await confirmBoxRaw('<div>将 <b>'+paths.length+'</b> 个勾选模型移动到：</div><p>'+esc(dir)+'</p><p>模型及 JSON、封面、示例图一起移动；同名冲突会跳过，不覆盖。不会修改全局下载保存位置。</p>','批量移动模型');if(!confirmation)return;if(confirmation.root)confirmation.root.remove();
    let done=0;const failed=[];let detailPath=detailRow?.path;
    for(let i=0;i<paths.length;i++){
      const path=paths[i];setStatus('批量移动 '+(i+1)+' / '+paths.length+'：'+path.replace(/\\/g,'/').split('/').pop());
      try{const result=await api.call('move_file_to',path,dir);if(!result?.ok){failed.push({path,msg:result?.msg||'移动失败'});continue;}
        const next=result.path||path;if(next!==path){for(const set of [state.mmChecked,state.mmSel])if(set.delete(path))set.add(next);const row=state.models.find(r=>r.path===path);if(row)row.path=next;if(state.coverCache.has(path)){state.coverCache.set(next,state.coverCache.get(path));state.coverCache.delete(path);}if(detailPath===path)detailPath=next;}done++;
      }catch(_){failed.push({path,msg:'移动未完成，请检查文件位置后重试'});}
    }
    try{const cfg=await api.call('get_config');if(cfg.model_favorites)state.cfg.model_favorites=cfg.model_favorites;}catch(_){}
    _mmFolderTree=null;renderMm();mmScan();if(detailPath && detailRow?.path!==detailPath)await showModelDetail(detailPath);
    setStatus('批量移动完成：成功 '+done+'，失败/跳过 '+failed.length+'（共 '+paths.length+'）');
    if(failed.length)infoBox(failed.map(r=>'<p>'+esc(r.path)+'<br/>'+esc(r.msg)+'</p>').join(''),'未移动的模型');
  }catch(_){setStatus('批量移动未完成，请检查文件位置后重试');}
  finally{mmMoving=false;$('#mmMoveTo').disabled=false;}
}
$('#mmMoveTo').addEventListener('click',moveCheckedModels);

function mmCheckedPaths() {
  const checked = state.display.filter((r) => state.mmChecked.has(r.path)).map((r) => r.path);
  const sel = state.display.filter(r=>state.mmSel.has(r.path)).map(r=>r.path);
  return checked.length ? checked : (sel.length ? sel : null);
}

$("#mmSelAll").addEventListener("click", () => { state.display.forEach((r) => state.mmChecked.add(r.path)); renderMm(); });
$("#mmSelNone").addEventListener("click", () => { state.mmChecked.clear(); renderMm(); });
$("#mmSelInv").addEventListener("click", () => {
  state.display.forEach((r) => state.mmChecked.has(r.path) ? state.mmChecked.delete(r.path) : state.mmChecked.add(r.path));
  renderMm();
});

function mmOp(name, fn) {
  $("#" + name).addEventListener("click", async () => {
    const paths = mmCheckedPaths();
    if (name !== "mmScan" && !paths && !["mmScan"].includes(name)) { setStatus("请先勾选或选中模型"); return; }
    setStatus(name + " 开始 ...");
    fn(paths).then(result=>{
      if(!result?.started){setStatus(result?.msg||"操作未开始");return;}
      if(name === "mmTranslate") return pollTranslation(result.job_id, paths);
      pollMmProgress(name === "mmCovers" ? paths : null);
    }).catch(()=>setStatus("操作未开始，请重试"));
  });
}

// ===== 文件夹显示：竖排二级菜单 =====
let foldersState = null;
function fmDirectoryVisible(path) {
  let key=String(path).replace(/\\/g,'/').replace(/^\/+|\/+$/g,'').toLowerCase();
  const choices=foldersState.visibility || {};
  if(foldersState.include_subfolders===false)return Object.hasOwn(choices,key)?choices[key]:!key.includes('/');
  while(key){if(Object.hasOwn(choices,key))return choices[key];key=key.includes('/')?key.slice(0,key.lastIndexOf('/')):'';}
  return true;
}
// Parent clicks are explicit subtree operations, not merely inherited defaults.
function fmSubtreeChoices(path, visible) {
  const normal=p=>String(p).replace(/\\/g,'/').replace(/^\/+|\/+$/g,'').toLowerCase();
  const key=normal(path),choices={...(foldersState.visibility||{})};
  if(!key)return choices;
  const inside=p=>normal(p)===key||normal(p).startsWith(key+'/');
  // Reset old descendant overrides too, even if that folder is no longer in the tree.
  for(const p of Object.keys(choices))if(inside(p))choices[p]=visible;
  choices[key]=visible;
  (function walk(nodes){for(const node of nodes||[]){if(inside(node.path))choices[normal(node.path)]=visible;walk(node.children);}})(foldersState.tree);
  return choices;
}
function fmTreeHtml(tree, depth) {
  return (tree||[]).map(n=>{
    const visible=fmDirectoryVisible(n.path);
    return '<div class="fm-item" role="checkbox" tabindex="0" aria-checked="'+visible+'" data-path="'+esc(n.path)+'" style="padding-left:'+(12+depth*18)+'px">'+
      '<input type="checkbox" tabindex="-1" aria-hidden="true"'+(visible?' checked':'')+'/>'+_icon('folder')+'<span class="fm-name">'+esc(n.name)+'</span>'+
      '<span class="fm-state '+(visible?'on':'off')+'">'+(visible?'显示':'排除')+'</span></div>'+fmTreeHtml(n.children,depth+1);
  }).join('');
}
function fmRender() {
  const panel=$('#mmFoldersPanel');if(!foldersState)return;
  const showRoot=foldersState.show_root;
  panel.innerHTML='<div class="fm-title">模型文件夹显示</div><div class="fm-title">'+
    (foldersState.include_subfolders===false?'直属模式：点击父文件夹也会同步勾选或排除已列出的子文件夹。':'默认全部显示。点击父文件夹同步切换整个子树，再单独调整子文件夹。想只显示 A/B：先排除 A，再显示 A/B。显示 A、排除 B：仅排除 B 子树。')+
    ' 不移动或删除文件。</div><div class="fm-toolbar"><button class="btn btn-tiny" id="fmAll">全部显示</button><button class="btn btn-tiny" id="fmNone">全部排除</button></div>'+
    '<div class="fm-item fm-top" role="checkbox" tabindex="0" aria-checked="'+showRoot+'" data-path="__root__"><input type="checkbox" tabindex="-1" aria-hidden="true"'+(showRoot?' checked':'')+'/>'+
    '<span class="fm-name">根目录下的模型</span><span class="fm-state '+(showRoot?'on':'off')+'">'+(showRoot?'显示':'排除')+'</span></div><hr class="fp-sep"/>'+fmTreeHtml(foldersState.tree||[],0);
}
// 独立弹层：锁定工具栏的 overflow 不再裁切文件夹菜单。
let fmAnchor = null, fmProxyAnchor = null, fmRequest = 0, fmSaving = false;
document.addEventListener('click',e=>{if(e.target.closest('[data-proxy="mmFolders"]'))fmProxyAnchor=e.target.closest('[data-proxy="mmFolders"]');},true);
function fmClose(restoreFocus = false) {
  ++fmRequest;
  $("#mmFoldersPanel").classList.remove("open");
  $("#mmFolders").setAttribute("aria-expanded", "false");
  if (restoreFocus && fmAnchor) fmAnchor.focus();
}
function fmPosition() {
  const panel = $("#mmFoldersPanel");
  if (!panel.classList.contains("open") || !fmAnchor) return;
  if (!fmAnchor.getClientRects().length || !$("#page-models").classList.contains("active")) { fmClose(); return; }
  const z = Number(document.documentElement.style.zoom) || 1;
  const rect = fmAnchor.getBoundingClientRect(), gap = 8;
  panel.style.minWidth = "0";
  panel.style.width = Math.min(340 * z, innerWidth - 2 * gap) / z + "px";
  const below = innerHeight - rect.bottom - 2 * gap, above = rect.top - 2 * gap;
  const upwards = below < 180 * z && above > below;
  panel.style.maxHeight = Math.max(60, Math.min(440 * z, upwards ? above : below, innerHeight - 2 * gap)) / z + "px";
  const box = panel.getBoundingClientRect();
  panel.style.left = Math.max(gap, Math.min(rect.left, innerWidth - box.width - gap)) / z + "px";
  panel.style.top = Math.max(gap, Math.min(upwards ? rect.top - box.height - gap : rect.bottom + gap, innerHeight - box.height - gap)) / z + "px";
}
let fmPending=null;
async function fmSave(visibility,showRoot){
 if(!foldersState)return;const panel=$('#mmFoldersPanel'),focused=panel.contains(document.activeElement)?document.activeElement.closest('.fm-item')?.dataset.path:null;
 fmPending={visibility:{...visibility},showRoot};foldersState.visibility={...visibility};foldersState.hidden=Object.keys(visibility).filter(p=>!visibility[p]);foldersState.show_root=showRoot;
 const scroll=panel.scrollTop;fmRender();panel.scrollTop=scroll;if(focused)panel.querySelector('.fm-item[data-path="'+CSS.escape(focused)+'"]')?.focus({preventScroll:true});state.mmChecked.clear();state.mmSel.clear();state.mmLastSel=-1;
 if(fmSaving)return;fmSaving=true;panel.setAttribute('aria-busy','true');
 try{while(fmPending){const job=fmPending;fmPending=null;const hidden=Object.keys(job.visibility).filter(p=>!job.visibility[p]);if(await api.call('save_folders',hidden,job.showRoot,job.visibility)!==true)throw Error('save');Object.assign(state.cfg,{hidden_model_folders:hidden,model_folder_visibility:{...job.visibility},show_root_models:job.showRoot});if(fmPending)continue;const raw=await api.call('get_scan_rows');if(fmPending)continue;const rows=typeof raw==='string'?JSON.parse(raw||'[]'):raw;if(!Array.isArray(rows))throw Error('rows');state.models=rows;applyMmFilter();$('#mmCount').textContent=rows.length+' 个';setStatus('文件夹显示已更新：'+rows.length+' 个模型（使用扫描缓存，不重新扫描）');}}
 catch(e){fmPending=null;foldersState.visibility={...(state.cfg.model_folder_visibility||{})};foldersState.hidden=[...(state.cfg.hidden_model_folders||[])];foldersState.show_root=state.cfg.show_root_models!==false;const scroll=panel.scrollTop;fmRender();panel.scrollTop=scroll;setStatus('文件夹显示保存失败，请重试');}
 finally{fmSaving=false;panel.removeAttribute('aria-busy');}
}

$("#mmFoldersPanel").addEventListener("click", (e) => {
  e.stopPropagation();
  const btn = e.target.closest("#fmAll, #fmNone");
  if (btn && foldersState) {
    const all = [];
    (function walk(nodes) { (nodes || []).forEach(n => { all.push(n.path); walk(n.children); }); })(foldersState.tree);
    const visible=btn.id==='fmAll';
    fmSave(Object.fromEntries(all.map(p=>[p.replace(/\\/g,'/').toLowerCase(),visible])),visible);
    return;
  }
  const item = e.target.closest(".fm-item");
  if (!item || !foldersState) return;
  e.preventDefault();
  const path=item.dataset.path, choices=path==="__root__"?{...(foldersState.visibility||{})}:fmSubtreeChoices(path,!fmDirectoryVisible(path));
  fmSave(choices,path==="__root__"?!foldersState.show_root:foldersState.show_root);
});
$("#mmFoldersPanel").addEventListener("keydown",e=>{if((e.key===' '||e.key==='Enter')&&e.target.matches('.fm-item')){e.preventDefault();e.target.click();}});
$("#mmFolders").addEventListener("click", async (e) => {
  e.stopPropagation();
  const panel = $("#mmFoldersPanel");
  if (panel.classList.contains("open")) { fmClose(); return; }
  fmAnchor = fmProxyAnchor || (e.currentTarget.checkVisibility?.() ? e.currentTarget : $("[data-menu='mmMoreMenu']"));
  fmProxyAnchor = null;
  if (panel.parentElement !== document.body) document.body.appendChild(panel);
  panel.classList.add("open");
  $("#mmFolders").setAttribute("aria-expanded", "true");
  panel.innerHTML = '<div class="fm-title">正在读取文件夹…</div>';
  fmPosition();
  const request = ++fmRequest;
  try {
    const json = await api.call("get_folders");
    if (request !== fmRequest) return;
    const data = typeof json === "string" ? JSON.parse(json || "{}") : json;
    if (!data || !data.root || !Array.isArray(data.tree)) {
      panel.innerHTML = '<div class="fm-title">请先在设置中配置模型管理目录</div>'; return;
    }
    foldersState = {...data, hidden: data.hidden || [], visibility:data.visibility||Object.fromEntries((data.hidden||[]).map(p=>[p.replace(/\\/g,'/').toLowerCase(),false])), show_root: data.show_root !== false};
    _mmFolderTree = data.tree;
    fmRender();
    if (!data.tree.length) panel.insertAdjacentHTML("beforeend", '<div class="fm-title">暂无子文件夹，根目录模型仍可单独切换</div>');
  } catch (err) {
    if (request === fmRequest) { panel.innerHTML = '<div class="fm-title">文件夹读取失败，请关闭后重试</div>'; setStatus("文件夹读取失败，请重试"); }
  } finally { if (request === fmRequest) fmPosition(); }
});
document.addEventListener("click", e => {
  if (!e.target.closest("#mmFoldersWrap, #mmFoldersPanel, [data-proxy='mmFolders']")) fmClose();
});
document.addEventListener("keydown", e => { if (e.key === "Escape" && $("#mmFoldersPanel").classList.contains("open")) fmClose(true); });
window.addEventListener("resize", fmPosition);
window.addEventListener("cft:zoom", fmPosition);
document.addEventListener("scroll", e => { if (!$("#mmFoldersPanel").contains(e.target)) fmPosition(); }, true);

// 详情单模型立即反查：不切页，不启动批量队列里的其它模型。
let detailRpPath=null;
async function identifyDetailModel(path){
  if(detailRpPath){setStatus('当前已有模型正在识别，请稍候');return false;}
  detailRpPath=path;let failures=0;
  const updateButton=()=>{if($('#dRp'))$('#dRp').disabled=!!detailRpPath;};updateButton();
  try{
    const start=await api.call('rp_identify_model',path);
    if(!start?.started){setStatus(start?.msg||'识别未启动');return false;}
    setStatus('正在识别当前模型：'+String(path).split(/[\\/]/).pop());
    while(true){
      await new Promise(r=>setTimeout(r,600));
      let progress,rows;
      try{[progress,rows]=await Promise.all([api.call('rp_state'),api.call('rp_get_rows')]);failures=0;}
      catch(_){if(++failures<3)continue;setStatus('暂时无法读取进度；后端识别仍在继续，请稍后检查');return false;}
      const row=(rows||[]).find(r=>normalizedModelPath(r.path)===normalizedModelPath(path));
      if(progress?.running){setStatus((progress.msg||'正在反查')+' · '+(progress.progress||0)+'% · '+String(path).split(/[\\/]/).pop());continue;}
      if(row?.status==='成功'){
        const parsed=JSON.parse((await api.call('get_scan_rows'))||'[]');if(Array.isArray(parsed)){state.models=parsed;applyMmFilter();}
        if(normalizedModelPath(detailRow?.path)===normalizedModelPath(path))await showModelDetail(path);
        setStatus('模型识别完成：'+(row.model||String(path).split(/[\\/]/).pop()));return true;
      }
      setStatus('模型识别'+(row?.status||'未完成')+(row?.model?'：'+row.model:''));return false;
    }
  }catch(_){setStatus('当前模型识别启动失败，请检查日志或网络后重试');return false;}
  finally{detailRpPath=null;updateButton();}
}

// 模型详情二级界面（C 站风格）
let detailRow = null;
let detailGeneration = 0;
// 详情面板全局状态（document 级图片右键委托需要访问）
let detailImgIdx = 0;
let detailImgLocalPath = null;
// ===== 简介富文本：白名单 sanitize + 纯文本转换（零依赖；不直接 innerHTML 注入 C 站原始 HTML） =====
const DESC_OK_TAGS = { P: 1, BR: 1, STRONG: 1, B: 1, EM: 1, I: 1, U: 1, S: 1, DEL: 1, INS: 1, UL: 1, OL: 1, LI: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, BLOCKQUOTE: 1, CODE: 1, PRE: 1, A: 1, IMG: 1, HR: 1, SPAN: 1, DIV: 1, FONT: 1, SUB: 1, SUP: 1, TABLE: 1, THEAD: 1, TBODY: 1, TFOOT: 1, TR: 1, TH: 1, TD: 1, CAPTION: 1 };
const DESC_DROP_TAGS = { SCRIPT: 1, STYLE: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, FORM: 1, INPUT: 1, BUTTON: 1, TEXTAREA: 1, SELECT: 1, LINK: 1, META: 1, SVG: 1, MATH: 1, VIDEO: 1, AUDIO: 1, SOURCE: 1 };
function sanitizeDescHtml(html) {
  if (!html) return "";
  let doc;
  try { doc = new DOMParser().parseFromString(String(html), "text/html"); } catch (e) { return ""; }
  const body = doc.body;
  if (!body) return "";
  const walk = (node) => {
    Array.from(node.childNodes).forEach((ch) => {
      if (ch.nodeType === 3) return;                       // 纯文本：保留
      if (ch.nodeType !== 1) { ch.remove(); return; }      // 注释/处理指令：丢
      const tag = ch.tagName;
      if (DESC_DROP_TAGS[tag]) { ch.remove(); return; }    // script/iframe/style…：连内容一起丢
      if (!DESC_OK_TAGS[tag]) {
        walk(ch);                                          // 未知标签（如 <section>、<figure>）：原样展开、保留文字
        while (ch.firstChild) node.insertBefore(ch.firstChild, ch);
        ch.remove();
        return;
      }
      Array.from(ch.attributes).forEach((at) => {          // 属性白名单：其余全删（含 style/class/on*）
        const n = at.name.toLowerCase();
        const keep = (tag === "A" && n === "href") || (tag === "IMG" && (n === "src" || n === "alt"));
        if (!keep) ch.removeAttribute(at.name);
      });
      if (tag === "A") {
        const href = ch.getAttribute("href") || "";
        if (/^https?:\/\//i.test(href)) { ch.setAttribute("target", "_blank"); ch.setAttribute("rel", "noopener noreferrer"); }
        else ch.removeAttribute("href");                   // javascript:/data: 等一律拆掉链接
      }
      if (tag === "IMG") {
        const src = ch.getAttribute("src") || "";
        if (/^https?:\/\//i.test(src) || /^data:image\//i.test(src)) ch.setAttribute("loading", "lazy");
        else ch.remove();
      }
      walk(ch);
    });
  };
  walk(body);
  return body.innerHTML;
}
// 富文本 → 人类可读纯文本（段落保留换行、列表加 •，复制用）
function descToPlain(html) {
  if (!html) return "";
  const BLOCK = { P: 1, DIV: 1, H1: 1, H2: 1, H3: 1, H4: 1, LI: 1, BLOCKQUOTE: 1, PRE: 1 };
  let doc;
  try { doc = new DOMParser().parseFromString("<div id='__r'>" + sanitizeDescHtml(html) + "</div>", "text/html"); }
  catch (e) { return String(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(); }
  const root = doc.getElementById("__r");
  if (!root) return "";
  const out = [];
  const rec = (n) => {
    if (n.nodeType === 3) { out.push(n.nodeValue.replace(/\s+/g, " ")); return; }
    if (n.nodeType !== 1) return;
    const t = n.tagName;
    if (t === "BR") { out.push("\n"); return; }
    if (BLOCK[t]) out.push("\n");
    if (t === "LI") out.push("• ");
    Array.from(n.childNodes).forEach(rec);
    if (BLOCK[t]) out.push("\n\n");
  };
  Array.from(root.childNodes).forEach(rec);
  return out.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
}

// ===== 从 C 站同步：Metro 对话框（四态状态机 + 实际更新字段 diff） =====
function syncDialogClose(d) {
  try { document.removeEventListener("keydown", d.onKey); } catch (e) { }
  try { CFTModalMotion.remove(d.mask); } catch (e) { }
  try { CFTModalMotion.remove(d.dlg); } catch (e) { }
}
function syncDialogOpen() {
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog m-dlg";
  dlg.style.width = "520px";
  const d = { mask: mask, dlg: dlg, onKey: null };
  d.onKey = (e) => { if (e.key === "Escape") syncDialogClose(d); };
  document.addEventListener("keydown", d.onKey);
  mask.addEventListener("click", () => syncDialogClose(d));
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  return d;
}
function syncDialogRender(d, st) {
  const dlg = d.dlg; if (!dlg) return;
  const ICON = { run: "refresh", ok: "check", fail: "x", notfound: "search", net: "alert" };
  const TXT = { run: "正在从 C 站同步 …", ok: "同步成功", fail: "同步失败", notfound: "未找到对应 C 站模型", net: "无法连接 C 站" };
  const cls = st.state === "ok" ? "ok" : (st.state === "run" ? "run" : (st.state === "notfound" ? "warn" : "fail"));
  let html = '<div class="rd-title">从 C 站同步<span class="dlg-x" id="sdX" title="关闭（Esc）">' + _icon("x") + "</span></div>" +
    '<div class="sb-status ' + cls + '">' + _icon(ICON[st.state] || "info") + "<span>" + (TXT[st.state] || "") +
    (st.note ? "（" + esc(String(st.note)) + "）" : "") + "</span></div>";
  if (st.model) html += '<div class="sb-kv"><span class="k">模型</span><span class="v">' + esc(String(st.model)) + "</span></div>";
  if (st.version) html += '<div class="sb-kv"><span class="k">版本</span><span class="v">' + esc(String(st.version)) + "</span></div>";
  if (st.state === "ok") {
    if (st.changed && st.changed.length) {
      html += '<div class="sb-fields"><div class="sb-fields-h">已更新字段（' + st.changed.length + " 项）</div><ul>" +
        st.changed.map((x) => "<li>" + esc(x) + "</li>").join("") + "</ul></div>";
    } else {
      html += '<div class="sb-fields"><div class="sb-dim">信息已是最新，无需变更。</div></div>';
    }
  } else if (st.state === "notfound") {
    html += '<div class="sb-dim">C 站没有匹配到该模型；可到「反向解析」页用哈希排查，或确认该模型是否已从 C 站删除。</div>';
  } else if (st.err) {
    html += '<div class="sb-err">' + esc(String(st.err).slice(0, 200)) + "</div>";
  }
  if (st.state !== "run") html += '<div class="rd-actions"><button class="btn btn-primary" id="sdOk">知道了</button></div>';
  dlg.innerHTML = html;
  const bx = dlg.querySelector("#sdX"); if (bx) bx.addEventListener("click", () => syncDialogClose(d));
  const okb = dlg.querySelector("#sdOk"); if (okb) okb.addEventListener("click", () => syncDialogClose(d));
}

function focusManagedRow(node){
  node.scrollIntoView({block:'center',inline:'nearest'});
  if(node.classList.contains('ms-card')){
    // The visibility observer runs after layout, but focus must work now.
    node.dataset.modelVisible='true';
    mountModelCard(node);
  }
  node.focus({preventScroll:true});
}
async function revealManagedModel(path){
 switchPage('models');const key=normalizedModelPath(path),row=state.models.find(r=>normalizedModelPath(r.path)===key);
 if(row){$('#mmFilter').value='';for(const name of ['mmTypeF','mmBaseF','mmFolderF','mmAuthorF','mmStF'])state[name]='';state.mmPinnedOnly=false;state.mmUpdOnly=false;applyMmFilter();const index=state.display.findIndex(r=>normalizedModelPath(r.path)===key);if(state.cfg.model_pagination)state.mmPage=Math.floor(Math.max(0,index)/(Number(state.cfg.model_page_size)||60))+1;state.historyFocusPath=row.path;state.mmChecked.add(row.path);state.mmSel=new Set([row.path]);renderMm();
  await new Promise(resolve=>{const wait=()=>{const root=state.mmView==='list'?$('#mmTable tbody'):$('#mmMasonry');if(root?.dataset.rendering==='true'){requestAnimationFrame(wait);return;}const node=[...root.querySelectorAll('.ms-card,tr[data-path]')].find(n=>normalizedModelPath(n.dataset.path)===key);if(node)focusManagedRow(node);resolve();};requestAnimationFrame(wait);});}
 await showModelDetail(path);
}
async function showModelDetail(path, historyId = "", options = {}) {
  const generation = ++detailGeneration, originPage=document.querySelector(".page.active")?.id;
  let json;try{json = await api.call(historyId ? "get_history_detail" : "get_model_detail", historyId || path);}catch(_){if(generation===detailGeneration)setStatus('详情读取异常，请检查元数据或刷新后重试');return;}
  let d;
  try { d = typeof json==='object' && json!==null?json:JSON.parse(json || "{}"); } catch (e) { d = {}; }
  if (generation !== detailGeneration || document.querySelector(".page.active")?.id!==originPage) return;
  if (!d.ok) { setStatus(d.msg||"详情获取失败：元数据格式异常或文件不可读取"); return; }
  const noInspector = document.documentElement.dataset.hideInspector === "true";
  if (options.preview && noInspector) return;
  const fullRequested=noInspector || (options.full ?? (originPage!=="page-models"||document.body.classList.contains("large-model-open")));
  document.body.classList.toggle("large-model-open",fullRequested);
  detailRow = d;
  detailRow.history_id = historyId;
  document.body.classList.add("model-detail-open");
  if(originPage==="page-models")document.body.classList.add("models-workspace");else{document.body.classList.add("external-model-detail-open");document.body.append($("#detailMask"));}
  const info = d.info || {};
  const v = info.version || {};
  const creator = (info.creator && info.creator.username) || info.creator || "";
  const trained = Array.isArray(info.trainedWords) ? info.trainedWords : [];
  const descOrig = String(info.description || "");            // C 站原始 description（HTML 富文本，保持原样）
  const descZh = String(info.description_zh || info.description_translated || "");
  const descIsRich = /<[a-z][\s\S]*>/i.test(descOrig);       // 含标签 → 富文本
  const descRich = descIsRich ? sanitizeDescHtml(descOrig) : "";
  const descPlain = descIsRich ? descToPlain(descOrig) : descOrig;   // 复制用：纯文本、保留段落
  const descZhIsRich = /<[a-z][\s\S]*>/i.test(descZh);      // 中文翻译里带标签（旧数据）→ 按富文本渲染
  const descRaw = descPlain;                                  // 兼容旧引用
  const desc = descPlain;
  const covers = d.covers || [];
  detailImgIdx = 0;
  detailImgLocalPath = null;
  const mainB64 = covers.find((c) => c.b64);
  detailImgLocalPath = (mainB64 && mainB64.local && d.path) ? d.path : null;
  detailImgIdx = 0;
  const panel = $("#detailPanel");
  panel.innerHTML =
    '<div class="dt-head">' +
      '<div class="dt-head-t">模型详情</div>' +
      '<div class="dt-head-r">' +
        (creator ? '<span class="dt-author author-chip" data-author="' + esc(creator) + '" data-tip="点击复制作者链接">' + esc(creator) + '</span>' : "") +
        '<button type="button" class="icon-btn ef-model-detail-close" aria-label="关闭模型详情">'+_icon('x')+'</button><button class="icon-btn dt-close" id="dFavorite" aria-pressed="'+isModelFavorite(d.path)+'" title="收藏并置顶 / 取消收藏">' + _icon('star') + '</button>' +
      '</div>' +
    '</div>' +
    '<div class="dt-body">' +
    '<div class="detail-left">' +
    (mainB64
      ? '<img class="detail-main-img" id="dMain" src="data:image/jpeg;base64,' + mainB64.b64 + '"/>'
      : covers.length?'<img class="detail-main-img" id="dMain" data-empty="true" alt="示例图片"/>':'<div class="detail-main-img dt-empty" id="dMain">' + _icon("image", "ic-lg") + '<span>暂无封面</span></div>') +
    '<div class="detail-thumbs">' + covers.map((c, i) =>
      c.b64
        ? '<img class="detail-thumb' + (i === 0 ? " on" : "") + '" data-i="' + i + '" src="data:image/jpeg;base64,' + c.b64 + '"/>'
        : '<img class="detail-thumb" data-i="' + i + '" data-url="' + esc(c.url || "") + '" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"/>'
    ).join("") + "</div></div>" +
    '<div class="detail-right">' +
    '<div class="detail-title">' + esc(info.name || d.name || "-") + "</div>" +
    (info.association?.hash_verified === false ? '<p class="binding-warning">手动关联来源信息 · SHA256 校验不一致，不能据此确认文件与官方模型相同。</p>' : '') +
    (info.modelName && info.modelName !== info.name ? '<div class="detail-cname">' + esc(info.modelName) + "</div>" : "") +
    '<div class="dt-mrs">' +
      '<div class="dt-mr"><span class="k">类型</span><span class="v">' + esc(info.type || "-") + "</span></div>" +
      '<div class="dt-mr"><span class="k">底模</span><span class="v">' + esc(info.baseModel || d.base || "-") + "</span></div>" +
      '<div class="dt-mr"><span class="k">版本</span><span class="v">' + esc(v.name || d.ver || "-") + "</span></div>" +
      '<div class="dt-mr"><span class="k">文件</span><span class="v dt-mono" data-tip="' + esc(d.path || "") + '">' + esc(d.name || "-") + "</span></div>" +
      (info.nsfw ? '<div class="dt-mr"><span class="k">分级</span><span class="v dt-warn">NSFW</span></div>' : "") +
    "</div>" +
    '<div class="dt-sec"><div class="dt-sec-h">' + _icon("tag") + '触发词<span class="dt-sec-hint">点击复制（英文原文）</span></div>' +
      '<div class="detail-tags">' + (trained.length ? trained.map((t, ti) => {
        return '<div class="detail-tag copy-tag" data-orig="' + esc(t) + '" data-tip="点击复制这一套">' +
          (trained.length > 1 ? '<span class="detail-tag-idx">' + (ti + 1) + "</span>" : "") +
          '<span class="detail-tag-txt">' + esc(t) + "</span>" +
          '<span class="dt-copy">' + _icon("copy") + "</span></div>";
      }).join("") : '<span class="dt-dim">无触发词信息（可先「识别模型信息」）</span>') + "</div></div>" +
    '<div class="dt-sec"><div class="dt-sec-h">' + _icon("file") + '简介' +
      '</div>' +
      '<div class="detail-desc' + (descIsRich ? " rich" : "") + '">' + (descIsRich
        ? descRich
        : (descPlain || descZh ? esc(descPlain || descZh) : '<span class="dt-dim">暂无简介</span>')) + '</div>' +
      (descZh ? '<div class="detail-desc-zh' + (descZhIsRich ? "" : " plain") + '"><span class="dz-label">' + _icon("globe") + '中文翻译</span>' +
        (descZhIsRich ? sanitizeDescHtml(descZh) : esc(descZh)) + "</div>" : "") + "</div>" +
    '<div class="dt-sec"><div class="dt-sec-h">' + _icon("settings") + '操作</div>' +
      '<div class="dt-ag"><div class="dt-ag-h">主要操作</div><div class="dt-ag-b">' +
        '<button class="btn btn-primary" id="dEditInfo">' + _icon("pencil") + '编辑信息</button>' +
        '<button class="btn" id="dShare" data-action-icon="external"><span data-i18n="share.action">'+esc(CFTI18n.t('share.action'))+'</span></button>'+
        (d.path&&!historyId&&state.models.some(r=>r.path===d.path)?
          '<button class="btn" id="dPoster" data-action-icon="pencil" aria-haspopup="dialog"><span data-i18n="poster.title">'+esc(CFTI18n.t('poster.title'))+'</span></button>':'')+
        '<button class="btn" id="dSite" data-tip="在浏览器打开该模型在 C 站的主页">' + _icon("external") + '打开 C 站</button>' +
      "</div></div>" +
      '<div class="dt-ag"><div class="dt-ag-h">文件</div><div class="dt-ag-b">' +
        '<button class="btn" id="dRename" data-tip="自定义改名（保留扩展名）">' + _icon("pencil") + '改名</button>' +
        '<button class="btn" id="dRenameC" data-tip="先预览，确认后仅改这个模型及附属文件">' + _icon('file') + '文件名 → C站名称</button>' +
        '<button class="btn" id="dCover" data-tip="用本地图片替换封面">' + _icon("image") + '设置封面</button>' +
      "</div></div>" +
      '<div class="dt-ag"><div class="dt-ag-h">信息处理</div><div class="dt-ag-b">' +
        '<button class="btn" id="dRp" data-tip="从 C 站匹配该模型的名字/触发词/封面">' + _icon("upload") + '识别模型信息</button>' +
        '<button class="btn" id="dSync" data-tip="立即从 C 站重新匹配并写回本模型信息（模型名/触发词/版本/封面，沿用现有识别逻辑）">' + _icon("refresh") + '从 C 站同步</button>' +
        '<button class="btn" id="dTranslate" data-tip="' + esc(CFTI18n.t('translation.detailHint')) + '">' + _icon("globe") + esc(CFTI18n.t(descZh ? 'translation.redo' : 'translation.description')) + '</button>' +
        '<button class="btn" id="dLocalize" data-tip="把本地文件名翻译成中文">' + _icon("globe") + '文件名翻中文</button>' +
        '<button class="btn" id="dJson" data-tip="生成 WebUI 能识别的元数据文件">' + _icon("file") + '生成 SD 可读 JSON</button>' +
      "</div></div>" +
      '<div class="dt-ag"><div class="dt-ag-h">图片</div><div class="dt-ag-b">' +
        '<button class="btn" id="dAllImgs" data-tip="把 C 站该模型的全部示例图下载到「模型名.images」文件夹">' + _icon("download") + '下载示例图</button>' +
      "</div></div>" +
    "</div>" +
    "</div></div>";
  window.CFTModelCards?.decorateInspector(panel,d);
  $("#detailMask").style.display = "flex";
  if (d.cached_history) {
    panel.querySelector('.detail-title').insertAdjacentHTML('afterend', '<p class="history-model">历史信息缓存 · 本地文件已移走或不存在，仅供查看</p>');
    panel.querySelectorAll('#dEditInfo,#dRename,#dRenameC,#dCover,#dRp,#dSync,#dTranslate,#dLocalize,#dJson,#dAllImgs').forEach(button => button.disabled = true);
  }
  // 自动加载所有 URL 缩略图（避免空占位）
  covers.forEach((c, i) => {
    if (!c.b64 && c.url) {
      api.call("get_cover_b64", c.url).then((b64) => {
        if (generation !== detailGeneration) return;
        if (!b64) {
          // 加载失败：移除该占位缩略图
          const th = panel.querySelector('.detail-thumb[data-i="' + i + '"]');
          if (th) th.remove();
          return;
        }
        c.b64 = b64;
        const th = panel.querySelector('.detail-thumb[data-i="' + i + '"]');
        if (th) th.src = "data:image/jpeg;base64," + b64;
        const main = $("#dMain");
        if (main?.tagName==="IMG" && detailImgIdx===i && main.dataset.hdIndex!==String(i) && (!main.src || main.dataset.empty)) {
          main.src = "data:image/jpeg;base64," + b64;
          main.style.opacity = "1";delete main.dataset.empty;
        }
      });
    }
  });
  $("#dMain", panel).addEventListener("click", () => openImageViewer(detailRow, detailImgIdx));
  $("#dMain", panel).setAttribute("title", "点击放大图片并查看生成数据");
  $("#dMain", panel).tabIndex=0;
  $("#dMain", panel).addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();openImageViewer(detailRow,detailImgIdx);}});
  // 画廊切换
  let imageChoiceGeneration=0;
  const loadB64=async i=>{
    const c=covers[i];if(!c)return;
    const choice=++imageChoiceGeneration;detailImgIdx=i;detailImgLocalPath=c.local?d.path:null;
    const image=panel.querySelector('#dMain');delete image.dataset.hdIndex;
    panel.querySelectorAll('.detail-thumb').forEach(t=>t.classList.toggle('on',Number(t.dataset.i)===i));
    const current=()=>generation===detailGeneration && detailImgIdx===i && choice===imageChoiceGeneration;
    if(c.b64){image.src='data:image/jpeg;base64,'+c.b64;image.style.opacity='1';delete image.dataset.empty;}
    const warm=typeof warmViewedGallery==='function'?await warmViewedGallery(detailRow,i):null;
    if(!current())return;
    if(warm){image.src=warm.url;image.dataset.hdIndex=String(i);image.style.opacity='1';delete image.dataset.empty;return;}
    if(c.b64){image.src='data:image/jpeg;base64,'+c.b64;delete image.dataset.empty;}
    else if(c.url){
      image.style.opacity='.5';const b64=await api.call('get_cover_b64',c.url,1024);
      if(!current())return;
      if(b64){image.src='data:image/jpeg;base64,'+b64;c.b64=b64;delete image.dataset.empty;}image.style.opacity='1';
    }
  };
  panel.querySelectorAll(".detail-thumb").forEach((t) => {
    t.addEventListener("click", () => {detailImgIdx=Number(t.dataset.i);panel.querySelectorAll(".detail-thumb").forEach(th=>th.classList.toggle("on",th===t));openImageViewer(detailRow,detailImgIdx);});
  });
  // 操作
  $("#dSite", panel).addEventListener("click", () => {
    const mid = info.modelId || info.id || info.model_id;
    api.call("open_url", "https://" + (state.cfg.site_domain || "civitai.red") + "/models/" + (mid || ""));
  });

  panel.querySelectorAll(".author-chip").forEach((el) => {
    el.addEventListener("click", async () => {
      const uname = el.dataset.author || "";
      const url = "https://" + (state.cfg.site_domain || "civitai.red") + "/user/" + uname;
      try { await window.__copyText(url); setStatus("作者链接已复制: " + url); }
      catch (e) { setStatus("复制失败"); }
    });
  });
  panel.querySelectorAll(".copy-tag").forEach((tg) => {
    tg.addEventListener("click", async () => {
      // 优先复制英文原文（data-orig）——WebUI 触发词必须用英文；没有翻译时回退显示文本
      const orig = tg.dataset.orig;
      const el = tg.querySelector(".detail-tag-txt") || tg;
      const ok = await window.__copyText(orig || el.textContent.trim());
      setStatus(ok ? "已复制该套触发词（英文原文）" : "复制失败");
    });
  });
  $("#dCover").addEventListener("click", () => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = "image/*";
    inp.addEventListener("change", async () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const b64 = String(reader.result).split(",").pop();
        setStatus("上传封面中 …");
        const res = await api.call("set_custom_cover", path, b64);
        setStatus(res && res.msg ? res.msg : "封面已更新");
        if (res && res.ok !== false) {
          // 清掉旧封面并让当前卡片立刻重新取图
          try { mmInvalidateCover(path); if (typeof mmThumbQueue !== "undefined") { mmThumbQueue.set(path, true); mmPumpThumbs(); } } catch (e) {}
        }
        showModelDetail(path);
      };
      reader.readAsDataURL(f);
    });
    inp.click();
  });
  $("#dEditInfo").addEventListener("click", async () => {
    const mask = document.createElement("div");
    mask.className = "rd-mask";
    const dlg = document.createElement("div");
    dlg.className = "rename-dialog";
    dlg.style.width = "520px";
    const v = info.version || {};
    dlg.innerHTML =
      '<div class="rd-title">编辑模型信息</div>' +
      '<div class="form-grid" style="grid-template-columns:120px 1fr">' +
      '<label>模型名</label><input class="input" id="eiName" value="' + esc(info.modelName || "") + '"/>' +
      '<label>触发词</label><textarea class="rules" id="eiTags" rows="5" placeholder="每行一套触发词（一套内用英文逗号分隔），与 C 站展示一致">' + esc(trained.join("\n")) + "</textarea>" +
      '<label>类型</label><input class="input" id="eiType" value="' + esc(info.type || "") + '"/>' +
      '<label>基础模型</label><input class="input" id="eiBase" value="' + esc(info.baseModel || "") + '"/>' +
      '<label>版本</label><input class="input" id="eiVer" value="' + esc(v.name || "") + '"/>' +
      '<label>简介</label><textarea class="rules" id="eiDesc" rows="4">' + esc(desc || "") + "</textarea>" +
      "</div>" +
      '<div class="rd-actions"><button class="btn btn-primary" id="eiOk">保存</button><button class="btn" id="eiNo">取消</button></div>';
    document.body.appendChild(mask);
    document.body.appendChild(dlg);
    const close = () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); };
    mask.addEventListener("click", close);
    $("#eiNo").addEventListener("click", close);
    $("#eiOk").addEventListener("click", async () => {
      const res = await api.call("save_model_info", path, {
        name: $("#eiName").value,
        trained_words: $("#eiTags").value.split(/\r?\n/).map((x) => x.trim()).filter((x) => x),
        type: $("#eiType").value,
        base_model: $("#eiBase").value,
        version: $("#eiVer").value,
        description: $("#eiDesc").value,
      });
      setStatus(res && res.msg ? res.msg : "已保存");
      close();
      showModelDetail(path);
    });
  });
  $("#dTranslate", panel).addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await api.call("mm_translate_descs", [d.path], !!descZh);
      if (!result?.started) { setStatus(result?.msg || CFTI18n.t('translation.test.failed')); return; }
      setStatus(CFTI18n.t('translation.busy'));
      await pollTranslation(result.job_id, [d.path]);
    } catch { setStatus(CFTI18n.t('translation.test.failed')); }
    finally { button.disabled = false; }
  });
  $("#dLocalize", panel).addEventListener("click", async () => {
    setStatus("文件名翻中文中...");
    const r = await api.call("mm_localize", [d.path]);
    setStatus(r && r.msg ? r.msg : "汉化完成");
    showModelDetail(d.path);
  });
  $("#dAllImgs", panel).addEventListener("click", async () => {
    setStatus("下载所有示例图中 0%...");
    const timer = setInterval(async () => {
      try {
        const st = JSON.parse((await api.call("get_img_dl_state")) || "{}");
        if (st.total > 0) {
          const pct = Math.round((st.done / st.total) * 100);
          setStatus("下载所有示例图中 " + pct + "% (" + st.done + "/" + st.total + ")");
        }
      } catch (e) {}
    }, 400);
    const r = JSON.parse((await api.call("download_all_images", d.path)) || "{}");
    clearInterval(timer);
    setStatus(r.ok ? "已下载 " + r.downloaded + " 张图片" : "失败: " + (r.msg || ""));
    if (r.ok) { closeDetail(); showModelDetail(d.path); }
  });
  $("#dRenameC", panel).addEventListener("click", () => renameDetailToCivitai(d));
  $("#dRename", panel).addEventListener("click", () => { closeDetail(); showRenameDialog(d.path, d.name); });
  $("#dRp", panel).disabled=!!detailRpPath;
  $("#dRp", panel).addEventListener("click", () => identifyDetailModel(d.path));
  $("#dSync", panel).addEventListener("click", async () => {
    const btn = $("#dSync", panel);
    if (btn) btn.disabled = true;
    setStatus("正在从 C 站同步 …");
    const pick = (x) => {
      const it = (x && x.info) || {};
      return {
        name: String(it.name || ""),
        author: String((it.creator && it.creator.username) || it.creator || ""),
        version: String((it.version && it.version.name) || ""),
        words: (Array.isArray(it.trainedWords) ? it.trainedWords.join("|") : ""),
        desc: String(it.description || ""),
        type: String(it.type || ""),
        base: String(it.baseModel || ""),
        imgs: (Array.isArray(it.images) ? it.images.length : 0)
      };
    };
    let before = null;
    try { before = pick(await api.call("get_model_detail", d.path)); } catch (e) { before = null; }
    const dlg = syncDialogOpen();
    syncDialogRender(dlg, { state: "run" });
    let last = null, errText = "";
    try {
      await api.call("rp_add_paths", [d.path]);
      await api.call("rp_start");
      for (let i = 0; i < 90; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const rows = (await api.call("rp_get_rows").catch(() => null)) || [];
        last = rows.find((x) => x.path === d.path) || null;
        const st0 = last ? String(last.status || "") : "";
        if (/完成|成功|失败|错误|未匹配|未收录|已跳过|已取消/.test(st0)) break;
        if (i === 4) {
          syncDialogRender(dlg, { state: "run", note: st0 || "排队中" });
          setStatus("正在从 C 站同步 …（" + (st0 || "排队中") + "）");
        }
      }
    } catch (e) { errText = String(e || ""); }
    if (btn) btn.disabled = false;
    const st = last ? String(last.status || "") : "";
    let state, model = (last && last.model) || "", version = (last && last.version) || "", err = "";
    if (/完成|成功/.test(st)) state = "ok";
    else if (/未匹配|未收录|404/.test(st)) state = "notfound";
    else if (errText && /timeout|timed out|connect|network|SSL|ECONN|HTTP|proxy/i.test(errText)) { state = "net"; err = errText; }
    else if (/失败|错误|已取消/.test(st)) { state = "fail"; err = String((last && last.model) || ""); }
    else { state = "fail"; err = st || errText || "未收到完成状态"; }
    let changed = [];
    if (state === "ok") {
      await new Promise((r) => setTimeout(r, 700));
      let after = null;
      try { after = pick(await api.call("get_model_detail", d.path)); } catch (e) { after = null; }
      const LABELS = [["name", "模型名称"], ["author", "作者"], ["version", "版本"], ["words", "触发词"], ["desc", "简介"], ["type", "类型"], ["base", "基础模型"], ["imgs", "示例图片"]];
      if (before && after) LABELS.forEach((p2) => { if (before[p2[0]] !== after[p2[0]]) changed.push(p2[1]); });
      if (after && after.name) model = after.name;
      if (after && after.version) version = after.version;
      try { showModelDetail(d.path); } catch (e) { }
    }
    syncDialogRender(dlg, { state: state, model: model, version: version, changed: changed, err: err });
    setStatus(state === "ok"
      ? ("同步完成：" + (changed.length ? "更新 " + changed.length + " 项" : "信息已是最新"))
      : ("同步未完成：" + (st || err || "无结果")));
  });
  $("#dJson", panel).addEventListener("click", async () => {
    await api.call("mm_gen_json", [d.path], true);
    setStatus("SD json 已生成");
    closeDetail();
  });
  $("#dFavorite", panel).addEventListener("click", () => toggleModelFavorite(d.path));
  panel.selectDetailImage=loadB64;window.CFTModelCards?.finalizeInspector(panel);window.CFTFullModel?.mount(panel,d,fullRequested);panel.scrollTop=0;
  // 只准备本地已有缓存的在线图；未知在线图不会后台下载。串行、空闲调度，避免同时解码整组图片。
  if(typeof warmViewedGallery==='function'){
    const prepare=async i=>{
      if(generation!==detailGeneration || detailRow!==d || i>=covers.length)return;
      const entry=await warmViewedGallery(d,i);
      if(generation!==detailGeneration || detailRow!==d)return;
      if(entry && detailImgIdx===i){const image=panel.querySelector('#dMain');if(image?.tagName==='IMG'){image.src=entry.url;image.dataset.hdIndex=String(i);image.style.opacity='1';delete image.dataset.empty;}}
      const next=()=>prepare(i+1);if(window.requestIdleCallback)requestIdleCallback(next,{timeout:500});else setTimeout(next,40);
    };
    prepare(0);
  }
}
// 详情图片右键：复制/打开文件夹/复制提示词/打开原图（document 级委托）
let detailImgCtx = null;
function showDetailImageContext(e) {
  const img = e.target && e.target.closest ? e.target.closest(".detail-main-img, .detail-thumb") : null;
  if (!img || !detailRow) return;
  e.preventDefault();
  const idx = img.classList.contains("detail-main-img") ? (detailImgIdx || 0) : Number(img.dataset.i);
  const c = detailRow.covers?.[idx] || (String(img.src||'').startsWith('data:')?{b64:img.src.split(',')[1]}:null);
  if (!c) return;
  detailImgCtx = { c, idx };
  const menu = $("#ctxMenu");
  document.body.append(menu);menu.style.position='fixed';menu.style.zIndex='25000';
  menu.innerHTML =
    '<div class="ctx-item" data-act="img_copy" data-tip="把图片本身复制到剪贴板（可直接粘贴）">复制图片到剪贴板</div>' +
    '<div class="ctx-item" data-act="img_prompt" data-tip="复制该图片的正面提示词（本地 PNG 元数据 / C 站 info）">复制正面提示词</div>' +
    '<div class="ctx-item" data-act="img_neg" data-tip="复制该图片的负面提示词">复制负面提示词</div>' +
    '<div class="ctx-item" data-act="img_tags" data-tip="复制模型级触发词（与图片提示词分开）">复制触发词（模型 tags）</div>' +
    '<div class="ctx-item" data-act="img_ascover" data-tip="把这张图设为该模型在列表/瀑布流里显示的缩略图（覆盖当前封面文件）">设为模型缩略图</div>' +
    '<div class="ctx-item" data-act="img_folder" data-tip="打开资源管理器并选中该图片">打开图片所在文件夹</div>' +
    '<div class="ctx-item" data-act="img_orig" data-tip="在浏览器打开该图片在 C 站的原页">打开原图片网站</div>';
  menu.style.display = "block";
  placeContextMenu(menu,e.clientX,e.clientY);
}
document.addEventListener('contextmenu',showDetailImageContext,true);
$("#ctxMenu").addEventListener("click", async (e) => {
  const item = e.target.closest("[data-act^=img_]");
  if (!item || !detailImgCtx) return;
  const { c, idx } = detailImgCtx;
  const act = item.dataset.act;
  $("#ctxMenu").style.display = "none";
  try {
    // 本地图文件路径：优先图自身 local_path（右键哪张就用哪张），本地图无路径时用模型文件兜底
    const localImgPath = c.local_path || (c.local ? detailRow.path : null);
    if (act === "img_copy") {
      try {const result=await api.call('copy_gallery_image',detailRow.path,idx,detailRow.history_id||'');if(result?.ok){showToast(result.msg);return;}} catch(_){}

      // 复制图片本身到剪贴板（本地图读原图；远程图用已加载的 b64；都没有才复制路径/链接）
      let b64 = null;
      if (c.local_path) {
        try {
          const r = JSON.parse(await api.call("get_local_img_b64", c.local_path) || "{}");
          if (r && r.ok && r.b64) b64 = r.b64;
        } catch (e) { b64 = null; }
      }
      if (!b64 && c.b64) b64 = c.b64;
      if (b64) {
        try {
          const blob = await (await fetch("data:image/jpeg;base64," + b64)).blob();
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          showToast("图片已复制到剪贴板，可直接粘贴");
        } catch (e2) {
          await window.__copyText(c.local_path || c.orig_url || c.url || "");
          showToast("剪贴板写入失败，已复制路径/链接");
        }
      } else {
        await window.__copyText(c.local_path || c.orig_url || c.url || "");
        showToast("已复制路径/链接");
      }
    } else if (act === "img_ascover") {
      // 设为模型缩略图：本地图直接设；只有在线地址的先自动下载到本地再设
      const srcCov = c.local_path || null;
      const urlCov = c.orig_url || c.url || "";
      if (!srcCov && !urlCov) { showToast("这张图既没有本地文件也没有在线地址，无法设置"); }
      else {
        if (!srcCov) showToast("该图尚未下载到本地，正在在线获取后设为缩略图…");
        const rCov = await api.call("set_model_cover", detailRow.path, srcCov || "", urlCov);
        if (rCov && rCov.ok) {
          showToast("已把这张图设为模型缩略图");
          setStatus("已设为模型缩略图：" + (detailRow.name || detailRow.path || ""));
          try { mmInvalidateCover(detailRow.path); } catch (e) { }
          try { await loadThumbs(0); } catch (e) { }
          try { if (state.mmView !== "list") await loadMasonryThumbs(0); } catch (e) { }
        } else {
          showToast((rCov && rCov.msg) || "设为缩略图失败");
        }
      }
    } else if (act === "img_folder") {
      // 只打开本地文件夹；远程图没有本地文件时提示，不打开网站（打开网站走"打开原图片网站"）
      if (localImgPath) {
        const r = await api.call("open_in_folder", localImgPath);
        if (r && r.ok) showToast("已打开文件夹：" + localImgPath);
        else showToast(r && r.msg ? r.msg + "：" + localImgPath : "打开失败");
      } else {
        showToast("该图没有本地文件（可点「下载封面图」或详情页下载所有示例图）");
      }
    } else if (act === "img_tags") {
      const tw = (detailRow && detailRow.trainedWords) ? detailRow.trainedWords : [];
      if (tw.length) {
        await window.__copyText(tw.join(", "));
        setStatus("触发词已复制（" + tw.length + " 套）");
      } else {
        setStatus("该模型没有触发词信息（可先反向解析）");
      }
    } else if (act === "img_prompt") {
      // 复制图片的正面提示词（本地识别 PNG 元数据 / C 站 info 兜底）
      const p = c.prompt || "";
      if (p) {
        await window.__copyText(p);
        showToast("正面提示词已复制");
      } else {
        showToast("该图片没有正面提示词信息");
      }
    } else if (act === "img_neg") {
      // 复制图片的负面提示词
      const n = c.negative || "";
      if (n) {
        await window.__copyText(n);
        showToast("负面提示词已复制");
      } else {
        showToast("该图片没有负面提示词信息");
      }
    } else if (act === "img_orig") {
      if (c.orig_url) await api.call("open_url", c.orig_url);
      else setStatus("无原图链接");
    }
  } catch (err) { setStatus("操作失败: " + err); }
  detailImgCtx = null;
});

// 伪 C 站详情面板：ESC 退出
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if ($("#detailMask") && $("#detailMask").style.display === "flex") closeDetail();
  }
});
function closeDetail() {
  document.body.classList.remove("model-detail-open","external-model-detail-open","large-model-open");window.CFTFullModel?.dispose();
  detailGeneration++;
  $("#detailMask").style.display = "none";
  $("#detailPanel").innerHTML = "";
  detailRow = null;
  if (typeof syncModelInspector === "function") syncModelInspector($("#page-models").classList.contains("active"));
}
$("#detailMask").addEventListener("click", (e) => {
  if (e.target.id === "detailMask") closeDetail();
});
// 模型详情在单击选中后更新，不再另发双击请求；下载历史的双击入口保持独立。

// ===== 工作流分析（独立页面：拖入/选择 → 解析 → 节点 + 模型哈希匹配） =====
function wfSetStatus(t, k) {
  const el = $("#wfStatus");
  if (!el) return;
  el.textContent = t || "";
  el.className = "wf-status" + (k ? " " + k : "");
}
let wfLastPath = "";
let wfAnalysisRevision = 0;
async function wfAnalyze(path) {
  if (!path) return;
  const token = ++wfAnalysisRevision;
  wfLastPath = path;
  setStatus("工作流解析中...");
  wfSetStatus("分析中…", "on");
  let json;
  try { json = await api.call("analyze_workflow", path); }
  catch (_) { if (token === wfAnalysisRevision) { setStatus("读取失败，请重新选择文件"); wfSetStatus("分析失败", "err"); } return; }
  if (token !== wfAnalysisRevision) return;
  let r = {};
  try { r = JSON.parse(json || "{}"); } catch (e) {}
  if (!r.ok) { setStatus("解析失败: " + (r.msg || "")); wfSetStatus("分析失败", "err"); return; }
  setStatus("工作流分析完成");
  wfSetStatus("分析完成", "done");
  wfRenderResult(r);
}
async function wfRenderResult(r) {
  if (r.source_path) wfLastPath = r.source_path;
  return window.CftWorkflow.render(r);
}
const wfDrop = $(".wf-workspace");
wfDrop.addEventListener("dragover", (e) => { e.preventDefault(); wfDrop.classList.add("over"); });
wfDrop.addEventListener("dragleave", () => wfDrop.classList.remove("over"));
wfDrop.addEventListener("drop", (e) => {
  e.preventDefault();
  wfDrop.classList.remove("over");
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (!f) { setStatus("无法读取拖入文件，请点击选择"); return; }
  if (f.path) { wfAnalyze(f.path); return; }
  const token = ++wfAnalysisRevision;
  setStatus("读取文件中...");
  wfSetStatus("读取文件中…", "on");
  const rd = new FileReader();
  rd.onload = async () => {
    try {
      const bytes = new Uint8Array(rd.result);
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      const b64 = btoa(bin);
      const json = await api.call("wf_analyze_data", f.name, b64);
      if (token !== wfAnalysisRevision) return;
      let r = {};
      try { r = JSON.parse(json || "{}"); } catch (err) {}
      if (!r.ok) { setStatus("解析失败: " + (r.msg || "")); wfSetStatus("分析失败", "err"); return; }
      wfSetStatus("分析完成", "done");
      wfRenderResult(r);
    } catch (err) { if (token === wfAnalysisRevision) { setStatus("读取失败: " + err); wfSetStatus("读取失败", "err"); } }
  };
  rd.onerror = () => { if (token === wfAnalysisRevision) setStatus("文件读取失败"); };
  rd.readAsArrayBuffer(f);
});
let wfLastPromptText = "";
$("#wfPick").addEventListener("click", async () => {
  const p = await api.call("pick_file");
  if (p) wfAnalyze(p);
});
{ const wfCopyBtn = $("#wfCopy");
  if (wfCopyBtn) wfCopyBtn.addEventListener("click", async () => {
    if (!wfLastPromptText) return;
    const ok = await window.__copyText(wfLastPromptText);
    setStatus(ok ? "提示词已复制到剪贴板" : "复制失败（可手动选中复制）");
  }); }
{ const rl = $("#wfResultTitle");
  if (rl) rl.addEventListener("click", async (e) => {
    if (e.target.closest("#wfQuickPick,#wfRechoose")) {
      const p2 = await api.call("pick_file");
      if (p2) wfAnalyze(p2);
    } else if (e.target.closest("#wfReanalyze")) {
      if (wfLastPath) wfAnalyze(wfLastPath);
      else setStatus("没有可重新分析的文件");
    }
  }); }
// ===== 关于弹窗（左下角「关于」/左上角 logo） =====
let aboutOpening=false;
async function showAbout() {
  if(aboutOpening)return;
  const existing=document.querySelector(".about-dlg");if(existing){existing.querySelector("#aboutOk")?.focus();return;}
  aboutOpening=true;
  const mask = document.createElement("div");
  mask.className = "rd-mask about-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog about-dlg";
  dlg.setAttribute("role","dialog");dlg.setAttribute("aria-modal","true");dlg.setAttribute("aria-labelledby","aboutTitle");
  const previousFocus=document.activeElement;
  let ver = "版本未知";
  try {
    const r = JSON.parse(await api.call("get_version") || "{}");
    if (r && r.ok) ver = "v" + r.version;
  } catch (e) { /* 版本获取失败时显示占位 */ }
  aboutOpening=false;
  dlg.innerHTML = `
    <div class="about-art" aria-hidden="true"></div>
    <div class="about-scroll">
      <div class="about-poster">
        <svg width="0" height="0" aria-hidden="true" class="about-outline-defs"><defs><filter id="cftAboutOutlineUnion" x="-2%" y="-2%" width="104%" height="104%"><feMorphology in="SourceAlpha" operator="erode" radius=".8" result="interior"/><feComposite in="SourceGraphic" in2="interior" operator="out"/></filter></defs></svg><span class="about-watermark" aria-hidden="true">MODEL<br>ARCHIVE</span>
        <header class="about-poster-head">
          <img class="about-wordmark" src="about-wordmark.svg" alt="CivitaiFreeTool 下载器" width="2048" height="617"/>
          <div class="about-release"><span>LOCAL VERSION</span><strong class="about-ver">${esc(ver)}</strong></div>
          <button class="about-close" id="aboutClose" type="button" aria-label="关闭关于"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><use href="#i-x"/></svg></button>
        </header>
        <section class="about-poster-copy">
          <span class="about-eyebrow">YOUR MODELS / YOUR WORKBENCH</span>
          <h2 class="about-name" id="aboutTitle">关于 CivitaiFreeTool</h2>
          <p class="about-slogan">下载、归档、反向解析与工作流分析。<br>一个工作台，整理你的模型收藏。</p>
          <div class="about-signal"><span aria-hidden="true">&gt;&gt;&gt;</span><b data-i18n="about.license.badge">仅限个人非商业使用</b><span aria-hidden="true">CFT / LOCAL</span></div>
          <div class="about-author">
            <a class="about-contact" id="rdHome" href="https://space.bilibili.com/273101122">作者：爱德怀斯official <span aria-hidden="true">↗</span></a>
            <a class="about-contact" id="rdGroup" href="https://qm.qq.com/q/EbnuVZB4wE">QQ 群：909810278 <span aria-hidden="true">↗</span></a>
          </div>
        </section>
        <figure class="about-stage" aria-label="角色插画">
          <div class="about-city" aria-hidden="true"><i></i><i></i><i></i><span></span></div>
          <img class="about-character" src="about-character-v1.png" alt="粉色头发、蓝色帽子的Q版角色" width="1254" height="1254"/>
          <figcaption class="about-character-code" aria-hidden="true">CFT / COLLECTION</figcaption>
        </figure>
        <div class="about-poster-caption"><h3>模型收藏，从这里开始<span aria-hidden="true">↗</span></h3><p>CIVITAI FREE TOOL / MODEL WORKBENCH</p></div>
      </div>
      <details class="about-details">
        <summary id="aboutDetailsToggle"><b data-i18n="about.credits">软件许可、字体与鸣谢</b> <span aria-hidden="true">＋</span></summary>
        <div class="about-details-body">
          <p class="about-license-summary" data-i18n="about.license.summary">${esc(CFTI18n.t('about.license.summary'))}</p>
          <section class="ef-credits" aria-label="字体与设计出处">
            
            <div class="about-credit"><b>鸿蒙黑体 / HarmonyOS Sans</b><a id="aboutDisplayFontSource" href="https://developer.huawei.com/consumer/cn/design/resource/">原始发布与授权记录 ↗</a></div>
            <div class="about-credit"><b>LINE Seed Sans Bold / Dalton Maag Ltd</b><a id="aboutBodyFontSource" href="https://seed.line.me/">字体与许可 ↗</a></div>
            <p class="about-legal">终末地为非官方视觉参考。LINE Seed Sans Bold 1.002（© LINE 2020）按 SIL OFL 1.1 使用；字体与许可记录见源码 docs/FONT-NOTICES.md。</p>
          </section>
          <section class="about-thanks" aria-label="社区贡献者"><h4>感谢社区贡献者</h4><div class="about-contribs" id="aboutContribs" role="status" aria-live="polite">正在读取贡献者…</div></section>
          <div class="about-license-text" lang="zh-CN"></div>
        </div>
      </details>
    </div>
    <div class="rd-actions about-actions">
      <div class="about-action-base"><button class="btn" id="aboutWebsite" data-action-icon="globe" data-i18n="about.website">软件官网</button></div><div class="about-action-base"><button class="btn" id="aboutGithub">GitHub 仓库</button></div><div class="about-action-base"><button class="btn" id="aboutReportBug" data-i18n="about.bug.report">上报问题</button></div><div class="about-action-base"><button class="btn" id="aboutCheckUpdate" data-i18n="about.update.check">检测更新</button></div>
      <div class="about-action-base"><button class="btn btn-primary" id="aboutOk">知道了</button></div>
    </div>`;
  document.body.appendChild(mask);
  document.body.appendChild(dlg);

  const contributorsRequest=new AbortController(),entryAnimations=[];let closed=false;
  const details=dlg.querySelector('.about-details');
  details.addEventListener('toggle',async()=>{
    const body=details.querySelector('.about-license-text');
    if(!details.open||body.textContent)return;
    let license;
    try{license=await api.call('get_software_license');}catch{/* Show the local fallback below. */}
    if(closed)return;
    if(typeof license==='string'&&license.trim()){
      body.textContent=license;
    }else{
      body.removeAttribute('lang');
      body.dataset.i18n='about.license.unavailable';
      body.textContent=CFTI18n.t('about.license.unavailable');
    }
  });
  const updateStatus=document.createElement('span');updateStatus.className='about-update-status';updateStatus.setAttribute('role','status');dlg.querySelector('.about-actions').before(updateStatus);const report=text=>{updateStatus.textContent=text;setStatus(text);};
  dlg.querySelector('#aboutCheckUpdate').onclick=async()=>{const button=dlg.querySelector('#aboutCheckUpdate');button.disabled=true;report(CFTI18n.t('about.update.checking'));try{const result=await api.call('check_app_update');if(!result?.ok)throw Error('check');if(result.available){report(CFTI18n.t('about.update.available')+' '+result.version);delete button.dataset.i18n;const caption=button.querySelector('.ef-action-caption')||button;caption.dataset.i18n='about.update.open';caption.textContent=CFTI18n.t('about.update.open');button.onclick=()=>api.call('open_url',result.url);}else report(CFTI18n.t('about.update.current'));}catch{report(CFTI18n.t('about.update.failed'));}finally{button.disabled=false;}};

  const close = () => {if(closed)return;closed=true;contributorsRequest.abort();entryAnimations.forEach(a=>a.cancel());document.removeEventListener('keydown',onKey,true);CFTModalMotion.remove(mask);CFTModalMotion.remove(dlg);if(previousFocus?.isConnected)previousFocus.focus();};
  if(document.documentElement.dataset.endfield==='true'&&!(window.CFTMotion?.reduced()||matchMedia('(prefers-reduced-motion: reduce)').matches)){
    dlg.querySelectorAll('.about-poster-head,.about-poster-copy,.about-stage,.about-poster-caption').forEach((el,i)=>{const a=el.animate([{opacity:0,transform:'translateY(-14px)'},{opacity:1,transform:'translateY(0)'}],{duration:230,delay:i*18,easing:'cubic-bezier(.2,.75,.25,1)',fill:'backwards'});a.id='ef-about-enter';entryAnimations.push(a);});
  }
  function onKey(e){if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close();return;}if(e.key!=='Tab')return;const controls=[...dlg.querySelectorAll('button,a[href],summary,[tabindex]')].filter(el=>!el.disabled&&el.getClientRects().length);if(!controls.length)return;const first=controls[0],last=controls.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}
  document.addEventListener('keydown',onKey,true);$('#aboutOk',dlg).focus();
  $("#aboutOk",dlg).addEventListener("click", close);
  $("#aboutClose",dlg).addEventListener("click", close);
  mask.addEventListener("click", close);
  dlg.querySelectorAll("#aboutBodyFontSource,#aboutDisplayFontSource,#rdHome,#rdGroup").forEach(link=>link.addEventListener("click", e => { e.preventDefault(); api.call("open_url", e.currentTarget.href); }));
  for(const [id,url] of [['aboutWebsite','https://advicesama.github.io/CivitaiFreeTool/'],['aboutGithub','https://github.com/ADVICEsama/CivitaiFreeTool'],['aboutReportBug','https://github.com/ADVICEsama/CivitaiFreeTool/issues/new']]){
    dlg.querySelector('#'+id).onclick=async()=>{const copied=await window.__copyText(url);try{await api.call('open_url',url);report(CFTI18n.t(copied?'about.link.copied':'about.link.copyFailed'));}catch{report(CFTI18n.t('about.link.openFailed'));}};
  }
  // 贡献者：动态拉取 GitHub contributors（排除作者本人），失败回退静态致谢
  const box = $("#aboutContribs", dlg);
  const fallback = '<a class="about-contrib" href="https://github.com/guanhaisen" data-gh="guanhaisen">@guanhaisen</a><a class="about-contrib" href="https://github.com/LckHot" data-gh="LckHot">@LckHot</a>';
  fetch("https://api.github.com/repos/ADVICEsama/CivitaiFreeTool/contributors?per_page=10",{signal:contributorsRequest.signal})
    .then((r) => (r.ok ? r.json() : Promise.reject()))
    .then((list) => {
      if(closed)return;
      const others = (Array.isArray(list)?list:[]).filter((c) => typeof c.login==="string"&&c.login !== "ADVICEsama");
      if (!others.length) { box.innerHTML = fallback; return; }
      box.innerHTML = others.map((c) =>
        '<a class="about-contrib" href="#" data-gh="' + esc(c.login) + '" title="' + c.contributions + ' 次提交">' +
        (c.avatar_url ? '<img class="about-contrib-avatar" src="' + esc(c.avatar_url) + '&s=48" alt=""/>' : "") +
        '<span>@' + esc(c.login) + '<em>' + c.contributions + " 次提交</em></span></a>").join("");
    })
    .catch(() => { if(!closed)box.innerHTML = fallback; });
  box.addEventListener("click", (e) => {
    const a = e.target.closest("[data-gh]");
    if (a) { e.preventDefault(); api.call("open_url", "https://github.com/" + a.dataset.gh); }
  });
}
$("#aboutFloat").addEventListener("click", showAbout);
// 左上角 logo 点击 = 关于页
const _logoEl = document.querySelector(".nav-logo");
if (_logoEl) _logoEl.addEventListener("click", showAbout);

// ===== 全局悬浮提示（带动画，鼠标跟随） =====
(function () {
  const tip = document.createElement("div");
  tip.className = "tip-float";
  tip.style.display = "none";
  document.body.appendChild(tip);
  // The trigger can scroll away while the pointer stays still.
  let anchor = null, pending;
  const dismissTip = () => {
    clearTimeout(pending);
    anchor = null;
    clearTimeout(tip._h);
    tip.style.display = "none";
  };
  window.addEventListener("blur", dismissTip);
  document.documentElement.addEventListener("mouseleave", dismissTip);
  document.addEventListener("pointerdown", dismissTip, true);
  document.addEventListener("scroll", dismissTip, true);
  document.addEventListener("keydown", dismissTip, true);
  document.addEventListener("mousemove", (e) => {
    if (anchor && anchor.contains(e.target) && !e.buttons) return;
    if (anchor || e.buttons) dismissTip();
    if (e.buttons) return;
    const imageHost=e.target?.closest?.('img,.ms-img-wrap,.upd-info,.dt-cover,.dt-gallery,.iv-filmstrip');
    const imageCell=e.target?.closest?.('td');
    if(imageHost||imageCell?.querySelector('img')){tip.style.display='none';return;}
    const t = e.target && e.target.closest ? e.target.closest("[data-tip], td") : null;
    if (!t) { tip.style.display = "none"; return; }
    if(t.closest("#mmTable tbody")&&!["text","both"].includes(state.cfg.model_list_hover||"thumbnail")){tip.style.display="none";return;}
    let text = (t.dataset && t.dataset.tip) || "";
    if (!text && t.tagName === "TD") {
      const full = t.getAttribute("data-full");
      const cur = (t.textContent || "").trim();
      const truncated = full != null || (t.scrollWidth > t.clientWidth + 4) || cur.length >= 20;
      if (!truncated) { tip.style.display = "none"; return; }
      text = (full != null ? full : cur) || "";
    }
    if (!text || !text.trim()) { tip.style.display = "none"; return; }
    const button=t.closest('button,[role="button"],[role="tab"]');
    if (button) {
      dismissTip();
      anchor=button;
      const show=()=>{
        if (!button.isConnected || !button.matches(':hover')) return dismissTip();
        const box=button.getBoundingClientRect();
        showTip(text,box.left+box.width/2,box.bottom,box);
      };
      if(button.closest('.ef-model-icon-strip')) pending=setTimeout(show,350);
      else show();
    } else showTip(text,e.clientX,e.clientY);
  });
  function showTip(text,cx,cy,box) {
    tip.textContent = text.trim();
    tip.style.display = "block";
    tip.classList.add("show");
    const zf = parseFloat(document.documentElement.style.zoom) || 1;
    tip.style.maxWidth=Math.min(360,(innerWidth-16)/zf)+"px";
    tip.style.width=box?'max-content':'';
    const width=tip.offsetWidth*zf,height=tip.offsetHeight*zf;
    const x=box?cx-width/2:(cx+14+width>innerWidth-8?cx-width-14:cx+14);
    const y=cy+14+height>innerHeight-8?(box?box.top:cy)-height-14:cy+14;
    tip.style.left=Math.max(8,Math.min(x,innerWidth-width-8))/zf+"px";
    tip.style.top=Math.max(8,Math.min(y,innerHeight-height-8))/zf+"px";
    clearTimeout(tip._h);
    tip._h = setTimeout(dismissTip, 3000);
  }
})();

// ===== 模型管理右键菜单 =====
let ctxRow = null;
function placeContextMenu(menu,x,y){
  const z=parseFloat(getComputedStyle(document.documentElement).zoom)||1;
  if(menu.parentElement!==document.body)document.body.append(menu);
  menu.style.position='fixed';menu.style.zIndex='210000';menu.style.width=Math.min(300,(innerWidth-16)/z)+'px';menu.style.maxWidth=menu.style.width;menu.style.minWidth='0';
  menu.style.display='block';menu.style.maxHeight=Math.max(100,(innerHeight-16)/z)+'px';
  const rect=menu.getBoundingClientRect();
  menu.style.left=Math.max(8,Math.min(x,innerWidth-rect.width-8))/z+'px';
  menu.style.top=Math.max(8,Math.min(y,innerHeight-rect.height-8))/z+'px';
}
function contextAction(act,label,icon,tip=''){
  return '<button type="button" class="ctx-item'+(act==='del'?' danger':'')+'" data-act="'+esc(act)+'" title="'+esc(tip||label)+'" data-tip="'+esc(tip||label)+'">'+_icon(icon)+'<span>'+esc(label)+'</span></button>';
}
function showModelContextMenu(e,row){
  if(!row)return;e.preventDefault();ctxRow=row;detailImgCtx=null;
  const menu=$('#ctxMenu');
  const action=(act,label,icon,tip)=>contextAction(act,label,icon,tip);
  const group=(label,icon,items)=>'<details class="ctx-group"><summary class="ctx-group-label" data-tip="展开'+esc(label)+'功能；菜单项可悬停查看用途">'+_icon(icon)+label+_icon('chevron-down','ic ctx-chevron')+'</summary><div>'+items+'</div></details>';
  menu.innerHTML='<div class="ctx-caption">'+esc(row.civitai_name||row.name||'模型操作')+'</div>'+
    action('detail','查看模型信息','info')+action('share',CFTI18n.t('share.action'),'external')+action('favorite',isModelFavorite(row.path)?'取消收藏置顶':'收藏并置顶','star')+action('folder','打开所在文件夹','folder')+action('move','移动到…文件夹','folder','只移动当前右键模型及附属文件、图片文件夹，不包含其它勾选模型')+action('site','打开 C站','external')+
    '<hr class="ctx-sep"/>'+group('复制','copy',action('copy_name','复制文件名','copy')+action('copy_cname','复制 C站模型名','copy')+action('copy_path',CFTI18n.t('models.copyPath'),'copy')+action('copy_site',CFTI18n.t('models.copySite'),'copy')+action('copy_cover',CFTI18n.t('models.copyCover'),'copy'))+
    group('改名与整理','pencil',action('rename','自定义改名','pencil')+action('rename_c','文件名 → C站名称','pencil')+action('localize','文件名翻译为中文','file')+action('organize','按分类规则整理','folder','按设置里的分类规则移动此模型及附属文件；不是刷新或扫描，需先配置目标环境'))+
    group('元数据与更新','settings',action('rp','识别模型信息','search')+action('sdjson','生成 SD 元数据 JSON','file')+action('wl','不再提醒此模型更新','refresh'))+
    '<hr class="ctx-sep"/>'+action('del','移入回收站','trash','可从系统回收站恢复');
  menu.querySelectorAll('.ctx-group').forEach(group=>{
    group.querySelector('summary').addEventListener('click',()=>{if(!group.open)menu.querySelectorAll('.ctx-group').forEach(other=>{if(other!==group)other.open=false;});});
    group.addEventListener('toggle',()=>{
    if(group.open)menu.querySelectorAll('.ctx-group').forEach(other=>{if(other!==group)other.open=false;});
    const box=menu.getBoundingClientRect();placeContextMenu(menu,box.left,box.top);
  });});
  placeContextMenu(menu,e.clientX,e.clientY);
}
$("#mmTable tbody").addEventListener("contextmenu",e=>{
  const tr=e.target.closest('tr[data-path]');if(tr)showModelContextMenu(e,state.display.find(r=>r.path===tr.dataset.path));
});
document.addEventListener("click", (e) => {
  const menu = $("#ctxMenu");
  if (menu.style.display !== "none" && !e.target.closest("#ctxMenu")) {
    menu.style.display = "none";
  }
});
$("#ctxMenu").addEventListener("click", async (e) => {
  const item = e.target.closest(".ctx-item[data-act]");
  if (!item || /^(img_|dl_)/.test(item.dataset.act) || !ctxRow) return;
  const act = item.dataset.act;
  $("#ctxMenu").style.display = "none";
  const path = ctxRow.path;
  try {
    if(act==='share'){await window.CFTModelShare.create(ctxRow.path);return;}
    if(['copy_path','copy_site','copy_cover'].includes(act)){
      const row=ctxRow;let value=act==='copy_path'?row.path:'';
      if(act!=='copy_path'){
        const raw=await api.call('get_model_detail',row.path);const detail=typeof raw==='string'?JSON.parse(raw):raw||{};
        if(act==='copy_site'){const info=detail.info||{};const mid=row.modelId||info.modelId||info.id;value=row.url||info.url||(mid?'https://civitai.com/models/'+encodeURIComponent(mid):'');if(!/^https:\/\/(?:www\.)?civitai\.(?:com|red)\/models\//i.test(value))value='';}
        else {const cover=(detail.covers||[]).find(c=>/^https?:\/\//i.test(c.orig_url||c.url||''));value=cover&&(cover.orig_url||cover.url)||'';}
      }
      if(!value){showToast(CFTI18n.t('models.noLink'));return;}
      await window.__copyText(value);showToast(CFTI18n.t('models.copied'));return;
    }
    if (act === "favorite") {await toggleModelFavorite(path);return;}
    if (act === "detail") {await showModelDetail(path,"",{full:true});return;}
    if (act === "folder") { api.call("open_in_folder", path); return; }
    if (act === "copy_name") {
      try { await window.__copyText(ctxRow.name || ""); setStatus("已复制文件名: " + ctxRow.name); }
      catch (e) { setStatus("复制失败"); }
    } else if (act === "copy_cname") {
      try { await window.__copyText(ctxRow.civitai_name || "-"); setStatus("已复制C站模型名: " + (ctxRow.civitai_name || "-")); }
      catch (e) { setStatus("复制失败"); }
    } else if (act === "site") {
      const url = ctxRow.url || ("https://" + (state.cfg.site_domain || "civitai.red") + "/models/" + (ctxRow.modelId || ""));
      api.call("open_url", url);
    } else if (act === "wl") {
      const mid = ctxRow.modelId || "";
      if (!mid) { setStatus("该模型没有 C 站信息，无法加入白名单"); return; }
      const r = await api.call("add_update_whitelist", mid, ctxRow.civitai_name || ctxRow.name || "");
      setStatus((r && r.msg) || "已加入白名单");
    } else if (act === "rename") {
      showRenameDialog(path, ctxRow.name);
    } else if (act === "rename_c") {
      await api.call("mm_rename", [path]);
      setStatus("改名完成，刷新中...");
      await api.call("scan_models");
      pollMmScan();
    } else if (act === "sdjson") {
      await api.call("mm_gen_json", [path], true);
      setStatus("SD json 已生成");
      await api.call("scan_models");
      pollMmScan();
    } else if (act === "localize") {
      await api.call("mm_localize", [path]);
      setStatus("汉化完成，刷新中...");
      await api.call("scan_models");
      pollMmScan();
    } else if (act === "rp") {
      await api.call("rp_add_paths", [path]);
      setStatus("已发送去识别模型信息");
      document.querySelector('.nav-tab[data-page="reverse"]').click();
    } else if (act === "organize") {
      await api.call("mm_organize", [path]);
      setStatus("整理完成，刷新中...");
      await api.call("scan_models");
      pollMmScan();
    } else if (act === "move") {
      await showMoveDialog(path);
    } else if (act === "del") {
      if (!(await confirmBox("确定将「" + (ctxRow.name || path) + "」移入回收站？"))) return;
      const res = await api.call("rm_file", path);
      setStatus(res && res.msg ? res.msg : "已删除");
      // 粒化消散：卡片被切成微粒后自行移除，下方卡片接力
      try{
        if(!res || res.ok !== false){
          const card=[...document.querySelectorAll('#mmMasonry .ms-card,#mmTable tbody tr[data-path]')]
            .find(el=>el.dataset && el.dataset.path===path);
          if(card){
            const box=card.getBoundingClientRect();
            window.CFTParticleVanish?.run(card,{origin:{x:box.left+box.width/2,y:box.top+box.height/2}});
          }
        }
      }catch(_){}
      await api.call("scan_models");
      pollMmScan();
    }
  } catch (err) {
    setStatus("操作失败: " + err);
  }
});

// 改名弹窗
async function showRenameDialog(path, oldName) {
  try { const suggested=await api.call("get_rename_default",path);if(typeof suggested === "string" && suggested)oldName=suggested; }catch(_){}
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog";
  const oldBase = String(oldName || "").replace(/\.(safetensors|ckpt|pt|pth|bin|onnx|gguf|sft)$/i, "");
  dlg.innerHTML =
    '<div class="rd-title">改名（保留扩展名）</div>' +
    '<input class="input rd-input" id="rdInput" value="' + esc(oldBase) + '" placeholder="输入新文件名"/>' +
    '<div class="rd-actions">' +
    '<button class="btn" id="rdCancel">取消</button>' +
    '<button class="btn btn-primary" id="rdOk">确定</button></div>';
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  const inp = $("#rdInput");
  inp.focus();
  inp.select();
  const close = () => { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); };
  $("#rdCancel").addEventListener("click", close);
  mask.addEventListener("click", close);
  $("#rdOk").addEventListener("click", async () => {
    const name = inp.value.trim();
    close();
    if (!name) return;
    const res = await api.call("rename_file", path, name);
    setStatus(res && res.msg ? res.msg : "改名完成");
    await api.call("scan_models");
    pollMmScan();
  });
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") $("#rdOk").click(); });
}

async function showMoveDialog(path) {
  if(mmMoving){setStatus('已有移动任务正在进行');return;}
  mmMoving=true;
  try{
    const progress=await api.call('get_mm_progress');if(progress?.running){setStatus('已有模型操作正在进行');return;}
    const destination=await pickFolderModal({title:'移动当前模型到…文件夹',anyFolder:true});if(!destination)return;
    const name=String(path).split(/[\\/]/).pop();
    const confirmation=await confirmBoxRaw('<p>只移动当前模型：<b>'+esc(name)+'</b></p><p>目标：'+esc(destination)+'</p><p>附属文件、同名 .images 图片目录一起移动。同名冲突不覆盖，不包含其它勾选模型。</p>','移动单个模型');
    if(!confirmation)return;if(confirmation.root)confirmation.root.remove();
    const result=await api.call('move_file_to',path,destination);setStatus(result?.msg||'移动未完成');
    if(result?.ok){_mmFolderTree=null;mmScan();if(detailRow?.path===path&&result.path)showModelDetail(result.path);}
  }catch(_){setStatus('移动未完成，请检查原目录与目标目录');}
  finally{mmMoving=false;}
}

function pollMmProgress(coverPaths = null) {
  const t = setInterval(async () => {
    const p = await api.call("get_mm_progress");
    if (p && p.running) {
      setStatus((p.msg || "处理中") + " " + p.done + "/" + p.total);
      $("#mmCount").textContent = "";
    } else if (p && !p.running && p.total > 0) {
      clearInterval(t);
      setStatus(p.msg || "完成");
      if (p.result && typeof p.result === "object" && !Array.isArray(p.result) && p.result.ok !== undefined) {
        setStatus(p.msg + "（成功 " + p.result.ok + "，跳过 " + (p.result.skip || 0) + "）");
      }
      if (coverPaths) for (const path of coverPaths) mmInvalidateCover(path);
      await api.call("scan_models");
      pollMmScan();
    }
  }, 700);
}

mmOp("mmVerify", (p) => api.call("mm_verify", p));
mmOp("mmJson", (p) => api.call("mm_gen_json", p, true));
document.addEventListener('click',e=>{if(e.target.closest('#mmBatchCovers'))$('#mmCovers').click();});
mmOp("mmCovers", (p) => api.call("mm_download_covers", p));
async function pollTranslation(jobId, paths) {
  while (true) {
    const p = await api.call("get_mm_progress");
    if (!p || p.job_id !== jobId) return;
    setStatus(p.running ? CFTI18n.t('translation.busy') + " " + p.done + "/" + p.total : p.msg);
    if (!p.running) {
      if (p.result && detailRow && !detailRow.history_id && paths.includes(detailRow.path) &&
          document.body.classList.contains("model-detail-open")) await showModelDetail(detailRow.path);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}
mmOp("mmTranslate", (p) => api.call("mm_translate_descs", p));
$("#mmOrganize").addEventListener("click", async () => {
  if (!(state.cfg && state.cfg.target_env)) {
    confirmBox("请先在 设置 → 分类规则 选择 目标环境（WebUI / ComfyUI），才能整理模型");
    return;
  }
  if ((state.cfg.organize_mode || "manual") === "manual") {
    const paths = Array.from(state.mmChecked);
    const rows = state.display.filter((r) => paths.includes(r.path));
    if (!rows.length) { setStatus("请先勾选要整理的模型"); return; }
    setStatus("手动整理：共 " + rows.length + " 个，逐个选择目标文件夹 …");
    for (const r of rows) {
      const dir = await api.call("pick_dir");
      if (!dir) break;
      const res = await api.call("move_file_to", r.path, dir);
      setStatus(res && res.msg ? res.msg : "已移动 " + r.name);
    }
    mmScan();
    return;
  }
  const paths=mmCheckedPaths();if(!paths){setStatus("请先勾选当前筛选结果中的模型");return;}
  const result=await api.call("mm_organize",paths);if(!result?.started){setStatus(result?.msg||"整理未开始");return;}pollMmProgress();
});
mmOp("mmCleanup", (p) => api.call("mm_cleanup", p));
$("#mmRestore").addEventListener("click", async () => {
  if (!(state.cfg && state.cfg.target_env)) {
    confirmBox("请先在 设置 → 分类规则 选择 目标环境（WebUI / ComfyUI）");
    return;
  }
  setStatus("正在扫描可恢复的模型 …");
  const prev = await api.call("mm_restore_organize", true);
  if (!prev || !prev.ok) { setStatus(prev ? prev.msg : "扫描失败"); return; }
  if (!prev.count) { setStatus("没有发现需要恢复的模型 "); return; }
  const root = (state.cfg.models_dir || "").replace(/\\/g, "/");
  const lines = prev.items.slice(0, 30).map((it) =>
    "· " + esc(it.src.split(/[\\/]/).pop()) + " → " + esc(it.dest.replace(/\\/g, "/").replace(root, "")) + "（" + esc(it.why) + "）").join("<br/>");
  const more = prev.count > 30 ? "<br/>… 共 " + prev.count + " 个" : "";
  const ok = await confirmBox(
    "<div style='font-size:calc(12px * var(--type-scale, 1));color:var(--text-dim);line-height:1.8'>以下模型将被移回标准目录（只移动不删除，json/封面随行）：</div><div style='font-size:calc(12px * var(--type-scale, 1));line-height:1.9;max-height:240px;overflow:auto;margin-top:6px'>" + lines + more + "</div>",
    "恢复误整理");
  if (!ok) return;
  setStatus("正在恢复 …");
  const res = await api.call("mm_restore_organize", false);
  setStatus(res && res.msg ? res.msg : "恢复完成");
  mmScan();
});
function updateOrganizeBtns() {
  const env = state.cfg && state.cfg.target_env;
  const mode = (state.cfg && state.cfg.organize_mode) || "manual";
  const canAuto = env && mode !== "manual";
  const el = $("#mmRestore");
  if (el) el.style.display = canAuto ? "" : "none";
}
updateOrganizeBtns();
// 扫描走独立的 scan_state 轮询（不走 mm_progress）
$("#mmRefresh").addEventListener("click", () => {
  setStatus("刷新中 ...");
  api.call("scan_models").catch(() => {});
  pollMmScan();
});
$("#mmScan").addEventListener("click", () => mmScan());

// 改名：主按钮执行默认动作（设置可改），hover 显示二级菜单
function mmRenameRun(act) {
  const p = mmCheckedPaths();
  if (!p) { setStatus("请先勾选或选中模型"); return; }
  if (act === "custom") {
    const first = state.display.find((r) => r.path === p[0]);
    if (first) { showRenameDialog(first.path, first.name); return; }
    setStatus("未找到选中模型"); return;
  }
  mmRenamePreview(act, p);      // 批量改名：先试算预览，确认后才执行
}

// 批量改名预览（只读试算 → 用户确认 → 才真正执行）
async function mmRenamePreview(act, paths) {
  const label = act === "rename_c" ? "文件名 → C站名称" : "文件名 → 中文";
  setStatus("试算中（未修改任何文件）…");
  let r = null;
  try { r = await api.call("mm_rename_preview", act, paths); } catch (e) { setStatus("试算失败：" + e); return; }
  const items = ((r && r.items) || []).filter((x) => x && x.old);
  if (!items.length) { setStatus("没有可改名的模型（先勾选）"); return; }
  const willChange = items.filter((x) => x.new && !x.same);
  const rows = items.map((it) => {
    const tag = it.new && !it.same ? "" : ' <span class="rp-skip">' + (it.new ? "名字已相同" : "跳过") + "</span>";
    return "<tr><td class=\"rp-old\" data-tip=\"" + esc(it.old) + "\">" + esc(short(it.old, 46)) + "</td>" +
      '<td class="rp-arrow">→</td>' +
      '<td class="rp-new" data-tip="' + esc(it.new || "") + '">' + esc(short(it.new || "—", 46)) + tag + "</td></tr>";
  }).join("");
  const mask = document.createElement("div");
  mask.className = "rd-mask";
  const dlg = document.createElement("div");
  dlg.className = "rename-dialog rp-dlg";
  dlg.innerHTML =
    '<div class="rd-title">批量改名预览 · ' + esc(label) + "</div>" +
    '<div class="rp-hint">以下为<b>试算结果，尚未修改任何文件</b>；点「应用」才会执行。</div>' +
    '<div class="rp-list"><table class="rp-tb"><thead><tr><th>原文件名</th><th></th><th>新文件名</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
    '<div class="rd-actions"><span class="rp-count">共 ' + items.length + " 项，将改动 " + willChange.length + " 项</span><span style=\"flex:1\"></span>" +
    '<button class="btn" id="rpCancel">取消</button>' +
    '<button class="btn btn-primary" id="rpApply"' + (willChange.length ? "" : " disabled") + ">应用 " + willChange.length + " 项</button></div>";
  const close = () => { try { CFTModalMotion.remove(mask); CFTModalMotion.remove(dlg); } catch (e) { /* 忽略 */ } };
  document.body.appendChild(mask);
  document.body.appendChild(dlg);
  mask.addEventListener("click", close);
  dlg.querySelector("#rpCancel").addEventListener("click", close);
  dlg.querySelector("#rpApply").addEventListener("click", () => {
    close();
    setStatus(label + " 开始 …");
    api.call(act === "rename_c" ? "mm_rename" : "mm_localize", paths).then(result => {
      if(!result?.started){setStatus(result?.msg||"改名未开始");return;}
      // These APIs start a background worker; do not scan until it finishes.
      pollMmProgress();
    }).catch(() => setStatus("改名未开始，请重试"));
  });
}
$("#mmRenameMain").addEventListener("click", () => {
  const def = (state.cfg && state.cfg.rename_menu_default) || "custom";
  mmRenameRun(def);
});
// 子菜单显示：JS 延迟隐藏（200ms 缓冲，穿过空隙不消失）+ CSS hover 双保险
let renameHideTimer = null;
$("#mmRenameGroup").addEventListener("mouseenter", () => {
  clearTimeout(renameHideTimer);
  $("#mmRenameSub").style.display = "block";
});
$("#mmRenameGroup").addEventListener("mouseleave", () => {
  renameHideTimer = setTimeout(() => { $("#mmRenameSub").style.display = "none"; }, 200);
});
$("#mmRenameSub").addEventListener("mouseenter", () => {
  clearTimeout(renameHideTimer);
  $("#mmRenameSub").style.display = "block";
});
$("#mmRenameSub").addEventListener("click", (e) => {
  const item = e.target.closest(".submenu-item");
  if (!item) return;
  $("#mmRenameSub").style.display = "none";
  mmRenameRun(item.dataset.act);
});
$("#mmSendRp").addEventListener("click", async () => {
  const p = mmCheckedPaths();
  if (!p) { setStatus("请先勾选或选中模型"); return; }
  if(!await api.call("rp_add_paths", p))return;
  switchPage("reverse");await rpRefresh();
  setStatus("已发送 " + p.length + " 个到反向解析，请点击开始反查");
});

// 批量从 C 站同步：勾选模型 → 加入反向解析队列并立即开始 → 进度 → 汇总
let _batchSyncBusy = false;
async function mmSyncBatchRun() {
  if (_batchSyncBusy) { setStatus("批量同步正在进行中…"); return; }
  const paths = mmCheckedPaths();
  if (!paths) { setStatus("请先勾选要同步的模型（可先「全选」）"); return; }
  const ok = await confirmBox(
    "将从 C 站获取这 " + paths.length + " 个模型的最新信息（名称 / 简介 / 触发词 / 版本等），并更新本地记录。" +
    "\n\n每模型约 1~4 秒，数据量大时需要较长时间。开始吗？");
  if (!ok) return;
  _batchSyncBusy = true;
  try {
    await api.call("rp_add_paths", paths);
    if(!await api.call("rp_start", paths)){setStatus("反查未开始，请检查 API Key 或已有任务");return;}
    const t0 = Date.now();
    let st = null;
    while (true) {
      await new Promise((r) => setTimeout(r, 1500));
      st = await api.call("rp_state").catch(() => null);
      if (st && st.total) setStatus("批量同步中… " + (st.done || 0) + " / " + st.total);
      if (!st || st.running === false) break;
      if (Date.now() - t0 > 3 * 3600 * 1000) break;
    }
    const rows = (await api.call("rp_get_rows").catch(() => null)) || [];
    const failN = rows.filter((r) => /失败|未收录|错误/.test(String(r.status || ""))).length;
    const okN = Math.max(0, rows.length - failN);
    setStatus("批量同步完成：成功 " + okN + " 个" + (failN ? "，失败/未收录 " + failN + " 个" : "") + "（列表显示如需刷新请点「刷新」）");
    try { if (typeof window.toast === "function") window.toast("批量同步完成：成功 " + okN + " 个" + (failN ? "，失败 " + failN + " 个" : ""), 5000); } catch (e) { }
  } catch (e) {
    setStatus("批量同步失败：" + (e && e.message || e));
  } finally {
    _batchSyncBusy = false;
  }
}
document.querySelectorAll(".mm-metro [data-act='syncbatch']").forEach((it) => {
  if (it._sb) return; it._sb = 1;
  it.addEventListener("click", () => { _closeMmMenus(); mmSyncBatchRun(); });
});

// 打开入口：行双击 / 瀑布流卡片双击（单击统一为选中）

// ================= 反向解析 =================
function rpStatusCls(st) {
  const t = String(st || "");
  if (/成功|完成|匹配到|已收录/.test(t)) return "ok";
  if (/反查中|进行|匹配中|处理中/.test(t)) return "run";
  if (/失败|错误|未收录|文件不存在/.test(t)) return "err";
  return "wait";
}
function rpStatusGlyph(c) { return c === "ok" ? "\u2713 " : c === "run" ? "\u25cc " : c === "err" ? "\u00d7 " : ""; }
function rpProgRender(s2) {
  const el = $("#rpProg");
  if (!el) return;
  if (s2 && s2.running) {
    el.style.display = "";
    el.classList.toggle("paused", !!s2.paused);
    $("#rpProgTxt").textContent = s2.paused ? "已暂停" : "正在反查";
    $("#rpProgN").textContent = (s2.done || 0) + " / " + (s2.total || 0);
  } else if (s2 && s2.total > 0) {
    el.style.display = "";
    el.classList.remove("paused");
    $("#rpProgTxt").textContent = "本轮完成";
    $("#rpProgN").textContent = (s2.done || 0) + " / " + s2.total;
  } else {
    el.style.display = "none";
  }
}
const rpChecked = new Set();
let rpShown = [], rpRenderSignature = "";
function rpVisibleRows(rows) {
  const kw = $("#rpFilter").value.trim().toLowerCase(), failed = $("#rpOnlyFailed").checked;
  return rows.filter(r => (!failed || rpStatusCls(r.status) === "err") && (!kw || [r.path,r.model,r.status].some(v => String(v || "").toLowerCase().includes(kw))) && (!window.CFTReverse || CFTReverse.matches(r)));
}
function rpSelectionSync() {
  const visible = new Set(rpShown.map(r => r.path));
  for(const path of rpChecked)if(!visible.has(path))rpChecked.delete(path);
  const count = rpChecked.size, all = $("#rpSelectAll");
  all.checked = rpShown.length > 0 && count === rpShown.length;all.indeterminate = count > 0 && count < rpShown.length;
  $("#rpSelectedCount").textContent = "已选 " + count + " 项";
  $("#rpRemoveSel").disabled = !count;$("#rpStartSelected").disabled = !count || !!state.rpRunning;
}
let rpRefreshRequest=0;
async function rpRefresh() {
  const request=++rpRefreshRequest;
  const rows = await api.call("rp_get_rows") || [];
  if(request!==rpRefreshRequest)return;
  state.rpRows = rows;
  rpShown = rpVisibleRows(rows);rpSelectionSync();
  const signature = JSON.stringify([rpShown,Array.from(rpChecked)]);
  if(signature === rpRenderSignature){window.CFTReverse?.sync(rows,rpShown);return;}rpRenderSignature = signature;
  $("#rpTable tbody").innerHTML = rpShown.map(r => {
    const p=String(r.path||""),base=p.replace(/[\\/]+$/,"").split(/[\\/]/).pop()||p;
    const dir=base.length<p.length?p.slice(0,p.length-base.length):"",st=rpStatusCls(r.status),sha=String(r.sha||"");
    return '<tr data-path="'+esc(p)+'"'+(rpChecked.has(p)?' class="sel-row"':'')+'><td class="rp-check-col" aria-hidden="true"></td>'+
      '<td class="c-file" title="'+esc(p)+'"><div class="rp-fname">'+esc(base)+'</div><div class="rp-fdir file-subpath">'+esc(dir)+'</div></td>'+
      '<td class="c-sha"><span class="rp-sha" title="'+esc(sha)+'">'+esc(sha.length>18?sha.slice(0,18)+"…":sha)+'</span></td>'+
      '<td><span class="rp-st '+st+'">'+rpStatusGlyph(st)+esc(r.status||"")+'</span></td>'+
      '<td class="c-name"><div class="rp-model" title="'+esc(r.model||"")+'">'+esc(r.model||"")+'</div></td><td>'+esc(r.version||"")+'</td></tr>';
  }).join("") || '<tr class="rp-empty"><td colspan="6">'+(rows.length?"没有符合筛选的项目":"暂无待反查任务；点击上方逐步教程")+'</td></tr>';
  window.CFTReverse?.sync(rows,rpShown);
}
$("#rpFilter").addEventListener("input",rpRefresh);
$("#rpOnlyFailed").addEventListener("change",rpRefresh);
$("#rpFilterClear").addEventListener("click",()=>{$("#rpFilter").value="";$("#rpOnlyFailed").checked=false;rpRefresh();});
$("#rpSelectAll").addEventListener("change",()=>{for(const r of rpShown){if($("#rpSelectAll").checked)rpChecked.add(r.path);else rpChecked.delete(r.path);}rpRefresh();});
$("#rpTable tbody").addEventListener("click",e=>{
  const row=e.target.closest('tr[data-path]');if(!row)return;
  if(e.target.closest('button,a'))return;
  if(e.target.matches('.rp-row-check')){if(e.target.checked)rpChecked.add(row.dataset.path);else rpChecked.delete(row.dataset.path);}
  else{if(rpChecked.has(row.dataset.path))rpChecked.delete(row.dataset.path);else rpChecked.add(row.dataset.path);}
  rpRefresh();
});
$("#rpRemoveSel").addEventListener("click",async()=>{
  const paths=rpShown.filter(r=>rpChecked.has(r.path)).map(r=>r.path);if(!paths.length)return;
  if(!await confirmBox("移除这 "+paths.length+" 条反查列表记录？不会删除模型文件；进行中的任务会保留。"))return;
  const r=await api.call("rp_remove_selected",paths);setStatus(r?.msg||"列表移除未完成");await rpRefresh();
});
$("#rpClearAll").addEventListener("click",async()=>{
  if(!await confirmBox("确定清空反向解析列表？只清列表记录，不删除模型文件。"))return;
  if(!await api.call("rp_clear")){setStatus("反查进行中，请先停止后再清空");return;}rpChecked.clear();await rpRefresh();
});
async function rpStartScope(selected=false) {
  if(state.rpRunning){setStatus("已有反查正在运行");return;}
  const paths=rpShown.filter(r=>!selected||rpChecked.has(r.path)).map(r=>r.path);
  if(!paths.length){setStatus(selected?"请先勾选要反查的模型":"没有符合筛选的待反查模型");return;}
  const started=await api.call("rp_start",paths,$("#rpOnlyFailed").checked);
  if(!started){setStatus("反查未开始：请检查 API Key、失败筛选或已有任务");return;}
  window.CFTEndfield?.signal('reverse',true);state.rpRunning=true;$("#rpStart").disabled=true;$("#rpStartSelected").disabled=true;$("#rpPause").disabled=false;$("#rpStop").disabled=false;pollRp();
}
$("#rpStart").addEventListener("click",()=>rpStartScope(false));
$("#rpStartSelected").addEventListener("click",()=>rpStartScope(true));
$("#rpTutorial").addEventListener("click",startReverseTutorial);

$("#rpPause").addEventListener("click", async () => {
  const paused = await api.call("rp_pause");
  $("#rpPause").textContent = paused ? "继续" : "暂停";
});
$("#rpStop").addEventListener("click", async () => {
  await api.call("rp_stop");
  $("#rpPause").disabled = true;
  $("#rpStop").disabled = true;
});

function pollRp() {
  const t = setInterval(async () => {
    let s = null;
    try {
      s = await api.call("rp_state");
      await rpRefresh();
    } catch (e) { s = null; }
    state.rpRunning=!!s?.running;window.CFTEndfield?.signal('reverse',state.rpRunning);rpSelectionSync();rpProgRender(s);
    if (s && s.running) setStatus("反向解析 " + s.done + "/" + s.total + (s.paused ? "（已暂停）" : ""));
    else if (s && !s.running && s.total > 0) {
      clearInterval(t);
      $("#rpStart").disabled = false;
      $("#rpPause").disabled = true;
      $("#rpStop").disabled = true;
      $("#rpPause").textContent = "暂停";
      rpProgRender(s);
      setStatus("反向解析完成");
    }
  }, 800);
}

// ================= 设置 =================
// 只保留终末地亮/暗；旧主题配置按原亮暗迁移，不会复活已移除的主题。
function normalizeEndfieldTheme(value, cfg = {}) {
  const theme = String(value || "");
  if (theme === "light_endfield" || theme === "dark_endfield") return theme;
  if (theme === "metro") return cfg.ui_scheme === "dark" ? "dark_endfield" : "light_endfield";
  if (theme.startsWith("light") || theme === "modern") return "light_endfield";
  if (!theme && cfg.dark_mode === false) return "light_endfield";
  return "dark_endfield";
}
function normalizeThemeConfig(cfg) {
  if (!cfg) return;
  cfg.theme = normalizeEndfieldTheme(cfg.theme, cfg);
  if (!cfg.download_hud_theme || cfg.download_hud_theme === "follow") cfg.download_hud_theme = "follow";
  else cfg.download_hud_theme = normalizeEndfieldTheme(cfg.download_hud_theme, cfg);
}
// [分组, key, 标签, 类型, 选项]
const SETTING_FIELDS = [
  ["基本", "api_key", "Civitai API Key", "password"],
  ["基本", "download_dir", "下载目录", "text"],
  ["基本", "models_dirs", "模型管理目录（每行一个）", "dirs"],
  ["基本", "site_domain", "站点域名", "select", ["civitai.red", "civitai.com"]],
  ["网络", "relay_enabled", "自建下载中转", "bool"],
  ["网络", "relay_url", "中转地址", "text"],
  ["网络", "relay_key", "中转口令", "password"],
  ["网络", "proxy_enabled", "启用代理", "bool"],
  ["网络", "ssl_verify", "启用证书验证", "bool"],
  ["网络", "proxy_address", "代理地址", "text"],
  ["下载", "max_concurrent_downloads", "同时下载数量", "number"],
  ["网络", "download_timeout", "下载超时(秒)", "number"],
  ["网络", "download_retry", "断流自动重试次数", "number"],
  ["网络", "hash_threads", "哈希线程数", "number"],
  ["下载", "multi_file_download", "多文件版本下载方式", "select", [["ask", "弹窗多选（无人操作 10 秒选第一个）"], ["first", "直接下载第一个"], ["all", "直接下载全部模型文件"]]],
  ["下载", "gen_metadata", "完成后自动生成 json/info", "bool"],
  ["下载", "download_cover", "下载封面并保存为本地缩略图", "bool"],
  ["下载", "ask_move_after_download", "完成后询问移动分类", "bool"],
  ["下载", "rename_clean_rules", "文件名清理符号", "select", [["", "不清理"], ["comma", "去逗号（推荐）"], ["comma,paren", "去逗号 + 括号"], ["comma,paren,dash", "去逗号+括号，横线/下划线→空格"]]],
  ["下载", "metadata_format", "metadata 格式", "select", ["sd", "civitai", "both"]],
  ["翻译", "translation_provider", "翻译服务", "select", [["deepseek","DeepSeek"],["mymemory","MyMemory"],["baidu","Baidu"],["opencode","OpenCode Zen"],["custom","OpenAI-compatible API"]]],
  ["翻译", "deepseek_api_key", "DeepSeek API Key", "password"],
  ["翻译", "translation_protocol", "API 协议", "select", [["chat","OpenAI Chat Completions"],["responses","OpenAI Responses"],["anthropic","Anthropic Messages"],["gemini","Google Gemini"]]],
  ["翻译", "translation_base_url", "API 地址", "text"],
  ["翻译", "translation_model", "模型 ID", "text"],
  ["翻译", "translation_api_key", "API Key", "password"],
  ["翻译", "deepseek_prompt", "简介翻译提示词", "prompt"],
  ["翻译", "baidu_appid", "百度翻译 APP ID", "text"],
  ["翻译", "baidu_key", "百度翻译密钥", "password"],
  ["翻译", "auto_translate", "反向解析自动翻译", "bool"],
  ["下载", "download_name_mode", "下载文件命名方式", "select", [["original","原文件名"],["civitai","C站模型名"],["chinese","中文模型名（需要翻译服务）"]]],
  ["下载", "filename_include_version", "命名附加模型版本号", "bool"],
  ["界面", "theme", "界面主题", "select", [
    ["dark_endfield", "终末地主题-暗"],
    ["light_endfield", "终末地主题-亮"],
  ]],
  ["界面", "download_hud_enabled", "桌面下载悬浮窗（Windows 窗口模式）", "bool"],
  ["界面", "download_hud_dock", "悬浮窗贴边收起", "bool"],
  ["界面", "download_hud_scale", "悬浮窗大小", "select", ["75","90","100","110","125","150"]],
  ["界面", "endfield_parallax", "终末地：等高线流动与透视", "bool"],
  ["界面", "download_hud_motion", "悬浮窗平面动效", "bool"],
  ["界面", "download_hud_theme", "悬浮窗主题", "select", [["follow","跟随主题"],["dark_endfield","终末地主题-暗"],["light_endfield","终末地主题-亮"]]],
  ["界面", "ui_zoom", "界面缩放", "select", ["80", "90", "100", "110", "125", "150"]],
  ["界面", "show_file_paths", "名称下显示完整路径", "bool"],
  ["界面", "folder_picker_show_paths", "分类选择器显示详细路径", "bool"],
  ["界面", "ui_font", "界面字体与回退顺序", "font"],
  ["界面", "ui_text_size", "全局字号（不缩放界面）", "select", [["small", "小 · 90%"], ["standard", "标准 · 100%"], ["large", "大 · 110%"], ["xlarge", "较大 · 120%"], ["huge", "最大 · 130%"]]],
  ["界面", "integrated_titlebar", "隐藏标题栏，仅保留窗口按钮", "bool"],
  ["界面", "window_appearance", "原生标题栏与材质", "select", [["theme", "跟随软件主题（推荐）"], ["mica", "Mica 标题栏 · Windows 11"], ["mica_alt", "Mica Alt 标题栏 · Windows 11"], ["system", "Windows 系统外观"], ["external", "外部工具控制（需另装 MFE）"]]],
  ["界面", "shortcuts_enabled", "启用快捷键（默认关闭）", "bool"],
  ["界面", "model_folder_include_subfolders", "勾选文件夹包含子目录", "bool"],
  ["界面", "model_list_size", "模型列表大小", "select", [["3","完整 · 最大（当前样式）"],["2","紧凑 · 无封面/作者"],["1","极简 · 名称精简（信息列保留）"]]],
  ["界面", "model_card_styles", "模型卡片光效与外壳", "modelcards"],
  ["界面", "model_glow_opacity", "模型底光浓度（不透明度 %）", "range", [0,100,1]],
  ["界面", "masonry_info_mode", "卡片介绍显示（瀑布流 / 方格）", "select", [["always","常驻介绍（当前样式）"],["slide","只看封面 · 悬停滑出介绍"],["fade","只看封面 · 悬停淡入介绍"]]],
  ["界面", "masonry_overlay_size", "悬浮介绍覆盖范围", "select", [["partial","卡片下方部分"],["full","整个卡片"]]],
  ["界面", "name_scroll_speed", "名称滚动速度（像素/秒）", "number"],
  ["界面", "name_scroll_start_pause", "名称滚动：开头停顿（毫秒）", "number"],
  ["界面", "name_scroll_end_pause", "名称滚动：末尾停顿（毫秒）", "number"],
  ["界面", "masonry_card_width", "瀑布流图片大小", "range", [140,420,10]],
  ["界面", "model_share_theme", CFTI18n.t("share.theme"), "select", [["dark",CFTI18n.t("share.dark")],["light",CFTI18n.t("share.light")]]],
  ["界面", "model_list_hover", "列表悬停预览", "select", [["thumbnail","仅缩略图（默认）"],["text","仅文字"],["both","文字和缩略图"],["none","关闭"]]],
  ["界面", "model_grid_size", "方格图片大小", "range", [100,500,10]],
  ["界面", "model_pagination", "模型管理翻页模式", "bool"],
  ["界面", "model_page_size", "翻页模式每页模型数", "range", [12,240,12]],
  ["界面", "custom_accent_enabled", "自定义强调色（所有主题）", "bool"],
  ["界面", "custom_accent", "自定义强调色", "color"],
  ["界面", "rename_menu_default", "改名默认动作", "select", [["custom", "自定义改名"], ["rename_c", "文件名改成C站名"], ["localize", "文件名翻中文"]]],
  ["界面", "confirm_buttons_flip", "确认弹窗按钮翻转", "bool"],
  ["界面", "default_page", "启动默认页", "select", [["models", "模型管理"], ["download", "批量下载"], ["dlmanager", "下载管理"], ["reverse", "反向解析"], ["workflow", "工作流分析"], ["settings", "设置"]]],
  ["界面", "default_view", "模型默认视图", "select", [["waterfall", "瀑布流"], ["grid", "方格 · 仓库"], ["list", "列表"]]],
  ["界面", "ambient_bg", "顶部氛围动态背景", "bool"],
  ["界面", "ui_mode", "启动界面", "select", [["window", "软件窗口（默认；失败可浏览器兜底）"], ["browser", "浏览器启动（以后不尝试软件窗口）"]]],
  ["界面", "window_wait_seconds", "窗口模式等待秒数", "number"],
  ["界面", "browser_fallback_enabled", "软件窗口失败时自动浏览器兜底", "bool"],
  ["界面", "cache_detail_images", "缓存详情在线缩略图", "bool"],
  ["界面", "performance_profile", "性能档位", "select", [["custom","自定义（保留当前设置）"],["extreme","极致 · 跟随屏幕"],["high","高 · 60 FPS"],["balanced","均衡 · 30 FPS"],["low","低 · 关闭界面动画"]]],
  ["界面", "pause_effects_while_dragging", "拖动/缩放窗口时暂缓背景绘制（松手恢复）", "bool"],
  ["界面", "ui_animations", "界面动画", "bool"],
  ["界面", "show_fps", "左下角显示帧数", "bool"],
  ["界面", "effects_fps_limit", "动画帧率上限（0 = 跟随屏幕）", "number"],
  ["界面", "cache_original_images", "缓存已查看原图和生成数据", "bool"],
  ["界面", "gallery_cache_mb", "原图缓存容量（MB）", "number"],
  ["界面", "close_action", "点窗口关闭按钮时", "select", [["exit", "退出软件（默认）"], ["minimize", "最小化到任务栏（不退出）"]]],
  ["下载", "update_keep_old", "更新后如何处理旧版本", "select", [["keep", "保留旧版文件（默认）"], ["delete", "删除旧版（移入回收站，可还原）"]]],
  ["界面", "webview_disable_gpu", "禁用 GPU 加速（软件渲染）", "bool"],
  ["界面", "tray_icon", "浏览器模式：托盘图标", "bool"],
  ["界面", "exit_when_page_closed", "浏览器模式：关页面后自动退出", "bool"],
];

// ===== 终末地通用外观：字体、字号、布局及统一黄色 =====
// 以 WCAG 相对亮度选择黑/白前景，亮色强调色不再出现白字看不清的问题。
function accentForeground(hex) {
  const channels = hex.slice(1).match(/../g).map((s) => parseInt(s, 16) / 255);
  const linear = channels.map((v) => v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? "#000000" : "#ffffff";
}
function applyCustomUi() {
  const cfg = state.cfg || {};
  const root = document.documentElement;
  const endfield = ["dark_endfield","light_endfield"].includes(root.dataset.theme);
  const custom = !endfield && cfg.custom_accent_enabled && /^#[0-9a-f]{6}$/i.test(cfg.custom_accent || "");
  root.dataset.customAccent = custom ? "true" : "false";
  if (endfield) {
    root.style.setProperty("--primary", "#ffef01");
    root.style.setProperty("--primary-hover", "#fff22a");
    root.style.setProperty("--primary-fg", "#252619");
  } else if (custom) {
    root.style.setProperty("--primary", cfg.custom_accent);
    root.style.setProperty("--primary-hover", cfg.custom_accent);
    root.style.setProperty("--primary-fg", accentForeground(cfg.custom_accent));
  } else {
    root.style.removeProperty("--primary-hover");
    root.style.removeProperty("--primary-fg");
    root.style.removeProperty("--primary");
  }
  const primary = getComputedStyle(root).getPropertyValue("--primary").trim();
  if (/^#[0-9a-f]{6}$/i.test(primary)) {
    const values = [1,3,5].map(i => parseInt(primary.slice(i,i+2),16)/255).map(v => v <= .04045 ? v/12.92 : Math.pow((v+.055)/1.055,2.4));
    const lum = .2126*values[0]+.7152*values[1]+.0722*values[2];
    root.style.setProperty("--primary-fg", lum > .179 ? "#000000" : "#ffffff");
  }
  const fonts = typeof customFontStack === "function" ? customFontStack() : (cfg.ui_font ? [cfg.ui_font] : []);
  const font = fonts[0] || "";
  if(fonts.length)root.style.setProperty("--ef-custom-fonts",fonts.map(f=>JSON.stringify(f)).join(", "));else root.style.removeProperty("--ef-custom-fonts");
  if (font) root.style.setProperty("--font", fonts.map(f=>JSON.stringify(f)).join(", ") + ', "HarmonyOS Sans SC", "Microsoft YaHei UI", system-ui, sans-serif');
  else root.style.removeProperty("--font");
  applyFontScriptRouting(cfg);
  const fontCaption = $("#fontPreviewName"); if(fontCaption)fontCaption.textContent = font || "软件默认字体";
  applyTextAndWindowAppearance();
  setMasonrySize(cfg.masonry_card_width,false);
  window.CFTModelManagement?.setGridSize(cfg.model_grid_size,false);
  root.dataset.masonryInfo=["slide","fade"].includes(cfg.masonry_info_mode)?cfg.masonry_info_mode:"always";
  window.CFTPerformance?.sync(cfg);
  window.CFTMotion?.sync(cfg);
  root.style.setProperty("--model-glow-opacity",Math.max(0,Math.min(100,Number(cfg.model_glow_opacity ?? 100)))/100);
  root.dataset.masonryOverlay=cfg.masonry_overlay_size==="full"?"full":"partial";
  window.dispatchEvent(new Event("cft:name-scroll-options"));
  root.dataset.showPaths = cfg.show_file_paths === false ? "false" : "true";
  root.dataset.density = "standard";
  root.dataset.corners = "theme";
  root.dataset.sidebar = cfg.sidebar_collapsed ? "collapsed" : "expanded";
  root.dataset.zebra = "true";
  if (typeof applyPointerEffects === "function") applyPointerEffects(cfg);
  const sidebarButton = $("#toggleSidebar");
  if (sidebarButton) sidebarButton.setAttribute("aria-expanded", String(!cfg.sidebar_collapsed));
  const preview = $("#appearancePreview");
  if (preview) preview.textContent = "实时预览 · " + (endfield ? "终末地统一黄色" : custom ? cfg.custom_accent.toUpperCase() : "主题默认强调色");
  const bg = $("#bg");
  if (bg) bg.style.display = cfg.ambient_bg === false ? "none" : "";
}
function applyUiAppearance() {
  if(!state.cfg)return;
  normalizeThemeConfig(state.cfg);
  window.CFTI18n?.apply(state.cfg.ui_language);
  const root = document.documentElement;
  root.dataset.theme = state.cfg.theme;
  delete root.dataset.scheme;
  root.style.removeProperty("--metro-accent");
  applyCustomUi();
  // 复用模型工具栏的现有 SVG 代理及分类设置联动。
  try { (window._mmLabelSync || []).forEach((f) => f()); } catch (e) { }
  try { applyWorkbenchThemeOptions(); } catch (e) { }
}

// 设置项 hover 说明（鼠标移到标签上显示功能作用）
const SETTING_TIPS = {
  "show_file_paths": "显示/隐藏下载文件、分类文件夹、反向解析和更新列表名称下的路径；不影响搜索、保存位置列、底部选中目标、详情及右键复制路径",
  "custom_accent_enabled": "启用后覆盖当前主题的强调色，按钮/选中项/进度条跟随颜色；关闭恢复当前主题默认配色",
  "custom_accent": "点击色块自由选色，实时预览。黑白文字自动适配；需先开启自定义强调色",
  "api_key": "Civitai 账号免费生成的 API Key，用于查询模型信息、下载与反向解析。在 civitai.red/user/account 登录后点「New API Key」生成",
  "download_dir": "模型下载后存放的位置，可填任意文件夹（如 D:\\models）",
  "models_dirs": "本地模型管理目录：软件从这里扫描模型并显示封面/触发词。WebUI 与 ComfyUI 分开存放时每行填一个（如 D:\\sd-webui-forge-neo\\webui\\models 和 D:\\ComfyUI\\models），扫描会合并显示",
  "site_domain": "打开 C 站页面用的域名：网络异常时可在 civitai.red 与 civitai.com 之间切换",
  "proxy_enabled": "开启后所有请求走代理（科学上网工具），解析/下载失败时可尝试开启",
  "ssl_verify": "关闭后跳过 TLS 证书验证：代理软件开了 HTTPS 解密（MITM）导致报证书错误时取消勾选即可恢复",
  "proxy_address": "代理软件地址，如 127.0.0.1:7897（Clash 默认端口）",
  "max_concurrent_downloads": "1–32 个。前面的等待任务优先；降低数量不强行中断当前下载，只限制后续任务启动。",
  "download_timeout": "单个文件下载无响应超过该秒数判定失败并重试",
  "download_retry": "连接被掐断（SSL EOF / 超时，代理节点不稳定时常见）自动重试次数：每次从已下载的断点续传，不重下。0 = 不重试",
  "rename_clean_rules": "下载命名与「改成 C 站名」一键改名时清理符号：ComfyUI 会把文件名里的逗号当成提示词分隔符，导致找不到 lora（如 py,ill,xl 这种名字）。推荐「去逗号」",
  "hash_threads": "计算文件哈希（校验/反向解析用）的线程数",
  "gen_metadata": "下载完成后自动生成 <模型名>.civitai.info / .json 元数据；没有它，模型管理里看不到名称/触发词",
  "download_cover": "默认开启：下载完成或反查成功后，模型旁没有封面时自动保存一张作为本地缩略图；已有封面不会覆盖",
  "ask_move_after_download": "下载完成后询问是否把文件移动到指定文件夹（适合按类型归档；设了「下载目标文件夹」后本项自动不弹）",
  "window_wait_seconds": "窗口启动默认至少等待 30 秒（范围 30–600 秒），仍有启动活动时继续宽限。旧版过短设置自动按 30 秒处理；真正无法显示时使用浏览器兜底。想直接用浏览器可修改运行方式",
  "update_keep_old": "「更新页面」下载新版完成后的旧版处理：默认【保留旧版文件】（新版和旧版并存，要清理可用「查重 → 删旧留新」）；选【删除旧版】则下载完成后把旧版文件移入回收站（含预览图/元数据，可还原）。只影响「更新下载」，不影响普通批量下载",
  "metadata_format": "sd = WebUI 能直接识别的扁平 json；civitai = C 站原始 info 结构；both = 两个都生成（.civitai.info 始终生成）",
  "baidu_appid": "百度翻译开放平台 APP ID（免费申请），用于反向解析自动翻译模型名/简介",
  "baidu_key": "百度翻译开放平台密钥，与 APP ID 配套",
  "auto_translate": "反向解析时将简介发送给所选翻译服务，可能产生 API 费用。关闭后仍可手动翻译。",
  "translate_filename": "下载时把模型名翻译成中文作为文件名（需要配置百度翻译）",
  "theme": "界面主题只提供终末地亮色和暗色；两种模式统一使用黄色强调色，字体和布局可独立调整",
  "ui_zoom": "界面整体缩放比例（百分比）",
  "rename_menu_default": "点「改名」默认执行的动作：自定义 / 改成 C 站模型名 / 文件名翻中文",
  "confirm_buttons_flip": "交换确认弹窗中「确定/取消」按钮位置（防误点）",
  "default_page": "启动软件后默认打开的页面",
  "default_view": "模型管理默认展示方式：瀑布流（自适应高低）、方格（紧凑仓库）或列表",
  "model_glow_opacity": "模型底部内光的不透明度：0% 完全透明，100% 最浓；不影响选中卡片的金色外光",
  "ambient_bg": "顶部氛围动态背景（渐变光晕）",
  "ui_mode": "界面显示方式：窗口 = 原生窗口（默认）；浏览器 = 软件在后台跑、界面用系统浏览器打开 —— 界面卡死/崩溃不会拖死下载任务，刷新页面即可恢复（推荐受「启动卡死」困扰时使用）。改完重启软件生效",
  "close_action": "点窗口右上角 X 的行为：退出软件（默认）/ 最小化到任务栏（软件继续在后台跑，点任务栏图标可还原）。想彻底退出可改用托盘菜单或任务管理器",
  "webview_disable_gpu": "禁用 WebView2 的 GPU 加速（强制软件渲染）。默认关闭——软件渲染会让「顶部氛围动态背景」等动画吃满 CPU、笔记本/台式机都会明显升温。只有在遇到「WebView2 建窗卡死」且关掉氛围背景仍无法解决时才建议勾选",
  "tray_icon": "浏览器模式：在托盘显示图标（左键打开界面，右键菜单里有「退出软件」）",
  "exit_when_page_closed": "浏览器模式：关掉页面且没有任务在下载时，自动退出软件；有下载任务时会继续在后台跑",
  "target_env": "你的模型最终要放进哪个部署环境：WebUI/Forge 用 Lora、Stable-diffusion 目录；ComfyUI 用 loras、checkpoints 目录。整理前必须选择",
  "organize_mode": "整理方式：手动 = 每个模型弹窗让你选文件夹；C 站 tags = 按 C 站分类自动归档（需先反向解析生成 info）；自定义规则 = 按你填的关键词规则归档",
  "organize_rules": "每行一条：关键词1, 关键词2 -> 目标文件夹（如：NoobAI, noob -> NoobAI）",
};

// 设置分组折叠
$("#settingsForm").addEventListener("click", (e) => {
  const lg = e.target.closest("fieldset.form-section > legend");
  if (!lg) return;
  const fs = lg.parentElement;
  const body = fs.querySelector(".form-grid, .bd-links, .form-item, textarea, label, div");
  const grid = fs.querySelector(".form-grid");
  if (!grid) return;
  const collapsed = fs.dataset.collapsed === "1";
  fs.dataset.collapsed = collapsed ? "0" : "1";
  grid.style.display = collapsed ? "" : "none";
  const extra = fs.querySelector(".bd-links");
  if (extra) extra.style.display = collapsed ? "" : "none";
  const rules = fs.querySelector("textarea.rules");
  if (rules) rules.closest(".form-grid") && (rules.closest(".form-grid").style.display = collapsed ? "" : "none");
  if (!lg.dataset.arrow) lg.dataset.arrow = lg.textContent.replace(/[▾▸]\s*$/, "").trim();
  lg.innerHTML = lg.dataset.arrow + (collapsed ? " ▸" : " ▾");
  lg.style.cursor = "pointer";
});
// 百度翻译申请链接（desc 备注已说明性质，无需 [official]/【中文】前缀）
const BAIDU_LINKS = [
  { label: "百度翻译开放平台", url: "https://fanyi-api.baidu.com/product/11", desc: "官方申请入口（免费额度）" },
  { label: "申请教程 by TTime", url: "https://ttime.v1.timerecord.cn/pages/4596af/", desc: "图文教程" },
  { label: "申请教程 by BobTranslate", url: "https://bobtranslate.com/service/translate/baidu.html", desc: "图文教程" },
];

function buildSettingsForm() {
  normalizeThemeConfig(state.cfg);
  buildWorkbenchSettings();
}

// 密码框小眼睛（切换明文显示）
$("#settingsForm").addEventListener("click", (e) => {
  const eye = e.target.closest(".pwd-eye");
  if (!eye) return;
  const key = eye.dataset.eye;
  const inp = document.querySelector('.pwd-wrap input[data-key="' + key + '"]');
  if (!inp) return;
  inp.type = inp.type === "password" ? "text" : "password";
  eye.textContent = inp.type === "password" ? "显示" : "隐藏";
});
// 工作流缺失模型搜索下载（Civitai + HuggingFace）
$("#wfModels").addEventListener("click", (e) => {
  const btn = e.target.closest(".wf-search");
  if (!btn) return;
  const q = encodeURIComponent(btn.dataset.search || "");
  api.call("open_url", "https://civitai.red/search/models?query=" + q);
});

// ===== 设置 =====
$("#settingsForm").addEventListener("click", (e) => {
  const link = e.target.closest(".bd-link");
  if (link) api.call("open_url", link.dataset.url);
});

async function saveSettings() {
  const settingsScroll={content:document.querySelector('.content')?.scrollTop||0,panels:document.querySelector('#settingsForm .settings-panels')?.scrollTop||0,search:document.getElementById('settingsSearch')?.value||'',category:typeof settingsCategory==='string'?settingsCategory:null};
  const cfg = {};
  Object.assign(cfg, state.cfg);
  $$("#settingsForm [data-key]").forEach((el) => {
    const k = el.dataset.key;
    if(el.dataset.valueType==='json'){try{cfg[k]=JSON.parse(el.value);}catch{cfg[k]={};}}
    else if (el.type === "checkbox") cfg[k] = el.checked;
    else if (el.type === "number") cfg[k] = Number(el.value);
    else if (el.tagName === "TEXTAREA" && k === "models_dirs") cfg[k] = el.value.split("\n").map((s) => s.trim()).filter(Boolean);
    else cfg[k] = el.value;
  });
  updateOrganizeBtns();
  const invalidRelay = relayProblem(cfg);
  if (invalidRelay) {
    const search = $("#settingsSearch");
    if (search.value) { search.value=""; filterWorkbenchSettings(); }
    showSettingsCategory("network");
    $("#setting-"+invalidRelay)?.focus();
    setStatus(CFTI18n.t("relay."+invalidRelay+".help"));
    return;
  }
  const parsedRules = parseOrganizeRules($("#organizeRules").value);
  if (parsedRules.errors.length || (cfg.organize_mode === "rules" && !parsedRules.rules.length)) {
    showSettingsCategory("organize");
    const msg = parsedRules.errors.length ? parsedRules.errors.join("；") : "自定义规则模式至少需要一条规则";
    $("#ruleValidation").textContent = msg;
    setStatus("未保存：" + msg);
    $("#organizeRules").focus();
    return;
  }
  cfg.organize_rules = parsedRules.rules;
  const folderModeChanged=(state.cfg.model_folder_include_subfolders!==false)!==(cfg.model_folder_include_subfolders!==false);
  if (!(await api.call("save_config", cfg))) { setStatus("设置保存失败，请检查目录写入权限"); return; }
  state.cfg = await api.call("get_config");
  setStatus("设置已保存");
  updateOrganizeBtns();
  // 不刷新页面：直接应用主题/缩放/表单（避免白屏闪烁）
  applyZoom(Number(state.cfg.ui_zoom) || 100);
  document.documentElement.dataset.theme = normalizeEndfieldTheme(state.cfg.theme, state.cfg);
  applyUiAppearance();
  buildSettingsForm();
  if(settingsScroll.category)showSettingsCategory(settingsScroll.category);
  if(settingsScroll.search){document.getElementById('settingsSearch').value=settingsScroll.search;filterWorkbenchSettings();}
  const restoreSettingsScroll=()=>{const panels=document.querySelector('#settingsForm .settings-panels'),content=document.querySelector('.content');if(panels)panels.scrollTop=settingsScroll.panels;if(content)content.scrollTop=settingsScroll.content;};
  restoreSettingsScroll();requestAnimationFrame(restoreSettingsScroll);
  if(folderModeChanged){foldersState=null;mmScan();}
  return true;
}
$("#btnSaveSettings").addEventListener("click",()=>saveSettings().catch(()=>setStatus("设置保存失败，请重试")));

// 设置里「下载目标文件夹」的选择/清除（点击即时保存，不依赖底部「保存设置」）
$("#settingsForm").addEventListener("click", async (e) => {
  if (e.target.closest("#resetAppearance")) {
    const defaults = { custom_accent_enabled: false, custom_accent: "#60A5FA", ui_font: "", ui_font_stack: [], ui_font_scripts: {}, ui_text_size: "standard", window_appearance: "theme", masonry_card_width:220, model_list_size:3 };
    Object.assign(state.cfg, defaults);
    setModelListSize(3,false);
    for (const [key, value] of Object.entries(defaults)) {
      const input = $('#settingsForm [data-key="' + key + '"]');
      if (input) { if (input.type === "checkbox") input.checked = value; else input.value = value; }
    }
    applyUiAppearance();
    try { const ok = await api.call("save_config", defaults); setStatus(ok ? "已恢复当前主题默认外观" : "恢复已预览，保存失败，请重试"); }
    catch (err) { setStatus("恢复已预览，保存失败，请重试"); }
    return;
  }
  const pick = e.target.closest("[data-dirpick]");
  if (pick) {
    const p = await pickFolderModal();
    if (p && await applyDownloadTarget(p)) {
      const inp = $('#settingsForm [data-key="' + pick.dataset.dirpick + '"]');
      if (inp) {inp.value = p;markSettingSaved(pick.dataset.dirpick);}
    }
    return;
  }
  const clr = e.target.closest("[data-dirclear]");
  if (clr) {
    if (await applyDownloadTarget("")) {
      const inp = $('#settingsForm [data-key="' + clr.dataset.dirclear + '"]');
      if (inp) {inp.value = "";markSettingSaved(clr.dataset.dirclear);}
    }
  }
});

// 设置项即时生效：主题/缩放等改完立即应用，不必等「保存设置」（也不触发整页刷新）
$("#settingsForm").addEventListener("change", (e) => {
  const el = e.target.closest("[data-key]");
  if (!el) return;
  const key = el.dataset.key;
  if(el.type==='number'&&!el.value.trim()&&el.dataset.default!==undefined)el.value=el.dataset.default;
  let val = el.type === "checkbox" ? el.checked : (el.type === "number" ? Number(el.value) : el.value);
  if(key.startsWith("shortcuts_")){applyShortcutPreference(key,val);return;}
  if(key==="model_list_size"){setModelListSize(val,true);return;}
  if(key==="model_grid_size"){window.CFTModelManagement?.setGridSize(val,true);return;}
  if(key==="model_pagination"||key==="model_page_size"){state.cfg[key]=key==='model_pagination'?!!val:Number(val);state.mmPage=1;window.CFTModelManagement?.refresh();}
  if(key==="name_scroll_speed"){val=Math.max(10,Math.min(240,Math.round(Number.isFinite(Number(val))?Number(val):70)));el.value=val;}
  if(["name_scroll_start_pause","name_scroll_end_pause"].includes(key)){val=Math.max(0,Math.min(5000,Math.round(Number(val)||0)));el.value=val;}
  if(key==="performance_profile"){window.CFTMotion?.applyProfile(val);return;}
  if(key==="pause_effects_while_dragging"){window.CFTMotion?.applyPatch({pause_effects_while_dragging:!!val,performance_profile:"custom"});return;}
  if(key==="ui_animations"){window.CFTMotion?.applyPatch({ui_animations:!!val,performance_profile:"custom"});return;}
  if(key==="endfield_parallax"){window.CFTMotion?.applyPatch({endfield_parallax:!!val,performance_profile:"custom"});return;}
  if(key==="effects_fps_limit"){val=val===0?0:Math.max(15,Math.min(360,Math.round(Number(val)||60)));el.value=val;window.CFTMotion?.applyPatch({effects_fps_limit:val,performance_profile:"custom"});return;}
  if(key==="gallery_cache_mb"){val=Math.max(64,Math.min(8192,Math.round(Number(val)||1024)));el.value=val;}
  if(key==="endfield_parallax"){state.cfg[key]=val;window.CFTEndfield?.reset();api.call("save_config",{[key]:val}).catch(()=>setStatus("视差设置保存失败"));
  } else if(key.startsWith('download_hud_')){
    const previous=state.cfg[key];state.cfg[key]=val;
    api.call('save_config',{[key]:val}).then(async ok=>{
      if(!ok)throw new Error('保存失败');
      if(typeof filterWorkbenchSettings==='function')filterWorkbenchSettings();
      const r=await api.call('download_hud_control','sync');
      setStatus(r?.ok?'悬浮窗设置已保存':r?.msg||'当前无法显示悬浮窗');
    }).catch(()=>{state.cfg[key]=previous;setStatus('悬浮窗设置保存失败');});
  } else if(key==='ui_mode' || key==='browser_fallback_enabled'){
    const previous=state.cfg[key];state.cfg[key]=val;
    api.call('save_config',{[key]:val}).then(ok=>{
      if(!ok){state.cfg[key]=previous;if(el.type==='checkbox')el.checked=previous;else el.value=previous;setStatus('启动方式保存失败，请重试');return;}
      setStatus(key==='ui_mode'?(val==='browser'?'已保存：以后直接用浏览器启动，不尝试软件窗口；重启生效':'已保存：以后先启动软件窗口；失败时按兜底开关处理；重启生效'):'浏览器兜底开关已保存；不会改变正常启动方式');
    }).catch(()=>{state.cfg[key]=previous;if(el.type==='checkbox')el.checked=previous;else el.value=previous;setStatus('启动方式保存失败，请重试');});
  } else if (key === "theme") {
    state.cfg.theme = val;
    document.documentElement.dataset.theme = normalizeEndfieldTheme(val, state.cfg);
    applyUiAppearance();   // 主题切换：同步终末地亮暗与现有代理按钮。
  } else if (["show_file_paths", "custom_accent_enabled", "custom_accent", "ambient_bg"].includes(key)) {
    if (state.cfg) state.cfg[key] = val;
    applyUiAppearance();
    api.call("save_config", { [key]: val }).then((ok) => {
      if (!ok) setStatus("外观已预览，保存失败，请重试");
    }).catch(() => setStatus("外观已预览，保存失败，请重试"));
  } else if (key === "model_glow_opacity") {
    state.cfg[key]=Math.max(0,Math.min(100,Number(val)||0));applyUiAppearance();
    api.call("save_config",{[key]:state.cfg[key]}).catch(()=>setStatus("设置保存失败"));
  } else if (["show_fps", "effects_fps_limit", "cache_original_images", "gallery_cache_mb", "masonry_info_mode", "model_list_hover", "masonry_overlay_size", "name_scroll_speed", "name_scroll_start_pause", "name_scroll_end_pause", "pointer_effects", "pointer_effect_quality", "cache_detail_images", "ui_font", "ui_text_size", "window_appearance", "integrated_titlebar", "folder_picker_show_paths"].includes(key)) {
    state.cfg[key] = val;
    if(key==="cache_original_images" && val===false && typeof clearViewerImageCache==="function")clearViewerImageCache();
    applyUiAppearance();
    api.call("save_config", { [key]: val }).catch(() => setStatus("设置保存失败"));
  } else if (key === "masonry_card_width") {
    setMasonrySize(val,true);

  } else if (key === "ui_zoom") {
    applyZoom(Number(val) || 100);
  }
});
$("#settingsForm").addEventListener("input", (e) => {
  if(e.target.type==="range"){const output=e.target.closest(".setting-range")?.querySelector("output");if(output)output.textContent=e.target.value+(e.target.dataset.key==="model_glow_opacity"?"%":e.target.dataset.key==="model_page_size"?" 个":" px");}
  if(e.target.dataset.key === "model_glow_opacity"){state.cfg.model_glow_opacity=Number(e.target.value);applyUiAppearance();return;}
  if(e.target.dataset.key === "model_grid_size"){window.CFTModelManagement?.setGridSize(e.target.value,true);return;}
  if(e.target.dataset.key === "masonry_card_width") {setMasonrySize(e.target.value,true);return;}
  if (e.target.dataset.key === "custom_accent") {
    state.cfg.custom_accent = e.target.value;
    applyUiAppearance();
  }
});

$("#btnRelayGuide").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const url = "https://github.com/ADVICEsama/CivitaiFreeTool/blob/main/worker/README.md";
  button.disabled = true;
  try {
    if (!await api.call("open_url", url)) throw new Error("open_url");
  } catch {
    showToast(CFTI18n.t("relay.guideError"));
  } finally {
    button.disabled = false;
  }
});

$("#btnTestApi").addEventListener("click", async () => {
  const button = $("#btnTestApi");
  button.disabled = true;
  try {
    const r = await api.call("test_api");
    alert(r.msg);
    setStatus(r.ok ? r.msg : "API 失败");
  } catch { setStatus("API 失败"); }
  finally { button.disabled = false; }
});
$("#btnTestBaidu").addEventListener("click", async () => {
  const button=document.getElementById('btnTestBaidu');button.disabled=true;
  try{const fields=CFTTranslation.testFields();
  const r=await api.call('test_translation_service',fields);showToast(r?.ok?CFTI18n.t('translation.test.ok')+' '+r.text:CFTI18n.t('translation.test.failed'));}catch{showToast(CFTI18n.t('translation.test.failed'));}finally{button.disabled=false;}
});
$("#btnOnboarding").addEventListener("click", () => showOnboarding());

// 清理图片缓存（删除 *.images 文件夹）
$("#settingsForm").addEventListener("click", async (e) => {
  const btn = e.target.closest("#btnCleanImgCache");
  if (!btn) return;
  const r = JSON.parse(await api.call("cleanup_img_cache", true) || "{}");
  if (!r.ok || !r.count) {
    showToast(r.msg || "没有图片缓存文件夹（未下载过全部图片）");
    return;
  }
  const mb = (r.size / 1048576).toFixed(1);
  const list = r.dirs.slice(0, 5).map((d) => "· " + d.path).join("\n");
  const more = r.dirs.length > 5 ? "\n… 等 " + r.dirs.length + " 个" : "";
  const ok = await confirmBox(
    "将删除 <b>" + r.count + "</b> 个图片缓存文件夹（共 <b>" + mb + " MB</b>）：<br/>" +
    esc(list).replace(/\n/g, "<br/>") + esc(more).replace(/\n/g, "<br/>") +
    "<br/><br/>删除后详情面板的本地示例图会清空（封面缩略图不受影响）。确定删除？");
  if (!ok) return;
  const r2 = JSON.parse(await api.call("cleanup_img_cache", false) || "{}");
  if (r2 && r2.ok) {
    showToast("已删除 " + (r2.removed || 0) + " 个图片缓存文件夹");
    // 刷新模型管理（缩略图可能变化）
    api.call("scan_models");
  } else {
    showToast("清理失败");
  }
});

// ================= 启动 =================
async function init() {
  state.cfg = await api.call("get_config");
  refreshApiKeyGates();
  window.__ready = true;
  // 旧主题归一到终末地亮/暗后再首屏绘制。
  normalizeThemeConfig(state.cfg);
  const theme = state.cfg.theme;
  document.documentElement.dataset.theme = theme;
  // 同步终末地外观、设置页联动和工具栏代理标签。
  try { applyUiAppearance(); } catch (e) { }
  // 界面缩放
  applyZoom(Number(state.cfg.ui_zoom) || 100);
  // 启动默认页
  const defPage = state.cfg.default_page || "models";
  const tab = document.querySelector('.nav-tab[data-page="' + defPage + '"]');
  if (tab) tab.click();
  // switchPage already refreshes the active download page and task list.
  if (defPage !== "download") refreshDlTarget();
  // 应用模型管理默认视图（设置项 default_view）
  state.mmView = state.cfg.default_view === "grid" ? "grid" : state.cfg.default_view === "list" ? "list" : "masonry";
  try { syncViewSeg(); } catch (e) { /* 忽略 */ }
  const vtb = $("#mmViewToggle");
  if (vtb) vtb.textContent = state.mmView === "masonry" ? "列表视图" : "瀑布流";
  // switchPage builds settings on first use. Do not enumerate fonts/storage,
  // reapply the theme or lay out a second form while covers are decoding.
  if (!$("#settingsSearch")) setModelListSize(state.cfg.model_list_size,false);
  addUrlRow();
  if (defPage !== "dlmanager") dlRefresh();
  setInterval(dlRefresh, 1000);
  setInterval(()=>{if(!document.hidden && $("#page-reverse.active") && !state.rpRunning)rpRefresh();}, 2000);
  // The status bar already starts ready. Don't obscure a newly opened dossier
  // with a startup toast or replace a more specific initialization warning.
  window.dispatchEvent(new Event("cft:ui-ready"));
  // 首次使用引导（未配置 API key 时自动弹出）
  if (!state.cfg.api_key && !state.cfg.onboarding_done) {
    showOnboarding();
  }
}

// ===== 首次使用引导（主题 / 下载目录 / API key / 模型目录 / 反向解析） =====
const OB_STEPS = ["ob.step.0", "ob.step.1", "ob.step.2", "ob.step.3", "ob.step.4", "ob.step.5"];
let obStep = 0;
let obTheme = "dark_endfield";
let obDirVal = "";   // 跨步骤保存（输入框只在对应步骤渲染）
let obKeyVal = "";
let obModelDirs = []; // 模型管理目录（多目录）
let obStartPage = "models";
let obMini = false;   // 迷你模式：引导缩小悬浮右侧，不中断

// 迷你模式切换：全屏 ⇄ 右下角小窗
function setObMini(mini) {
  obMini = mini;
  const mask = $("#obMask");
  mask.classList.toggle("mini", mini);
  setOnboardingBackground(!mini);
  if (mini) {
    $("#obMiniTitle").textContent = window.CFTI18n.t("ob.stepSummary",{step:window.CFTI18n.t("ob.step."+obStep),current:obStep+1,total:OB_STEPS.length});
  }
}
$("#obMiniContinue").addEventListener("click", () => setObMini(false));
$("#obMiniClose").addEventListener("click", async () => {
  setObMini(false);
  await finishOnboarding();
});
function setOnboardingBackground(blocked){document.documentElement.dataset.onboardingOpen=String(blocked);for(const element of document.querySelectorAll("body>.nav-wrap,body>.content"))element.inert=blocked;}
function showOnboarding() {
  if(typeof settingsHaveChanges==="function"&&settingsHaveChanges()){requestSettingsLeave(showOnboarding);return;}
  obStep = 0;obStartPage=document.querySelector(".nav-tab.active")?.dataset.page||"models";
  obTheme = normalizeEndfieldTheme(state.cfg.theme, state.cfg);
  obDirVal = state.cfg.download_dir || "";
  obKeyVal = state.cfg.api_key || "";
  const md = state.cfg.models_dirs;
  obModelDirs = (Array.isArray(md) && md.length) ? md.slice() : (state.cfg.models_dir ? [state.cfg.models_dir] : []);
  obMini = false;
  if($("#obMask").parentElement!==document.body)document.body.append($("#obMask"));
  $("#obMask").classList.remove("mini");
  setOnboardingBackground(true);
  $("#obMask").style.display = "flex";
  window.CFTModalMotion?.enter($("#obMask"));
  renderOnboarding();
}
function renderOnboarding() {
  const tr=(key,params)=>window.CFTI18n.t(key,params);
  const text=(key,tag='span')=>`<${tag} data-i18n="${key}">${esc(tr(key))}</${tag}>`;
  if($('#obStepNumber'))$('#obStepNumber').textContent=String(obStep+1).padStart(2,'0');
  $('#obSteps').innerHTML=OB_STEPS.map((_,i)=>`<div class="ob-step ${i===obStep?'active':i<obStep?'done':''}" data-i18n="ob.step.${i}">${esc(tr('ob.step.'+i))}</div>`).join('');
  $('#obPrev').hidden=obStep===0;
  $('#obNext').disabled=obStep===0&&!obKeyVal.trim();
  const body=$('#obBody');
  if(obStep===0){
    body.innerHTML=`<div class="ob-label">${text('ob.key.heading')}</div>
      <input class="input" id="obKey" type="password" value="${esc(obKeyVal)}" data-i18n-placeholder="ob.key.placeholder" placeholder="${esc(tr('ob.key.placeholder'))}"/>
      <div class="ob-guide" id="obGuide"><div style="font-weight:600;margin-bottom:6px">${text('ob.key.guide')}</div>
      <div>${text('ob.key.open')} <a class="ob-link" id="obApiPage">civitai.red/user/account</a> ${text('ob.key.account')}</div>
      <div>${text('ob.key.generate')}</div><div>${text('ob.key.paste')}</div></div>
      <div class="ob-actions2"><button class="btn" id="obToggleGuide" data-action-icon="check">${text('ob.key.help')}</button>
      <button class="btn" id="obOpenApi" data-action-icon="check">${text('ob.key.openPage')}</button></div>
      <div class="ob-local-note">${text('ob.key.offline')}</div>`;
    $('#obKey').oninput=()=>{obKeyVal=$('#obKey').value;$('#obNext').disabled=!obKeyVal.trim();};
    $('#obToggleGuide').onclick=()=>{const g=$('#obGuide');g.hidden=false;const zoom=parseFloat(getComputedStyle(document.documentElement).zoom)||1;const top=(g.getBoundingClientRect().top-body.getBoundingClientRect().top)/zoom+body.scrollTop;body.scrollTo({top,behavior:'instant'});};
    $('#obOpenApi').onclick=$('#obApiPage').onclick=()=>api.call('open_url','https://civitai.red/user/account');
  }else if(obStep===1){
    const pages=[['download','download'],['dlmanager','list'],['models','layers'],['updates','refresh'],['reverse','search'],['workflow','workflow'],['settings','settings']];
    body.innerHTML=`<p class="ob-label">${text('ob.pages.intro')}</p><div class="ob-page-grid">`+pages.map(([page,icon])=>`<button class="ob-page-card" data-page="${page}">${_icon(icon)}<span>${text('nav.'+page,'b')}${text('ob.page.'+page,'small')}</span></button>`).join('')+'</div>';
    body.querySelectorAll('[data-page]').forEach(button=>button.onclick=()=>{obStartPage=button.dataset.page;switchPage(obStartPage);setObMini(true);});
  }else if(obStep===2){
    const options=SETTING_FIELDS.find(field=>field[1]==='theme')[4];
    body.innerHTML=`<p class="ob-label">${text('ob.theme.intro')}</p><div class="ob-themes">`+options.map(([value])=>`<button class="btn ob-theme" data-t="${esc(value)}">${text('ob.theme.'+value)}</button>`).join('')+'</div>';
    body.querySelectorAll('[data-t]').forEach(button=>{button.classList.toggle('sel',button.dataset.t===obTheme);button.onclick=()=>{obTheme=button.dataset.t;state.cfg.theme=obTheme;document.documentElement.dataset.theme=obTheme;applyUiAppearance();body.querySelectorAll('[data-t]').forEach(b=>b.classList.toggle('sel',b===button));};});
  }else if(obStep===3){
    body.innerHTML=`<div class="ob-label">${text('ob.download.heading')}</div><div style="display:flex;gap:8px"><input class="input" id="obDir" style="flex:1;min-width:0" value="${esc(obDirVal)}"/><button class="btn" id="obBrowse" data-action-icon="folder">${text('ob.browse')}</button></div><div class="ob-local-note">${text('ob.download.default')}</div>`;
    $('#obDir').oninput=()=>{obDirVal=$('#obDir').value;};
    $('#obBrowse').onclick=async()=>{const picked=await api.call('pick_dir');if(picked){obDirVal=picked;$('#obDir').value=picked;}};
  }else if(obStep===4){
    body.innerHTML=`<div class="ob-label">${text('ob.models.heading')}</div><div class="ob-hint">${text('ob.models.intro')}</div><textarea class="input" id="obModelDirs" rows="3" style="width:100%;box-sizing:border-box">${esc(obModelDirs.join('\n'))}</textarea><div class="ob-actions2"><button class="btn" id="obBrowseModels" data-action-icon="folder">${text('ob.models.choose')}</button><button class="btn" id="obBrowseModels2" data-action-icon="plus">${text('ob.models.add')}</button></div><div class="ob-local-note">${text('ob.models.paths')} <bdi>D:\\sd-webui-forge-neo\\webui\\models</bdi> (WebUI)、<bdi>D:\\ComfyUI\\models</bdi> (ComfyUI)</div>`;
    const sync=()=>{obModelDirs=$('#obModelDirs').value.split('\n').map(s=>s.trim()).filter(Boolean);};
    $('#obModelDirs').oninput=sync;
    $('#obBrowseModels').onclick=async()=>{const picked=await api.call('pick_dir');if(picked){obModelDirs=[picked];$('#obModelDirs').value=picked;}};
    $('#obBrowseModels2').onclick=async()=>{const picked=await api.call('pick_dir');if(!picked)return;sync();if(!obModelDirs.includes(picked))obModelDirs.push(picked);$('#obModelDirs').value=obModelDirs.join('\n');};
  }else{
    body.innerHTML=`<div class="ob-label">${text('ob.reverse.heading')}</div><div class="ob-hint">${text('ob.reverse.intro')}</div><div class="ob-hint" style="margin-top:4px">${text('ob.reverse.note')} <b>${text('ob.reverse.optional')}</b></div><div class="ob-actions2"><button class="btn btn-primary" id="obGoRp" data-action-icon="right">${text('ob.reverse.try')}</button><button class="btn" id="obSkipRp" data-action-icon="right">${text('ob.reverse.skip')}</button></div>`;
    $('#obGoRp').onclick=async()=>{if(await finishOnboarding()!==true)return;startReverseTutorial();};
    $('#obSkipRp').onclick=()=>finishOnboarding();
  }
  body.scrollTop=0;
  $('#obSkipAll')?.remove();$('#obNext').insertAdjacentHTML('beforebegin','<button class="btn" id="obSkipAll" data-action-icon="info"></button>');
  $('#obSkipAll').append(document.createTextNode(tr('skip')));
  $('#obSkipAll').disabled=false;$('#obSkipAll').dataset.i18nTitle='ob.skipHint';$('#obSkipAll').title=tr('ob.skipHint');
  $('#obSkipAll').onclick=()=>finishOnboarding({skip:true});
  window.CFTEndfieldControls?.refresh();window.CFTI18n.refresh();
}

// 引导完成：保存全部配置
async function finishOnboarding(options={}) {
  const skip=options.skip===true;
  if(!skip&&!obKeyVal.trim()){obStep=0;renderOnboarding();showToast(window.CFTI18n.t("ob.key.required"));return false;}
  state.cfg.onboarding_done = true;
  state.cfg.api_key = (obKeyVal || "").trim() || (skip ? state.cfg.api_key || "" : "");
  state.cfg.download_dir = (obDirVal || state.cfg.download_dir || "").trim();
  state.cfg.theme = obTheme;
  const dirs = obModelDirs.filter(Boolean);
  state.cfg.models_dirs = dirs;
  if (dirs.length) state.cfg.models_dir = dirs[0];
  document.documentElement.dataset.theme = obTheme;
        applyUiAppearance();
  if(!await api.call("save_config", state.cfg)){showToast(window.CFTI18n.t("ob.saveFailed"));return;}
  state.cfg = await api.call("get_config");
  buildSettingsForm();
  applyZoom(Number(state.cfg.ui_zoom) || 100);
  document.documentElement.dataset.theme = normalizeEndfieldTheme(state.cfg.theme, state.cfg);
  if(window.CFTModalMotion){
    if(await CFTModalMotion.hide($("#obMask"))===false)return false;
  }else $("#obMask").style.display = "none";
  setOnboardingBackground(false);
  switchPage(obStartPage);
  setStatus(skip?'已跳过引导；可在设置里重新打开，联网功能使用时再填写 Key。':'引导已完成。可在设置里随时重新打开。');
  return true;
}
$("#obNext").addEventListener("click",async()=>{
  if(obStep===0){
    if(!obKeyVal.trim()){showToast('请先申请并填写 API Key');return;}
    try{if(!await api.call('save_config',{api_key:obKeyVal.trim(),site_domain:state.cfg.site_domain||'civitai.red'})){showToast('API Key 保存失败，请重试');return;}state.cfg=await api.call('get_config');buildSettingsForm();}
    catch(_){showToast('API Key 保存失败，请重试');return;}
  }
  if(obStep===OB_STEPS.length-1){await finishOnboarding();return;}
  obStep++;renderOnboarding();
});
$("#obPrev").addEventListener("click", () => { obStep--; renderOnboarding(); });

window.addEventListener("pywebviewready", init);
if (window.pywebview) init();
// 就绪守卫：init 未完成前禁止依赖 js_api 的操作（首次桥接可能慢）
window.__ready = false;

// 批量下载页 hint 仓库域名外链：仅处理 .ob-link（定向委托，避免误伤其他 data-url 元素）
document.addEventListener("click", (e) => {
  const el = e.target.closest("#page-download .card .ob-link[data-url]");
  if (!el) return;
  e.preventDefault();
  api.call("open_url", el.dataset.url);
});

/* ============================================================================
   Metro 工具区（仅 Metro 主题可见）——
   按钮全部是"代理"：点击转交给下面老按钮的 click()，业务逻辑零改动；
   标签/禁用/显隐用 MutationObserver 跟随原按钮（如「停止检查（N/M）」、恢复误整理的显隐）。
   ========================================================================== */

// SVG 图标（内联 sprite，见 index.html 的 #i-* symbols）
function _icon(name, cls) {
  return '<svg class="ic' + (cls ? " " + cls : "") + '" viewBox="0 0 24 24" fill="none" stroke="currentColor"' +
    ' stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<use href="#i-' + name + '"/></svg>';
}

function _msTag(r) {
  // 卡片上不再显示「已最新」等文字标签（无更新默认不显示任何标记）；
  // 有更新的模型用右上角无底色直角循环角标（.ms-upd，点击去 C 站）
  return "";
}

function syncViewSeg() {
  const l = document.getElementById("mmViewList"), m = document.getElementById("mmViewMasonry");
  if (l) l.classList.toggle("on", state.mmView === "list");
  if (m) m.classList.toggle("on", state.mmView === "masonry");
  const g=document.getElementById("mmViewGrid");if(g)g.classList.toggle("on",state.mmView==="grid");
  for(const [button,value] of [[l,"list"],[m,"masonry"],[g,"grid"]])button?.setAttribute("aria-pressed",String(state.mmView===value));
}

function mmSetView(v) {
  const previous=state.mmView;
  state.mmView = ["masonry","grid"].includes(v) ? v : "list";
  const t = document.getElementById("mmViewToggle");
  if (t) t.textContent = state.mmView === "masonry" ? "\ud83d\udccb \u5217\u8868\u89c6\u56fe" : "\ud83d\uddbc\ufe0f \u7011\u5e03\u6d41";
  syncViewSeg();
  renderMm();
  if(previous!==state.mmView && $("#page-models.active"))
    window.CFTMotion?.reveal?.('models',$(state.mmView==='list'?'#mmTableWrap':'#mmMasonry'));
}

function syncSortDir() {
  const sd = document.getElementById("mmSortDir");
  if (sd) {
    sd.innerHTML = _icon("sort") + (state.mmSort.rev ? "降序" : "升序");
    sd.dataset.tip = state.mmSort.rev ? "当前降序，点击切换为升序" : "当前升序，点击切换为降序";
  }
}

let _mmFolderTree = null;
async function fillMmFolderOptions() {
  // 复用现有 get_folders（与「文件夹显隐」面板同源），只做"拉平 + 填充下拉"
  const sel = document.getElementById("mmFolderF");
  if (!sel) return;
  if (!_mmFolderTree) {
    try {
      const j = JSON.parse((await api.call("get_folders")) || "{}");
      _mmFolderTree = Array.isArray(j) ? j : ((j && j.tree) || []);   // ★ get_folders 返回 {root, tree, hidden, show_root}
    } catch (e) { _mmFolderTree = []; }
  }
  const flat = [];
  const walk = (nodes, depth) => (nodes || []).forEach((n) => {
    if (n && n.path) flat.push({ path: n.path, name: (depth ? "　".repeat(depth) : "") + (n.name || n.path) });
    if (n && n.children) walk(n.children, depth + 1);
  });
  walk(_mmFolderTree, 0);
  const sig = flat.map((f) => f.path).join("|");
  if (sel._sig === sig) return;
  sel._sig = sig;
  const cur = sel.value;
  sel.innerHTML = '<option value="">全部文件夹</option>' + flat.map((f) =>
    '<option value="' + esc(f.path) + '">' + esc(f.name) + "</option>").join("");
  sel.value = cur;
}
function fillMmAuthorOptions() {
  const af = document.getElementById("mmAuthorF");
  if (!af) return;
  const authors = [...new Set(state.models.map((r) => String(r.author || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh"));
  const sig = authors.join("|");
  if (af._sig === sig) return;
  af._sig = sig;
  const cur = af.value;
  af.innerHTML = '<option value="">全部作者</option>' + authors.map((a) =>
    '<option value="' + esc(a) + '">' + esc(a) + "</option>").join("");
  af.value = cur;
  if (af.value !== cur) { state.mmAuthorF = ""; }
}
function fillMmBaseOptions() {
  const bf = document.getElementById("mmBaseF");
  if (!bf) return;
  const bases = [...new Set(state.models.map((r) => String(r.base || "").trim()).filter(Boolean))].sort();
  const sig = bases.join("|");
  if (bf._sig === sig) return;
  bf._sig = sig;
  const cur = bf.value;
  bf.innerHTML = '<option value="">全部底模</option>' +
    bases.map((b) => '<option value="' + esc(b) + '">' + esc(b) + "</option>").join("");
  bf.value = cur;
}

// A pinned toolbar scrolls independently. Reveal the expanded row, not the model list.
function revealMmSubmenu() {
  const menu = document.querySelector("#mmToolbar .ef-model-inline-menu.open");
  if (!menu || !menu.getClientRects().length) return;
  menu.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
}
window.addEventListener("resize", () => {
  syncLayoutBreakpoints(Number(document.documentElement.style.zoom) || 1);
  revealMmSubmenu();
});
window.addEventListener("cft:zoom", revealMmSubmenu);

function _closeMmMenus(force=false) {
  document.querySelectorAll(".btn-group.open").forEach((g) => {
    if(!force&&g._menu?.classList.contains("ef-model-inline-menu"))return;
    g.classList.remove("open");
    const m = g._menu;
    if (m) m.classList.remove("open");
    g._trigger?.setAttribute("aria-expanded","false");
  });
}

// 打开菜单：把菜单移到 body（portal），用 fixed 定位 + 完全不透明背景 —— 任何祖先的
// overflow / transform / stacking context 都影响不到它
function _mmOpenMenu(grp, menu, btn) {
  fmClose();
  _closeMmMenus(true);
  if(btn.closest('.ef-model-icon-strip')){
    const tools=btn.closest('.ef-model-tools'),strip=tools.querySelector('.ef-model-icon-strip');strip.after(menu);
    menu.classList.add('ef-model-inline-menu');menu.style.cssText='';menu.setAttribute('role','menu');menu.setAttribute('aria-label',btn.textContent.trim());
    for(const item of menu.querySelectorAll('.mm-item')){
      if(!item.dataset.iconRow||!item.querySelector(':scope>.ef-model-subcaption')){const label=item.textContent.trim();const icon=item.dataset.icon||({custom:'pencil',rename_c:'tag',localize:'globe'})[item.dataset.ract]||({logs:'file'})[item.dataset.act]||({mmSelAll:'check',mmSelNone:'x',mmSelInv:'refresh'})[item.id]||(item.dataset.goto?'settings':item.dataset.proxy?.includes('Covers')?'image':'settings');item.replaceChildren();item.insertAdjacentHTML('afterbegin',_icon(icon));const caption=document.createElement('span');caption.className='ef-model-subcaption';caption.textContent=label;if(item.dataset.i18n){caption.dataset.i18n=item.dataset.i18n;delete item.dataset.i18n;}item.append(caption);item.dataset.iconRow='true';item.classList.add('ef-model-subtool','ef-model-tool-button');item.classList.remove('ef-pill-action','ef-footer-action');if(item.tagName!=='BUTTON'){item.tabIndex=0;item.setAttribute('role','menuitem');item.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();item.click();}});}}
      const source=item.dataset.proxy?document.getElementById(item.dataset.proxy):null;item.setAttribute('aria-disabled',String(!!source?.disabled));
    }
    menu.classList.add('open');grp.classList.add('open');grp._menu=menu;grp._trigger=btn;menu._owner=grp;btn.setAttribute('aria-expanded','true');
    revealMmSubmenu();
    Promise.allSettled(menu.getAnimations().map(a=>a.finished)).then(()=>{
      if(menu.classList.contains("open")) revealMmSubmenu();
    });
    return;
  }

  if (menu.parentElement !== document.body) document.body.appendChild(menu);
  menu.style.position = "fixed";
  menu.style.background = "var(--surface, #fff)";   // 暗色模式下跟随主题面
  menu.style.zIndex = "var(--z-dropdown, 340)";
  menu.classList.add("open");
  const z = Number(document.documentElement.style.zoom) || 1;
  const r = btn.getBoundingClientRect(), box = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(r.left, innerWidth - box.width - 8));
  const top = r.bottom + box.height + 2 <= innerHeight - 8 ? r.bottom + 2 : Math.max(8, r.top - box.height - 2);
  menu.style.left = left / z + "px";
  menu.style.top = top / z + "px";
  grp.classList.add("open");
  grp._menu = menu;
  menu._owner = grp;
}

function bindMmMetro() {
  const _sec = (name, fn) => { try { fn(); } catch (e) { console.error("[bindMmMetro]", name, e); try { api.call("log_ui_error", "bindMmMetro/" + name + ": " + (e && e.message || e)).catch(() => {}); } catch (e2) { } } };
  // 1) 代理按钮：点击 → 原按钮 click()
  document.querySelectorAll(".mm-metro [data-proxy]").forEach((el) => {
    if (el._px) return; el._px = 1;
    el.addEventListener("click", (e) => {
      if (el.dataset.proxy === "mmFolders") e.stopPropagation();
      _closeMmMenus();
      const src = document.getElementById(el.dataset.proxy);
      if (src && !src.disabled) src.click();
    });
  });
  // 2) 菜单开合（点击式；再点收起；外点/Esc 关闭）
  _sec("menus", () => {
  document.querySelectorAll(".mm-metro [data-menu]").forEach((btn) => {
    if (btn._mn) return; btn._mn = 1;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const grp = btn.closest(".btn-group");
      if (!grp) return;
      // 菜单首次打开后会 portal 到 body，此时 grp.querySelector 找不到它 → 用记住的引用兜底（否则第二次点不开）
      const menu = grp.querySelector(".mm-menu") || grp._menu || null;
      const wasOpen = grp.classList.contains("open");
      _closeMmMenus(true);
      if (!wasOpen && menu) _mmOpenMenu(grp, menu, btn);   // 箭头翻转由 CSS 负责（.btn-group.open .car svg）
    });
  });
  });
  // 3) 改名菜单（复用 mmRenameRun，功能与老菜单完全一致）
  _sec("rename", () => {
  document.querySelectorAll(".mm-metro [data-ract]").forEach((it) => {
    if (it._ra) return; it._ra = 1;
    it.addEventListener("click", () => { _closeMmMenus(); mmRenameRun(it.dataset.ract); });
  });
  });
  // 4) 跳设置 / 打开日志
  _sec("goto", () => {
  document.querySelectorAll(".mm-metro [data-goto='settings']").forEach((it) => {
    if (it._gt) return; it._gt = 1;
    it.addEventListener("click", () => { _closeMmMenus(); switchPage("settings"); });
  });
  document.querySelectorAll(".mm-metro [data-act='logs']").forEach((it) => {
    if (it._lg) return; it._lg = 1;
    it.addEventListener("click", async () => {
      _closeMmMenus();
      const r = await api.call("open_logs_dir");
      setStatus((r && r.msg) || "已打开日志文件夹");
    });
  });
  });
  _sec("outside", () => {
  document.addEventListener("click", (e) => {
    if (e.target && e.target.closest && e.target.closest(".mm-menu")) return;   // 点在菜单里不关
    _closeMmMenus();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") {const trigger=document.querySelector(".btn-group.open")?._trigger;_closeMmMenus(true);trigger?.focus({preventScroll:true});} });
  // 窗口尺寸变化时，已打开的菜单重新定位（避免飘走）
  window.addEventListener("resize", () => {
    document.querySelectorAll(".btn-group.open").forEach((g) => {
      const b = g.querySelector(".btn[data-menu]");
      if (b && g._menu) _mmOpenMenu(g, g._menu, b);
    });
  });
  });
  // 5) Metro 筛选（底模 / 状态 / 排序），复用既有 state 与排序机制
  _sec("filters", () => {
  const bf = document.getElementById("mmBaseF"), sf = document.getElementById("mmStF"),
        so = document.getElementById("mmSortF"), sd = document.getElementById("mmSortDir");
  const tf = document.getElementById("mmTypeF");
  if (tf) tf.addEventListener("change", () => { state.mmTypeF = tf.value; applyMmFilter(); });
  const ff = document.getElementById("mmFolderF");
  if (ff) ff.addEventListener("change", () => { state.mmFolderF = ff.value; applyMmFilter(); });
  if (bf) bf.addEventListener("change", () => { state.mmBaseF = bf.value; applyMmFilter(); });
  const af2 = document.getElementById("mmAuthorF");
  if (af2) af2.addEventListener("change", () => { state.mmAuthorF = af2.value; applyMmFilter(); });
  if (sf) sf.addEventListener("change", () => { state.mmStF = sf.value; applyMmFilter(); });
  if (so) so.addEventListener("change", () => {
    if (!so.value) state.mmSort = { col: null, rev: false };
    else state.mmSort = { col: so.value, rev: state.mmSort.col === so.value ? state.mmSort.rev : false };
    syncSortDir(); applyMmFilter();
  });
  if (sd) sd.addEventListener("click", () => {
    state.mmSort = { col: state.mmSort.col || "name", rev: !state.mmSort.rev };
    if (so) so.value = state.mmSort.col;
    syncSortDir(); applyMmFilter();
  });
  syncSortDir();
  // 5b) 分段视图切换
  const _vl = document.getElementById("mmViewList"), _vm = document.getElementById("mmViewMasonry");
  if (_vl) _vl.addEventListener("click", () => mmSetView("list"));
  if (_vm) _vm.addEventListener("click", () => mmSetView("masonry"));
  document.getElementById("mmViewGrid")?.addEventListener("click",()=>mmSetView("grid"));
  syncViewSeg();
  });
  _sec("appearance", () => { applyUiAppearance(); });
  // 6) 代理跟随原按钮（文字/禁用/显隐）
  document.querySelectorAll(".mm-metro [data-proxy]").forEach((el) => {
    const src = document.getElementById(el.dataset.proxy);
    if (!src) return;
    const _clean = (t) => String(t || "").replace(/^[\u{1F300}-\u{1FAFF}\u{2300}-\u{27BF}\u{2B00}-\u{2BFF}\uFE0F\u200D\s]+/u, "");
    const sync = () => {
      const raw = String(src.textContent || "");
      const lbl = _clean(raw);       // SVG 代理标签不重复显示装饰符号。
      const ic = el.dataset.icon ? _icon(el.dataset.icon) : "";
      const caption=el.querySelector(':scope>.ef-model-subcaption');
      if(caption){if(caption.textContent!==lbl)caption.textContent=lbl;}
      else if (el.innerHTML !== (ic + lbl)) el.innerHTML = ic + lbl;
      el.disabled = !!src.disabled;
      el.style.display = (src.style.display === "none") ? "none" : "";
    };
    (window._mmLabelSync = window._mmLabelSync || []).push(sync);
    try {
      new MutationObserver(sync).observe(src, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["style", "disabled"] });
    } catch (e) { /* 忽略 */ }
    sync();
  });
}
try { bindMmMetro(); } catch (e) { /* Metro 未启用时也不报错 */ }

/* ===== 更新页「版本选择」控件的事件（委托；与门户菜单同一套逻辑） ===== */
document.addEventListener("click", (e) => {
  const t = e.target;
  if (!t || !t.closest) return;
  // 打开/关闭
  const btn = t.closest(".vsel-btn");
  if (btn) {
    e.stopPropagation();
    const wrap = btn.closest(".btn-group");
    const menu = wrap && (wrap.querySelector(".mm-menu") || wrap._menu);
    const wasOpen = wrap && wrap.classList.contains("open");
    _closeMmMenus();
    if (!wasOpen && menu) {
      _mmOpenMenu(wrap, menu, btn);
      const r=btn.getBoundingClientRect(),m=menu.getBoundingClientRect(),z=parseFloat(getComputedStyle(document.documentElement).zoom)||1;
      menu.style.left=Math.max(8,Math.min(r.left,innerWidth-m.width-8))/z+'px';
      menu.style.top=Math.max(8,r.bottom+m.height+2>innerHeight-8?r.top-m.height-2:r.bottom+2)/z+'px';
    }
    return;
  }
  // 选择版本
  const item = t.closest(".vitem[data-vid]");
  if (item) {
    const pth = item.dataset.vpath, vid = item.dataset.vid;
    state.updPick[pth] = vid;
    _closeMmMenus();
    renderUpdatesPage();
    return;
  }
  // 去 C 站
  const site = t.closest(".vopen[data-vsite]");
  if (site) {
    _closeMmMenus();
    api.call("open_url", site.dataset.vsite);
  }
}, true);

// 门户菜单挂在 body 后仍可点（portal 出去的菜单也走上面的委托）

// Escape 先关闭右键菜单，不同时关闭背后的模型详情。
document.addEventListener('keydown',e=>{const menu=$('#ctxMenu');if(e.key==='Escape' && menu.style.display==='block'){menu.style.display='none';e.preventDefault();e.stopImmediatePropagation();}},true);
window.addEventListener('resize',()=>{const menu=$('#ctxMenu');if(menu)menu.style.display='none';});

// Manual recovery entry: hiding the HUD never stops downloads.
document.getElementById("dlShowHud")?.addEventListener("click",async()=>{try{const r=await api.call("download_hud_control","toggle");if(r?.ok)document.getElementById("dlShowHud").setAttribute("aria-pressed",String(r.visible));setStatus(r?.ok?(r.visible?"桌面悬浮窗已显示":"桌面悬浮窗已隐藏"):r?.msg||"悬浮窗不可用");}catch{setStatus("悬浮窗打开失败");}});
