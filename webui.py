# -*- coding: utf-8 -*-
"""CivitaiFreeTool Web 版后端：pywebview js_api bridge
前端（web/index.html）通过 window.pywebview.api 调用；耗时任务后台线程 + 前端轮询进度。
业务逻辑复用 civitai_api / downloader / model_manager / reverse_parse / translator / config。"""
import json
import copy
import math
import os
import re
import shutil
import sys
import threading
import time
import uuid

import webview

APP_VERSION = "3.1.0"

from functools import wraps

# ===== 封面路径索引：模型路径 -> 封面路径（落盘复用，避免每次 15 次文件探测）=====
def _cover_index_path():
    return os.path.join(config.APP_DIR, "cover_index.json")

_cover_index = None
_cover_index_dirty = False


def _cover_index_load():
    global _cover_index
    if _cover_index is None:
        try:
            with open(_cover_index_path(), "r", encoding="utf-8") as fh:
                data = json.load(fh)
            _cover_index = {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}
        except Exception:
            _cover_index = {}
    return _cover_index


def _cover_index_remember(model_path, cover_path):
    global _cover_index_dirty
    if not cover_path:
        return
    idx = _cover_index_load()
    key = os.path.normcase(model_path)
    if idx.get(key) != cover_path:
        idx[key] = cover_path
        _cover_index_dirty = True


def _cover_index_save():
    global _cover_index_dirty
    if not _cover_index_dirty:
        return
    idx = _cover_index_load()
    try:
        tmp = _cover_index_path() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(idx, fh, ensure_ascii=False)
        os.replace(tmp, _cover_index_path())
        _cover_index_dirty = False
    except Exception:
        pass


# ===== 封面写盘：同时满足 SD WebUI 的预览命名与 CFT 自己的 .cover.png =====
_WEBUI_PREVIEW_EXTS = ("png", "jpg", "jpeg", "webp", "gif")


def _save_cover_image(image, dest):
    low = dest.lower()
    if low.endswith((".jpg", ".jpeg")):
        image.save(dest, "JPEG", quality=95)
    elif low.endswith(".webp"):
        image.save(dest, "WEBP", quality=95)
    else:
        image.save(dest, "PNG")


def _write_cover_everywhere(model_path, image):
    """把封面写成 SD WebUI 认的命名，同时软件自己也读得到。

    WebUI 只认 <模型>.<ext> 与 <模型>.preview.<ext>，不认 .cover.png；
    所以这里一律写 <模型>.png，并顺手清掉历史遗留的 .cover.* 文件。
    返回写过的文件列表。
    """
    base, _ = os.path.splitext(model_path)
    written = []
    # 1) 覆盖已存在的 WebUI 预览文件（<模型>.png / <模型>.preview.png …）
    for ext in _WEBUI_PREVIEW_EXTS:
        for cand in ("%s.%s" % (base, ext), "%s.preview.%s" % (base, ext)):
            if os.path.isfile(cand):
                try:
                    _save_cover_image(image, cand)
                    written.append(cand)
                except Exception:
                    pass
    # 2) 没有可覆盖的就直接写 <模型>.png（WebUI 首选，软件也认）
    if not written:
        try:
            target = base + ".png"
            _save_cover_image(image, target)
            written.append(target)
        except Exception:
            pass
    # 3) 兜底：万一 .png 写不进去，退回 .preview.png
    if not written:
        try:
            target = base + ".preview.png"
            _save_cover_image(image, target)
            written.append(target)
        except Exception:
            pass
    # 4) 清掉历史遗留的 .cover.*，否则它优先级更高会把新图盖住
    for ext in _WEBUI_PREVIEW_EXTS:
        stale = "%s.cover.%s" % (base, ext)
        if os.path.isfile(stale):
            try:
                os.remove(stale)
            except Exception:
                pass
    return written


def _cover_index_forget(model_path):
    """封面文件被改写后，删掉索引里的旧记录，下一次 _cover_for 会重新探测。"""
    idx = _cover_index_load()
    if idx.pop(os.path.normcase(model_path), None) is not None:
        _cover_index_save()


def _cover_memory_forget(client, model_path):
    """丢掉该模型在内存里的封面缓存（键形如 (path, mtime, size, edge)）。"""
    try:
        with client._cover_cache_lock:
            for k in [k for k in client._cover_cache if k[0] == model_path]:
                removed = client._cover_cache.pop(k)
                if hasattr(client, '_cover_bytes'):
                    client._cover_bytes -= len(removed)
    except Exception:
        pass


def _cover_for(model_path, *, siblings=None):
    """优先用索引里的封面路径（一次 stat），失效才退回完整探测。"""
    idx = _cover_index_load()
    key = os.path.normcase(model_path)
    cover = idx.get(key)
    if cover and os.path.isfile(cover):
        return cover
    cover = model_manager.find_cover(model_path, siblings=siblings)
    if cover:
        _cover_index_remember(model_path, cover)
    return cover


API_KEY_REQUIRED_MSG = "请先在设置 → 目录与账号填写并保存 Civitai API Key"

def requires_civitai_key(kind="dict", *, model_download=False):
    """Block new online work without changing local models, histories or running tasks."""
    def decorate(fn):
        @wraps(fn)
        def guarded(self, *args, **kwargs):
            cfg = getattr(self, "cfg", None) or {}
            if not str(cfg.get("api_key") or "").strip() and not (model_download and civitai_relay.enabled(cfg)):
                if kind == "bool": return False
                result = {"ok": False, "started": False, "requires_api_key": True, "msg": API_KEY_REQUIRED_MSG}
                return json.dumps(result, ensure_ascii=False) if kind == "json" else result
            return fn(self, *args, **kwargs)
        return guarded
    return decorate

import civitai_api
import civitai_relay
import config
import downloader
import model_manager
import posix_compat
import reverse_parse
import translator
import browser_bridge
from download_selection import FileChoiceBroker
import model_naming
import model_filters
from desktop_helpers import (_download_image, _recycle_to_trash, _text_to_rules,
                             _rules_to_text, _folder_visible, _friendly_api_error)


def _json_safe(value):
    """兼容旧元数据 NaN/Infinity，但不改用户原文件，不编造数值。"""
    if isinstance(value,float) and not math.isfinite(value):return None
    if isinstance(value,dict):return {str(k):_json_safe(v) for k,v in value.items()}
    if isinstance(value,(list,tuple)):return [_json_safe(v) for v in value]
    return value


def _vkey(name):
    """语义化版本排序键：v1 < v1.1 < v1.2 < v1.10 < v2（数字段按数值比，字母段按字典序）

    用于「同底模可用版本」下拉的排序 —— 绝不能用字符串排序（v1.10 会排到 v1.2 前面）。
    """
    parts = re.findall(r"\d+|[A-Za-z]+", str(name or ""))
    out = []
    for p in parts[:10]:
        out.append((0, int(p), "") if p.isdigit() else (1, 0, p.lower()))
    return out


class Api:
    def __init__(self):
        self._file_choices = FileChoiceBroker()
        self.cfg = config.load()
        from system_proxy import enable_detected_proxy
        if enable_detected_proxy(self.cfg):config.save(self.cfg)
        self.api = self._new_api()
        self.dl = downloader.Downloader(self.cfg, on_update=self._on_dl_update)
        self._dl_asked_move = set()   # 本次会话已询问过移动的任务 id
        self.lock = threading.Lock()
        # 模型管理
        self.model_rows = []
        self._model_inventory = None
        self._model_scan_cache = {}
        # 封面缩略图缓存：{(path, mtime_ns, size, edge): b64} —— 删除/刷新后无需重算重传
        self._cover_cache = {}
        self._cover_cache_lock = threading.RLock()
        self.mm_checked_paths = []
        self.mm_progress = {"running": False, "total": 0, "done": 0, "msg": "", "result": None}
        self._mm_cancel = False          # 长任务的中断标志（检查更新/查重/扫描共用）
        # 更新检测状态 + 缓存（model_updates.json：{path: {...}}）
        self._mm_upd_state = {"running": False, "total": 0, "done": 0, "newer": 0, "other_base": 0,
                              "msg": "", "checked_at": 0, "items": {}}
        self._updates = self._load_updates()
        self.mm_scan_state = {"running": False, "rows": [], "msg": ""}
        self.rp_rows = []
        self._rp_launch_lock = threading.RLock()
        self._rp_state = {"running": False, "paused": False, "done": 0, "total": 0}
        self._rp_pause_ev = threading.Event()
        self._rp_stop_ev = threading.Event()
        # 所有回调依赖都初始化后再恢复。重启只恢复记录，不擅自开始网络下载。
        self.dl.load_tasks(resume=False)
        # Do not let an early extension request overwrite a not-yet-loaded queue.
        browser_bridge.set_download_handler(self.dl_submit_url)
        browser_bridge.set_api(self)
        browser_bridge.start(version=APP_VERSION)

    def _download_api(self):
        if self.cfg.get("relay_enabled"):
            return civitai_relay.DownloadAPI(self.cfg)
        return self.api

    def _new_api(self):
        return civitai_api.CivitaiAPI(
            self.cfg.get("api_key", ""), 20,
            self.cfg.get("proxy_address") if self.cfg.get("proxy_enabled") else None,
            self.cfg.get("ssl_verify", True))

    # ---------------- 下载完成回调 ----------------
    def _on_dl_update(self, task):
        """Downloader 状态回调：任务完成时后台生成 metadata + 下载封面"""
        if task.status in (downloader.ST_ERROR, downloader.ST_CANCELED):
            if getattr(task, "_history_status_cached", None) != task.status:
                task._history_status_cached = task.status
                threading.Thread(target=self._cache_history_task, args=(task,), daemon=True).start()
            return
        if task.status != downloader.ST_DONE or getattr(task, "_metadata_started", False):
            return
        task._metadata_started = True
        threading.Thread(target=self._handle_dl_done, args=(task,), daemon=True).start()

    def _handle_dl_done(self, task):
        try:
            dest = os.path.join(task.dest_dir, task.filename)
            if not os.path.exists(dest):
                return
            base = os.path.splitext(dest)[0]
            meta = (task.info or {}).get("meta") or {}
            # A later strict, verified re-download is not the formerly associated mismatched file.
            if task.verification_status == 'verified' and (task.info or {}).get('manual_binding'):
                import copy
                meta = copy.deepcopy(meta)
                m = meta.get('info') or {}
                m.pop('association', None); m.pop('localSha256', None)
                for f in m.get('files') or []:
                    if isinstance(f,dict) and 'civitaiHashes' in f:
                        f['hashes'] = f.pop('civitaiHashes')
                task.info['meta'] = meta
                task.info.pop('manual_binding', None)
            # 1) metadata 文件（按配置）
            if self.cfg.get("gen_metadata", True):
                fmt = self.cfg.get("metadata_format", "sd")
                m = meta.get("info")
                sd = meta.get("sd")
                try:
                    # ① 完整 C 站元数据（.civitai.info）：本应用的详情页/图片画廊/名字类型/底模
                    #    都依赖它，因此**始终写入**（与 metadata_format 无关）
                    if m:
                        with open(base + ".civitai.info", "w", encoding="utf-8") as f:
                            json.dump(m, f, ensure_ascii=False, indent=2)
                    # ② WebUI 可读的扁平 json（按设置：sd / civitai / both）
                    if fmt in ("sd", "both") and sd:
                        with open(base + ".json", "w", encoding="utf-8") as f:
                            json.dump(sd, f, ensure_ascii=False, indent=2)
                except Exception:
                    pass
            # Reuse the already fetched queue/history preview before requesting any image again.
            if self.cfg.get('download_cover',True):
                self._ensure_download_preview(dest,meta.get('info') or {},task.id)
            # Completed files stay where the user classified them. Global target only affects
            # future downloads; relocation is exclusively an explicit move action.
            # 4) 「更新下载」完成：按设置处理旧版本（默认保留；删除走回收站，可还原）
            try:
                old = str((task.info or {}).get("replace_old") or "")
                keep = str(self.cfg.get("update_keep_old", "keep") or "keep").strip().lower() != "delete"
                if old and (not keep) and os.path.exists(old) and os.path.abspath(old) != os.path.abspath(dest):
                    if posix_compat.IS_WINDOWS:
                        _recycle_to_trash([old])
                    else:
                        posix_compat.trash([old])
                    # 旧版的附属文件一并回收（预览图/元数据）
                    try:
                        od = os.path.dirname(old)
                        ob = os.path.splitext(os.path.basename(old))[0]
                        side = [os.path.join(od, ob + s) for s in
                                (".preview.png", ".preview.jpg", ".preview.webp", ".txt", ".json", ".civitai.info")
                                if os.path.exists(os.path.join(od, ob + s))]
                        if side:
                            if posix_compat.IS_WINDOWS:
                                _recycle_to_trash(side)
                            else:
                                posix_compat.trash(side)
                    except Exception:
                        pass
                    task.info["replace_old"] = ""
                    try:
                        self.dl.save_tasks()
                    except Exception:
                        pass
            except Exception:
                pass

        except Exception:
            pass
        finally:
            self._cache_history_task(task)

    def move_file_to(self, path, dest_dir):
        """把模型（含 json/预览图等附属）移动到目标文件夹，并更新任务持久化"""
        path = (path or "").strip()
        dest_dir = (dest_dir or "").strip()
        if not path or not os.path.isfile(path):
            return {"ok": False, "msg": "文件不存在"}
        if not os.path.isdir(dest_dir):
            return {"ok": False, "msg": "目标目录无效"}
        if os.path.abspath(os.path.dirname(path)) == os.path.abspath(dest_dir):
            return {"ok": True, "msg": "文件已在目标目录"}
        tasks=getattr(getattr(self,'dl',None),'tasks',[])
        for task in tasks if isinstance(tasks,(list,tuple)) else []:
            if (task.status==downloader.ST_DOWNLOADING or (isinstance(getattr(self.dl,'_active_ids',None),set) and task.id in self.dl._active_ids)) and task.filename==os.path.basename(path) and os.path.normcase(os.path.abspath(task.dest_dir or ''))==os.path.normcase(os.path.abspath(os.path.dirname(path))):
                return {"ok":False,"msg":"该模型正在下载，请先暂停再移动"}
        base = os.path.splitext(os.path.basename(path))[0]
        src_dir = os.path.dirname(path)
        candidates = [path] + [os.path.join(src_dir,base+suffix) for suffix in model_manager._SIDE_EXTS+(".images",)]
        if any(os.path.lexists(os.path.join(dest_dir, os.path.basename(f))) for f in candidates if os.path.lexists(f)):
            return {"ok": False, "msg": "目标存在同名模型或附属文件，请先处理冲突"}
        moved = []
        try:
            for f in candidates:
                if os.path.exists(f):
                    shutil.move(f, os.path.join(dest_dir, os.path.basename(f)))
                    moved.append((f,os.path.join(dest_dir,os.path.basename(f))))
        except Exception as e:
            rollback_errors=[]
            for source,target in reversed(moved):
                try:
                    if os.path.exists(target) and not os.path.exists(source):shutil.move(target,source)
                except Exception:rollback_errors.append(target)
            return {"ok": False, "msg": ("移动失败，部分文件回退失败，请检查原目录与目标目录: " if rollback_errors else "移动失败，已回退已移动文件: ")+str(e)}
        self._relocate_model(path, os.path.join(dest_dir, os.path.basename(path)))
        # 更新任务持久化路径
        try:
            for t in self.dl.tasks:
                if t.dest_dir and os.path.abspath(t.dest_dir) == os.path.abspath(src_dir) \
                        and t.filename == os.path.basename(path):
                    t.dest_dir = dest_dir
            self.dl.save_tasks()
        except Exception:
            pass
        return {"ok": True, "msg": "已移动 %d 个文件到 %s" % (len(moved), dest_dir), "path": os.path.join(dest_dir, os.path.basename(path))}

    # ---------------- 下载目标文件夹（下载页选择 / 设置里预设） ----------------
    def _dest_dir(self):
        """下载落地目录：优先「下载目标文件夹」，否则默认下载目录"""
        t = (self.cfg.get("download_target_dir") or "").strip()
        if t and os.path.isdir(t):
            return t
        return (self.cfg.get("download_dir") or "").strip()

    def open_in_browser(self):
        """用系统浏览器打开同一套界面（浏览器模式/窗口模式都可用；窗口模式可当备用显示器）"""
        try:
            import webbrowser
            port = browser_bridge.port() or browser_bridge.DEFAULT_PORT
            url = "http://127.0.0.1:%d/" % port
            webbrowser.open(url)
            return {"ok": True, "msg": "已在浏览器打开：%s" % url}
        except Exception as e:
            return {"ok": False, "msg": str(e)[:120]}

    def get_download_target(self):
        """当前下载目标文件夹（空 = 默认下载目录）"""
        t = (self.cfg.get("download_target_dir") or "").strip()
        return json.dumps({
            "ok": True,
            "target": t if (t and os.path.isdir(t)) else "",
            "default": self.cfg.get("download_dir") or "",
            "models_root": self.cfg.get("models_dir") or "",
        }, ensure_ascii=False)

    def set_download_target(self, path):
        """设置下载落地文件夹（必须位于模型管理目录内；传空 = 恢复默认下载目录）"""
        p = (path or "").strip()
        if p:
            if not os.path.isdir(p):
                return json.dumps({"ok": False, "msg": "文件夹不存在: %s" % p}, ensure_ascii=False)
            if not self._target_allowed(p):
                return json.dumps({"ok": False, "msg": "请选择模型目录内的文件夹"}, ensure_ascii=False)
        self.cfg["download_target_dir"] = p
        try:
            config.save(self.cfg)
        except Exception:
            pass
        moved = 0
        msg = "后续下载目标已设为：%s（已有模型不会移动）" % (p or "默认下载目录")
        return json.dumps({"ok": True, "target": p, "msg": msg, "moved": moved}, ensure_ascii=False)

    def _task_intended_dir(self, task):
        """任务「应该」落在哪：单独指定过的以指定为准；否则按当前全局目标（HF 任务带相对子目录）"""
        if (task.info or {}).get("dest_explicit"):
            return task.dest_dir or ""
        t = (self.cfg.get("download_target_dir") or "").strip()
        base = t if (t and os.path.isdir(t)) else (self.cfg.get("download_dir") or "").strip()
        rel = ((task.info or {}).get("hf_rel") or "").strip().strip("/\\")
        if rel and base:
            return os.path.join(base, rel.replace("/", os.sep))
        return base

    def _target_allowed(self, p):
        """目标文件夹是否允许（必须在模型管理目录或默认下载目录内，防误设到别处）"""
        if not p:
            return False
        ap = os.path.abspath(p)
        roots = [os.path.abspath(r) for r in (self._models_roots() or [])]
        dl = (self.cfg.get("download_dir") or "").strip()
        if dl:
            roots.append(os.path.abspath(dl))
        return any(ap == r or ap.startswith(r + os.sep) for r in roots if r)

    def set_task_target(self, task_id, path):
        """给**单个**下载任务指定保存文件夹（下载管理列表「保存到」列点选）。

        - 等待中/暂停/失败/已取消：改目标；已有 .part 半成品一并搬过去（断点续传进度不丢）
        - 已完成：把文件（含 json/封面等附属）移动到新文件夹
        - 下载中：先暂停再改（避免下载半途换目录）
        """
        p = (path or "").strip()
        if not p or not os.path.isdir(p):
            return {"ok": False, "msg": "目标文件夹无效"}
        if not self._target_allowed(p):
            return {"ok": False, "msg": "请选择模型目录内的文件夹"}
        t = next((x for x in self.dl.tasks if x.id == task_id), None)
        if t is None:
            return {"ok": False, "msg": "任务不存在（可能已被移除）"}
        was_downloading = False
        if t.status == downloader.ST_DOWNLOADING:
            # 正在下载就自动暂停 → 等下载线程真正停下（_active_ids 清空，避免边写边搬）→ 再改
            # 注意：改完必须自动继续，否则用户会看到「只是换个文件夹，下载却停了」
            was_downloading = True
            try:
                self.dl.pause_task(t)
            except Exception:
                ev = self.dl._pause_events.get(t.id)
                if ev:
                    ev.set()
            for _ in range(60):
                if t.id not in self.dl._active_ids:
                    break
                time.sleep(0.2)
        if os.path.abspath(t.dest_dir or "") == os.path.abspath(p):
            return {"ok": True, "msg": "已在该文件夹"}
        # 标记为「单独指定」：完成时的自动归位不再把它搬回全局目标
        if not isinstance(t.info, dict):
            t.info = {}
        t.info["dest_explicit"] = True
        if t.status == downloader.ST_DONE:
            src = os.path.join(t.dest_dir or "", t.filename)
            if os.path.exists(src):
                r = self.move_file_to(src, p)
                if r.get("ok"):
                    return {"ok": True, "msg": "已移动到 %s" % p}
                return r
            t.dest_dir = p
            try:
                self.dl.save_tasks()
            except Exception:
                pass
            return {"ok": True, "msg": "已更新保存位置（原位置找不到文件，未移动）"}
        # pending / paused / error / canceled：改目标，半成品搬家保证续传
        old = t.dest_dir or ""
        if old:
            part = os.path.join(old, t.filename + ".part")
            if os.path.exists(part):
                try:
                    os.makedirs(p, exist_ok=True)
                    dest_part = os.path.join(p, t.filename + ".part")
                    if not os.path.exists(dest_part):
                        shutil.move(part, dest_part)
                except Exception as e:
                    return {"ok": False, "msg": "半成品搬移失败: %s" % e}
        t.dest_dir = p
        try:
            self.dl.save_tasks()
        except Exception:
            pass
        if was_downloading:
            # 自动继续：整个换目录过程只中断约 1 秒（等下载线程停 → 搬半成品 → 立即续传），用户基本无感
            try:
                self.dl.resume_task(t)
                return {"ok": True, "msg": "已改为 %s，下载已自动继续（断点续传）" % p}
            except Exception as e:
                return {"ok": True, "msg": "已改为 %s（自动继续失败，请手动点继续：%s）" % (p, str(e)[:60])}
        return {"ok": True, "msg": "保存位置已改为 %s" % p}

    # ---------------- 配置 ----------------
    def _models_roots(self):
        """有效的模型管理目录列表（多目录支持：models_dirs + 兼容 models_dir）"""
        dirs = self.cfg.get("models_dirs") or []
        if not isinstance(dirs, list):
            dirs = [dirs] if dirs else []
        dirs = [str(d).strip().rstrip("/\\") for d in dirs if str(d) and str(d).strip()]
        legacy = (self.cfg.get("models_dir") or "").strip().rstrip("/\\")
        if legacy and legacy not in dirs:
            dirs.insert(0, legacy)
        # 去重保序 + 只留存在的目录
        seen, out = set(), []
        for d in dirs:
            if d not in seen:
                seen.add(d)
                if os.path.isdir(d):
                    out.append(d)
        return out

    def _root_of(self, path):
        """返回包含该文件的模型目录根（多目录时定位归属）"""
        roots = self._models_roots() or [(self.cfg.get("models_dir") or "").strip().rstrip("/\\")]
        p = (path or "").replace("\\", "/").lower()
        for r in roots:
            rn = r.replace("\\", "/").lower().rstrip("/")
            if p == rn or p.startswith(rn + "/"):
                return r
        return roots[0] if roots else ""

    def download_hud_control(self, action="show"):
        hud = getattr(self, "_download_hud", None)
        if hud is None: return {"ok":False,"msg":"桌面悬浮窗需要 Windows 软件窗口模式；浏览器页面不能置顶桌面"}
        if action == "toggle":
            if hud.window is not None and not hud._hidden_requested:
                hud.hide()
                return {"ok":True,"visible":False}
            result = hud.show()
            return {**result,"visible":bool(result.get("ok"))}
        if action == "hide":
            hud.hide()
            return {"ok":True,"visible":False}
        if action == "show": return hud.show()
        if action == "sync":
            hud.sync()
            return {"ok":True}
        return {"ok":False,"msg":"未知悬浮窗操作"}

    def get_config(self):
        return self.cfg

    def set_window_appearance(self, options=None):
        handler = getattr(self, "_window_appearance_handler", None)
        if handler is None:
            return {"ok": False, "msg": "当前为浏览器模式，标题栏由浏览器管理"}
        options = dict(options or {})
        # Frontend theme changes can be previewed before save; missing theme
        # still follows the persisted startup theme for direct API callers.
        if "theme" not in options and getattr(self, "cfg", None):
            options["theme"] = self.cfg.get("theme")
        return handler(options)

    def get_window_appearance(self):
        controller = getattr(self, "_window_appearance_controller", None)
        return dict(controller.status, maximized=bool(getattr(controller.chrome,"maximized",False))) if controller else {"ok": False, "msg": "当前无原生窗口"}

    def window_control(self, action):
        controller = getattr(self, "_window_appearance_controller", None)
        return controller.control(action) if controller else {"ok": False, "msg": "当前无原生窗口"}

    def window_begin_move(self):
        controller = getattr(self, "_window_appearance_controller", None)
        return controller.begin_move() if controller else {"ok": False, "msg": "当前无原生窗口"}

    def window_resize(self, direction):
        controller=getattr(self,"_window_appearance_controller",None)
        return controller.resize(direction) if controller else {"ok":False,"msg":"当前无原生窗口"}

    def get_local_fonts(self):
        import local_fonts
        try:
            cached=getattr(self,"_local_font_families",None)
            if cached is None: cached=local_fonts.enumerate_fonts();self._local_font_families=cached
            return {"ok":bool(cached),"fonts":cached,"msg":"" if cached else "未能枚举本地字体，使用默认字体"}
        except Exception:
            return {"ok":False,"fonts":[],"msg":"字体列表读取失败，使用默认字体"}

    def get_data_storage_info(self):
        import data_storage
        return {"current":config.APP_DIR,"default":config.INSTALL_DIR,"suggested":str(data_storage.suggested_directory()),
                "warning":config.STORAGE_WARNING,"migrating":getattr(self,"_storage_migrating",False)}

    def pick_data_directory(self):
        return self.pick_dir()

    def migrate_data_storage(self, directory, replace_existing=False):
        import data_storage
        if getattr(self,"_storage_migrating",False): return {"ok":False,"msg":"数据正在迁移，请稍候"}
        if any(t.status in (downloader.ST_PENDING,downloader.ST_DOWNLOADING) for t in self.dl.tasks) or self.dl._active_ids \
           or self.mm_progress.get("running") or self.mm_scan_state.get("running") or self._rp_state.get("running") \
           or getattr(self,"_history_migration_running",False):
            return {"ok":False,"msg":"请先结束下载、扫描、整理和缓存处理；可重启后在未开始任务时迁移"}
        self._storage_migrating=True
        try:
            with self.dl._lock:
                snapshot={"user_config.json":dict(self.cfg),"download_tasks.json":[t.to_dict() for t in self.dl.tasks],
                          "download_history.json":[dict(row) for row in self.dl.history.values()]}
            with data_storage.LOCK:
                result=data_storage.migrate(config.APP_DIR,directory,config.INSTALL_DIR,bool(replace_existing),use_global=bool(getattr(sys,"frozen",False)),snapshot=snapshot)
                if result.get("ok") and result.get("changed"):config.use_data_directory(result["directory"])
            return result
        finally:self._storage_migrating=False

    def save_config(self, new_cfg):
        previous=dict(self.cfg)
        candidate = {**previous, **(new_cfg or {})}
        if candidate.get("relay_enabled"):
            try:
                civitai_relay.settings(candidate)
            except civitai_relay.RelayError:
                return False
        # 真 merge：只更新传入字段，绝不回退未传入的已保存设置
        for k, v in (new_cfg or {}).items():
            self.cfg[k] = v
        # 多目录规范化：去空、去重、保序；空列表时兼容回退 models_dir
        dirs = self.cfg.get("models_dirs") or []
        if not isinstance(dirs, list):
            dirs = [dirs] if dirs else []
        seen, out = set(), []
        for d in dirs:
            d = str(d).strip()
            if d and d not in seen:
                seen.add(d)
                out.append(d)
        self.cfg["models_dirs"] = out
        if not out:
            self.cfg["models_dirs"] = []
        elif self.cfg.get("models_dir") not in out:
            self.cfg["models_dir"] = out[0]
        self.cfg["api_key"] = str(self.cfg.get("api_key") or "").strip()
        translator.normalize_translation_settings(self.cfg)
        config.normalize_ui_preferences(self.cfg)
        ok = config.save(self.cfg)
        if not ok:
            self.cfg.clear();self.cfg.update(previous);return False
        self.api = self._new_api()
        self.dl.cfg = self.cfg
        hud = getattr(self, '_download_hud', None)
        if hud is not None and any(k in (new_cfg or {}) for k in ('theme','download_hud_theme','download_hud_enabled')):
            try: hud.sync()
            except Exception: pass  # A view failure must never roll back saved download configuration.
        if self.cfg["max_concurrent_downloads"] > previous.get("max_concurrent_downloads",3):
            self.dl._ensure_workers()
        return ok

    def _resolve_model_path(self, path):
        if not isinstance(path,str) or not path.strip():return ""
        path=os.path.abspath(os.path.normpath(path.strip()))
        aliases=getattr(self,"_model_path_aliases",{})
        seen=set()
        while os.path.normcase(path) in aliases and os.path.normcase(path) not in seen:
            seen.add(os.path.normcase(path));path=aliases[os.path.normcase(path)]
        return path

    def _selected_model_rows(self, paths):
        rows=list(self.model_rows)
        if paths is None:return rows
        selected={os.path.normcase(self._resolve_model_path(p)) for p in paths if isinstance(p,str)}
        return [r for r in rows if os.path.normcase(self._resolve_model_path(r.get("path",""))) in selected]

    def _relocate_model(self, old, new):
        old=os.path.abspath(os.path.normpath(old));new=os.path.abspath(os.path.normpath(new))
        norm=lambda p:os.path.normcase(os.path.abspath(p))
        if norm(old)!=norm(new):
            aliases=getattr(self,"_model_path_aliases",{})
            aliases[norm(old)]=new;self._model_path_aliases=aliases
        self.dl.relocate(old,new)
        # Synchronize all cached path users; never rename/move files here.
        seen=set()
        for row in list(getattr(self,"model_rows",[]))+list(getattr(self,"mm_scan_state",{}).get("rows",[]))+list(getattr(self,"rp_rows",[])):
            if id(row) in seen:continue
            seen.add(id(row))
            if row.get("path") and norm(row["path"])==norm(old):
                row["path"]=new
                if "name" in row:row["name"]=os.path.basename(new)
                if row.get("status")=="失败":row["status"]="等待";row["model"]=""
        updates=getattr(self,"_updates",None)
        if isinstance(updates,dict):
            items=updates.get("items") or {};moved=[key for key in list(items) if norm(key)==norm(old)]
            for key in moved:
                prior=items.pop(key);items[new]={**prior,**items.get(new,{})}
            if moved:self._save_updates(updates)
        favorites=getattr(self,'cfg',{}).get('model_favorites') or []
        updated=[new if norm(p)==norm(old) else p for p in favorites if isinstance(p,str)]
        if updated!=favorites:self.cfg['model_favorites']=updated;config.save(self.cfg)

    def toggle_model_favorite(self, path):
        if not isinstance(path,str) or not path:return {'ok':False,'msg':'模型路径无效'}
        favorites=list(self.cfg.get('model_favorites') or [])
        norm=lambda p:os.path.normcase(os.path.abspath(p))
        found=any(norm(p)==norm(path) for p in favorites)
        updated=[p for p in favorites if norm(p)!=norm(path)] if found else favorites+[path]
        old=self.cfg.get('model_favorites',[]);self.cfg['model_favorites']=updated
        if not config.save(self.cfg):self.cfg['model_favorites']=old;return {'ok':False,'msg':'收藏保存失败'}
        return {'ok':True,'favorites':updated,'favorite':not found}

    def clear_gallery_cache(self):
        import image_gallery
        try:
            count=image_gallery.clear_cache();self._gallery_metadata_cache={};self._gallery_detail_cache.clear() if hasattr(self,'_gallery_detail_cache') else None
            return {'ok':True,'msg':'已清理 '+str(count)+' 个缓存文件'}
        except Exception:return {'ok':False,'msg':'清理失败，请检查目录权限'}

    def open_gallery_resource(self, resource):
        import image_gallery
        if not isinstance(resource, dict): return {'ok':False,'msg':'资源信息无效'}
        from urllib.parse import urlsplit, parse_qs
        mid, vid = image_gallery.resource_ids(resource)
        rows = getattr(self, 'model_rows', [])
        if not mid and vid:
            ids = {str(r.get('modelId') or '') for r in rows if str(r.get('verId') or (r.get('info') or {}).get('versionId') or '') == str(vid)}
            ids = {v for v in ids if v.isdigit() and int(v)>0}
            if len(ids)==1: mid=ids.pop()
        name=str(resource.get('modelName') or resource.get('name') or '')[:300]
        if not mid and name:
            target=os.path.splitext(os.path.basename(name.replace('\\','/')))[0].casefold()
            matches=[r for r in rows if os.path.splitext(os.path.basename(r.get('name','')))[0].casefold()==target]
            ids={str(r.get('modelId') or (r.get('info') or {}).get('modelId') or '') for r in matches}
            ids={v for v in ids if v.isdigit() and int(v)>0}
            if len(ids)==1: mid=ids.pop()
        if (not str(mid or '').isdigit() or int(mid)<=0) and not vid:
            return {'ok':False,'msg':'来源缺少可解析的模型/版本 ID 或模型地址，无法直达；不会猜测或按 ID 搜索'}
        site=str(self.cfg.get('site_domain') or 'civitai.red').strip().rstrip('/')
        if '://' not in site: site='https://'+site
        parsed=urlsplit(site)
        if parsed.scheme not in ('https','http') or not parsed.hostname or parsed.username or parsed.password:
            return {'ok':False,'msg':'设置中的 C站网址无效，请先修正站点设置'}
        base=parsed.scheme+'://'+parsed.netloc
        if str(mid or '').isdigit() and int(mid)>0:
            url=base+'/models/'+str(mid)
            if vid:url+='?modelVersionId='+str(vid)
        else:
            # Civitai 自己的版本路由会重定向到所属模型页，不依赖额外 API 查询。
            url=base+'/model-versions/'+str(vid)
        self.open_url(url)
        return {'ok':True,'direct':True,'msg':'已打开 '+parsed.hostname+' 的模型页面'}

    # ---------------- 对话框 ----------------
    def pick_dir(self):
        try:
            return webview.windows[0].create_file_dialog(webview.FOLDER_DIALOG)
        except Exception:
            return None

    def pick_files(self):
        try:
            r = webview.windows[0].create_file_dialog(
                webview.OPEN_DIALOG,
                file_types=("模型文件 (*.safetensors;*.ckpt;*.pt;*.pth;*.bin;*.gguf;*.onnx)", "所有文件 (*.*)"))
            return list(r) if r else []
        except Exception:
            return []

    # ---------------- 批量下载 ----------------
    def _variant_suffix(self, version, file):
        files = self.api.model_files(version)
        def cleaned(f):
            return model_manager.clean_model_name(model_manager.sanitize_filename(os.path.splitext(f.get("name") or "")[0]), self.cfg.get("rename_clean_rules"))
        if sum(cleaned(f).lower() == cleaned(file).lower() for f in files) > 1:
            index = next((i for i, f in enumerate(files) if f is file or f.get("id") == file.get("id")), 0)
            return "-file-" + str(file.get("id") if file.get("id") is not None else index + 1)
        return ""

    def _files_for_url(self, version, u):
        from urllib.parse import urlsplit, parse_qs
        query = parse_qs(urlsplit(u).query, keep_blank_values=True)
        explicit = [v for k, values in query.items() if k.lower() == 'fileid' for v in values]
        if explicit:
            if len(set(explicit)) != 1 or not explicit[0].isdigit():
                raise civitai_api.CivitaiError('下载链接的文件 ID 无效，未退回下载主文件')
            files = [f for f in self.api.model_files(version) if str(f.get('id')) == explicit[0]]
            if not files:
                raise civitai_api.CivitaiError('指定文件不属于这个版本，未退回下载主文件')
            return files
        return self._choose_model_files(version)

    def _choose_model_files(self, version):
        if not hasattr(self, "_file_choices"): self._file_choices = FileChoiceBroker()
        return self._file_choices.choose(self.api.model_files(version), version.get("name") or "模型版本",
                                         self.cfg.get("multi_file_download", "ask"))

    def get_download_file_choice(self):
        broker = getattr(self, "_file_choices", None)
        return broker.get() if broker else None

    def respond_download_file_choice(self, identity, indices=None, pause=False):
        broker = getattr(self, "_file_choices", None)
        return broker.respond(identity, indices, pause) if broker else {"ok": False, "msg": "没有待选择的下载"}

    def acknowledge_download_file_choice(self, identity):
        broker = getattr(self, '_file_choices', None)
        return broker.acknowledge(identity) if broker else {'ok': False, 'msg': '没有待选择的下载'}

    @requires_civitai_key("dict", model_download=True)
    def parse_urls(self, urls):
        """解析 URL 并加入下载队列（后台线程），返回任务 id 用于轮询进度"""
        urls = [u for u in (urls or []) if u and u.strip()]
        if not urls:
            return {"started": False, "msg": "没有链接"}
        batch = {"batch_id": uuid.uuid4().hex, "batch_started_at": time.time()}
        state = {"running": True, "total": len(urls), "done": 0, "items": [], "finished": False}
        self._parse_state = state

        def work():
            api = self._download_api()
            for u in urls:
                try:
                    model_id, version_id = api.resolve_url(u)
                    if not version_id:
                        m = api.get_model(model_id)
                        vs = m.get("modelVersions") or []
                        if not vs:
                            state["items"].append({"url": u, "ok": False, "msg": "模型没有可用版本"})
                            state["done"] += 1
                            continue
                        version_id = vs[0]["id"]
                    version = api.get_model_version(version_id)
                    # Early Access / 不可用（付费）→ 不入队，标记 paid 供前端选择
                    model_obj = None
                    try:
                        if model_id:
                            model_obj = api.get_model(model_id)
                    except civitai_api.CivitaiError:
                        pass
                    avail = version.get("availability") or (model_obj or {}).get("availability") or ""
                    if avail in ("EarlyAccess", "Unavailable"):
                        state["items"].append({"url": u, "ok": False, "paid": True,
                                               "deadline": version.get("earlyAccessDeadline") or 0,
                                               "msg": "需付费（Early Access）"})
                        state["done"] += 1
                        continue
                    files = self._files_for_url(version, u)
                    if not files:
                        state["items"].append({"url": u, "ok": False, "cancelled": True, "msg": "已取消文件下载"})
                        state["done"] += 1
                        continue
                    for f in files:
                        hashes = f.get("hashes") or {}
                        model_obj = None
                        model_name = ""
                        if model_id:
                            try:
                                model_obj = api.get_model(model_id)
                                model_name = model_obj.get("name") or ""
                            except civitai_api.CivitaiError:
                                pass
                        fname = model_naming.download_name(self.cfg, f, model_name, version.get("name", ""), multi=len(api.model_files(version)) > 1)
                        if self._variant_suffix(version, f) and self.cfg.get("download_name_mode", "original") == "original":
                            base, ext = os.path.splitext(fname)
                            suffix=model_manager.sanitize_filename(version.get("name", "")) if version.get("name") else ""
                            if self.cfg.get("filename_include_version") and suffix and base.endswith("-"+suffix):base=base[:-(len(suffix)+1)]
                            fname=model_naming.append_version(base+self._variant_suffix(version,f),suffix,self.cfg.get("filename_include_version"))+ext
                        sd_d = (self.cfg.get("site_domain", "civitai.red") or "civitai.red").strip("/")
                        site_base = sd_d if "://" in sd_d else "https://" + sd_d
                        meta = {}
                        selected_version = dict(version, files=[dict(f, primary=True)] + [dict(other, primary=False) for other in version.get("files", []) if other is not f])
                        try:
                            meta = {
                                "info": reverse_parse.build_info(model_obj, selected_version, site_base),
                                "sd": reverse_parse.build_sd_metadata(model_obj, selected_version, site_base),
                            }
                        except Exception:
                            pass
                        task = downloader.DownloadTask(
                            url=api.file_download_url(version, f),
                            dest_dir="",   # 下载开始时才解析落地目录（入队后再换文件夹也生效）
                            filename=fname,
                            expected_sha256=hashes.get("SHA256") or "",
                            info={**batch, "fileId": f.get("id"), "modelName": model_name,
                                  "model_id": model_id or version.get("modelId"),
                                  "version_id": version.get("id") or version_id, "source": "civitai",
                                  "versionName": version.get("name", ""), "url": u, "meta": meta})
                        self._prefetch_task_cover(task)
                        if self.dl.add_task(task) is False:
                            raise OSError(self.dl.persistence_error)
                        state["items"].append({"url": u, "ok": True, "msg": "已加入: %s" % fname})
                except Exception as e:
                    state["items"].append({"url": u, "ok": False, "msg": str(e)[:120]})
                state["done"] += 1
            state["running"] = False
            state["finished"] = True

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def get_parse_state(self):
        return getattr(self, "_parse_state", {"running": False, "items": [], "finished": False})

    # ---------------- 下载管理 ----------------
    def get_tasks(self):
        """精简任务列表（不含 meta/info 大对象）"""
        import download_binding
        with self.dl._lock:
            out = []
            for t in self.dl.tasks:
                out.append({
                    "id": t.id, "filename": t.filename, "status": t.status,
                    "progress": t.progress, "speed": t.speed,
                    "downloaded": t.downloaded, "total": t.total,
                    "error": t.error, "dest_dir": t.dest_dir,
                    "hash_mismatch": t.status == downloader.ST_ERROR and "SHA256 校验失败" in t.error,
                    "manual_binding": download_binding.binding_matches(t),
                    "url": (t.info or {}).get("url", ""),
                    "modelName": (t.info or {}).get("modelName", ""),
                    "versionName": (t.info or {}).get("versionName", ""),
                    "created_at": t.created_at, "finished_at": t.finished_at,
                    "batch_id": getattr(t,"batch_id",""), "batch_started_at": getattr(t,"batch_started_at",None),
                })
            return out

    def inspect_download_binding(self, task_id):
        import download_binding
        task = next((t for t in list(self.dl.tasks) if t.id == task_id), None)
        if not task or task.id in self.dl._active_ids:
            return {"ok": False, "msg": "任务不存在或仍在下载，不能关联"}
        try: return download_binding.inspect(task)
        except (OSError, ValueError, TypeError) as e: return {"ok": False, "msg": str(e)}

    def bind_download_metadata(self, task_id, actual_sha256, confirmed=False):
        """Only explicit association: not a successful-download callback, never delete old models."""
        import download_binding
        try:
            with self.dl._lock:
                task = next((t for t in self.dl.tasks if t.id == task_id), None)
                if not task or task.id in self.dl._active_ids:
                    return {"ok": False, "msg": "任务不存在或仍在下载，不能关联"}
                result = download_binding.associate(task, actual_sha256, confirmed, self.cfg)
            saved = self.dl.save_tasks()
            result['record_saved'] = saved
            if not saved: result['msg'] += '；下载记录保存失败，关联信息文件已写入'
            # Reuse already downloaded history thumbnail. Never overwrite a custom cover.
            source = self._history_asset(task.id, '.jpg')
            cover = os.path.splitext(result['path'])[0] + '.preview.jpg'
            if self.cfg.get('download_cover', True) and os.path.isfile(source) and not model_manager.find_cover(result['path']):
                try:
                    with open(source, 'rb') as inp, open(cover, 'xb') as out: shutil.copyfileobj(inp, out)
                except OSError: pass
            threading.Thread(target=self._cache_history_task, args=(task,), daemon=True).start()
            return result
        except (OSError, ValueError, TypeError) as e:
            return {"ok": False, "msg": str(e)}

    def _ensure_download_preview(self, path, info, task_id='', allow_network=True):
        """Persist a real PNG next to an existing model; never replace a user cover."""
        import io,base64
        from PIL import Image,ImageOps
        if not os.path.isfile(path):return None
        info=info if isinstance(info,dict) else {}
        existing=model_manager.find_cover(path)
        if existing and os.path.dirname(os.path.abspath(existing))==os.path.dirname(os.path.abspath(path)):
            try:
                with Image.open(existing) as im:im.verify()
                return existing
            except (OSError,ValueError):return None
        target=os.path.splitext(path)[0]+'.preview.png'
        if os.path.lexists(target):return None
        images=[i for i in (info.get('images') or []) if isinstance(i,dict) and i.get('url') and str(i.get('type','')).lower()!='video' and os.path.splitext(str(i['url']).split('?',1)[0])[1].lower() not in ('.mp4','.webm','.mov')]
        candidates=[]
        if existing:candidates.append(existing)
        if task_id:candidates.append(self._history_asset(task_id,'.jpg'))
        for item in images:
            for size in (1024,512,256,160):candidates.append(self._detail_cache_path(item['url'],size))
        def persist(data):
            with Image.open(io.BytesIO(data)) as im:
                im.draft('RGB',(2048,2048));im=ImageOps.exif_transpose(im).convert('RGB');im.thumbnail((2048,2048),Image.Resampling.LANCZOS);out=io.BytesIO();im.save(out,'PNG');payload=out.getvalue()
            # Exclusive create protects covers added by the user while this task was running.
            with open(target,'xb') as f:f.write(payload)
            return target
        for candidate in candidates:
            if not os.path.isfile(candidate):continue
            try:
                with open(candidate,'rb') as f:return persist(f.read(32*1024*1024))
            except (OSError,ValueError):continue
        if allow_network:
            for item in images[:3]:
                try:
                    thumb=self.get_cover_b64(item['url'],1024,timeout=8)
                    if thumb:return persist(base64.b64decode(thumb,validate=True))
                except (OSError,ValueError,TypeError):continue
        return None

    def _prefetch_task_cover(self, task):
        """Fetch thumbnail before enqueuing model data. Never write into model folders."""
        if not self.cfg.get("download_cover", True): return
        images = ((task.info or {}).get("meta", {}).get("info") or {}).get("images") or []
        url = images[0].get("url") if images and isinstance(images[0], dict) else ""
        if not url: return
        try:
            import base64,tempfile
            thumb = self.get_cover_b64(url, 512, timeout=3)
            if not isinstance(thumb, str) or not thumb: return
            target = self._history_asset(task.id, ".jpg");os.makedirs(os.path.dirname(target),exist_ok=True)
            fd,tmp=tempfile.mkstemp(dir=os.path.dirname(target),suffix=".tmp")
            try:
                with os.fdopen(fd,"wb") as f:f.write(base64.b64decode(thumb))
                os.replace(tmp,target)
            finally:
                if os.path.exists(tmp):os.unlink(tmp)
        except Exception: pass  # Missing covers / network timeout must not block downloading.

    def get_task_thumbnails(self, task_ids):
        import base64
        requested = set(str(i) for i in (task_ids or [])[:40])
        with self.dl._lock: tasks = [t for t in self.dl.tasks if t.id in requested]
        result = {}
        for task in tasks:
            try:
                with open(self._history_asset(task.id, ".jpg"), "rb") as f: result[task.id] = base64.b64encode(f.read()).decode()
            except OSError:
                if task.status != downloader.ST_DONE and self.cfg.get("download_cover",True):
                    with self.dl._lock:
                        attempted=getattr(self,"_thumb_attempted",None)
                        if attempted is None:self._thumb_attempted=attempted=set()
                        if task.id in attempted:continue
                        attempted.add(task.id)
                        pool=getattr(self,"_thumb_pool",None)
                        if pool is None:
                            from concurrent.futures import ThreadPoolExecutor
                            self._thumb_pool=pool=ThreadPoolExecutor(max_workers=2,thread_name_prefix="cft-cover")
                    pool.submit(self._prefetch_task_cover,task)
        return result

    def _history_asset(self, task_id, suffix):
        import hashlib
        return os.path.join(config.APP_DIR, "history_assets", hashlib.sha256(str(task_id).encode()).hexdigest() + suffix)

    def get_task_hover_cover(self, task_id):
        """Separate high-quality hover source; never enlarge the queue's small icon."""
        import base64, io, image_gallery
        from PIL import Image
        task=next((t for t in self.dl.tasks if t.id==task_id),None)
        history=next((r for r in self.dl.get_history() if r.get("id")==task_id),None)
        if task is None and history is None:return ""
        path=(os.path.join(task.dest_dir,task.filename) if task else history.get("file_path") or os.path.join(history.get("dest_dir",""),history.get("filename","")))
        info=(task.info or {}).get("meta",{}).get("info",{}) if task else {}
        if not info:
            try:
                with open(self._history_asset(task_id,".json"),encoding="utf-8") as f:info=json.load(f)
            except (OSError,ValueError):info={}
        images=info.get("images") or []
        url=images[0].get("url") if images and isinstance(images[0],dict) else ""
        if url:
            cached=image_gallery.cache_load({"url":url},self.cfg,"original")
            if cached:
                try:
                    with Image.open(io.BytesIO(cached)) as im:
                        im=im.convert("RGB");im.thumbnail((1536,1536));buf=io.BytesIO();im.save(buf,"JPEG",quality=96,subsampling=0)
                    return base64.b64encode(buf.getvalue()).decode()
                except (OSError,ValueError):pass
            from urllib.parse import urlsplit
            if urlsplit(url).scheme=="https" and urlsplit(url).hostname=="image.civitai.com":
                high=self.get_cover_b64(url,1024,timeout=8)
                if high:return high
        cover=model_manager.find_cover(path)
        if cover and os.path.isfile(cover):
            try:
                with Image.open(cover) as im:
                    im=im.convert("RGB");im.thumbnail((1536,1536));buf=io.BytesIO();im.save(buf,"JPEG",quality=96,subsampling=0)
                return base64.b64encode(buf.getvalue()).decode()
            except (OSError,ValueError):pass
        return ""

    def _cache_history_task(self, task):
        """历史图文独立于模型文件存储；不保留临时签名下载地址。"""
        try:
            info = (task.info or {}).get("meta", {}).get("info") or {}
            path = os.path.join(task.dest_dir, task.filename)
            if not info:
                source = model_manager.find_info_file(path)
                if source:
                    with open(source, encoding="utf-8") as f: info = json.load(f)
            def clean(value):
                if isinstance(value, dict):
                    return {k: clean(v) for k,v in value.items() if k.lower() not in ("downloadurl", "apikey", "token", "authorization")}
                if isinstance(value, list): return [clean(v) for v in value]
                if isinstance(value, str) and value.startswith(("http://", "https://")):
                    from urllib.parse import urlsplit, urlunsplit, parse_qsl, urlencode
                    u = urlsplit(value)
                    q = [(k,v) for k,v in parse_qsl(u.query) if not any(x in k.lower() for x in ("token", "signature", "credential", "key", "auth"))]
                    return urlunsplit((u.scheme,u.netloc,u.path,urlencode(q),""))
                return value
            info = clean(info)
            with config._json_write_lock:
                snapshot = self._history_asset(task.id, ".json")
                os.makedirs(os.path.dirname(snapshot), exist_ok=True)
                if info: config._save_json_atomic(snapshot, info)
            import base64, io
            cover = model_manager.find_cover(path)
            thumb = ""
            if cover:
                from PIL import Image
                with Image.open(cover) as im:
                    im = im.convert("RGB"); im.thumbnail((512,512))
                    buf = io.BytesIO(); im.save(buf, "JPEG", quality=80)
                    thumb = base64.b64encode(buf.getvalue()).decode()
            elif info.get("images"):
                thumb = self.get_cover_b64(info["images"][0].get("url", ""), 512)
            if thumb:
                with config._json_write_lock:
                    import tempfile
                    target = self._history_asset(task.id, ".jpg")
                    os.makedirs(os.path.dirname(target),exist_ok=True)
                    fd, temp = tempfile.mkstemp(dir=os.path.dirname(target),suffix=".tmp")
                    try:
                        with os.fdopen(fd,"wb") as f: f.write(base64.b64decode(thumb))
                        os.replace(temp,target)
                    finally:
                        if os.path.exists(temp): os.unlink(temp)
            mid = info.get("modelId") or info.get("model_id") or info.get("id")
            url = "https://civitai.com/models/%s" % mid if str(mid or "").isdigit() else ""
            if not url:
                import urllib.parse
                candidate = (task.info or {}).get("url", "")
                u = urllib.parse.urlsplit(candidate)
                if u.hostname in ("civitai.com", "civitai.red") and u.path.startswith("/models/"):
                    url = urllib.parse.urlunsplit(("https", u.hostname, u.path, "", ""))
            with self.dl._lock:
                row = self.dl.history.get(task.id)
                if row is not None:
                    row.update(model_url=url, cached_info=os.path.isfile(self._history_asset(task.id, ".json")), cached_thumb=os.path.isfile(self._history_asset(task.id, ".jpg")))
            self.dl.save_tasks()
        except Exception:
            pass

    def _run_history_migration(self):
        self._history_migration_running=True
        try:self._migrate_history_cache()
        finally:self._history_migration_running=False

    def _migrate_history_cache(self):
        """旧记录按校验值或模型/版本/大小身份恢复，文件名仅用于缩小范围。"""
        from types import SimpleNamespace
        items = self.dl.get_history()
        with self.dl._lock:
            saved = {t.id: dict(t.info or {}) for t in self.dl.tasks}
        metadata = {}
        missing = []
        for row in items:
            info = saved.get(row["id"], {}).get("meta", {}).get("info") or {}
            if not info:
                try:
                    with open(self._history_asset(row["id"], ".json"), encoding="utf-8") as f: info = json.load(f)
                except (OSError, ValueError): pass
            metadata[row["id"]] = info
            path = row.get("file_path") or os.path.join(row.get("dest_dir", ""), row.get("filename", ""))
            if row.get("status") == downloader.ST_DONE and not os.path.isfile(path): missing.append((row,path))
        def identity(info, size):
            if not isinstance(info,dict): return None
            version_info = info.get("version") or {}
            version = info.get("versionId") or info.get("version_id") or (version_info.get("id") if isinstance(version_info,dict) else None)
            model = info.get("modelId") or info.get("model_id") or info.get("id")
            try: return (str(model),str(version),int(size)) if model and version and size else None
            except (ValueError,TypeError): return None
        filenames, identities = {}, {}
        if missing:
            for root in self._models_roots():
                for candidate in model_manager.scan_models(root):
                    path = candidate["path"]
                    filenames.setdefault(candidate["name"].lower(), set()).add(path)
                    source = model_manager.find_info_file(path)
                    if source:
                        try:
                            with open(source,encoding="utf-8") as f: info = json.load(f)
                            key = identity(info,candidate["size"])
                            if key: identities.setdefault(key,set()).add(path)
                        except (OSError,ValueError,TypeError,AttributeError): pass
            # A path-wide move also affects favorites and other queue entries.
            # Do not infer such a move for a reused path or an ambiguous match.
            from collections import Counter
            references = Counter(os.path.normcase(os.path.abspath(r["file_path"]))
                                 for r in items if r.get("file_path"))
            with self.dl._lock:
                busy = {os.path.normcase(os.path.abspath(t.output_path)) for t in self.dl.tasks
                        if t.status != downloader.ST_DONE}
            for row, old_path in missing:
                old = os.path.normcase(os.path.abspath(old_path))
                if references[old] > 1 or old in busy:
                    continue
                size = row.get("total") or row.get("downloaded")
                key = identity(row, size) if row.get("model_id") else None
                key = key or identity(metadata.get(row["id"], {}), size)
                digest = str(row.get("actual_sha256") or row.get("expected_sha256") or "").lower()
                matches = identities.get(key, set()) if key else set()
                if digest:
                    matches = matches | filenames.get(row["filename"].lower(), set())
                if len(matches) != 1 or not size:
                    continue
                new = next(iter(matches))
                try:
                    if os.path.getsize(new) != int(size):
                        continue
                    if digest:
                        if model_manager.compute_sha256(new).lower() != digest:
                            continue
                    elif row.get("verification_status") == "verified":
                        continue
                except (OSError, ValueError, TypeError):
                    continue
                if not os.path.exists(old_path):
                    self._relocate_model(old_path, new)
        for row in self.dl.get_history():
            path = row.get("file_path") or os.path.join(row.get("dest_dir", ""),row.get("filename", ""))
            info = saved.get(row["id"]) or {"meta":{"info":metadata.get(row["id"],{})}}
            if not row.get("cached_info") or not row.get("cached_thumb") or not row.get("model_url"):
                if info.get("meta",{}).get("info") or model_manager.find_info_file(path):
                    self._cache_history_task(SimpleNamespace(id=row["id"],filename=row["filename"],dest_dir=os.path.dirname(path),info=info))

    def get_download_history(self):
        pending={t.id for t in getattr(self.dl,"tasks",[]) if t.status in (downloader.ST_PENDING,downloader.ST_DOWNLOADING,downloader.ST_RETRYING,downloader.ST_PAUSED)}
        active=getattr(self.dl,"_active_ids",set());pending.update(active if isinstance(active,set) else [])
        items = [row for row in self.dl.get_history() if row.get("id") not in pending]
        if not getattr(self, "_history_migration_started", False) and not getattr(self,"_storage_migrating",False):
            self._history_migration_started = True
            self._history_migration_running = True
            threading.Thread(target=self._run_history_migration, daemon=True).start()
        for row in items:
            path = row.get("file_path") or os.path.join(row.get("dest_dir", ""), row.get("filename", ""))
            row["file_path"], row["file_exists"] = path, os.path.isfile(path)
            thumb=self._history_asset(row["id"], ".jpg")
            row["cached_thumb"] = os.path.isfile(thumb)
            try:row["thumb_revision"]=os.stat(thumb).st_mtime_ns
            except OSError:row["thumb_revision"]=0
        return {"items": items, "error": self.dl.persistence_error}

    def get_history_thumbnail(self, task_id):
        import base64
        if not any(row["id"] == task_id for row in self.dl.get_history()): return ""
        try:
            with open(self._history_asset(task_id, ".jpg"), "rb") as f: return base64.b64encode(f.read()).decode()
        except OSError: return ""

    def get_history_detail(self, task_id):
        row = next((r for r in self.dl.get_history() if r["id"] == task_id), None)
        if not row: return json.dumps({"ok":False})
        path = row.get("file_path") or os.path.join(row.get("dest_dir", ""), row.get("filename", ""))
        live = json.loads(self.get_model_detail(path)) if os.path.isfile(path) else None
        if live and live.get("info") and live.get("covers"): return json.dumps(live,ensure_ascii=False)
        try:
            with open(self._history_asset(task_id, ".json"), encoding="utf-8") as f: info = json.load(f)
        except (OSError, ValueError): info = {}
        info=_json_safe(info) if isinstance(info,dict) else {}
        thumb = self.get_history_thumbnail(task_id)
        if live:
            if not live.get("info"): live["info"] = info
            if not live.get("covers") and thumb: live["covers"] = [{"b64":thumb,"local":False}]
            return json.dumps(live,ensure_ascii=False)
        return json.dumps({"ok":True,"path":path,"name":row["filename"],"info":info,"cached_history":True,
                           "covers":[{"b64":thumb,"local":False}] if thumb else []},ensure_ascii=False)

    def history_retry(self, task_id):
        """Retry the exact archived file; never silently choose a different primary file."""
        row = next((r for r in self.dl.get_history() if r["id"] == task_id), None)
        if not row or row.get("status") not in (downloader.ST_ERROR, downloader.ST_CANCELED):
            return {"ok":False,"msg":"只有失败或取消的记录可以重试"}
        with self.dl._lock:
            task = next((t for t in self.dl.tasks if t.id == task_id), None)
        if task:
            if task.status not in (downloader.ST_ERROR, downloader.ST_CANCELED):
                return {"ok":False,"msg":"任务已在队列中"}
            if self.dl.retry_task(task) is False:
                return {"ok": False, "msg": self.dl.persistence_error or "任务已在队列中"}
            return {"ok":True,"msg":"已重新加入下载队列"}
        model_id, version_id, file_id = row.get("model_id"), row.get("version_id"), row.get("file_id")
        # Older archives did not persist IDs; recover only provable identity from
        # the existing metadata snapshot and recorded hash, never the latest file.
        if not model_id or not version_id:
            try:
                with open(self._history_asset(task_id, ".json"), encoding="utf-8") as f: cached = json.load(f)
                model_id = model_id or cached.get("modelId") or cached.get("id")
                version_id = version_id or cached.get("versionId") or (cached.get("version") or {}).get("id")
            except (OSError, ValueError, AttributeError): pass
        if not version_id:
            return {"ok":False,"msg":"旧记录缺少准确文件信息，请从原模型页面重新下载"}
        try:
            version = self._download_api().get_model_version(version_id)
            actual_model = version.get("modelId")
            if (str(version.get("id")) != str(version_id) or
                    (model_id and actual_model and str(actual_model) != str(model_id))):
                return {"ok": False, "msg": "原文件已不可用，未改为下载其他文件"}
            model_id = model_id or actual_model
            digest = str(row.get("expected_sha256") or "").lower()
            matches = []
            for candidate in self.api.model_files(version):
                if file_id and str(candidate.get("id")) != str(file_id):
                    continue
                if digest and str((candidate.get("hashes") or {}).get("SHA256") or "").lower() != digest:
                    continue
                if file_id or digest:
                    matches.append(candidate)
            if not model_id or len(matches) != 1:
                return {"ok": False, "msg": "原文件已不可用，未改为下载其他文件"}
            file = matches[0]
            return self._enqueue_one(self._site_url(model_id, version_id), row.get("dest_dir"), True, version, file, model_id)
        except Exception as e:
            return {"ok":False,"msg":str(e)[:200]}

    def history_move_to(self, task_id, dest_dir):
        row = next((r for r in self.dl.get_history() if r["id"] == task_id), None)
        if not row: return {"ok":False,"msg":"历史记录不存在"}
        if row.get("status") != downloader.ST_DONE: return {"ok":False,"msg":"仅已完成且仍存在的文件可移动"}
        path = row.get("file_path") or os.path.join(row.get("dest_dir", ""), row.get("filename", ""))
        return self.move_file_to(path, dest_dir)

    def remove_download_task(self, task_id):
        task = next((t for t in list(self.dl.tasks) if t.id == task_id), None)
        if not task: return {'ok': False, 'msg': '任务已不存在'}
        return self.dl.remove_task(task)

    def archive_download_task(self, task_id):
        task = next((t for t in list(self.dl.tasks) if t.id == task_id),None)
        if not task: return {"ok":False,"msg":"任务不存在"}
        if task.status not in (downloader.ST_DONE,downloader.ST_ERROR,downloader.ST_CANCELED):
            return {"ok":False,"msg":"仅结束任务可以移入历史"}
        result = self.dl.remove_task(task, cleanup_partial=False)
        if isinstance(result, dict) and not result.get("ok"):
            return result
        return {"ok":True,"msg":"已移入下载历史，模型文件保留"}

    def activate_browser_ui(self):
        """启动器绑定的原地浏览器兜底：复用本实例，不重启下载后台。"""
        handler = getattr(self, "_browser_ui_handler", None)
        if not callable(handler):
            return {"ok": False, "msg": "当前实例未注册浏览器兜底入口"}
        return handler()

    def copy_text(self, text):
        """写入系统剪贴板（Windows: Win32，64 位安全 argtypes；其他: wl-copy/xclip）"""
        if not posix_compat.IS_WINDOWS:
            return posix_compat.copy_clipboard_text(text)
        import ctypes
        try:
            u = ctypes.windll.user32
            k = ctypes.windll.kernel32
            u.OpenClipboard.argtypes = [ctypes.c_void_p]
            u.OpenClipboard.restype = ctypes.c_bool
            u.EmptyClipboard.restype = ctypes.c_bool
            u.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
            u.SetClipboardData.restype = ctypes.c_void_p
            u.CloseClipboard.restype = ctypes.c_bool
            k.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
            k.GlobalAlloc.restype = ctypes.c_void_p
            k.GlobalLock.argtypes = [ctypes.c_void_p]
            k.GlobalLock.restype = ctypes.c_void_p
            k.GlobalUnlock.argtypes = [ctypes.c_void_p]
            k.GlobalUnlock.restype = ctypes.c_bool
            text = str(text or "")
            if not u.OpenClipboard(None):
                return False
            try:
                u.EmptyClipboard()
                buf = ctypes.create_unicode_buffer(text)
                size = (len(text) + 1) * 2
                h = k.GlobalAlloc(0x42, size)  # GMEM_MOVEABLE | GMEM_ZEROINIT
                if not h:
                    return False
                p = k.GlobalLock(h)
                if not p:
                    return False
                ctypes.memmove(p, buf, size)
                k.GlobalUnlock(h)
                u.SetClipboardData(13, h)  # CF_UNICODETEXT（此后 h 归剪贴板所有，不再释放）
                return True
            finally:
                u.CloseClipboard()
        except Exception:
            return False

    def get_clipboard(self):
        """读取系统剪贴板文本（Windows: Win32；其他: wl-paste/xclip）"""
        if not posix_compat.IS_WINDOWS:
            return posix_compat.get_clipboard_text()
        import ctypes
        try:
            u = ctypes.windll.user32
            k = ctypes.windll.kernel32
            u.OpenClipboard.argtypes = [ctypes.c_void_p]
            u.OpenClipboard.restype = ctypes.c_bool
            u.IsClipboardFormatAvailable.argtypes = [ctypes.c_uint]
            u.IsClipboardFormatAvailable.restype = ctypes.c_bool
            u.GetClipboardData.argtypes = [ctypes.c_uint]
            u.GetClipboardData.restype = ctypes.c_void_p
            k.GlobalLock.argtypes = [ctypes.c_void_p]
            k.GlobalLock.restype = ctypes.c_void_p
            k.GlobalUnlock.argtypes = [ctypes.c_void_p]
            k.GlobalUnlock.restype = ctypes.c_bool
            u.CloseClipboard.restype = ctypes.c_bool
            if not u.OpenClipboard(None):
                return ""
            try:
                if not u.IsClipboardFormatAvailable(13):  # CF_UNICODETEXT
                    return ""
                h = u.GetClipboardData(13)
                if not h:
                    return ""
                p = k.GlobalLock(h)
                if not p:
                    return ""
                try:
                    buf = ctypes.c_wchar_p(p)
                    return buf.value or ""
                finally:
                    k.GlobalUnlock(h)
            finally:
                u.CloseClipboard()
        except Exception:
            return ""

    def open_in_folder(self, path):
        """在资源管理器中打开并选中文件/文件夹。
        用 Windows Shell API（SHOpenFolderAndSelectItems）——这是资源管理器
        「在文件夹中显示」的底层实现：无命令行解析、不闪黑窗、路径带空格也可靠。
        之前 explorer /select 命令行方式会被桌面进程接管导致乱开桌面/我的文档。"""
        import os
        if not path or not os.path.exists(path):
            return {"ok": False, "msg": "路径不存在"}
        if not posix_compat.IS_WINDOWS:
            return posix_compat.open_in_folder(path)
        try:
            import ctypes
            from ctypes import wintypes
            path = os.path.abspath(path)
            target = path if os.path.isfile(path) else None
            folder = os.path.dirname(path) if target else path
            ctypes.windll.ole32.CoInitialize(None)
            try:
                folder_pidl = ctypes.c_void_p()
                hr = ctypes.windll.shell32.SHParseDisplayName(
                    wintypes.LPCWSTR(folder), None, ctypes.byref(folder_pidl), 0, None)
                if hr != 0 or not folder_pidl.value:
                    return {"ok": False, "msg": "无法解析目录"}
                try:
                    if target:
                        file_pidl = ctypes.c_void_p()
                        hr2 = ctypes.windll.shell32.SHParseDisplayName(
                            wintypes.LPCWSTR(target), None, ctypes.byref(file_pidl), 0, None)
                        if hr2 == 0 and file_pidl.value:
                            pidls = (ctypes.c_void_p * 1)(file_pidl)
                            ctypes.windll.shell32.SHOpenFolderAndSelectItems(
                                folder_pidl, 1, pidls, 0)
                            ctypes.windll.ole32.CoTaskMemFree(file_pidl)
                        else:
                            ctypes.windll.shell32.SHOpenFolderAndSelectItems(
                                folder_pidl, 0, None, 0)
                    else:
                        ctypes.windll.shell32.SHOpenFolderAndSelectItems(
                            folder_pidl, 0, None, 0)
                finally:
                    ctypes.windll.ole32.CoTaskMemFree(folder_pidl)
                return {"ok": True}
            finally:
                ctypes.windll.ole32.CoUninitialize()
        except Exception:
            # 兜底：ShellExecute 打开所在目录
            try:
                import os as _os
                _os.startfile(folder if not target else _os.path.dirname(path))
                return {"ok": True}
            except Exception:
                return {"ok": False, "msg": "无法打开"}

    def set_download_order(self, task_ids):
        ok=self.dl.reorder_tasks(task_ids)
        return {"ok":ok,"msg":"队列顺序已保存；前面的等待任务优先，正在下载的任务不中断" if ok else self.dl.persistence_error or "排序请求无效，任务未改变"}

    def dl_action(self, action, filenames=None, task_ids=None):
        cfg = getattr(self, "cfg", None) or {}
        if action == "remove_completed":
            return self.dl.clear_completed()
        if action == "clear_done":
            return self.dl.clear_finished()
        if action == "save":
            return self.dl.save_tasks()

        can_download = bool(str(cfg.get("api_key") or "").strip() or civitai_relay.enabled(cfg))
        starting = action in ("start", "start_all", "retry")
        try:
            tasks = list(self.dl.tasks)
        except TypeError:
            return False
        if action not in ("start_all", "pause_all", "remove_all"):
            tasks = [t for t in tasks if (t.id in task_ids if task_ids is not None else t.filename in (filenames or []))]
        ok = not (starting and not can_download and not tasks)
        for task in tasks:
            if starting:
                if action != "retry" and task.status not in (downloader.ST_PENDING, downloader.ST_PAUSED, downloader.ST_ERROR):
                    continue
                if not can_download and not task.is_hf:
                    ok = False
                    continue
                if action == "retry" or task.status == downloader.ST_ERROR:
                    result = self.dl.retry_task(task)
                elif task.status == downloader.ST_PAUSED:
                    result = self.dl.resume_task(task)
                else:
                    self.dl._ensure_workers()
                    continue
            elif action in ("pause", "pause_all"):
                result = self.dl.pause_task(task)
            elif action in ("remove", "remove_all"):
                result = self.dl.remove_task(task)
            else:
                return False
            if result is False or (isinstance(result, dict) and not result.get("ok")):
                ok = False
        return ok

    # ---------------- 模型管理 ----------------
    def _start_initial_inventory(self):
        """Run the normal initial scan in parallel with Windows WebView2 startup."""
        if (not self.cfg.get("onboarding_done") or self.cfg.get("default_page") != "models"
                or not (self.cfg.get("models_dirs") or self.cfg.get("models_dir"))):
            return
        if self.scan_models()["started"]:
            self._initial_inventory = self.mm_scan_state
            state = self.mm_scan_state
            done = self._scan_done
            if self.cfg.get("performance_profile") in ("extreme", "high"):
                threading.Thread(target=self._prime_startup_covers, args=(state, done),
                                 daemon=True, name="cft-first-covers").start()

    def _prime_startup_covers(self, state, done):
        # Warm only the probable first rows. The normal frontend still requests
        # its exact DPR/zoom edge. Never queue the whole inventory ahead of it.
        if not done.wait(1.5) or not state.get("rows"):
            return
        try:
            import heapq
            width = float(self.cfg.get("masonry_card_width") or 220)
            zoom = float(self.cfg.get("ui_zoom") or 100) / 100
            edge = min(1280, max(320, math.ceil(width * zoom / 64) * 64))
            # Large desktop lists use the same small first pass as the grid.
            # Leave full-width detail to the settled viewport, not the scan.
            preview_list = self.cfg.get("default_view") == "list"
            if preview_list:
                if len(state["rows"]) < 24:
                    return
                edge = 320
            favorites = set(self.cfg.get("model_favorites") or [])
            # The requested thumbnail edge and the number of visible grid
            # cells are separate settings. Match the actual startup view.
            cell = self.cfg.get("model_grid_size", 220) if self.cfg.get("default_view") == "grid" else width
            dense = (self.cfg.get("performance_profile") == "extreme" and edge <= 512
                     and (os.cpu_count() or 2) >= 12 and (preview_list or cell <= 180))
            first = heapq.nsmallest(192 if dense else 8, state["rows"],
                                    key=lambda r: (r["path"] not in favorites, r["name"].casefold()))
            if dense:
                # Maintain a rolling head start, not a sequence of barriers
                # on the largest image in each group. Never enqueue all rows.
                from concurrent.futures import FIRST_COMPLETED, wait
                self._ensure_gallery_pool()
                active = set()
                # Admit only a small first wave alongside CLR/WebView startup.
                # After that, grow only within the speculative worker budget.
                limit = 4
                for row in first:
                    if len(active) >= limit:
                        _, active = wait(active, return_when=FIRST_COMPLETED)
                        limit = min(7, self._cover_prefetch_limit)
                    if getattr(self, "_initial_inventory", None) is not state:
                        break
                    if not row.get("has_cover"):
                        continue
                    path = row["path"]
                    try:
                        cover = _cover_for(path)
                        if cover:
                            active.add(self._queue_gallery_thumb(path, cover, edge))
                    except OSError:
                        continue
                return
            for i in range(0, len(first), 2):
                if getattr(self, "_initial_inventory", None) is not state:
                    break
                paths = [r["path"] for r in first[i:i+2] if r.get("has_cover")]
                if paths:
                    self.get_covers(paths, edge)
        except Exception:
            # Warming is optional; a failed prediction must not block the first scan.
            return

    def scan_models(self, initial=False):
        """后台扫描。只有启动时的首次请求可复用建窗期间的扫描。"""
        prepared = getattr(self, "_initial_inventory", None)
        self._initial_inventory = None
        if initial and prepared is not None and prepared is self.mm_scan_state and (prepared["running"] or prepared["rows"]):
            return {"started": False, "reused": True}
        if self.mm_scan_state["running"]:
            return {"started": False}
        done = self._scan_done = threading.Event()
        self.mm_scan_state = {"running": True, "rows": [], "msg": ""}

        def work():
            try:
                roots = self._models_roots()
                files = []
                self._folder_tree_cache = None
                for root in roots:
                    files.extend(model_manager.scan_models(root, index_sidecars=True, progress_cb=lambda count: self.mm_scan_state.update(msg='扫描目录：已找到 %d 个模型' % count)))
                rows = []
                old_cache = getattr(self, '_model_scan_cache', {})
                new_cache = {}
                for index, f in enumerate(files):
                    if index % 32 == 0:
                        self.mm_scan_state['msg'] = '读取模型信息：%d / %d' % (index, len(files))
                    siblings = f.get("_siblings")
                    info_path = model_manager.find_info_file(f["path"], siblings=siblings)
                    try:
                        stat = os.stat(info_path) if info_path else None
                        signature = (f.get('mtime'), f.get('size'), info_path,
                                     stat.st_mtime_ns if stat else 0, stat.st_size if stat else 0)
                    except OSError:
                        signature = None
                    cached = old_cache.get(f['path'])
                    if signature is not None and cached and cached[0] == signature:
                        row = dict(cached[1], _folder_rel=f['rel'])
                        row['has_cover'] = bool(model_manager.find_cover(f['path'], siblings=siblings))
                        rows.append(row)
                        new_cache[f['path']] = (signature, row)
                        continue
                    meta = {}
                    if info_path:
                        try:
                            with open(info_path, "r", encoding="utf-8") as fh:
                                meta = json.load(fh)
                        except Exception:
                            meta = {}
                    v = meta.get("version")
                    ver = v.get("name", "") if isinstance(v, dict) else (v or "")
                    tw = meta.get("trainedWords") or meta.get("trained_words") \
                        or meta.get("trigger_words") or []
                    _cre = meta.get("creator")
                    if isinstance(_cre, dict):
                        _cre = _cre.get("username") or _cre.get("name") or ""
                    _cre = str(_cre or "").strip()
                    category, category_source = model_filters.model_category(meta.get("type") or (meta.get("model").get("type") if isinstance(meta.get("model"),dict) else ""), f["path"])
                    rows.append({
                        "_folder_rel": f['rel'],
                        "type_filter": category, "type_source": category_source,
                        "path": f["path"], "name": f["name"], "size": f["size"],
                        "mtime": f.get("mtime") or 0,
                        "type": meta.get("type", ""),
                        "base": meta.get("baseModel") or meta.get("base_model", ""),
                        "ver": ver,
                        "verId": meta.get("versionId") or meta.get("version_id", ""),
                        "modelId": meta.get("modelId") or meta.get("model_id", ""),
                        "url": meta.get("url", ""),
                        "trainedWords": tw,
                        "civitai_name": meta.get("name", ""),
                        "has_cover": bool(_cover_for(f["path"], siblings=siblings)),
                        "author": _cre,
                        "info": meta,
                    })
                    new_cache[f['path']] = (signature, rows[-1])
                self._model_scan_cache = new_cache
                self._model_inventory = rows
                self._apply_model_visibility()
                _cover_index_save()
                self.mm_scan_state["msg"] = "扫描完成：%d 个模型（共 %d 个）" % (len(self.mm_scan_state['rows']), len(rows))
            except Exception as e:
                self.mm_scan_state["msg"] = "扫描失败: %s" % e
            finally:
                self.mm_scan_state["running"] = False
                done.set()

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def _apply_model_visibility(self):
        source = getattr(self, '_model_inventory', None)
        if source is None:
            source = self.model_rows
        visible = model_filters.visibility_predicate(self.cfg)
        roots = [r.replace('\\', '/').rstrip('/') for r in self._models_roots()]
        def relative(row):
            if '_folder_rel' in row:
                return row['_folder_rel']
            path = row.get('path', '').replace('\\', '/')
            root = next((r for r in roots if path.lower().startswith(r.lower() + '/')), '')
            return path[len(root)+1:] if root else path
        self._model_inventory = source
        self.model_rows = source
        if not hasattr(self, 'mm_scan_state'):
            self.mm_scan_state = {'running': False, 'msg': '', 'rows': []}
        self.mm_scan_state['rows'] = [row for row in source if visible(relative(row))]

    def get_scan_state(self, wait_ms=0):
        """Optional bounded wait on the RPC worker, never on the window thread."""
        done = getattr(self, '_scan_done', None)
        if done and self.mm_scan_state["running"] and isinstance(wait_ms, (int, float)) and wait_ms > 0:
            done.wait(min(350, wait_ms) / 1000)

        status = {"running": self.mm_scan_state["running"],
                  "msg": self.mm_scan_state["msg"],
                  "total": len(self.mm_scan_state["rows"])}
        if wait_ms and not status["running"]:
            status["model_favorites"] = getattr(self, "cfg", {}).get("model_favorites", [])
        return status

    def get_scan_rows(self):
        """精简行数据，以 JSON 字符串返回（规避 js_api 大 list 转换问题）"""
        # 卡片只需要当前记录的角标。不要为了首次显示模型去遍历历史批次、
        # 访问所有版本的文件或经 WebView2 传输完整版本列表。
        items = (getattr(self, "_updates", None) or {}).get("items") or {}
        badges = {
            os.path.normcase(self._resolve_model_path(path)): record
            for path, record in list(items.items()) if isinstance(record, dict)
        } if isinstance(items, dict) else {}
        fields = ("has_update", "other_base", "latest_name", "latest_base", "behind", "url")
        rows = []
        for r in self.mm_scan_state.get('rows', self.model_rows):
            badge = badges.get(os.path.normcase(self._resolve_model_path(r.get("path")))) if badges else None
            rows.append({
                "upd": {key: badge[key] for key in fields if key in badge} if badge is not None else None,
                "path": r.get("path", ""), "name": r.get("name", ""),
                "size": r.get("size", 0), "mtime": r.get("mtime") or 0,
                "type": r.get("type", ""), "base": r.get("base", ""),
                "type_filter": r.get("type_filter") or model_filters.model_category(r.get("type"), r.get("path"))[0],
                "type_source": r.get("type_source", ""),
                "ver": r.get("ver", ""), "verId": r.get("verId", ""),
                "modelId": r.get("modelId", ""), "url": r.get("url", ""),
                "trainedWords": r.get("trainedWords", []),
                "civitai_name": r.get("civitai_name", ""),
                "has_cover": bool(r.get("has_cover", False)),
                "author": r.get("author", ""),
                "update": r.get("update", ""), "hash": r.get("hash", ""),
            })
        return json.dumps(rows, ensure_ascii=False, separators=(',', ':'))

    def get_personal_archive(self, path):
        import personal_archive
        return personal_archive.access(self, path)

    def save_personal_archive(self, path, token, fields):
        import personal_archive
        if not isinstance(token, str) or not token:
            return {"ok": False, "error": "conflict"}
        return personal_archive.access(self, path, token, fields)

    def get_model_detail(self, path):
        """Bounded metadata/preview cache; invalidate on sidecar, cover or gallery changes."""
        try:
            base=os.path.splitext(path)[0];info=model_manager.find_info_file(path);cover=model_manager.find_cover(path)
            assets=[p for p in (path,info,cover) if p]
            directory=base+'.images'
            if os.path.isdir(directory):assets.extend(os.path.join(directory,n) for n in sorted(os.listdir(directory)) if n.lower().endswith(('.png','.jpg','.jpeg','.webp')))
            stamp=tuple((p,os.stat(p).st_mtime_ns,os.stat(p).st_size) for p in assets if os.path.isfile(p))
            cache=getattr(self,'_model_detail_cache',None)
            if cache is None:self._model_detail_cache=cache={}
            cached=cache.get(path)
            if cached and cached[0]==stamp:
                self._remember_gallery_detail(path,json.loads(cached[1]).get('covers',[]))
                return cached[1]
            result=self._get_model_detail_uncached(path)
            if len(result)<2_000_000:
                if len(cache)>=12:cache.pop(next(iter(cache)))
                cache[path]=(stamp,result)
            return result
        except (OSError,ValueError,TypeError):return self._get_model_detail_uncached(path)

    def _get_model_detail_uncached(self, path):
        """模型详情（C 站风格二级界面）：完整 info + 封面画廊"""
        info = {}
        info_path = model_manager.find_info_file(path)
        if info_path:
            try:
                with open(info_path, "r", encoding="utf-8") as f:
                    info = json.load(f)
            except Exception:
                info = {}
        if not isinstance(info,dict):info={}
        info=_json_safe(info)
        # 字段归一化：扁平 json（trained_words/trigger_words）→ 全结构 trainedWords
        if info and not info.get("trainedWords"):
            info["trainedWords"] = info.get("trained_words") or info.get("trigger_words") or []
        images = info.get("images") or []
        images=[x if isinstance(x,dict) else {} for x in images] if isinstance(images,list) else []
        for image in images:
            if not isinstance(image.get('meta'),dict):image['meta']={}
        if info:info['images']=images

        def _img_prompt(idx):
            """按 C 站 images 序号取 (正面, 负面) 提示词（下载图按 image_%02d 命名，一一对应）"""
            try:
                if 0 <= idx < len(images):
                    meta = images[idx].get("meta") or {}
                    return meta.get("prompt") or "", meta.get("negativePrompt") or ""
            except Exception:
                pass
            return "", ""

        def _local_img_prompt(fp):
            """从本地图片文件读元数据（PNG tEXt 的 parameters / A1111 格式）。
            返回 (正面, 负面)，无元数据返回 (None, None)"""
            try:
                from PIL import Image
                with Image.open(fp) as im:
                    params = (im.info or {}).get("parameters") or (im.info or {}).get("prompt") or ""
                if not params:
                    return None, None
                neg = ""
                p = params
                if "\nNegative prompt:" in p:
                    head, rest = p.split("\nNegative prompt:", 1)
                    p = head
                    neg = rest.split("\n")[0].strip() if rest else ""
                return p.strip(), neg
            except Exception:
                return None, None

        covers = []
        # 本地封面：优先 <base>.images/ 目录全部图片
        base = os.path.splitext(path)[0]
        imgs_dir = base + ".images"
        img_files = []
        if os.path.isdir(imgs_dir):
            for fn in sorted(os.listdir(imgs_dir)):
                if fn.lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
                    img_files.append(os.path.join(imgs_dir, fn))
        cover = model_manager.find_cover(path)
        if img_files:
            cover = img_files[0]
        # 本地封面占用 C 站前 N 张（下载图按 image_%02d 顺序），URL 图从 N 开始避免重复
        url_start = len(img_files) if img_files else (1 if (cover and os.path.exists(cover)) else 0)
        if cover and os.path.exists(cover):
            try:
                from PIL import Image
                import io
                import base64 as _b64
                im = Image.open(cover).convert("RGB")
                im.thumbnail((512, 512))
                buf = io.BytesIO()
                im.save(buf, "JPEG", quality=85)
                _p, _n = _local_img_prompt(cover)
                if _p is None:
                    _p, _n = _img_prompt(0)
                covers.append({"b64": _b64.b64encode(buf.getvalue()).decode(),
                               "local": True, "local_path": cover,
                               "prompt": _p, "negative": _n})
            except Exception:
                pass
        # 追加 C 站 URL 图（跳过本地封面已占的序号 + url 去重）
        for i, img in enumerate(images[:8]):
            if i < url_start:
                continue
            u = img.get("url")
            if u and not any(c.get("url") == u for c in covers):
                covers.append({"url": u,
                               "prompt": (img.get("meta") or {}).get("prompt") or "",
                               "negative": (img.get("meta") or {}).get("negativePrompt") or "",
                               "orig_url": img.get("url") or ""})
        # 本地 images 目录其余图补入（文件名 image_%02d → 序号匹配 prompt）
        for fp in img_files[1:]:
            try:
                from PIL import Image
                import io as _io
                import base64 as _b64
                im = Image.open(fp).convert("RGB")
                im.thumbnail((512, 512))
                buf = _io.BytesIO()
                im.save(buf, "JPEG", quality=82)
                idx = -1
                fn = os.path.basename(fp)
                if fn.lower().startswith("image_") and fn[6:8].isdigit():
                    idx = int(fn[6:8]) - 1
                _p, _n = _local_img_prompt(fp)
                if _p is None:
                    _p, _n = _img_prompt(idx)
                covers.append({"b64": _b64.b64encode(buf.getvalue()).decode(),
                               "local": True, "local_path": fp,
                               "prompt": _p, "negative": _n})
            except Exception:
                pass
        import image_gallery
        for c in covers:
            idx = 0
            if c.get('local_path'):
                match = re.search(r'image_(\d+)', os.path.basename(c['local_path']), re.I)
                if match:idx = int(match.group(1))-1
            else:
                idx = next((i for i,image in enumerate(images) if image.get('url')==c.get('url')), -1)
            image = images[idx] if 0<=idx<len(images) else {}
            c.update(image_gallery.generation(image,c.get('local_path')))
            if isinstance(c.get('meta',{}).get('comfyPrompt'),dict):
                c['prompt']=c['meta'].get('prompt') or '';c['negative']=c['meta'].get('negativePrompt') or ''
            if c.get('local_path') and not re.search(r'image_\d+',os.path.basename(c['local_path']),re.I) and c.get('metadata_source')=='C站模型信息缓存':
                c['metadata_source']='模型缓存首图参数；自定义封面可能不对应'
        covers=self._remember_gallery_detail(path,covers)
        return json.dumps(_json_safe({
            "ok": True,"path": path,"name": os.path.basename(path),"info": info,"covers": covers,
        }),ensure_ascii=False,allow_nan=False)

    def _gallery_detail_stamp(self,path,covers):
        import image_gallery
        info=model_manager.find_info_file(path)
        try:
            st=os.stat(info);info_stamp=(st.st_mtime_ns,st.st_size)
        except (OSError,TypeError):info_stamp=None
        return (getattr(self,'cfg',{}).get('api_key',''),info_stamp,tuple(image_gallery.source_revision(c) for c in covers))

    def _remember_gallery_detail(self,path,covers):
        from collections import OrderedDict
        import hashlib
        covers=_json_safe(covers);stamp=self._gallery_detail_stamp(path,covers)
        for c,revision in zip(covers,stamp[2]):
            c['source_revision']=hashlib.sha256((revision+repr(stamp[1])).encode()).hexdigest()
        cache=getattr(self,'_gallery_detail_cache',None)
        if cache is None:cache=OrderedDict();self._gallery_detail_cache=cache
        key=os.path.normcase(os.path.abspath(path));cache[key]={'covers':covers,'stamp':stamp};cache.move_to_end(key)
        while len(cache)>32:cache.popitem(last=False)
        return covers

    def _gallery_item(self, path, index, history_id=''):
        if not isinstance(index,int) or isinstance(index,bool) or index<0:raise ValueError('图片索引无效')
        cache=getattr(self,'_gallery_detail_cache',{});key=os.path.normcase(os.path.abspath(path))
        cached=cache.get(key) if not history_id else None
        if cached and cached['stamp']==self._gallery_detail_stamp(path,cached['covers']):
            if index>=len(cached['covers']):raise ValueError('图片已不存在')
            return cached['covers'][index]
        detail = json.loads(self.get_history_detail(history_id) if history_id else self.get_model_detail(path))
        covers=detail.get('covers') or []
        if not detail.get('ok') or not isinstance(index,int) or isinstance(index,bool) or index<0 or index>=len(covers):
            raise ValueError('图片已不存在，请重新打开详情')
        return covers[index]

    def get_gallery_cached(self,path,index,history_id='',allow_local=True):
        """仅准备用户之前查看过的本地高清缓存，不访问网络或预下载其他图片。"""
        import image_gallery
        try:
            item=self._gallery_item(path,index,history_id)
            full=image_gallery.cache_load(item,self.cfg,'preview')
            if not isinstance(full,dict) or not full.get('ok') or not full.get('b64'):
                # 已有本地原图可以直接准备；没有本地文件时绝不在后台请求 CDN。
                if not allow_local or self.cfg.get('cache_original_images') is not True or not item.get('local_path') or not os.path.isfile(item['local_path']):return {'ok':False,'cached':False}
                full=image_gallery.preview(item,self.cfg)
            metadata=image_gallery.cache_load(item,self.cfg,'metadata')
            # 源图内嵌参数也在高清预览缓存中；没有数据时不假装已获取在线信息。
            if not isinstance(metadata,dict) or not metadata.get('ok'):
                metadata={'ok':True,'meta':full.get('meta') or {},'resources':full.get('resources') or [],'metadata_source':full.get('metadata_source')} if full.get('meta') or full.get('resources') else None
            return {'ok':True,'full':{**full,'cache_hit':True},'metadata':metadata}
        except Exception:return {'ok':False,'cached':False}

    def get_gallery_image(self, path, index, history_id=''):

        import image_gallery
        try:return image_gallery.preview(self._gallery_item(path,index,history_id),self.cfg)
        except Exception:return {'ok':False,'msg':'图片读取失败；在线图片可能无权限或网络不可用，可打开 C站原图页'}

    def get_gallery_metadata(self,path,index,history_id=''):
        import image_gallery
        try:
            item=self._gallery_item(path,index,history_id)
            persisted=image_gallery.cache_load(item,self.cfg,'metadata')
            if isinstance(persisted,dict) and persisted.get('ok') and (persisted.get('meta') or persisted.get('resources')):return {**persisted,'metadata_cache_hit':True}
            result=image_gallery.generation(item,item.get('local_path'));result['online_metadata']=False
            image_id=item.get('image_id')
            if str(image_id or '').isdigit() and '自定义封面' not in item.get('metadata_source',''):
                cache=getattr(self,'_gallery_metadata_cache',None)
                if cache is None:cache={};self._gallery_metadata_cache=cache
                import hashlib
                cache_id=(str(image_id),hashlib.sha256(str(self.cfg.get('api_key','')).encode()).hexdigest())
                cached=cache.get(cache_id);now=time.monotonic()
                if cached and now-cached[0]<600:online=cached[1]
                else:
                    proxy=self.cfg.get('proxy_address') if self.cfg.get('proxy_enabled') else None
                    client=civitai_api.CivitaiAPI(self.cfg.get('api_key',''),timeout=10,proxy=proxy,verify=self.cfg.get('ssl_verify',True))
                    try:online=client.get_image_metadata(image_id)
                    except Exception:online={}
                    if len(cache)>=256:cache.pop(next(iter(cache)))
                    cache[cache_id]=(now,online)
                if online:
                    fresh=image_gallery.generation(online)
                    result['meta']={**result['meta'],**fresh['meta']}
                    if fresh['resources']:result['resources']=fresh['resources']
                    if fresh['meta'] or fresh['resources']:result['metadata_source']='C站图片接口（withMeta=true）';result['online_metadata']=True
            if not result.get('meta') and not result.get('resources'):
                result['metadata_note']='缓存没有图片 ID，无法按图查询 C站；原图或本地缓存也未记录生成参数。可同步模型信息或打开 C站原图页查看。' if not image_id else 'C站未返回可读取的生成参数：可能未保存、当前账户不可见或在线查询失败。'
            result=_json_safe({'ok':True,**result})
            if result.get('meta') or result.get('resources'):image_gallery.cache_store(item,self.cfg,'metadata',result)
            return result
        except Exception:return {'ok':False,'msg':'生成数据不可用，保留原图参数；可打开 C站原图页查看'}

    def preview_model_poster(self, path, design):
        """Return one immutable PNG for both preview and export, without clipboard I/O."""
        import base64, hashlib, model_poster
        try:
            path = self._resolve_model_path(path)
            if not path or not self._selected_model_rows([path]):
                return {'ok': False}
            detail = json.loads(self.get_model_detail(path))
            if not detail.get('ok'):
                return {'ok': False}
            data, cover, link = model_poster.compose(detail, design, self.cfg, self._detail_cache_path)
            token = hashlib.sha256(data).hexdigest()
            self._poster_preview = (token, data)
            return {'ok': True, 'b64': base64.b64encode(data).decode('ascii'),
                    'token': token, 'cover': cover, 'link': link}
        except Exception:
            return {'ok': False}

    def export_model_poster(self, token, action):
        import image_gallery
        preview = getattr(self, '_poster_preview', None)
        if not preview or preview[0] != token:
            return {'ok': False}
        if action == 'release':
            self._poster_preview = None
            return {'ok': True}
        try:
            if action == 'copy':
                controller = getattr(self, '_window_appearance_controller', None)
                form = getattr(getattr(controller, 'window', None), 'native', None)
                if form is None:
                    return {'ok': False, 'browser': True}
                return {'ok': bool(image_gallery.copy_clipboard_image(preview[1], form.Handle.ToInt64()))}
            if action == 'save':
                if not webview.windows:
                    return {'ok': False, 'browser': True}
                result = webview.windows[0].create_file_dialog(webview.SAVE_DIALOG,
                    save_filename='CFT-poster.png', file_types=('PNG (*.png)',))
                if not result:
                    return {'ok': False, 'canceled': True}
                target = result[0] if isinstance(result, (list,tuple)) else result
                if not str(target).lower().endswith('.png'):
                    return {'ok': False}
                self._write_export(target, preview[1])
                return {'ok': True}
        except Exception:
            return {'ok': False}
        return {'ok': False}

    def _write_export(self, target, data):
        import tempfile
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(target)), prefix='.cft-image-', suffix='.tmp')
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(data)
            os.replace(tmp, target)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def share_model_card(self, path, labels=None, preview_thumbs=None):
        """Render A-layout locally; never claim clipboard success without a successful write."""
        import base64, model_share, image_gallery
        try:
            detail=json.loads(self.get_model_detail(path))
            if not detail.get('ok'):return {'ok':False}
            cover=None
            if detail.get('covers'):
                preview=self.get_gallery_image(path,0)
                if preview.get('ok') and preview.get('b64'):cover=base64.b64decode(preview['b64'],validate=True)
            safe={key:str((labels or {}).get(key,'—'))[:160] for key in ('noDescription','noLink','downloadModel')}
            previews=[]
            supplied={}
            for entry in (preview_thumbs or [])[:4]:
                if isinstance(entry,dict) and isinstance(entry.get('b64'),str) and len(entry['b64'])<=1_400_000:
                    supplied[entry.get('index')]=entry['b64']
            # Prefer already loaded previews. Only missing auxiliary images may request
            # a 160px thumbnail, concurrently and within a shared short budget.
            missing=[];ordered={}
            for index,item in enumerate((detail.get('covers') or [])[1:5],1):
                try:
                    thumb=item.get('b64') or supplied.get(index)
                    if thumb:ordered[index]=base64.b64decode(thumb,validate=True);continue
                    url=item.get('url','')
                    if self.cfg.get('cache_detail_images',True):
                        for size in (160,256,512,1024):
                            cached=self._detail_cache_path(url,size)
                            if os.path.isfile(cached):
                                with open(cached,'rb') as f:ordered[index]=f.read(1_000_000)
                                break
                    if index not in ordered and url:missing.append((index,url))
                except (OSError,ValueError,TypeError):continue
            if missing:
                from concurrent.futures import ThreadPoolExecutor,wait
                pool=ThreadPoolExecutor(max_workers=4,thread_name_prefix='share-preview')
                jobs={pool.submit(self.get_cover_b64,url,160,timeout=2):index for index,url in missing}
                done,_=wait(jobs,timeout=2.4)
                for job in done:
                    try:
                        thumb=job.result()
                        if isinstance(thumb,str) and thumb:ordered[jobs[job]]=base64.b64decode(thumb,validate=True)
                    except Exception:pass
                pool.shutdown(wait=False,cancel_futures=True)
            previews=[ordered[i] for i in sorted(ordered)]
            data=model_share.render(detail,cover,self.cfg.get('model_share_theme','dark'),safe,previews,font_config={key:self.cfg.get(key) for key in ('ui_font','ui_font_stack','ui_font_scripts')})
            controller=getattr(self,'_window_appearance_controller',None)
            form=getattr(getattr(controller,'window',None),'native',None)
            copied=bool(form is not None and image_gallery.copy_clipboard_image(data,form.Handle.ToInt64()))
            return {'ok':True,'copied':copied,'b64':base64.b64encode(data).decode('ascii')}
        except Exception:return {'ok':False}

    def copy_gallery_image(self, path, index, history_id=''):
        import image_gallery,base64
        try:
            controller=getattr(self,'_window_appearance_controller',None)
            form=getattr(getattr(controller,'window',None),'native',None)
            if form is None:return {'ok':False,'msg':'当前模式请使用网页图片复制'}
            owner=form.Handle.ToInt64()
            preview=self.get_gallery_image(path,index,history_id)
            if not preview.get('ok') or not preview.get('b64'):return {"ok":False,"msg":"图片未加载，无法复制"}
            result=image_gallery.copy_clipboard_image(base64.b64decode(preview['b64'],validate=True),owner)
            return {"ok":bool(result),"msg":"当前图片已复制，可直接粘贴" if result else "系统剪贴板不可用，可改用保存图片"}
        except Exception:return {"ok":False,"msg":"图片复制失败，可改用保存图片"}

    def save_gallery_image(self, path, index, history_id=''):
        import image_gallery
        try:
            item=self._gallery_item(path,index,history_id)
            data,fmt,w,h,original=image_gallery.read_bytes(item,self.cfg)
            if not webview.windows:return {'ok':False,'msg':'浏览器模式请使用“保存当前预览”或 C站原图页下载'}
            ext={'JPEG':'jpg','PNG':'png','WEBP':'webp','GIF':'gif'}[fmt]
            name=os.path.splitext(os.path.basename(path or 'image'))[0]+'_image_'+str(index+1)+'.'+ext
            result=webview.windows[0].create_file_dialog(webview.SAVE_DIALOG,save_filename=name,file_types=('图片 (*.'+ext+')',))
            if not result:return {'ok':False,'canceled':True,'msg':'已取消保存'}
            target=result[0] if isinstance(result,(list,tuple)) else result
            # 显式选择覆盖由系统保存对话框确认，先写临时文件避免中途留下损坏图片。
            self._write_export(target,data)
            return {'ok':True,'msg':'已保存原图片' if original else '已保存历史预览图（原图不可用）'}
        except Exception:return {'ok':False,'msg':'图片保存失败，请检查网络、文件权限或打开原图页下载'}

    def rename_detail_to_civitai(self, path, preview=True):
        try:
            if not os.path.isfile(path):return {'ok':False,'msg':'模型文件不存在'}
            info_path=model_manager.find_info_file(path)
            if not info_path:return {'ok':False,'msg':'缺少 C站信息，请先识别模型信息'}
            with open(info_path,encoding='utf-8') as f:info=json.load(f)
            new,msgs=model_manager.rename_to_civitai(path,info,dry_run=bool(preview),clean_rules=self.cfg.get('rename_clean_rules') or '', include_version=self.cfg.get('filename_include_version',False))
            if not preview and new!=path:
                self._relocate_model(path,new)
                for row in self.model_rows:
                    if row.get('path')==path:row['path']=new;row['name']=os.path.basename(new)
            return {'ok':True,'old_path':path,'path':new,'same':new==path,'msg':'；'.join(msgs)}
        except Exception:return {'ok':False,'msg':'改名失败，请检查名称冲突或文件权限；不会改动其他模型'}

    def set_model_cover(self, path, img_path, img_url=""):
        """把图片设为模型缩略图。img_path 为本地图；本地没有时用 img_url 自动下载到 <名>.images/ 再设置。"""
        try:
            import os as _os
            from PIL import Image
            if not path or not _os.path.exists(path):
                return {"ok": False, "msg": "模型文件不存在"}
            base, _ = _os.path.splitext(path)
            mdir = _os.path.dirname(_os.path.abspath(path))
            cached_data=None
            if (not img_path or not _os.path.exists(img_path)) and img_url:
                import image_gallery
                cached_data=image_gallery.read_bytes({'url':img_url},self.cfg)[0]
            if cached_data is not None:
                import io
                source=io.BytesIO(cached_data)
            else:
                source=img_path
            if cached_data is None and (not img_path or not _os.path.exists(img_path)):
                return {"ok": False, "msg": "图片文件不存在"}
            idir = _os.path.abspath(img_path or base)
            bimg = _os.path.abspath(base + ".images")
            same_dir = _os.path.dirname(idir) == mdir
            in_imgs = idir.lower().startswith((bimg + _os.sep).lower())
            if cached_data is None and not (same_dir or in_imgs):
                return {"ok": False, "msg": "图片不在该模型目录内，已拒绝"}
            from PIL import ImageOps
            with Image.open(source) as original:
                image = ImageOps.exif_transpose(original).convert('RGB')
            written = _write_cover_everywhere(path, image)
            image.close()
            _cover_index_forget(path)
            _cover_memory_forget(self, path)
            for row in (getattr(self, '_model_inventory', []) + getattr(self, 'model_rows', [])):
                if row.get('path') == path:
                    row['has_cover'] = True
            names = "、".join(_os.path.basename(w) for w in written) or "无"
            return {"ok": True, "msg": "已更新缩略图（含 WebUI 预览）：" + names, "cover": written[0] if written else None}
        except Exception as e:
            return {"ok": False, "msg": "设置失败: %s" % str(e)[:120]}

    def get_local_img_b64(self, path, size=4096):
        """读取本地图片原图 → base64（用于复制图片到剪贴板）。超大图限制 4096px"""
        try:
            if not path or not os.path.exists(path):
                return json.dumps({"ok": False, "msg": "图片不存在"})
            from PIL import Image
            import io
            import base64 as _b64
            size = max(64, min(4096, int(size)))
            im = Image.open(path)
            if max(im.size) > size:
                im.thumbnail((size, size), Image.LANCZOS)
            buf = io.BytesIO()
            if im.mode in ("RGBA", "LA"):
                im.save(buf, "PNG")
            else:
                im = im.convert("RGB")
                im.save(buf, "JPEG", quality=95)
            return json.dumps({"ok": True,
                               "b64": _b64.b64encode(buf.getvalue()).decode(),
                               "mime": "image/png" if im.mode in ("RGBA", "LA") else "image/jpeg"})
        except Exception as e:
            return json.dumps({"ok": False, "msg": str(e)})

    def check_app_update(self):
        """Read official stable release metadata; never download or execute an updater."""
        import app_updates
        try:
            proxy=self.cfg.get('proxy_address') if self.cfg.get('proxy_enabled') else None
            opener=civitai_api.build_opener(proxy,verify=self.cfg.get('ssl_verify',True))
            return app_updates.check(APP_VERSION,opener)
        except Exception:return {'ok':False}

    def get_version(self):
        """当前软件版本号（关于弹窗/更新说明用）"""
        return json.dumps({"ok": True, "version": APP_VERSION}, ensure_ascii=False)

    def get_software_license(self):
        """只读取当前程序随附的许可，不访问网络或工作目录。"""
        root = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
        try:
            with open(os.path.join(root, "LICENSE"), encoding="utf-8") as f:
                return f.read()
        except (OSError, UnicodeError):
            return ""

    def cleanup_img_cache(self, preview=True):
        """清理伪 C 站图片缓存：删除所有 <模型名>.images/ 目录（下载全部图片的产物）。
        preview=True 只统计；False 执行删除。封面缩略图（preview.png）不受影响。"""
        import shutil
        roots = self._models_roots() or []
        dirs = []
        total_size = 0
        for root in roots:
            if not root or not os.path.isdir(root):
                continue
            for dirpath, dirnames, filenames in os.walk(root):
                for d in list(dirnames):
                    if d.lower().endswith(".images"):
                        fp = os.path.join(dirpath, d)
                        try:
                            sz = sum(os.path.getsize(os.path.join(r, f))
                                     for r, _, fs in os.walk(fp) for f in fs)
                        except Exception:
                            sz = 0
                        dirs.append({"path": fp, "size": sz})
                        total_size += sz
                        dirnames.remove(d)  # 不深入该缓存目录
        if preview:
            return json.dumps({"ok": True, "count": len(dirs), "size": total_size, "dirs": dirs},
                              ensure_ascii=False)
        removed = 0
        for d in dirs:
            try:
                shutil.rmtree(d["path"], ignore_errors=True)
                removed += 1
            except Exception:
                pass
        return json.dumps({"ok": True, "removed": removed}, ensure_ascii=False)

    def download_all_images(self, path):
        """download all C-site images to <base>.images/"""
        import urllib.request
        path = (path or "").strip()
        if not path or not os.path.exists(path):
            return json.dumps({"ok": False, "msg": "file not exists"})
        info = {}
        info_path = model_manager.find_info_file(path)
        if info_path:
            try:
                with open(info_path, "r", encoding="utf-8") as f:
                    info = json.load(f)
            except Exception:
                info = {}
        images = info.get("images") or []
        images=[x if isinstance(x,dict) else {} for x in images] if isinstance(images,list) else []
        for image in images:
            if not isinstance(image.get('meta'),dict):image['meta']={}
        if info:info['images']=images
        if not images:
            return json.dumps({"ok": False, "msg": "no images in info"})
        base = os.path.splitext(path)[0]
        out_dir = base + ".images"
        try:
            os.makedirs(out_dir, exist_ok=True)
        except Exception:
            pass
        n = 0
        total = len(images)
        self._img_dl_state = {"total": total, "done": 0}
        for i, im in enumerate(images):
            u = im.get("url") or ""
            if not u:
                self._img_dl_state["done"] = self._img_dl_state.get("done", 0) + 1
                continue
            low = u.lower()
            if ".webp" in low.split("?")[0]:
                ext = ".webp"
            elif ".png" in low.split("?")[0]:
                ext = ".png"
            else:
                ext = ".jpg"
            dest = os.path.join(out_dir, "image_%02d%s" % (i + 1, ext))
            if os.path.exists(dest):
                n += 1
                continue
            try:
                req = urllib.request.Request(u, headers={
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) CivitaiFreeTool/1.4",
                    "Referer": "https://civitai.com/",
                })
                with urllib.request.urlopen(req, timeout=30) as resp:
                    data = resp.read()
                with open(dest, "wb") as f:
                    f.write(data)
                n += 1
            except Exception:
                pass
            self._img_dl_state["done"] = self._img_dl_state.get("done", 0) + 1
        self._img_dl_state["done"] = total
        return json.dumps({"ok": True, "downloaded": n, "dir": out_dir})

    def wf_analyze_data(self, name, b64data):
        """drag-drop file: write base64 to temp then analyze"""
        import base64 as _b64
        import tempfile
        try:
            raw = _b64.b64decode(b64data or "")
            tmp = os.path.join(tempfile.gettempdir(), "cft_wf")
            os.makedirs(tmp, exist_ok=True)
            safe = os.path.basename((name or "wf_upload").replace("/", "_"))
            fp = os.path.join(tmp, safe)
            with open(fp, "wb") as f:
                f.write(raw)
            return self.analyze_workflow(fp)
        except Exception as e:
            return json.dumps({"ok": False, "msg": "write fail: %s" % e})

    def get_img_dl_state(self):
        """图片批量下载进度（前端轮询）"""
        st = getattr(self, "_img_dl_state", None)
        return json.dumps(st or {"total": 0, "done": 0})

    @requires_civitai_key("dict", model_download=True)
    def _enqueue_one(self, url, dest_dir=None, skip_if_exists=False, _version=None, _file=None, _model_id=None):
        """同步解析单条 URL 并入队（忽略付费状态）。返回 item dict：{url, ok, msg, task_id?}

        dest_dir 非空时表示「指定落点」（更新下载：新版直接下到旧版所在文件夹，且不被全局目标搬走）。
        skip_if_exists=True 时做防重复：目标文件已存在、或该版本已在队列里 → 直接跳过不重复下载。
        """
        api = self._download_api()
        u = (url or "").strip()
        item = {"url": u, "ok": False, "msg": ""}
        try:
            if _version is not None:
                model_id, version_id = _model_id, _version["id"]
            else:
                model_id, version_id = api.resolve_url(u)
            if not version_id:
                m = api.get_model(model_id)
                vs = m.get("modelVersions") or []
                if not vs:
                    item["msg"] = "模型没有可用版本"
                    return item
                version_id = vs[0]["id"]
            version = _version if _version is not None else api.get_model_version(version_id)
            if _file is None:
                files = self._files_for_url(version, u)
                if not files:
                    return {**item, "cancelled": True, "msg": "已取消文件下载"}
                results = [self._enqueue_one(u, dest_dir, skip_if_exists, version, file, model_id) for file in files]
                if len(results) == 1: return results[0]
                return {**item, "ok": any(r.get("ok") for r in results), "items": results,
                        "task_ids": [r["task_id"] for r in results if r.get("task_id")],
                        "msg": "；".join(r.get("msg", "") for r in results)}
            f = _file if _file is not None else api.pick_file(version)[0]
            hashes = f.get("hashes") or {}
            model_obj = None
            model_name = ""
            if model_id:
                try:
                    model_obj = api.get_model(model_id)
                    model_name = model_obj.get("name") or ""
                except civitai_api.CivitaiError:
                    pass
            filename = model_naming.download_name(self.cfg, f, model_name, version.get("name", ""), multi=len(api.model_files(version)) > 1)
            base_name, src_ext = os.path.splitext(filename)
            selected_version = dict(version, files=[dict(f, primary=True)] + [dict(other, primary=False) for other in version.get("files", []) if other is not f])
            if self.cfg.get("download_name_mode", "original") == "original" and self._variant_suffix(version,f):
                suffix=model_manager.sanitize_filename(version.get("name", "")) if version.get("name") else ""
                if self.cfg.get("filename_include_version") and suffix and base_name.endswith("-"+suffix):base_name=base_name[:-(len(suffix)+1)]
                base_name=model_naming.append_version(base_name+self._variant_suffix(version,f),suffix,self.cfg.get("filename_include_version"))
            info = {"fileId": f.get("id"), "source": "civitai", "model_name": model_name or base_name,
                    "modelName": model_name, "versionName": version.get("name", "")}
            model_id = model_id or version.get("modelId")
            if model_id:
                info["model_id"] = model_id
                info["url"] = "https://%s/models/%s" % ((self.cfg.get("site_domain") or "civitai.red"), model_id)
            if version_id:
                info["version_id"] = version_id
            # 构建 meta（info + sd 元数据）→ 下载完成后自动生成 json 与封面缩略图
            sd_d = (self.cfg.get("site_domain", "civitai.red") or "civitai.red").strip("/")
            site_base = sd_d if "://" in sd_d else "https://" + sd_d
            meta = {}
            try:
                meta = {
                    "info": reverse_parse.build_info(model_obj, selected_version, site_base),
                    "sd": reverse_parse.build_sd_metadata(model_obj, selected_version, site_base),
                }
            except Exception:
                pass
            info["meta"] = meta
            dest_dir = (dest_dir or "").strip()   # 空 = 下载开始时才解析落地目录（入队后再换文件夹也生效）
            if dest_dir:
                info["dest_explicit"] = True      # 指定落点的（更新下载）不被全局目标/自动归位搬走
                try:
                    os.makedirs(dest_dir, exist_ok=True)
                except Exception:
                    pass
            dl_url = api.file_download_url(version, f)
            if not dl_url:
                item["msg"] = "无下载链接"
                return item
            # ★ 防重复（更新下载专用）：同一版反复点「更新」不再重复入队/重复下载
            if skip_if_exists:
                tdir = (dest_dir or "").strip()
                fname = base_name + src_ext
                if tdir and os.path.exists(os.path.join(tdir, fname)):
                    item.update({"msg": "已经在目标文件夹里了：%s（要重新下载请先删掉它）" % fname, "skipped": True})
                    return item
                dup = self._dup_in_queue(version_id, hashes.get("SHA256"), fname, tdir, f.get("id"))
                if dup:
                    item.update({"msg": "这个版本已经在下载队列里了（状态 %s），没有重复添加" % dup.status, "skipped": True})
                    return item
            task = downloader.DownloadTask(
                url=dl_url, dest_dir=dest_dir, filename=base_name + src_ext,
                expected_sha256=hashes.get("SHA256") or "", info=info)
            self._prefetch_task_cover(task)
            if self.dl.add_task(task) is False:
                return {**item, "msg": self.dl.persistence_error, "unsaved": True}
            item.update({"ok": True, "msg": "已加入队列: %s" % (base_name + src_ext), "task_id": task.id})
        except civitai_relay.RelayError as e:
            # Relay errors are local explanations, not Civitai account errors.
            item["msg"] = str(e)[:300]
        except civitai_api.CivitaiError as e:
            item["msg"] = _friendly_api_error(str(e))[:300]
        except Exception as e:
            item["msg"] = str(e)[:200]
        return item

    @requires_civitai_key("dict", model_download=True)
    def dl_enqueue_url(self, url, _extension=False, _receipt=None):
        """后台入队。扩展请求独立回报结果，不覆盖手动批量解析的轮询状态。"""
        if not _extension:
            state = {"running": True, "total": 1, "done": 0, "items": [], "finished": False}
            self._parse_state = state

        def work():
            if _extension:
                # Both events run on the same worker, never on the bridge HTTP thread.
                self._notify_ext_download_started()
                item = self._enqueue_one(url)
                browser_bridge.finish_submission(_receipt, item)
                self._notify_ext_download_result(item)
                return
            item = self._enqueue_one(url)
            state["items"].append(item)
            state["done"] += 1
            state["finished"] = True
            state["running"] = False

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    @requires_civitai_key("dict", model_download=True)
    def dl_enqueue_url_sync(self, url):
        """Legacy synchronous caller; extension endpoint uses dl_submit_url to avoid timeout."""
        item = self._enqueue_one(url)
        if item.get("ok"):
            self._notify_ext_download_started()
            self._notify_ext_download_result(item)
        return item

    @requires_civitai_key("dict", model_download=True)
    def dl_submit_url(self, url, _receipt=None):
        """Extension bridge acknowledges submission immediately; selection continues in CFT."""
        try: self._download_api().resolve_url(url)
        except Exception: return {"ok": False, "msg": "不是有效的 Civitai 模型链接"}
        result = self.dl_enqueue_url(url, _extension=True, _receipt=_receipt)
        if not result.get("started"):
            return {**result, "ok": False}
        return {"ok": True, "started": True,
                "msg": "已提交解析，请在 CivitaiFreeTool 下载管理选择文件或查看结果"}

    def _notify_ext_download_started(self):
        self._send_ext_js("window.__extDownloadStarted && window.__extDownloadStarted()")

    def _notify_ext_download_result(self, item):
        # Never pass the submitted URL, task metadata or raw network diagnostics to JS.
        failed = next((r for r in item.get("items") or [item] if not r.get("ok")), None)
        status = "queued"
        reason = ""
        if failed is not None:
            status = "cancelled" if failed.get("cancelled") else "partial" if item.get("ok") else "failed"
            message = str(failed.get("msg") or "").partition("\n")[0]
            if message.startswith(("中转", "自建中转", "无法连接自建中转", "请从链接中移除密钥",
                                   "模型没有", "指定文件", "下载链接的文件", "该版本没有", "无下载链接",
                                   "连接 Civitai", "无法解析 civitai.com", "被 Civitai", "API Key 无效",
                                   "SSL 证书验证失败")):
                reason = message[:120]
            elif message.startswith("HTTP ") and message[5:8].isdigit():
                reason = message[:120] if self.cfg.get("relay_enabled") else message[:8]
        self._send_ext_js("window.__extDownloadResult && window.__extDownloadResult(%s,%s)" %
                          (json.dumps(status), json.dumps(reason)))

    @staticmethod
    def _send_ext_js(script):
        try:
            import webview as _wv
            for w in _wv.windows:
                try:
                    w.evaluate_js(script)
                except Exception:
                    pass
        except Exception:
            pass

    def parse_image_models(self, url):
        """C 站图片链接 → 图片页用到的模型列表（__NEXT_DATA__ 提取 resources）"""
        import re
        m = re.match(r"https?://(?:civitai\.red|civitai\.com)/images/(\d+)", (url or "").strip())
        if not m:
            return json.dumps({"ok": False, "msg": "不是 C 站图片链接（需 civitai.red/com/images/{id}）"})
        iid = m.group(1)
        html = None
        for host in ("civitai.com", "civitai.red"):
            try:
                import requests
                r = requests.get("https://%s/images/%s" % (host, iid),
                                 headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
                                          "Accept-Language": "zh-CN,zh;q=0.9"},
                                 timeout=20)
                if r.status_code == 200:
                    html = r.text
                    break
            except Exception:
                continue
        if not html:
            return json.dumps({"ok": False, "msg": "图片页获取失败（可能被反爬拦截）"})
        mm = re.search(r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>', html, re.S)
        if not mm:
            return json.dumps({"ok": False, "msg": "页面解析失败"})
        try:
            data = json.loads(mm.group(1))
        except Exception as e:
            return json.dumps({"ok": False, "msg": "页面数据解析失败: %s" % e})
        resources = self._find_image_resources(data) or []
        out = []
        for r in resources:
            out.append({
                "modelId": r.get("modelId"),
                "versionId": r.get("modelVersionId") or r.get("versionId"),
                "name": r.get("modelName") or r.get("name") or "",
                "type": r.get("modelType") or r.get("type") or "",
                "versionName": r.get("versionName") or "",
            })
        return json.dumps({"ok": True, "imageId": iid, "resources": out}, ensure_ascii=False)

    def _find_image_resources(self, obj):
        """递归查找 resources 数组（元素含 modelVersionId）"""
        if isinstance(obj, dict):
            for k, v in obj.items():
                if k == "resources" and isinstance(v, list) and v and isinstance(v[0], dict) and v[0].get("modelVersionId"):
                    return v
                r = self._find_image_resources(v)
                if r:
                    return r
        elif isinstance(obj, list):
            for v in obj:
                r = self._find_image_resources(v)
                if r:
                    return r
        return None

    @requires_civitai_key("json")
    def download_image_models(self, url):
        """图片页全部模型批量入队：本地已存在同名文件则跳过"""
        import downloader
        res = json.loads(self.parse_image_models(url))
        if not res.get("ok"):
            return json.dumps(res)
        base = self.cfg.get("download_dir") or ""
        existing = set()
        if base and os.path.isdir(base):
            for dp, dn, fns in os.walk(base):
                dn[:] = [d for d in dn if not d.lower().endswith(".images")]
                for fn in fns:
                    if fn.lower().endswith((".safetensors", ".ckpt", ".pt", ".pth", ".gguf", ".bin")):
                        existing.add(fn.lower())
        batch = {"batch_id": uuid.uuid4().hex, "batch_started_at": time.time()}
        added, skipped = 0, 0
        detail = []
        for r in res.get("resources") or []:
            mid, vid = r.get("modelId"), r.get("versionId")
            if not mid and not vid:
                continue
            try:
                if not vid:
                    versions = self.api.get_model(mid).get("modelVersions") or []
                    vid = versions[0]["id"] if versions else None
                if not vid:
                    continue
                version = self.api.get_model_version(vid)
                if str(version.get("id")) != str(vid) or (mid and version.get("modelId") and
                        str(mid) != str(version["modelId"])):
                    continue
                files = self.api.model_files(version)
                f, _ = self.api.pick_file(dict(version, files=files))
                fname = model_manager.sanitize_filename(f["name"])
                if fname.lower() in existing:
                    skipped += 1
                    detail.append({"name": r.get("name") or fname, "type": r.get("type") or "",
                                   "status": "skip"})
                    continue
                task = downloader.DownloadTask(
                    url=self.api.file_download_url(version, f),
                    dest_dir=base or "",
                    filename=fname,
                    expected_sha256=(f.get("hashes") or {}).get("SHA256") or "",
                    info={**batch, "modelName": r.get("name") or fname, "versionName": r.get("versionName") or "",
                          "model_id": mid or version.get("modelId"), "version_id": version["id"],
                          "source": "civitai", "fileId": f.get("id")},
                )
                if self.dl.add_task(task) is False:
                    return json.dumps({"ok": False, "added": added, "skipped": skipped,
                                       "detail": detail, "msg": self.dl.persistence_error}, ensure_ascii=False)
                added += 1
                existing.add(fname.lower())
                detail.append({"name": r.get("name") or fname, "type": r.get("type") or "",
                               "status": "add"})
            except Exception:
                continue
        return json.dumps({"ok": True, "added": added, "skipped": skipped,
                           "total": len(res.get("resources") or []), "detail": detail},
                          ensure_ascii=False)

    def get_rename_default(self, path):
        info = {}
        try:
            source=model_manager.find_info_file(path)
            if source:
                with open(source,encoding="utf-8") as f:info=json.load(f)
        except Exception: pass
        return model_naming.download_name(self.cfg, {"name":os.path.basename(path)}, info.get("name") or "", model_naming.version_name(info))

    def rename_file(self, path, new_name):
        """右键自定义重命名：主文件 + 附属（preview/json/info/txt）同步改名"""
        import model_manager as mm
        path = (path or "").strip()
        new_name = (new_name or "").strip()
        if not path or not os.path.isfile(path):
            return {"ok": False, "msg": "文件不存在"}
        d = os.path.dirname(path)
        old_base = os.path.splitext(os.path.basename(path))[0]
        ext = os.path.splitext(os.path.basename(path))[1] or ".safetensors"
        # 只有用户输入以真实模型扩展名结尾时才视为自带扩展名，否则一律追加原扩展名
        # （避免输入含点（如 "v1.8 xxx"、"2026.8.15 xxx"）被 splitext 误判吃掉扩展名）
        _KNOWN_EXT = (".safetensors", ".ckpt", ".pt", ".pth", ".sft", ".safetensors", ".bin",
                      ".onnx", ".gguf", ".patch")
        if new_name.lower().endswith(_KNOWN_EXT):
            new_base = new_name
            new_name = os.path.splitext(new_name)[0]
        else:
            new_base = new_name + ext
        if self.cfg.get("filename_include_version"):
            meta = {}
            try:
                info_path=mm.find_info_file(path)
                if info_path:
                    with open(info_path,encoding="utf-8") as f:meta=json.load(f)
            except Exception: pass
            new_name=model_naming.append_version(new_name,model_naming.version_name(meta),True)
            new_base=new_name+ext
        new_name = mm.sanitize_filename(new_name) or old_base
        new_base = mm.sanitize_filename(new_base) or (old_base + ext)
        new_path = os.path.join(d, new_base)
        if os.path.abspath(new_path).lower() == os.path.abspath(path).lower():
            return {"ok": False, "msg": "文件名未变化"}
        if os.path.exists(new_path):
            return {"ok": False, "msg": "目标文件已存在"}
        ok,messages=mm.rename_model_bundle(path,new_path)
        if not ok:return {"ok":False,"msg":"；".join(messages)}
        self._relocate_model(path,new_path)
        return {"ok":True,"path":new_path,"msg":"已重命名为 "+new_base}

    def rm_file(self, path):
        """右键删除：移入回收站（含附属文件）"""
        path = (path or "").strip()
        if not path or not os.path.exists(path):
            return {"ok": False, "msg": "文件不存在"}
        try:
            if posix_compat.IS_WINDOWS:
                ok = _recycle_to_trash([path])
            else:
                ok = posix_compat.trash([path])
        except Exception as e:
            return {"ok": False, "msg": "删除失败: %s" % e}
        if not ok:
            return {"ok": False, "msg": "删除失败"}
        d = os.path.dirname(path)
        base = os.path.splitext(os.path.basename(path))[0]
        try:
            sidecars = [os.path.join(d, base + s) for s in
                        (".preview.png", ".preview.jpg", ".preview.webp",
                         ".txt", ".json", ".civitai.info")
                        if os.path.exists(os.path.join(d, base + s))]
            if posix_compat.IS_WINDOWS:
                _recycle_to_trash(sidecars)
            else:
                posix_compat.trash(sidecars)
        except Exception:
            pass
        return {"ok": True, "msg": "已移入回收站"}

    def _detail_cache_path(self, url, size=512):
        import hashlib
        key = hashlib.sha256((str(size) + ":" + url).encode()).hexdigest()
        return os.path.join(config.APP_DIR, "detail_thumb_cache", key + ".jpg")

    def get_cover_b64(self, url, size=512, timeout=15):
        """详情只缓存缩略图，关闭选项后不读写缓存，不自动保存原图。"""
        import io
        import base64
        import urllib.request
        from urllib.parse import urlsplit, urlunsplit
        size = max(64, min(1024, int(size)))
        try:
            parsed = urlsplit(str(url))
            if parsed.scheme not in ("http", "https"):
                return ""
            cache = self._detail_cache_path(url, size)
            enabled = self.cfg.get("cache_detail_images", True)
            if enabled and os.path.isfile(cache):
                with open(cache, "rb") as f:
                    return base64.b64encode(f.read()).decode()
            # C 站 CDN 直接请求缩略版本，其他图片也只落盘压缩后的 512px 图。
            request_url = url
            if parsed.hostname == "image.civitai.com":
                request_url = re.sub(r"/(?:width|original=true)[^/]*/", "/width=%d/" % size, url)
            req = urllib.request.Request(request_url, headers={"User-Agent": "Mozilla/5.0", "Referer": "https://civitai.com/"})
            handlers = []
            if self.cfg.get("proxy_enabled") and self.cfg.get("proxy_address"):
                proxy = self.cfg["proxy_address"]
                handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
            with urllib.request.build_opener(*handlers).open(req, timeout=timeout) as resp:
                data = resp.read(25 * 1024 * 1024 + 1)
            if len(data) > 25 * 1024 * 1024:
                return ""
            from PIL import Image
            with Image.open(io.BytesIO(data)) as image:
                image = image.convert("RGB")
                image.thumbnail((size, size))
                buf = io.BytesIO()
                image.save(buf, "JPEG", quality=(96 if size>=1024 else 82), subsampling=(0 if size>=1024 else 2))
            data = buf.getvalue()
            if enabled:
                with config._json_write_lock:
                    cache = self._detail_cache_path(url, size)
                    os.makedirs(os.path.dirname(cache), exist_ok=True)
                    import tempfile
                    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(cache), suffix=".tmp")
                    try:
                        with os.fdopen(fd, "wb") as f:
                            f.write(data)
                        os.replace(tmp, cache)
                    finally:
                        if os.path.exists(tmp): os.unlink(tmp)
            return base64.b64encode(data).decode()
        except Exception:
            return ""

    def workflow_model_matches(self, refs):
        """工作流引用的模型名 → 本地模型库匹配（返回路径 + SHA256 前缀）"""
        refs = refs or []
        roots = self.cfg.get("models_dirs") or [self.cfg.get("models_dir") or self.cfg.get("download_dir") or ""]
        if isinstance(roots, str): roots = [roots]
        roots = [r for r in roots if isinstance(r, str) and os.path.isdir(r)]
        out = []
        if not roots or not refs:
            return json.dumps([{"ref": str(ref), "local": False, "path": ""} for ref in refs], ensure_ascii=False)
        # 本地模型文件索引（名字 → 路径）
        index = {}
        for root in roots:
            for dp, dn, fns in os.walk(root):
                dn[:] = [d for d in dn if not d.lower().endswith(".images")]
                for fn in fns:
                    if fn.lower().endswith((".safetensors", ".ckpt", ".pt", ".pth", ".gguf", ".bin", ".onnx")):
                        index[fn.lower()] = os.path.join(dp, fn)
        import model_manager as _mm
        for ref in refs:
            base = os.path.basename(str(ref)).lower()
            base = base.replace("\\", "/").split("/")[-1]
            hit = index.get(base)
            if not hit and not base.endswith((".safetensors", ".ckpt", ".pt", ".pth", ".gguf", ".bin", ".onnx", ".sft")):
                candidates = [p for name,p in index.items() if os.path.splitext(name)[0] == base]
                if len(candidates)==1:hit=candidates[0]
            item = {"ref": str(ref), "local": bool(hit), "path": hit or ""}
            if hit:
                try:
                    sha = _mm.compute_sha256(hit, cancel_ev=None) or ""
                    item["sha256"] = sha[:16]
                except Exception:
                    item["sha256"] = ""
            out.append(item)
        return json.dumps(out, ensure_ascii=False)

    def analyze_workflow(self, path):
        """解析 ComfyUI 工作流文件（.json / .png 内嵌），返回节点与提示词信息"""
        import re
        path = (path or "").strip()
        if not path or not os.path.exists(path):
            return json.dumps({"ok": False, "msg": "文件不存在"})
        ext = os.path.splitext(path)[1].lower()
        wf = None
        prompt = None
        if ext in (".png", ".webp"):
            # PNG tEXt / WebP 内嵌 chunk 提取 workflow / prompt
            try:
                with open(path, "rb") as handle: data = handle.read()
                if ext == ".png":
                    import struct
                    i = 8
                    while i < len(data):
                        ln = struct.unpack(">I", data[i:i + 4])[0]
                        typ = data[i + 4:i + 8].decode("ascii", "replace")
                        if typ == "tEXt":
                            payload = data[i + 8:i + 8 + ln].decode("latin-1")
                            key, _, val = payload.partition("\x00")
                            if key in ("workflow", "prompt"):
                                if key == "workflow":
                                    wf = val
                                else:
                                    prompt = val
                        elif typ == "IEND":
                            break
                        i += 12 + ln
                else:
                    # WebP：EXIF/ICCP 中可能含，简单尝试整文件文本查找
                    txt = data.decode("utf-8", "ignore")
                    m = re.search(r'"(workflow|prompt)"\s*:\s*(\{.*)', txt)
                    if m:
                        start = txt.find("{", m.start())
                        wf = txt[start:]
            except Exception as e:
                return json.dumps({"ok": False, "msg": "解析失败: %s" % e})
        elif ext in (".json",):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict) and "nodes" in data:
                    wf = json.dumps(data, ensure_ascii=False)
                elif isinstance(data, dict) and ("prompt" in data or any(isinstance(v, dict) and v.get("class_type") for v in data.values())):
                    # API 格式 prompt：{"节点id": {...}} 或 {"prompt": {...}}
                    prompt = json.dumps(data, ensure_ascii=False)
            except Exception as e:
                return json.dumps({"ok": False, "msg": "JSON 解析失败: %s" % e})
        forge_meta = {}
        novelai_meta = {}
        image_parameters = {}
        if ext in (".png", ".webp", ".jpg", ".jpeg"):
            try:
                from PIL import Image
                with Image.open(path) as im:
                    image_info=dict(im.info)
                    image_parameters={"宽度":im.width,"高度":im.height,"格式":im.format}
                    im.verify()
                wf=image_info.get("workflow") or wf;prompt=image_info.get("prompt") or prompt
                if not wf and not prompt and image_info.get("parameters"):
                    import image_gallery
                    forge_meta=image_gallery.generation(saved=image_info).get("meta") or {}
                elif not wf and not prompt:
                    from comfy_metadata import extract_novelai_metadata
                    novelai_meta=extract_novelai_metadata(image_info)
                    forge_meta=novelai_meta
            except Exception: pass
        if not wf and not prompt and not forge_meta and not image_parameters:
            return json.dumps({"ok": False, "msg": "未找到 ComfyUI 工作流或 Forge / A1111 生成参数"})
        nodes = []
        models = set()
        pos_prompt = ""
        neg_prompt = ""
        if forge_meta:
            pos_prompt=str(forge_meta.get("prompt") or "");neg_prompt=str(forge_meta.get("negativePrompt") or "")
            model=forge_meta.get("Model")
            if not novelai_meta:
                if isinstance(model,str) and model:models.add(model.strip())
                for name in re.findall(r'<(?:lora|lyco):([^:>]+):',pos_prompt,re.I):models.add(name.strip())
        wobj = None
        pobj = None
        prompt_notes = str(novelai_meta.get('promptExtractionNote') or '')
        try:
            if wf:
                wobj = json.loads(wf)
                for n in wobj.get("nodes", []) or []:
                    ntype = n.get("type", "")
                    title = n.get("title", "") or n.get("properties", {}).get("Node name for S&R", "")
                    widgets = n.get("widgets_values") or []
                    inputs = n.get("inputs") or []
                    links = {str(link[0]): link for link in wobj.get("links", []) if isinstance(link, list) and len(link) >= 6}
                    ports = []
                    for port in inputs if isinstance(inputs, list) else []:
                        if not isinstance(port, dict): continue
                        item = {"name": port.get("name", "输入"), "type": port.get("type", ""), "link": port.get("link")}
                        link = links.get(str(port.get("link")))
                        if link: item.update(source=link[1], slot=link[2])
                        ports.append(item)
                    nodes.append({"id": n.get("id"), "type": ntype, "title": title, "position": n.get("pos"), "size": n.get("size"),
                                  "widgets": [str(w) for w in widgets if isinstance(w, (str, int, float))],
                                  "parameter_names_known": False, "inputs": ports,
                                  "outputs": [{"name": o.get("name", "输出"), "type": o.get("type", "")} for o in n.get("outputs", []) if isinstance(o, dict)]})
                    # 引用的模型文件
                    for wv in widgets:
                        if isinstance(wv, str) and wv.lower().endswith((".safetensors", ".ckpt", ".pt", ".pth", ".gguf", ".bin", ".onnx")):
                            models.add(wv)
            if prompt:
                pobj = json.loads(prompt)
                if isinstance(pobj, dict) and isinstance(pobj.get("prompt"), dict): pobj = pobj["prompt"]
                # PNG may carry both UI workflow and API prompt; enrich by actual node ID, not duplicates.
                for k, v in (pobj.items() if isinstance(pobj, dict) else []):
                    cls = (v or {}).get("class_type", "")
                    if cls:
                        ins = v.get("inputs") or {}
                        params = [{"name": name, "value": value} for name, value in ins.items() if not isinstance(value, list)]
                        ports = [{"name": name, "source": value[0], "slot": value[1]} for name, value in ins.items() if isinstance(value, list) and len(value) == 2]
                        known = next((n for n in nodes if str(n.get("id")) == str(k)), None)
                        detail = {"parameters": params, "parameter_names_known": True, "inputs": ports}
                        if known:
                            # Preserve serialized UI socket order/type; API values enrich the same sockets.
                            original = known.get("inputs", [])
                            by_name = {port["name"]:port for port in ports}
                            detail["inputs"] = [{**port, **by_name.pop(port["name"], {})} for port in original]
                            detail["inputs"].extend(by_name.values())
                            known.update(detail)
                        else: nodes.append({"id": k, "type": cls, "title": (v.get("_meta") or {}).get("title", ""), "widgets": [], **detail})
                        for value in ins.values():
                            if isinstance(value, str) and value.lower().endswith((".safetensors", ".ckpt", ".pt", ".pth", ".gguf", ".bin", ".onnx")): models.add(value)
        except Exception:
            pass
        if not forge_meta:
            from comfy_metadata import extract_prompts, extract_model_references
            model_refs = extract_model_references(pobj, wobj)
            models = set(model_refs["models"])
            extracted = extract_prompts(pobj, wobj)
            pos_prompt = extracted.get("prompt", "")
            neg_prompt = extracted.get("negativePrompt", "")
            prompt_notes = extracted.get("promptExtractionNote", "")
        preview_b64 = ""
        if ext in (".png", ".webp", ".jpg", ".jpeg"):
            try:
                from PIL import Image
                import io,base64
                with Image.open(path) as image:
                    image=image.convert("RGB");image.thumbnail((512,512));buf=io.BytesIO();image.save(buf,"JPEG",quality=82)
                    preview_b64=base64.b64encode(buf.getvalue()).decode()
            except Exception: pass
        return json.dumps({
            "ok": True,
            "file": os.path.basename(path),
            "source_path": path,
            "preview_b64": preview_b64,
            "has_workflow": bool(wf),
            "source": "novelai" if novelai_meta else "forge" if forge_meta else "comfyui" if wf or prompt else "image",
            "generation_parameters": {k:v for k,v in forge_meta.items() if k not in ("prompt","negativePrompt","promptExtractionNote")} if forge_meta else image_parameters if not wf and not prompt else {},
            "edges": [{"source":port["source"], "target":n.get("id"), "input":port.get("name", ""), "slot":port.get("slot",0)} for n in nodes for port in n.get("inputs",[]) if port.get("source") is not None],
            "nodes": nodes,
            "node_count": len(nodes),
            "models": sorted(models),
            "disabled_models": model_refs["disabled_models"] if not forge_meta else [],
            "pos_prompt": pos_prompt,
            "neg_prompt": neg_prompt,
            "prompt_notes": prompt_notes if wf or prompt or forge_meta else "图片未记录工作流或生成参数，仅显示真实图片信息，不推测节点与连线。",
        }, ensure_ascii=False)

    def _remember_thumb(self, key, encoded):
        # Both disk hits and new encodes must share the same bounded LRU.
        with self._cover_cache_lock:
            cache = self._cover_cache
            if not hasattr(self, '_cover_bytes'):
                self._cover_bytes = sum(map(len, cache.values()))
            self._cover_bytes -= len(cache.pop(key, ''))
            cache[key] = encoded
            self._cover_bytes += len(encoded)
            while len(cache) > 2048 or self._cover_bytes > 96 * 1024 * 1024:
                self._cover_bytes -= len(cache.pop(next(iter(cache))))

    @staticmethod
    def _gallery_cache_file(cover, key):
        import hashlib
        size = key[-1]
        directory = os.path.join(config.APP_DIR, "detail_thumb_cache")
        signature = "%s|%d|%d|%d" % (os.path.normcase(os.path.abspath(cover)), *key[1:])
        name = "cov-%d-%s.jpg" % (size, hashlib.sha1(signature.encode("utf-8")).hexdigest()[:32])
        cached = os.path.join(directory, name)
        return directory, cached

    def _read_cover_thumb(self, p, cover, size):
        """Resolve the original on the caller, run independent disk/decode work in the pool."""
        import base64
        import io
        if not cover:
            return None
        stat = os.stat(cover)
        key = (p, stat.st_mtime_ns, stat.st_size, size)
        with self._cover_cache_lock:
            hit = self._cover_cache.pop(key, None)
            if hit:
                self._cover_cache[key] = hit
                return hit
        directory, cached = self._gallery_cache_file(cover, key)
        try:
            with open(cached, "rb") as fh:
                raw = fh.read()
            if raw:
                encoded = base64.b64encode(raw).decode()
                self._remember_thumb(key, encoded)
                return encoded
        except OSError:
            pass

        from PIL import Image
        with Image.open(cover) as original:
            original.draft("RGB", (size, size))
            original.thumbnail((size, size), Image.Resampling.LANCZOS)
            with original.convert("RGB") as rgb, io.BytesIO() as buf:
                rgb.save(buf, "JPEG", quality=94 if size >= 640 else 88, subsampling=0 if size >= 640 else 2)
                raw = buf.getvalue()
        encoded = base64.b64encode(raw).decode()
        self._remember_thumb(key, encoded)
        self._store_cover_thumb(directory, cached, raw)
        return encoded

    def _store_cover_thumb(self, directory, path, raw):
        # Serialize file publication, not decoding or memory hits. A slow cache
        # directory must never hold the lock protecting display-ready thumbnails.
        try:
            with self._cover_write_lock:
                if not hasattr(self, "_cover_disk_ready"):
                    os.makedirs(directory, exist_ok=True)
                    with os.scandir(directory) as files:
                        self._cover_disk_count = sum(f.name.startswith("cov-") for f in files)
                    self._cover_disk_ready = True
                if self._cover_disk_count >= 20000:
                    return
                with open(path + ".tmp", "wb") as fh:
                    fh.write(raw)
                os.replace(path + ".tmp", path)
                self._cover_disk_count += 1
        except OSError:
            pass

    def _queue_gallery_thumb(self, path, cover, size, *, ahead=False):
        # Only small previews on high-core machines get look-ahead. Keep the
        # old two-worker path (including other cover consumers) otherwise.
        if not self._cover_lookahead or size > 512:
            if not ahead:
                return self._cover_pool.submit(self._read_cover_thumb, path, cover, size)
            return None
        stat = os.stat(cover)
        key = (path, stat.st_mtime_ns, stat.st_size, size)
        identity = (cover, key)
        with self._cover_cache_lock:
            pending = self._cover_pending
            if identity in pending:
                return pending[identity]
            if ahead and (key in self._cover_cache or len(pending) >= self._cover_lookahead):
                return None
            job = self._cover_pool.submit(self._read_cover_thumb, path, cover, size)
            pending[identity] = job

            def finished(_):
                with self._cover_cache_lock:
                    pending.pop(identity, None)

            job.add_done_callback(finished)
            return job

    def _ensure_gallery_pool(self):
        from concurrent.futures import ThreadPoolExecutor
        with self._cover_cache_lock:
            if not hasattr(self, "_cover_pool"):
                self._cover_write_lock = threading.Lock()
                profile = (getattr(self, "cfg", None) or {}).get("performance_profile")
                cores = os.cpu_count() or 2
                workers = 2
                if cores >= 8 and profile in ("high", "extreme"):
                    workers = min(10, cores - 6) if profile == "extreme" and cores >= 12 else 4
                self._cover_lookahead = min(8, workers + 2) if workers > 2 else 0
                # Do not queue another wave ahead of newly visible covers.
                # Leave room for foreground jobs when the scroller jumps.
                self._cover_prefetch_limit = min(6, workers - 2 if workers >= 6 else workers - 1)
                self._cover_pending = {}
                self._cover_pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="cft-gallery")

    def warm_gallery(self, paths, size):
        """Prepare a short run of local cards; send file URLs, not a large base64 reply."""
        if (not isinstance(paths, list) or not isinstance(size, int) or not 320 <= size <= 512
                or self.cfg.get('performance_profile') not in ('extreme', 'high')):
            return None
        self._ensure_gallery_pool()
        if not self._cover_lookahead:
            return None
        from concurrent.futures import FIRST_COMPLETED, wait
        from pathlib import Path
        scan = self.mm_scan_state
        # Only accept paths from this scan. Limit speculative work so new
        # viewport requests can take the next free workers after a jump.
        wanted = dict.fromkeys(p for p in paths[:64] if isinstance(p, str))
        available = {row['path'] for row in scan.get('rows', ()) if row.get('has_cover')}
        running, urls = {}, {}
        deadline = time.monotonic() + .12

        # Partial replies leave work in the shared pool. Charge that work
        # to the next forecast, without claiming another request's results.
        with self._cover_cache_lock:
            carried = set(self._cover_pending.values())

        def collect(jobs):
            finished, _ = wait(jobs, return_when=FIRST_COMPLETED)
            carried.difference_update(finished)
            for future in finished:
                if future not in running:
                    continue
                path, cache_file = running.pop(future)
                urls[path] = None  # Normal reads handle failures and memory-only hits.
                try:
                    if future.result() and os.path.isfile(cache_file):
                        urls[path] = Path(cache_file).as_uri()
                except Exception:
                    continue

        # A partial reply used to strand ready hits behind slow PNGs. Check
        # one forecast window for hits before filling the pool. Source bytes
        # are a cost hint only; keep equal sizes in viewport order.
        def candidates():
            items = list(wanted)
            for offset in range(0, len(items), 32):
                window = []
                for path in items[offset:offset + 32]:
                    if self.mm_scan_state is not scan:
                        return
                    if path not in available:
                        urls[path] = None
                        continue
                    try:
                        cover = _cover_for(path)
                        if not cover:
                            urls[path] = None
                            continue
                        stat = os.stat(cover)
                        key = (path, stat.st_mtime_ns, stat.st_size, size)
                        _, cached = self._gallery_cache_file(cover, key)
                        if os.path.isfile(cached):
                            urls[path] = Path(cached).as_uri()
                        else:
                            window.append((stat.st_size, path, cover, cached))
                    except (OSError, ValueError):
                        urls[path] = None
                window.sort(key=lambda item: item[0])
                yield from window

        for _, path, cover, cached in candidates():
            if self.mm_scan_state is not scan:
                return {}
            while (len(running) >= self._cover_prefetch_limit
                   or len(carried) + len(running) >= self._cover_lookahead):
                if urls and carried:
                    return urls if self.mm_scan_state is scan else {}
                collect(carried | running.keys())
                # Deliver completed work while a small bounded look-ahead
                # remains in flight, so bridge round trips don't idle the pool.
                if urls and (len(urls) >= 12 or time.monotonic() >= deadline):
                    return urls if self.mm_scan_state is scan else {}
            if self.mm_scan_state is not scan:
                return {}
            try:
                future = self._queue_gallery_thumb(path, cover, size)
                carried.discard(future)
                running[future] = (path, cached)
            except (OSError, ValueError):
                urls[path] = None
        while running:
            collect(running)
            if urls and time.monotonic() >= deadline:
                break
        return urls if self.mm_scan_state is scan else {}

    def get_covers(self, paths, size=64, ahead=None):
        """Return the requested batch only; warm a bounded window without waiting for it."""
        if not hasattr(self, "_cover_cache_lock"):
            self._cover_cache_lock = threading.RLock()
        try:
            size = max(64, min(1280, int(size)))
        except (TypeError, ValueError):
            size = 64
        self._ensure_gallery_pool()
        batch = list(dict.fromkeys(p for p in (paths or [])[:80] if isinstance(p, str) and p))
        out = {}
        # Even a non-gallery consumer cannot queue 80 jobs ahead of the viewport.
        for index in range(0, len(batch), 4):
            jobs = []
            for path in batch[index:index+4]:
                try:
                    cover = _cover_for(path)
                    if cover:
                        jobs.append((path, self._queue_gallery_thumb(path, cover, size)))
                except OSError:
                    continue
            # Never delay visible submissions behind a library-sized queue.
            # Reuse their futures if a subsequent viewport requests a warm-up.
            if self._cover_lookahead and size <= 512 and len(batch) <= 4 and isinstance(ahead, list):
                for path in ahead[:8]:
                    if not isinstance(path, str) or not path or path in batch:
                        continue
                    try:
                        cover = _cover_for(path)
                        if cover:
                            self._queue_gallery_thumb(path, cover, size, ahead=True)
                    except OSError:
                        continue
            for path, job in jobs:
                try:
                    data = job.result()
                except Exception:
                    continue
                if data:
                    out[path] = data
        _cover_index_save()
        return json.dumps(out, ensure_ascii=False, separators=(",", ":"))

    def get_settings_dirty(self):
        return bool(getattr(self,"_settings_dirty",False))

    def set_settings_dirty(self, dirty):
        self._settings_dirty=bool(dirty)
        return True

    def open_url(self, url):
        from urllib.parse import urlsplit, urlunsplit
        original=urlsplit(str(url or ''))
        if original.hostname in ('civitai.com','civitai.red','www.civitai.com','www.civitai.red'):
            site=str(self.cfg.get('site_domain') or 'civitai.red').strip()
            preferred=urlsplit(site if '://' in site else 'https://'+site)
            if preferred.scheme in ('http','https') and preferred.hostname and not preferred.username and not preferred.password:
                url=urlunsplit((preferred.scheme,preferred.netloc,original.path,original.query,original.fragment))
        if not posix_compat.IS_WINDOWS:
            return posix_compat.open_url(url)
        try:
            os.startfile(url)
            return True
        except Exception:
            return False

    def pick_dir(self):
        """弹出文件夹选择对话框（新手引导/设置用），返回路径或空"""
        try:
            import webview as _wv
            w = _wv.windows[0] if _wv.windows else None
            if w is None:
                return ""
            result = w.create_file_dialog(_wv.FOLDER_DIALOG)
            if isinstance(result, (list, tuple)) and result:
                return str(result[0])
            return str(result) if result else ""
        except Exception:
            return ""

    def pick_file(self):
        """弹出文件选择对话框（工作流分析用），返回路径或空"""
        try:
            import webview as _wv
            w = _wv.windows[0] if _wv.windows else None
            if w is None:
                return ""
            result = w.create_file_dialog(
                _wv.OPEN_DIALOG,
                file_types=("工作流 / 图片 (*.json;*.png;*.webp;*.jpg;*.jpeg)",),
            )
            if isinstance(result, (list, tuple)) and result:
                return str(result[0])
            return str(result) if result else ""
        except Exception:
            return ""

    def _collect_tree(self, root, rel_prefix=""):
        """递归收集目录树（含多级子文件夹）"""
        tree = []
        try:
            entries = sorted(os.listdir(root))
        except Exception:
            return tree
        for d in entries:
            p = os.path.join(root, d)
            if os.path.isdir(p) and not d.startswith(".") and not d.lower().endswith(".images"):
                rel = rel_prefix + d
                tree.append({
                    "name": d,
                    "path": rel,
                    "children": self._collect_tree(p, rel + "/"),
                })
        return tree

    def folder_picker_status(self, paths):
        """只检查目录状态，不创建目录、不删除文件。"""
        if not isinstance(paths, list): return []
        return [{"path": p, "exists": os.path.isdir(p), "valid": os.path.isdir(p) and self._target_allowed(p)}
                for p in paths[:10000] if isinstance(p,str) and p.strip()]

    def forget_folder_record(self, path):
        """删除收藏/失效记录；绝不删除磁盘目录或修改下载任务/历史。"""
        if not isinstance(path,str) or not path.strip(): return {"ok":False,"msg":"目录记录无效"}
        norm=lambda p:os.path.normcase(os.path.abspath(p))
        parent=norm(path);missing=not os.path.isdir(path)
        within=lambda p:isinstance(p,str) and (norm(p)==parent or (missing and norm(p).startswith(parent+os.sep)))
        changes={"folder_picker_favorites":[p for p in self.cfg.get("folder_picker_favorites",[]) if not within(p)]}
        if missing:
            changes['folder_picker_folded']=[p for p in self.cfg.get('folder_picker_folded',[]) if not within(p)]
            target=self.cfg.get('download_target_dir') or ''
            if target and within(target): changes['download_target_dir']=''
        if not self.save_config(changes):return {"ok":False,"msg":"记录保存失败，未移除，请重试"}
        return {"ok":True,"missing":missing,"preferences":changes,"msg":"已删除失效目录记录（未删除磁盘文件）" if missing else "已取消该目录收藏（未删除磁盘文件）"}

    def open_folder_location(self, path):
        """打开目录所在的父目录；失效路径回退到最近仍存在的祖先目录。"""
        if not isinstance(path,str) or not path.strip():return {"ok":False,"msg":"目录路径无效"}
        folder=os.path.dirname(os.path.abspath(path))
        while folder and not os.path.isdir(folder):
            parent=os.path.dirname(folder)
            if parent==folder:return {"ok":False,"msg":"找不到可打开的上级目录"}
            folder=parent
        if not folder:return {"ok":False,"msg":"找不到可打开的上级目录"}
        return self.open_in_folder(folder)

    def get_model_appearance_targets(self):
        """Read-only choices from the complete scanned inventory, including hidden models."""
        inventory = getattr(self, '_model_inventory', None)
        if inventory is None:
            inventory = getattr(self, 'model_rows', [])
        bases, folders = {}, {}
        roots = sorted((config.normalize_model_style_folder(p) for p in self._models_roots()), key=len, reverse=True)
        def sample(row):
            return {key: row.get(key, '') for key in ('path', 'base', 'type', 'type_filter')}
        for row in inventory:
            path = str(row.get('path') or '').replace('\\', '/')
            label = str(row.get('base') or '未记录底模').strip() or '未记录底模'
            key = 'base:' + label.lower()
            if key not in bases: bases[key] = {'key': key, 'label': label, 'count': 0, 'sample': sample(row)}
            bases[key]['count'] += 1
            directory = path.rpartition('/')[0]
            normalized = config.normalize_model_style_folder(directory)
            root = next((p for p in roots if normalized == p or normalized.startswith(p + '/')), '')
            while normalized:
                key = 'folder:' + normalized
                if key not in folders: folders[key] = {'key': key, 'label': directory, 'count': 0, 'sample': sample(row)}
                folders[key]['count'] += 1
                if not root or normalized == root: break
                directory = directory.rpartition('/')[0]
                normalized = config.normalize_model_style_folder(directory)
        return {'bases': sorted(bases.values(), key=lambda x: x['label'].lower()),
                'folders': sorted(folders.values(), key=lambda x: x['label'].lower()),
                'model_count': len(inventory)}

    def get_folders(self):
        root = self.cfg.get("models_dir") or self.cfg.get("download_dir") or ""
        if not root or not os.path.isdir(root):
            roots=self._models_roots()
            fallback=self.cfg.get('download_dir') or ''
            root=roots[0] if roots else (fallback if os.path.isdir(fallback) else root)
        cached = getattr(self, '_folder_tree_cache', None)
        if cached and cached[0] == root and time.monotonic() - cached[1] < 30:
            tree = cached[2]
        else:
            tree = self._collect_tree(root) if root and os.path.isdir(root) else []
            self._folder_tree_cache = (root, time.monotonic(), tree)
        hidden = list(self.cfg.get("hidden_model_folders") or [])
        return json.dumps({
            "root": root,
            "exists": bool(root and os.path.isdir(root)),
            "tree": tree,
            "hidden": hidden,
            "visibility": model_filters.folder_choices(self.cfg),
            "include_subfolders": self.cfg.get("model_folder_include_subfolders", True) is not False,
            "show_root": bool(self.cfg.get("show_root_models", True)),
        }, ensure_ascii=False)

    def hf_list_files(self, url):
        """解析 HuggingFace 链接，返回文件列表 JSON 字符串：
        {ok, repo, rev, files:[{path, size}]}；单文件链接直接返回该文件"""
        import re
        import urllib.request
        m = re.match(r"https?://huggingface\.co/([^/]+/[^/]+)(.*)$", (url or "").strip())
        if not m:
            return json.dumps({"ok": False, "msg": "不是 HuggingFace 链接"})
        repo = m.group(1)
        rest = m.group(2) or ""
        # 单文件：resolve / blob
        fm = re.match(r"/(resolve|blob)/([^/]+)/(.+)$", rest)
        if fm:
            rev, path = fm.group(2), fm.group(3)
            return json.dumps({"ok": True, "repo": repo, "rev": rev,
                               "files": [{"path": path, "size": 0, "type": "file"}]})
        # 仓库 / tree → 递归列文件（expand=true 带 size）
        tm = re.match(r"/tree/([^/]+)", rest)
        rev = tm.group(1) if tm else "main"
        api_url = "https://huggingface.co/api/models/%s/tree/%s?recursive=true&expand=true" % (repo, rev)
        try:
            req = urllib.request.Request(api_url, headers={"User-Agent": "CivitaiFreeTool/1.3"})
            with urllib.request.urlopen(req, timeout=25) as resp:
                data = json.loads(resp.read().decode("utf-8", "replace"))
        except Exception as e:
            return json.dumps({"ok": False, "msg": "列文件失败: %s" % e})
        files = []
        for it in data or []:
            if it.get("type") != "file":
                continue
            p = it.get("path", "")
            if p.endswith("/") or p.endswith(".gitattributes"):
                continue
            files.append({"path": p, "size": it.get("size") or 0, "type": "file"})
        files.sort(key=lambda x: -x["size"])
        return json.dumps({"ok": True, "repo": repo, "rev": rev, "files": files})

    def hf_enqueue(self, repo, rev, paths):
        """把 HuggingFace 文件加入下载队列（保留相对子目录结构）"""
        import downloader
        batch = {"batch_id": uuid.uuid4().hex, "batch_started_at": time.time()}
        n = 0
        for p in (paths or []):
            rel = p.replace("\\", "/")
            dl_url = "https://huggingface.co/%s/resolve/%s/%s" % (repo, rev, rel)
            sub = os.path.dirname(rel)
            task = downloader.DownloadTask(
                url=dl_url,
                dest_dir="",   # 落地目录到下载开始时按「当前目标 + hf_rel」解析
                filename=os.path.basename(rel),
                info={**batch, "source": "hf", "repo": repo, "rel_path": rel, "hf_rel": sub},
            )
            try:
                if self.dl.add_task(task) is False:
                    return {"ok": False, "added": n, "msg": self.dl.persistence_error}
                n += 1
            except Exception as exc:
                return {"ok": False, "added": n, "msg": str(exc)[:120]}
        return {"ok": True, "added": n}

    def save_folders(self, hidden, show_root, visibility=None):
        """保存文件夹显示设置；写盘失败不改变当前筛选。"""
        if not isinstance(hidden, list) or any(not isinstance(p,str) for p in hidden): return False
        if visibility is not None and (not isinstance(visibility,dict) or any(not model_filters.folder_key(p) or not isinstance(v,bool) for p,v in visibility.items())): return False
        previous = dict(self.cfg)
        self.cfg["model_folder_visibility"] = ({model_filters.folder_key(p):v for p,v in visibility.items()} if visibility is not None else {model_filters.folder_key(p):False for p in hidden if model_filters.folder_key(p)})
        self.cfg["hidden_model_folders"] = list(hidden or [])
        self.cfg["show_root_models"] = bool(show_root)
        try:
            if config.save(self.cfg) is False:
                raise OSError("folder settings were not saved")
        except Exception:
            self.cfg.clear()
            self.cfg.update(previous)
            return False
        # Visibility is an in-memory projection of the complete inventory, never a new disk scan.
        self._apply_model_visibility()
        return True

    def mm_verify(self, paths=None):
        """校验哈希 + 补全元数据（后台线程）"""
        paths = paths or []
        rows = [r for r in self.model_rows if r["path"] in paths] if paths else list(self.model_rows)
        if not rows:
            return {"started": False, "msg": "请先扫描模型"}
        self.mm_progress = {"running": True, "total": len(rows), "done": 0, "msg": "", "result": None}

        def work():
            api = self._new_api()
            for r in rows:
                try:
                    sha = model_manager.compute_sha256(r["path"])
                    if sha:
                        v = api.get_model_version_by_hash(sha)
                        r["sha256"] = sha
                        r["hash"] = "一致"
                        if not r.get("modelId") and v.get("modelId"):
                            r["modelId"] = v["modelId"]
                            r["url"] = self._site_url(v["modelId"])
                        if not r.get("verId") and v.get("id"):
                            r["verId"] = v["id"]
                        if not r.get("type") and v.get("type"):
                            r["type"] = v["type"]
                        if not r.get("base") and v.get("baseModel"):
                            r["base"] = v["baseModel"]
                        if not r.get("trainedWords") and v.get("trainedWords"):
                            r["trainedWords"] = v["trainedWords"]
                        # 补全完整元数据（详情页实际读取的 info 文件 + .json）
                        try:
                            if r.get("modelId"):
                                m = api.get_model(r["modelId"])
                                sd_d = (self.cfg.get("site_domain", "civitai.red") or "civitai.red").strip("/")
                                site_base = sd_d if "://" in sd_d else "https://" + sd_d
                                fi = reverse_parse.build_info(m, v, site_base)
                                fs = reverse_parse.build_sd_metadata(m, v, site_base)
                                b, _ = os.path.splitext(r["path"])
                                info_target = model_manager.find_info_file(r["path"]) or (b + ".civitai.info")
                                with open(info_target, "w", encoding="utf-8") as f:
                                    json.dump(fi, f, ensure_ascii=False, indent=2)
                                with open(b + ".json", "w", encoding="utf-8") as f:
                                    json.dump(fs, f, ensure_ascii=False, indent=2)
                        except Exception:
                            pass
                    else:
                        r["hash"] = "计算失败"
                except civitai_api.CivitaiError as e:
                    r["hash"] = "未收录" if "404" in str(e) else "失败"
                except Exception:
                    r["hash"] = "失败"
                self.mm_progress["done"] += 1
            self.mm_progress["running"] = False
            self.mm_progress["msg"] = "校验完成"

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def get_mm_progress(self):
        return self.mm_progress

    def get_dedupe_result(self):
        """Last completed review, independent of the shared operation progress."""
        try:
            with open(os.path.join(config.APP_DIR, "dedupe_result.json"), encoding="utf-8") as source:
                result = json.load(source)
            if isinstance(result, dict) and isinstance(result.get("groups"), list) and isinstance(result.get("model_groups"), list):
                return result
        except (OSError, ValueError, TypeError):
            pass
        return {"groups": [], "model_groups": [], "completed_at": None}

    def mm_dedupe(self, paths=None):
        """SHA256 查重（后台线程）：同哈希且多于 1 个文件的为一组。

        结果放 self.mm_progress["result"]：每组的 keep（建议保留，路径层级最浅的）与 dups（可清理）。
        删除走前端调用 rm_file（移入回收站），本方法只算不删。"""
        if not paths:
            return {"started": False, "msg": "请先选择需要查重的模型"}
        if getattr(self, "mm_progress", {}).get("running"):
            return {"started": False, "msg": "请等待当前模型操作完成后再查重"}
        rows = [r for r in self.model_rows if r["path"] in paths]
        if not rows:
            return {"started": False, "msg": "请先在模型管理页扫描模型"}
        self._mm_cancel = False
        self.mm_progress = {"operation": "dedupe", "running": True, "total": len(rows), "done": 0, "msg": "计算哈希…", "result": None}

        def work():
            import collections
            import concurrent.futures as cf
            try:
                threads = max(1, int(self.cfg.get("hash_threads", 4) or 4))
            except Exception:
                threads = 4
            roots = [os.path.abspath(r) for r in (self._models_roots() or [])]
            by_hash = collections.defaultdict(list)
            lock = threading.Lock()
            done = 0

            def one(r):
                try:
                    return r, (model_manager.compute_sha256(r["path"]) or "")
                except Exception:
                    return r, ""

            with cf.ThreadPoolExecutor(max_workers=threads) as ex:
                for r, sha in ex.map(one, rows):
                    if self._mm_cancel:                 # ★ 用户点了「停止」：取消排队中的任务并退出
                        self.mm_progress["cancelled"] = True
                        ex.shutdown(wait=False, cancel_futures=True)
                        break
                    with lock:
                        done += 1
                        self.mm_progress["done"] = done
                    if sha:
                        by_hash[sha].append(r)

            def rank(it):
                p = os.path.abspath(it["path"])
                rel = p
                for root in roots:
                    if p == root or p.startswith(root + os.sep):
                        rel = os.path.relpath(p, root)
                        break
                try:
                    size = os.path.getsize(p)
                except Exception:
                    size = 0
                # 优先保留：层级最浅（直接放在类型目录下）→ 体积大 → 路径短
                return (rel.count(os.sep), -size, len(p))

            groups = []
            for sha, items in by_hash.items():
                if len(items) < 2:
                    continue
                items = sorted(items, key=rank)
                keep = items[0]
                dups = []
                for it in items[1:]:
                    try:
                        size = os.path.getsize(it["path"])
                    except Exception:
                        size = 0
                    dups.append({"path": it["path"], "name": it.get("name") or os.path.basename(it["path"]),
                                 "dir": os.path.dirname(it["path"]), "size": size})
                try:
                    total_size = os.path.getsize(keep["path"])
                except Exception:
                    total_size = 0
                groups.append({"sha256": sha[:16], "keep": keep["path"],
                               "keep_name": keep.get("name") or os.path.basename(keep["path"]),
                               "keep_dir": os.path.dirname(keep["path"]), "size": total_size,
                               "dups": dups})
            groups.sort(key=lambda g: -sum(d["size"] for d in g["dups"]))
            waste = sum(d["size"] for g in groups for d in g["dups"])

            def fmt(n):
                for u in ("B", "KB", "MB", "GB", "TB"):
                    if n < 1024 or u == "TB":
                        return ("%d %s" % (n, u)) if u == "B" else ("%.1f %s" % (n, u))
                    n /= 1024.0

            # ---- 第二类：同模型多版本（同一 modelId 下的不同版本；不是字节重复，但旧版通常是冗余的）----
            self.mm_progress["msg"] = "整理同模型新旧版本…"
            model_groups = []
            api = getattr(self, "api", None)
            api_calls = 0
            try:
                by_model = collections.defaultdict(dict)      # modelId -> {versionId: [rows]}
                for r in rows:
                    mid = str(r.get("modelId") or "").strip()
                    if not mid:
                        continue                                  # 没有 C 站身份的（如 HF 下载）跳过
                    vid = str(r.get("verId") or "").strip() or ("file:" + r["path"])
                    by_model[mid].setdefault(vid, []).append(r)
                for mid, vers in by_model.items():
                    if len(vers) < 2:                             # 只有「同模型、多个版本」才处理
                        continue
                    items = []
                    for vid, rs in vers.items():
                        rs = sorted(rs, key=rank)                 # 每版取一份代表（层级最浅）
                        rep = rs[0]
                        try:
                            size = os.path.getsize(rep["path"])
                        except Exception:
                            size = 0
                        real_vid = "" if vid.startswith("file:") else vid
                        items.append({"version_id": vid, "path": rep["path"],
                                      "name": rep.get("name") or os.path.basename(rep["path"]),
                                      "dir": os.path.dirname(rep["path"]), "size": size,
                                      "ver": rep.get("ver") or "", "base": rep.get("base") or "",
                                      "mtime": rep.get("mtime") or 0, "copies": len(rs),
                                      "url": self._site_url(mid, real_vid)})
                    # 版本新旧排序：优先 C 站版本列表顺序（最新在前），拿不到就用文件时间
                    order = {}
                    m = None
                    if api is not None and api_calls < 60:
                        api_calls += 1
                        try:
                            m = api.get_model(mid)
                            for i, v in enumerate((m or {}).get("modelVersions") or []):
                                order[str(v.get("id"))] = i
                        except Exception:
                            m = None
                    if order:
                        items.sort(key=lambda it: order.get(it["version_id"], 10 ** 6))
                    else:
                        items.sort(key=lambda it: -(it["mtime"] or 0))
                    keep, olds = items[0], items[1:]
                    mname = keep.get("name") or ""
                    if m:
                        mname = m.get("name") or mname
                    model_groups.append({"model_id": mid, "model_name": mname,
                                         "url": self._site_url(mid),
                                         "keep": keep, "olds": olds, "count": len(items)})
                model_groups.sort(key=lambda g: -sum(o["size"] for o in g["olds"]))
            except Exception:
                model_groups = []

            self.mm_progress["result"] = groups
            self.mm_progress["model_groups"] = model_groups
            snapshot = {"groups": groups, "model_groups": model_groups, "completed_at": time.time(), "paths": [r["path"] for r in rows]}
            target = os.path.join(config.APP_DIR, "dedupe_result.json")
            temporary = target + "." + uuid.uuid4().hex + ".tmp"
            try:
                os.makedirs(config.APP_DIR, exist_ok=True)
                with open(temporary, "w", encoding="utf-8") as output:
                    json.dump(snapshot, output, ensure_ascii=False)
                os.replace(temporary, target)
            except OSError:
                self.mm_progress["cache_warning"] = "查重结果未能保存到本地"
            finally:
                try:
                    if os.path.exists(temporary):
                        os.remove(temporary)
                except OSError:
                    pass
            self.mm_progress["running"] = False
            waste_all = waste + sum(o["size"] for g in model_groups for o in g["olds"])
            parts = []
            if groups:
                parts.append("%d 组完全相同" % len(groups))
            if model_groups:
                parts.append("%d 组同模型多版本" % len(model_groups))
            self.mm_progress["msg"] = (("查重完成：%s（可清理约 %s）" % ("、".join(parts), fmt(waste_all)))
                                       if parts else "查重完成：没有发现重复或冗余的模型 ✅")

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    # ---------------- 更新检测（只提示，绝不自动下载）----------------
    def _wl_path(self):
        return os.path.join(config.APP_DIR, "update_whitelist.json")

    def _load_wl(self):
        """更新白名单：{model_id: 模型名}，名单里的模型不再提示更新"""
        try:
            with open(self._wl_path(), "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                return {str(k): str(v or "") for k, v in (d.get("model_ids") or {}).items()}
        except Exception:
            pass
        return {}

    def _save_wl(self, d):
        try:
            with open(self._wl_path(), "w", encoding="utf-8", newline="") as f:
                json.dump({"model_ids": d}, f, ensure_ascii=False, indent=1)
        except Exception:
            pass

    def _wl(self):
        if getattr(self, "_wl_cache", None) is None:
            self._wl_cache = self._load_wl()
        return self._wl_cache

    def get_system_accent(self):
        """读取 Windows 个性化主题色（AccentColorMenu / ColorizationColor，ABGR）→ #RRGGBB；失败回默认蓝"""
        import winreg
        def _conv(v):
            r, g, b = v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF
            if r + g + b < 30:      # 无效/全黑 → 视为未设置
                return None
            return "#%02X%02X%02X" % (r, g, b)
        try:
            k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Software" + chr(92) + "Microsoft" + chr(92) + "Windows" + chr(92) + "CurrentVersion" + chr(92) + "Explorer" + chr(92) + "Accent")
            try:
                v, _ = winreg.QueryValueEx(k, "AccentColorMenu")
            finally:
                winreg.CloseKey(k)
            c = _conv(int(v))
            if c:
                return c
        except Exception:
            pass
        try:
            k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\DWM")
            try:
                v, _ = winreg.QueryValueEx(k, "ColorizationColor")
            finally:
                winreg.CloseKey(k)
            c = _conv(int(v))
            if c:
                return c
        except Exception:
            pass
        return "#0078D4"

    def get_update_whitelist(self):
        wl = self._wl()
        return {"count": len(wl), "items": [{"model_id": k, "name": v} for k, v in wl.items()]}

    def save_update_whitelist(self, entries, expected_ids=None):
        """Apply a complete chooser draft atomically; cancellation never calls this."""
        if not isinstance(entries, list) or len(entries) > 10000:
            return {"ok": False, "msg": "白名单数据格式无效"}
        chosen = {}
        for item in entries:
            if not isinstance(item, dict): return {"ok": False, "msg": "白名单条目无效"}
            mid = str(item.get("model_id") or "").strip()
            if not re.fullmatch(r"[1-9][0-9]{0,19}", mid):
                return {"ok": False, "msg": "模型缺少有效的 C站 modelId"}
            chosen[mid] = str(item.get("name") or "").strip()[:300]
        current = self._wl()
        if expected_ids is not None and (not isinstance(expected_ids, list) or set(map(str, expected_ids)) != set(current)):
            return {"ok": False, "msg": "白名单已在其他窗口改变，请重新打开后再保存"}
        if not config._save_json_atomic(self._wl_path(), {"model_ids": chosen}):
            return {"ok": False, "msg": "白名单保存失败，原设置没有变更"}
        self._wl_cache = chosen
        items = self._updates.get("items") or {}
        self._updates["items"] = {p: record for p, record in items.items() if str(record.get("model_id") or "") not in chosen}
        try: cache_saved = bool(self._save_updates(self._updates))
        except Exception: cache_saved = False
        return {"ok": True, "count": len(chosen), "cache_saved": cache_saved,
                "msg": "更新白名单已保存，移出的模型将在下次检查时重新提示" if cache_saved else "白名单已保存；旧结果缓存未写入，重新检查后会刷新"}

    def add_update_whitelist(self, model_id, name=""):
        mid = str(model_id or "").strip()
        if not mid:
            return {"ok": False, "msg": "缺少 modelId"}
        wl = self._wl()
        wl[mid] = str(name or "").strip()
        self._save_wl(wl)
        # 立刻从最近一次结果里剔除（不用重查）
        items = self._updates.get("items") or {}
        for p in list(items.keys()):
            if str((items.get(p) or {}).get("model_id") or "") == mid:
                items.pop(p, None)
        self._save_updates(self._updates)
        return {"ok": True, "msg": "已加入更新白名单，以后不再提醒这个模型"}

    def remove_update_whitelist(self, model_id):
        mid = str(model_id or "").strip()
        wl = self._wl()
        wl.pop(mid, None)
        self._save_wl(wl)
        return {"ok": True, "msg": "已移出白名单：下次检查会重新提示"}

    def _dup_in_queue(self, version_id, sha256, filename, dest_dir, file_id=None):
        """该版本是否已经在下载队列里（等待中/下载中/已暂停）——防重复点击下好几遍。

        注意不能用 URL 判：task.url 是带签名的 CDN 链接，每次解析都不一样。
        用三个稳定标识任一命中即算重复：C 站版本 id、文件 SHA256、目标文件名+目录。
        """
        try:
            dest = os.path.abspath(dest_dir) if dest_dir else ""
            for t in self.dl.tasks:
                if t.status not in ("pending", "downloading", "paused", "retrying"):
                    continue
                info = t.info or {}
                if file_id and info.get("fileId"):
                    if str(file_id) == str(info["fileId"]):
                        return t
                    continue
                meta = (info.get("meta") or {}).get("info") or {}
                if version_id and str(info.get("version_id") or meta.get("id") or "") == str(version_id):
                    return t
                if sha256 and getattr(t, "expected_sha256", "") and t.expected_sha256 == sha256:
                    return t
                if filename and t.filename == filename:
                    if (not dest) or os.path.abspath(t.dest_dir or "") == dest:
                        return t
        except Exception:
            pass
        return None

    def _mark_replace_old(self, task_id, old_path):
        """记下「这次下载是某文件的更新」：下载完成时按设置决定旧版保留还是移入回收站"""
        if not task_id or not old_path:
            return
        try:
            for t in self.dl.tasks:
                if t.id == task_id:
                    t.info = t.info or {}
                    t.info["replace_old"] = old_path
                    try:
                        self.dl.save_tasks()
                    except Exception:
                        pass
                    return
        except Exception:
            pass

    def mm_download_version(self, path, version_id):
        """下载指定模型文件的某一具体版本（更新页面里点某一版）"""
        p = (path or "").strip()
        vid = str(version_id or "").strip()
        if not (p and vid):
            return {"ok": False, "msg": "参数不完整"}
        it = (self._updates.get("items") or {}).get(p) or {}
        mid = str(it.get("model_id") or "")
        if not mid:      # 兜底：从侧车文件里读 modelId
            try:
                info_path = model_manager.find_info_file(p)
                if info_path:
                    with open(info_path, "r", encoding="utf-8") as f:
                        d = json.load(f)
                    mid = str(d.get("modelId") or d.get("model_id") or "")
            except Exception:
                mid = ""
        if not mid:
            return {"ok": False, "msg": "找不到该文件对应的 C 站模型（可先跑一次反向解析）"}
        try:
            item = self._enqueue_one(self._site_url(mid, vid), dest_dir=os.path.dirname(p), skip_if_exists=True)
        except Exception as e:
            return {"ok": False, "msg": str(e)[:150]}
        if not item.get("ok"):
            return {"ok": False, "msg": item.get("msg") or "入队失败", "skipped": bool(item.get("skipped"))}
        self._mark_replace_old(item.get("task_id"), p)
        return {"ok": True, "msg": "已加入下载队列：%s" % (item.get("msg") or "")}

    def mm_dedupe_delete(self, paths):
        """把勾选的文件移入回收站（后台执行 + 逐个进度 + 单文件超时保护）。

        为什么不在前端逐个 await rm_file：SHFileOperation 在个别文件上会死锁（实测 15 个文件
        删到最后一个卡死，CPU 却空闲），前端的 await 永远不回 → 整个弹窗"卡住"。
        这里改成后台线程 + 每文件 join(25s)：卡住的那个只算失败，流程照常走完并报告。
        """
        ps = [p for p in (paths or []) if p]
        if not ps:
            return {"ok": False, "msg": "没有要清理的文件"}
        if self.mm_progress.get("running"):
            return {"ok": False, "msg": "有其它任务在执行中（扫描/查重/更新），稍后再试"}
        self.mm_progress = {"running": True, "total": len(ps), "done": 0,
                            "msg": "准备移入回收站…", "result": []}
        st = self.mm_progress

        def _trash_paths(paths_list, timeout):
            """在受控线程里做回收操作：返回 (是否成功, 是否超时)。超时的线程留它去，流程继续。"""
            res = {"v": False}

            def _do():
                try:
                    if posix_compat.IS_WINDOWS:
                        res["v"] = bool(_recycle_to_trash(paths_list))
                    else:
                        res["v"] = bool(posix_compat.trash(paths_list))
                except Exception:
                    res["v"] = False

            th = threading.Thread(target=_do, daemon=True)
            th.start()
            th.join(timeout=timeout)
            return res["v"], th.is_alive()

        def work():
            okn, fails = 0, []
            for i, p in enumerate(ps):
                st["msg"] = "移入回收站 %d/%d：%s" % (i + 1, len(ps), os.path.basename(p)[:44])
                if not os.path.exists(p):          # 已被删掉（重复点击/手动删过）→ 主文件视为成功，顺手清孤儿附属文件
                    okn += 1
                    try:
                        d = os.path.dirname(p)
                        b = os.path.splitext(os.path.basename(p))[0]
                        orphan = [os.path.join(d, b + s) for s in
                                  (".preview.png", ".preview.jpg", ".preview.webp", ".txt", ".json", ".civitai.info")
                                  if os.path.exists(os.path.join(d, b + s))]
                        if orphan:
                            _trash_paths(orphan, 15)
                    except Exception:
                        pass
                    st["done"] = i + 1
                    continue
                try:
                    good, timed_out = _trash_paths([p], 25)
                except Exception:
                    good, timed_out = False, False
                if timed_out:
                    fails.append({"file": os.path.basename(p),
                                  "msg": "系统回收操作超时被跳过（文件可能被占用，或被网盘等外壳扩展挂住；可在资源管理器里手动删除）"})
                elif good:
                    okn += 1
                    # 附属文件（预览图/元数据）一并回收
                    try:
                        d = os.path.dirname(p)
                        b = os.path.splitext(os.path.basename(p))[0]
                        side = [os.path.join(d, b + s) for s in
                                (".preview.png", ".preview.jpg", ".preview.webp", ".txt", ".json", ".civitai.info")
                                if os.path.exists(os.path.join(d, b + s))]
                        if side:
                            _trash_paths(side, 15)
                    except Exception:
                        pass
                else:
                    fails.append({"file": os.path.basename(p), "msg": "移入回收站失败"})
                st["done"] = i + 1
            st["running"] = False
            st["result"] = fails
            st["msg"] = ("已移入回收站 %d/%d 个%s" % (okn, len(ps), ("，%d 个失败" % len(fails)) if fails else ""))

        threading.Thread(target=work, daemon=True).start()
        return {"ok": True, "started": True, "total": len(ps), "msg": "开始清理 %d 个文件" % len(ps)}

    def error_log_path(self):
        return os.path.join(config.APP_DIR, "error.log")

    def log_error(self, where, detail):
        """把错误写进 error.log（带时间戳；超过 2MB 自动滚成 .1）。前端也能通过 log_ui_error 写。"""
        try:
            p = self.error_log_path()
            try:
                if os.path.exists(p) and os.path.getsize(p) > 2 * 1024 * 1024:
                    bak = p + ".1"
                    if os.path.exists(bak):
                        os.remove(bak)
                    os.rename(p, bak)
            except Exception:
                pass
            with open(p, "a", encoding="utf-8") as f:
                f.write("\n===== %s [%s] =====\n%s\n" % (
                    time.strftime("%Y-%m-%d %H:%M:%S"), where, str(detail)[:8000]))
            return {"ok": True}
        except Exception:
            return {"ok": False}

    def log_ui_error(self, msg, source="", line="", stack=""):
        """前端 JS 错误（window.onerror / unhandledrejection）转发到这里"""
        return self.log_error("ui", "%s\n  来源: %s:%s\n  堆栈: %s" % (msg, source, line, str(stack)[:3000]))

    def open_logs_dir(self):
        """打开日志所在文件夹（设置页按钮）"""
        try:
            d = config.APP_DIR
            os.makedirs(d, exist_ok=True)
            if posix_compat.IS_WINDOWS:
                os.startfile(d)                       # noqa: S606
            else:
                import subprocess
                subprocess.Popen(["xdg-open", d])
            return {"ok": True, "msg": "已打开日志文件夹：%s" % d}
        except Exception as e:
            return {"ok": False, "msg": str(e)[:150]}

    def cancel_mm_op(self):
        """中断当前的长任务（检查更新 / 查重 / 扫描）：置位后各循环在下一次迭代退出，已算出的结果会保存"""
        self._mm_cancel = True
        return {"ok": True, "msg": "已请求停止（正在收尾，已完成的进度会保留）"}

    def _updates_path(self):
        return os.path.join(config.APP_DIR, "model_updates.json")

    def _load_updates(self):
        try:
            with open(self._updates_path(), "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict) and isinstance(d.get("items"), dict):
                return d
        except Exception:
            pass
        return {"checked_at": 0, "items": {}}

    def _save_updates(self, data):
        return config._save_json_atomic(self._updates_path(),data)

    def _sidecar_brief(self, path):
        """从侧车文件读出「模型名 / 版本名 / 底模 / 版本日期」（纯本地，不发网络）。

        侧车（.info.json）结构实测：{"name": 模型名, "modelId": ..., "version": {"id","name","baseModel","publishedAt"}}
        """
        out = {}
        try:
            info_path = model_manager.find_info_file(path)
        except Exception:
            info_path = None
        if not info_path:
            return out
        try:
            with open(info_path, "r", encoding="utf-8") as f:
                d = json.load(f)
        except Exception:
            return out
        if not isinstance(d, dict):
            return out
        ver = d.get("version") if isinstance(d.get("version"), dict) else {}
        out["model_name"] = str(d.get("name") or d.get("modelName") or "").strip()
        cre = d.get("creator")
        if isinstance(cre, dict):
            cre = cre.get("username") or cre.get("name") or ""
        out["author"] = str(cre or "").strip()
        out["version_name"] = str(ver.get("name") or d.get("versionName") or "").strip()
        out["base"] = str(ver.get("baseModel") or d.get("baseModel") or "").strip()
        dt = str(ver.get("publishedAt") or ver.get("createdAt") or "").strip()
        out["date"] = dt[:10] if dt else ""
        return out

    def _enrich_upd_records(self):
        """给旧缓存（缺版本名/模型名）就地补齐——只读侧车，不发网络请求。

        旧版检查结果里只有版本 ID（界面显示「当前版本：2910935」看不懂），这里补成可读的版本名。
        试过的条目标 _enr=1，避免每次打开都重复读盘。
        """
        items = self._updates.get("items") or {}
        changed = 0
        for p, it in items.items():
            if not isinstance(it, dict) or it.get("_enr"):
                continue
            sc = self._sidecar_brief(p)
            if not sc:
                it["_enr"] = 1        # 没侧车：标记过，别反复读
                changed += 1
                continue
            if not it.get("local_name") and sc.get("version_name"):
                it["local_name"] = sc["version_name"]; changed += 1
            if not it.get("model_name") and sc.get("model_name"):
                it["model_name"] = sc["model_name"]; changed += 1
            if not it.get("local_base") and sc.get("base"):
                it["local_base"] = sc["base"]; changed += 1
            if not it.get("local_date") and sc.get("date"):
                it["local_date"] = sc["date"]; changed += 1
            if not it.get("author") and sc.get("author"):
                it["author"] = sc["author"]; changed += 1
            it["_enr"] = 1
        if changed:
            self._save_updates(self._updates)
        return changed

    def _record_update_batch(self, items):
        """Bounded, independent check snapshots; never modifies model files."""
        progress = self._mm_upd_state
        batch = {"id": progress.get("batch_id") or uuid.uuid4().hex,
                 "started_at": int(progress.get("checked_at") or time.time()),
                 "finished_at": int(time.time()), "scope": progress.get("scope", "all"),
                 "total": int(progress.get("total") or 0), "done": int(progress.get("done") or 0),
                 "newer": int(progress.get("newer") or 0), "failed": int(progress.get("failed") or 0),
                 "status": "stopped" if progress.get("cancelled") else "partial" if progress.get("failed") or int(progress.get("done") or 0) < int(progress.get("total") or 0) else "complete",
                 "items": copy.deepcopy(items)}
        batches = self._updates.get("batches")
        batches = batches if isinstance(batches, list) else []
        self._updates["batches"] = [batch] + [b for b in batches if isinstance(b, dict) and b.get("id") != batch["id"]][:19]
        return batch

    def get_model_updates(self):
        """缓存的更新检查结果（模型列表挂 ❗ 用）+ 上次检查时间

        旧缓存会被就地补上「版本名/模型名」（从侧车读，不联网），所以界面直接显示可读的版本名。
        """
        try:
            self._enrich_upd_records()
        except Exception:
            pass
        configured=self.cfg.get("models_dirs") or [self.cfg.get("models_dir") or self.cfg.get("download_dir") or ""]
        roots=[os.path.normcase(os.path.abspath(p)).rstrip(os.sep) for p in configured if isinstance(p,str) and p]
        batches = self._updates.get("batches")
        batches = batches if isinstance(batches, list) else []
        exists = {}
        def in_library(path):
            if not isinstance(path, str): return False
            if path not in exists:
                p=os.path.normcase(self._resolve_model_path(path))
                exists[path] = os.path.isfile(p) and (not roots or any(p.startswith(root+os.sep) for root in roots))
            return exists[path]
        return {"checked_at": int(self._updates.get("checked_at") or 0),
                "v": int(self._updates.get("v") or 1),
                "batches": [{**b, "items": {self._resolve_model_path(p): r for p, r in b.get("items", {}).items() if isinstance(r, dict) and in_library(p)}}
                            for b in batches[:20] if isinstance(b, dict) and isinstance(b.get("items"), dict)],
                "items": {self._resolve_model_path(path):record for path,record in (self._updates.get("items") or {}).items()
                          if in_library(path)}}


    def sync_local_model_updates(self):
        """Local-only synchronization. Missing roots preserve all cached records."""
        if getattr(self,"_updates_sync_running",False) or self.mm_scan_state.get("running") or self._mm_upd_state.get("running"):
            return {"ok":False,"msg":"扫描 / 更新检查正在运行，请稍后同步"}
        configured=list(self.cfg.get("models_dirs") or [])+[self.cfg.get("models_dir") or self.cfg.get("download_dir") or ""]
        configured=list(dict.fromkeys(str(p).strip() for p in configured if str(p or "").strip()))
        if not configured or any(not os.path.isdir(p) for p in configured):
            return {"ok":False,"msg":"模型目录不可用或离线，保留全部更新记录，请检查模型目录"}
        self._updates_sync_running=True
        try:
            self.scan_models()
            deadline=time.monotonic()+120
            while self.mm_scan_state.get("running") and time.monotonic()<deadline:time.sleep(.05)
            if self.mm_scan_state.get("running"):return {"ok":False,"msg":"扫描尚未完成，未清理更新记录"}
            if str(self.mm_scan_state.get("msg", "")).startswith("扫描失败") or any(not os.path.isdir(p) for p in configured):
                return {"ok":False,"msg":"扫描失败或目录已离线，保留原更新记录"}
            # OS existence is authoritative; scan-hidden records are not treated as deleted files.
            norm=lambda p:os.path.normcase(os.path.abspath(p))
            alive={norm(r["path"]):r["path"] for r in self.model_rows}
            current=self._updates.get("items") or {};kept={}
            for path,item in current.items():
                if norm(path) in alive and os.path.isfile(alive[norm(path)]):kept[alive[norm(path)]]=item
            data=dict(self._updates,items=kept)
            if not config._save_json_atomic(self._updates_path(),data):return {"ok":False,"msg":"更新记录保存失败，旧记录仍保留"}
            self._updates=data;self._mm_upd_state["items"]=kept
            return {"ok":True,"removed":len(current)-len(kept),"count":len(self.model_rows),"msg":"同步完成：本地 %d 个模型，清理 %d 个失效更新记录（未删除模型文件）"%(len(self.model_rows),len(current)-len(kept))}
        finally:self._updates_sync_running=False

    def clear_model_update_results(self):
        """Clear only cached check results and batch snapshots, never model/download files."""
        if self._mm_upd_state.get("running") or getattr(self, "_updates_sync_running", False):
            return {"ok": False, "msg": "请先停止检查或等待同步完成，再清空检查记录"}
        data = dict(self._updates, items={}, batches=[], checked_at=0)
        if not self._save_updates(data):
            return {"ok": False, "msg": "检查记录保存失败，原记录已保留"}
        self._updates = data
        self._mm_upd_state = dict(self._mm_upd_state, items={}, total=0, done=0, newer=0, running=False)
        return {"ok": True, "msg": "已清空检查列表与批次记录，未删除任何模型或下载历史"}

    def get_mm_update_state(self):
        return self._mm_upd_state

    @requires_civitai_key("dict")
    def mm_check_updates(self, force=False, paths=None):
        """检查更新（后台，不会自动下载）。

        规则：以本地版本所在底模为准 —— **同底模有更新**才算「有新版」；
        最新版换了底模（如 Anima→Krea）只记为「其它底模版本」，不算更新、不打扰。
        结果写 model_updates.json 缓存，默认 24 小时内不重复查（force=True 强制）。

        paths 非空时**只检查勾选的这几个**（显式选择 → 忽略 24h 缓存与更新白名单，立即查）。
        """
        if self._mm_upd_state.get("running") or getattr(self,"_updates_sync_running",False):
            return {"started": False, "msg": "正在检查或同步中…"}
        only = [p for p in (paths or []) if p]
        if only:
            want = set(only)
            rows = [r for r in self.model_rows if r.get("path") in want and r.get("modelId") and r.get("verId")]
            if not rows:
                return {"started": False,
                        "msg": "勾选的条目里没有可检查的（需要 C 站信息；缺的可先跑一次「🔍 反向解析」）"}
            force = True                       # 显式勾选 = 直接重查
        else:
            rows = [r for r in self.model_rows if r.get("modelId") and r.get("verId")]
            if not rows:
                return {"started": False, "msg": "没有可检查的模型（需要先扫描；缺侧车信息的可先跑反向解析）"}
        now = int(time.time())
        fresh = int(self._updates.get("checked_at") or 0)
        if (not only) and (not force) and self._updates.get("items") and (now - fresh) < 24 * 3600:
            return {"started": False, "recent": True,
                    "msg": "24 小时内已检查过（%s）；要重查请点「强制刷新」" % time.strftime("%m-%d %H:%M", time.localtime(fresh))}
        wl = self._wl()
        groups = {}
        for r in rows:
            mid = str(r.get("modelId") or "")
            if (not only) and mid in wl:
                continue                      # 更新白名单：这个模型不再提醒（勾选手动检查时除外）
            groups.setdefault(mid, []).append(r)
        if not groups:
            return {"started": False, "msg": "所有模型都在更新白名单里（可在更新页面「📋 白名单」里移除）"}
        self._mm_cancel = False
        self._mm_upd_state = {"running": True, "total": len(groups), "done": 0,
                              "msg": ("检查勾选的 %d 个…" % len(groups)) if only else "检查更新…",
                              "newer": 0, "other_base": 0, "checked_at": now, "items": {},
                              "wl_skipped": len(wl), "failed": 0, "batch_id": uuid.uuid4().hex,
                              "scope": "selected" if only else "all",
                              "paths": [r["path"] for rs in groups.values() for r in rs]}

        def work():
            api = getattr(self, "api", None)
            items, newer, other = {}, 0, 0
            self._mm_upd_state["items"] = items
            fails = 0
            for i, (mid, rs) in enumerate(groups.items()):
                if self._mm_cancel:                      # ★ 用户点了「停止」：保存已完成的，立刻收尾
                    try:
                        cur = self._updates.get("items") or {}
                        cur.update(items)
                        self._updates["items"] = cur
                        self._mm_upd_state["cancelled"] = True
                        self._record_update_batch(items)
                        self._save_updates(self._updates)
                    except Exception:
                        pass
                    self._mm_upd_state["cancelled"] = True
                    self._mm_upd_state["running"] = False
                    self._mm_upd_state["msg"] = "已停止（已检查 %d/%d，结果已保存）" % (i, len(groups))
                    return
                if self._mm_upd_state.get("_stop"):
                    break
                m = None
                try:
                    m = api.get_model(mid) if api else None
                except Exception:
                    fails += 1
                    self._mm_upd_state["failed"] = fails
                    if fails >= 5:
                        self._mm_upd_state["msg"] = "连续请求失败，已中止（网络或接口问题）"
                        break
                    time.sleep(0.5)
                    continue
                vs = (m or {}).get("modelVersions") or []
                if vs:
                    for r in rs:
                        lv = str(r.get("verId") or "")
                        lb = (r.get("base") or "").strip()
                        idx = -1
                        for k, v in enumerate(vs):
                            if str(v.get("id")) == lv:
                                idx = k
                                break
                        rec = {"model_id": mid, "local_version": lv, "local_base": lb,
                               "model_name": (m.get("name") or "").strip(),
                               "model_type": (m.get("type") or "").strip(),
                               "checked_at": now, "has_update": False, "other_base": False}
                        if idx < 0:
                            sc0 = self._sidecar_brief(r["path"])
                            if sc0.get("version_name"):
                                rec["local_name"] = sc0["version_name"]
                            if sc0.get("base"):
                                rec["local_base"] = sc0["base"]
                            if sc0.get("date"):
                                rec["local_date"] = sc0["date"]
                            if not rec.get("model_name") and sc0.get("model_name"):
                                rec["model_name"] = sc0["model_name"]
                            rec["unknown"] = True
                            rec["msg"] = "本地版本不在 C 站列表（无法判定；版本信息取自本地文件）"
                            rec["url"] = self._site_url(mid)
                            # 本地版本已下架时最需要「降级/换版」：把 C 站现存的全部版本都给出来（不限底模）
                            try:
                                def _vd0(v):
                                    return str(v.get("publishedAt") or v.get("createdAt") or "")
                                vl0 = [{"id": str(v.get("id")), "name": (v.get("name") or "").strip(),
                                        "date": _vd0(v)[:10], "url": self._site_url(mid, v.get("id")),
                                        "current": False, "base": (v.get("baseModel") or "").strip()}
                                       for v in vs[:30]]
                                vl0.sort(key=lambda x: x.get("date") or "", reverse=True)
                                rec["ver_list"] = vl0
                            except Exception:
                                pass
                            items[r["path"]] = rec
                            continue
                        if not lb:
                            lb = (vs[idx].get("baseModel") or "").strip()
                            rec["local_base"] = lb

                        def _vd(v):
                            return str(v.get("publishedAt") or v.get("createdAt") or "")

                        local_v = vs[idx]
                        local_date = _vd(local_v)
                        rec["local_name"] = (local_v.get("name") or "").strip()
                        rec["local_date"] = local_date[:10]
                        same_all = [v for v in vs if (v.get("baseModel") or "").strip() == lb]
                        if local_date:
                            # 按发布时间判断"比你新"（C 站列表顺序未必等于时间顺序，实测有反例）
                            newer_same = [v for v in same_all if _vd(v) > local_date]
                        else:
                            k = len([v for v in vs[:idx] if (v.get("baseModel") or "").strip() == lb])
                            newer_same = same_all[:k]
                        newer_same.sort(key=lambda v: _vd(v), reverse=True)
                        # 同底模可用版本清单（给「更新页面」的下拉：全部同底模版本，标出当前与推荐）
                        def _vl_entry(v, is_cur):
                            return {"id": str(v.get("id")), "name": (v.get("name") or "").strip(),
                                    "date": _vd(v)[:10], "url": self._site_url(mid, v.get("id")),
                                    "current": bool(is_cur)}
                        try:
                            vl = []
                            for v in same_all:
                                vl.append(_vl_entry(v, str(v.get("id")) == lv))
                            vl.sort(key=lambda x: _vkey(x.get("name")), reverse=True)   # 语义化版本倒序
                            rec["ver_list"] = vl[:30]
                        except Exception:
                            rec["ver_list"] = []
                        if newer_same:
                            nv = newer_same[0]
                            rec.update({"has_update": True, "latest_version": str(nv.get("id")),
                                        "latest_name": nv.get("name") or "", "latest_base": (nv.get("baseModel") or lb),
                                        "latest_date": _vd(nv), "behind": len(newer_same),
                                        "url": self._site_url(mid, nv.get("id")),
                                        # 所有"比你新"的同底模版本（版本名 + 日期 + 单独下载入口）
                                        "newer_list": [{"id": str(v.get("id")), "name": (v.get("name") or "").strip(),
                                                        "date": _vd(v)[:10], "url": self._site_url(mid, v.get("id"))}
                                                       for v in newer_same[:12]]})
                            newer += 1
                        else:
                            top = max(vs, key=_vd) if local_date else vs[0]   # 按时间取最新（C 站数组顺序未必是时间序）
                            if str(top.get("id")) != lv:
                                rec.update({"other_base": True, "latest_version": str(top.get("id")),
                                            "latest_name": top.get("name") or "",
                                            "latest_base": (top.get("baseModel") or ""),
                                            "latest_date": top.get("publishedAt") or top.get("createdAt") or "",
                                            "url": self._site_url(mid, top.get("id"))})
                                other += 1
                            else:
                                rec["url"] = self._site_url(mid, lv)   # 已是最新
                        items[r["path"]] = rec
                self._mm_upd_state["done"] = i + 1
                self._mm_upd_state["newer"] = newer
                self._mm_upd_state["other_base"] = other
                time.sleep(0.35)
            # ★ 合并而不是替换：勾选检查只查了一部分模型，绝不能把其他模型的更新记录冲掉
            #（旧实现在这里直接 self._updates = {...}，于是"只查勾选"会把整份缓存清成只有那几条）
            try:
                cur = self._updates.get("items") or {}
                cur.update(items)
                try:
                    cur = {p: v for p, v in cur.items() if os.path.exists(p)}   # 顺手剔掉文件已不存在的记录
                except Exception:
                    pass
                self._updates["items"] = cur
                if not only:
                    self._updates["checked_at"] = now      # 只有"全量检查"才更新上次全量时间
                self._record_update_batch(items)
                self._save_updates(self._updates)
            except Exception:
                pass
            self._mm_upd_state.update({"running": False, "items": items, "newer": newer, "other_base": other})
            if fails:
                self._mm_upd_state["msg"] = "检查结束：已处理 %d/%d，%d 次请求失败；已保存可用结果" % (self._mm_upd_state.get("done", 0), len(groups), fails)
            elif newer or other:
                self._mm_upd_state["msg"] = ("检查完成：%d 个模型有同底模更新%s"
                                             % (newer, ("；另有 %d 个只换了底模（不算更新）" % other) if other else ""))
            else:
                self._mm_upd_state["msg"] = "检查完成：没有发现有更新的模型 ✅"

        threading.Thread(target=work, daemon=True).start()
        return {"started": True, "total": len(groups), "batch_id": self._mm_upd_state["batch_id"], "checked_at": now, "paths": self._mm_upd_state["paths"]}

    @requires_civitai_key("dict")
    def mm_update_models(self, paths=None):
        """把「有新版」的模型加入下载队列（下载新版；默认落在旧版所在文件夹，不被全局目标搬走）。

        paths=None 表示全部有更新的；传入 paths 则只处理勾选的。进 mm_progress 供 UI 显示进度。
        """
        items = self._updates.get("items") or {}
        picked = []
        for r in self.model_rows:
            p = r.get("path") or ""
            if paths and p not in paths:
                continue
            it = items.get(p) or {}
            if it.get("has_update"):
                picked.append((p, it))
        if not picked:
            return {"ok": False, "msg": "没有可更新的模型：先点「⏫ 检查更新」，再勾选带 ❗ 的条目（或在结果窗里点「全部更新」）"}
        if self.mm_progress.get("running"):
            return {"ok": False, "msg": "有其它任务正在执行，稍后再试"}
        self.mm_progress = {"running": True, "total": len(picked), "done": 0, "msg": "开始更新…", "result": None}
        st = self.mm_progress

        def work():
            okn, fail, skipped, fails = 0, 0, 0, []
            for i, (p, it) in enumerate(picked):
                url = it.get("url") or self._site_url(it.get("model_id"), it.get("latest_version"))
                try:
                    item = self._enqueue_one(url, dest_dir=os.path.dirname(p), skip_if_exists=True)
                    if item.get("ok"):
                        okn += 1
                        self._mark_replace_old(item.get("task_id"), p)
                    elif item.get("skipped"):
                        skipped += 1
                    else:
                        fail += 1
                        fails.append({"file": os.path.basename(p), "msg": item.get("msg") or "入队失败"})
                except Exception as e:
                    fail += 1
                    fails.append({"file": os.path.basename(p), "msg": str(e)[:120]})
                st["done"] = i + 1
                st["msg"] = "更新中 %d/%d（已入队 %d）" % (i + 1, len(picked), okn)
            st["result"] = fails
            st["running"] = False
            st["msg"] = ("更新完成：%d 个新版已加入下载队列%s%s（默认下到旧版所在文件夹，进度看「下载管理」）"
                         % (okn,
                            ("，跳过 %d 个（已在队列或已存在）" % skipped) if skipped else "",
                            ("，%d 个失败" % fail) if fail else ""))

        threading.Thread(target=work, daemon=True).start()
        return {"ok": True, "started": True, "total": len(picked),
                "msg": "开始更新 %d 个模型（下载新版到旧版所在文件夹）" % len(picked)}

    def _site_url(self, model_id, version_id=None):
        d = (self.cfg.get("site_domain", "civitai.red") or "civitai.red").strip("/")
        base = d if "://" in d else "https://" + d
        u = "%s/models/%s" % (base, model_id)
        if version_id:
            u += "?modelVersionId=%s" % version_id
        return u

    def mm_rename_preview(self, act="rename_c", paths=None):
        """批量改名「只读试算」：算出新旧文件名给用户预览，绝不修改任何文件。
        act: rename_c（文件名→C站名） / localize（文件名→中文，需要翻译时走百度翻译，不落盘）"""
        rows = self._selected_model_rows(paths)
        if not rows:return {"started":False,"msg":"当前选择没有可处理的模型，请刷新列表重新选择"}
        out = []
        appid = self.cfg.get("baidu_appid", "").strip()
        key = self.cfg.get("baidu_key", "").strip()
        for r in rows:
            old = os.path.basename(r["path"])
            try:
                info = dict(r.get("info") or {})
                if act == "localize":
                    nm = (info.get("name") or "").strip()
                    if nm and not translator._is_cjk(nm):
                        info["name"] = translator.translate(nm, appid, key, cfg=self.cfg) or nm
                newp, msgs = model_manager.rename_to_civitai(
                    r["path"], info, dry_run=True, clean_rules=self.cfg.get("rename_clean_rules") or "", include_version=self.cfg.get("filename_include_version",False))
                out.append({"path": r["path"], "old": old,
                            "new": os.path.basename(newp) if newp else "",
                            "same": os.path.normpath(newp or "") == os.path.normpath(r["path"]),
                            "msg": "; ".join(msgs or [])[:140]})
            except Exception as e:
                out.append({"path": r["path"], "old": old, "new": "", "same": False, "msg": str(e)[:140]})
        return {"ok": True, "items": out}

    def mm_rename(self, paths=None):
        """重命名为 C 站模型名（后台线程）；按设置里的清理规则去掉逗号/括号等符号"""
        if getattr(self,"mm_progress",{}).get("running"):return {"started":False,"msg":"已有模型操作正在进行"}
        if paths is not None:
            selected={os.path.normcase(self._resolve_model_path(p)) for p in paths if isinstance(p,str)}
            rows=[r for r in self.model_rows if os.path.normcase(self._resolve_model_path(r["path"])) in selected]
        else:rows=list(self.model_rows)
        if not rows:
            return {"started": False, "msg": "没有可重命名的模型"}
        self.mm_progress = {"running": True, "total": len(rows), "done": 0, "msg": "", "result": []}
        _clean = self.cfg.get("rename_clean_rules") or ""

        def work():
            for r in rows:
                try:
                    renamed, msgs = model_manager.rename_to_civitai(
                        r["path"], r.get("info") or {}, clean_rules=_clean, include_version=self.cfg.get("filename_include_version",False))
                    if renamed != r["path"]: self._relocate_model(r["path"], renamed)
                    self.mm_progress["result"].append({"path": r["path"], "msgs": msgs})
                except Exception as e:
                    self.mm_progress["result"].append({"path": r["path"], "msgs": [str(e)]})
                self.mm_progress["done"] += 1
            self.mm_progress["running"] = False
            self.mm_progress["msg"] = "重命名完成"

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def mm_localize(self, paths=None):
        """汉化文件名（后台线程）"""
        appid = self.cfg.get("baidu_appid", "").strip()
        key = self.cfg.get("baidu_key", "").strip()
        if getattr(self,"mm_progress",{}).get("running"):return {"started":False,"msg":"已有模型操作正在进行"}
        if paths is not None:
            selected={os.path.normcase(self._resolve_model_path(p)) for p in paths if isinstance(p,str)}
            rows=[r for r in self.model_rows if os.path.normcase(self._resolve_model_path(r["path"])) in selected]
        else:rows=list(self.model_rows)
        if not rows:return {"started":False,"msg":"没有可重命名的模型"}
        self.mm_progress = {"running": True, "total": len(rows), "done": 0, "msg": "", "result": []}

        def work():
            for r in rows:
                info = r.get("info") or {}
                name = (info.get("name") or "").strip()
                try:
                    zh = name
                    if name and not translator._is_cjk(name):
                        zh = translator.translate(name, appid, key, cfg=self.cfg) or name
                    if zh and zh != name:
                        meta2 = dict(info)
                        meta2["name"] = zh
                        renamed, _ = model_manager.rename_to_civitai(
                            r["path"], meta2, clean_rules=self.cfg.get("rename_clean_rules") or "", include_version=self.cfg.get("filename_include_version",False))
                        if renamed != r["path"]: self._relocate_model(r["path"], renamed)
                        self.mm_progress["result"].append({"path": r["path"], "ok": True})
                except Exception:
                    pass
                self.mm_progress["done"] += 1
            self.mm_progress["running"] = False
            self.mm_progress["msg"] = "汉化完成"

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def mm_gen_json(self, paths=None, overwrite=False):
        """生成 SD json（后台线程）"""
        rows = self._selected_model_rows(paths)
        if not rows:return {"started":False,"msg":"当前选择没有可处理的模型，请刷新列表重新选择"}
        self.mm_progress = {"running": True, "total": len(rows), "done": 0, "msg": "", "result": []}

        def work():
            ok = skip = 0
            for r in rows:
                try:
                    info_path = model_manager.find_info_file(r["path"])
                    if not info_path:
                        continue
                    with open(info_path, "r", encoding="utf-8") as f:
                        info = json.load(f)
                    sd = reverse_parse.info_to_sd_metadata(info)
                    if sd:
                        b, _ = os.path.splitext(r["path"])
                        dst = b + ".json"
                        if os.path.exists(dst) and not overwrite:
                            skip += 1
                        else:
                            with open(dst, "w", encoding="utf-8") as f:
                                json.dump(sd, f, ensure_ascii=False, indent=2)
                            ok += 1
                except Exception:
                    pass
                self.mm_progress["done"] += 1
            self.mm_progress["running"] = False
            self.mm_progress["result"] = {"ok": ok, "skip": skip}
            self.mm_progress["msg"] = "SD json 生成完成"

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def mm_download_covers(self, paths=None):
        rows = self._selected_model_rows(paths)
        if not rows:return {"started":False,"msg":"当前选择没有可处理的模型，请刷新列表重新选择"}
        self.mm_progress = {"running": True, "total": len(rows), "done": 0, "msg": "", "result": 0}

        def work():
            api = self._new_api()
            ok = 0
            for r in rows:
                local={}
                try:
                    source=model_manager.find_info_file(r['path'])
                    if source:
                        with open(source,encoding='utf-8') as f:local=json.load(f)
                except (OSError,ValueError):pass
                saved=self._ensure_download_preview(r['path'],local,allow_network=False)
                if not saved:
                    imgs=local.get('images') or []
                    if not imgs:
                        try:
                            if r.get('verId'):imgs=api.get_model_version(r['verId']).get('images') or []
                            elif r.get('modelId'):
                                versions=api.get_model(r['modelId']).get('modelVersions') or []
                                if versions:imgs=api.get_model_version(versions[0]['id']).get('images') or []
                        except Exception:imgs=[]
                    saved=self._ensure_download_preview(r['path'],{'images':imgs})
                if saved:ok+=1
                self.mm_progress["done"] += 1
            self.mm_progress["running"] = False
            self.mm_progress["result"] = ok
            self.mm_progress["msg"] = "封面下载完成"

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def mm_translate_descs(self, paths=None, retranslate=False):
        """把模型简介翻译成中文，写回详情页实际读取的元数据文件（find_info_file 同源）
        与 .json（保留英文原文，新增 description_zh 字段）。
        只翻译简介，不翻译触发词——触发词需保持英文原文用于提示词。"""
        if (getattr(self, "mm_progress", None) or {}).get("running"):
            return {"started": False, "msg": "已有模型操作正在进行，请稍后再试"}
        cfg = dict(self.cfg)
        translator.normalize_translation_settings(cfg)
        if cfg["translation_provider"] == "deepseek" and not cfg["deepseek_api_key"].strip():
            return {"started": False, "msg": "请先在「设置 → 翻译服务」填写并保存 DeepSeek API Key"}
        rows = self._selected_model_rows(paths)
        if not rows:return {"started":False,"msg":"当前选择没有可处理的模型，请刷新列表重新选择"}
        progress = self.mm_progress = {"running": True, "total": len(rows), "done": 0,
            "msg": "正在翻译简介", "result": 0, "job_id": uuid.uuid4().hex}

        def work():
            ok = 0
            no_desc = already = failed = 0
            for r in rows:
                b, _ = os.path.splitext(r["path"])
                try:
                    info_path = model_manager.find_info_file(r["path"])
                    json_path = b + ".json"
                    records = {}
                    stamps = {}
                    for target in dict.fromkeys((info_path, json_path)):
                        if target and os.path.isfile(target):
                            with open(target, "r", encoding="utf-8") as f:
                                stamps[target] = os.fstat(f.fileno()).st_mtime_ns
                                records[target] = json.load(f)
                    info = records.get(info_path, {})
                    sd = records.get(json_path, {})
                    changed = False
                    desc = info.get("description") or sd.get("description") or ""
                    zh_in_info = info.get("description_zh") or info.get("description_translated")
                    zh_in_sd = sd.get("description_zh") or sd.get("description_translated")
                    if not desc.strip():
                        no_desc += 1
                    elif zh_in_info and not retranslate:
                        already += 1
                    elif zh_in_sd and not retranslate:
                        # 详情页同源文件缺中文但 .json 已有（旧版翻译只写了 .json）→ 同步过来
                        info["description_zh"] = zh_in_sd
                        changed = True
                    elif retranslate or not translator._is_cjk(desc) or re.search(r"[\u3040-\u30ff\uac00-\ud7af]", desc):
                        zh = translator.translate(desc, cfg=cfg, strict=True, description=True)
                        if zh and zh != desc:
                            for record in (info, sd):
                                record["description_zh"] = zh
                                if "description_translated" in record:
                                    record["description_translated"] = zh
                            changed = True
                        else:
                            already += 1
                    else:
                        already += 1
                    if changed:
                        # Translation may take seconds. Never revert edits or recreate a moved file.
                        if any(os.stat(path).st_mtime_ns != stamp for path, stamp in stamps.items()):
                            raise OSError("metadata changed")
                        for path, record in records.items():
                            if record is sd and sd is not info and zh_in_sd and not retranslate:
                                continue
                            if not config._save_json_atomic(path, record):
                                raise OSError("metadata")
                        ok += 1
                except Exception:
                    failed += 1
                progress["done"] += 1
            if failed:
                msg = f"简介翻译成功 {ok}，失败 {failed}。请检查翻译服务、额度及文件写入权限"
            elif ok:
                msg = f"已翻译 {ok} 个模型的简介，原文和触发词已保留"
            elif no_desc == len(rows):
                msg = "该模型暂无简介可翻译（触发词保持英文原文，不参与翻译）"
            elif already == len(rows):
                msg = "简介已经是中文（已翻译过）"
            else:
                msg = "没有需要翻译的简介"
            progress.update(result=ok, msg=msg, running=False)

        threading.Thread(target=work, daemon=True).start()
        return {"started": True, "job_id": progress["job_id"]}

    def mm_open_site(self, path):
        r = next((x for x in self.model_rows if x["path"] == path), None)
        if not r:
            return False
        url = r.get("url") or ""
        if url:
            if posix_compat.IS_WINDOWS:
                os.startfile(url)
            else:
                posix_compat.open_url(url)
            return True
        return False

    @requires_civitai_key("dict")
    def mm_check_update(self, paths=None):
        rows = self._selected_model_rows(paths)
        if not rows:return {"started":False,"msg":"当前选择没有可处理的模型，请刷新列表重新选择"}
        rows = [r for r in rows if r.get("modelId")]
        self.mm_progress = {"running": True, "total": len(rows), "done": 0, "msg": "", "result": None}

        def work():
            api = self._new_api()
            for r in rows:
                try:
                    m = api.get_model(r["modelId"])
                    vs = m.get("modelVersions") or []
                    latest = vs[0] if vs else None
                    if latest:
                        if r.get("verId") and str(r["verId"]) != str(latest["id"]):
                            r["update"] = "有新版本"
                        else:
                            r["update"] = "已是最新"
                    else:
                        r["update"] = "未知"
                except Exception:
                    r["update"] = "查询失败"
                self.mm_progress["done"] += 1
            self.mm_progress["running"] = False
            self.mm_progress["msg"] = "更新检查完成"

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def mm_move(self, path, dest_dir):
        """把模型文件（连同 info/预览图/示例图/.images 目录等附属文件）移动到目标文件夹。
        仅允许目标位于模型管理目录内；同名冲突拒绝。"""
        try:
            if isinstance(dest_dir, (list, tuple)):
                dest_dir = dest_dir[0] if dest_dir else ""
            if not path or not os.path.exists(path):
                return {"ok": False, "msg": "模型文件不存在"}
            if not dest_dir or not os.path.isdir(dest_dir):
                return {"ok": False, "msg": "目标文件夹不存在"}
            dest_abs = os.path.abspath(dest_dir)
            roots = [os.path.abspath(r) for r in self._models_roots()]
            _ok_root = any(dest_abs.lower() == r.lower() or dest_abs.lower().startswith(r.lower() + os.sep) for r in roots)
            if not _ok_root:
                return {"ok": False, "msg": "目标不在模型管理目录内，已拒绝（可先在设置里添加该目录）"}
            src = os.path.abspath(path)
            if os.path.dirname(src) == dest_abs:
                return {"ok": False, "msg": "文件已经在该文件夹里，无需移动"}
            dst = os.path.join(dest_abs, os.path.basename(src))
            if os.path.exists(dst):
                return {"ok": False, "msg": "目标文件夹已有同名文件，已放弃（请先重命名或处理冲突）"}
            shutil.move(src, dst)
            self._relocate_model(src, dst)
            base_src, _ = os.path.splitext(src)
            base_dst, _ = os.path.splitext(dst)
            side_n = 0
            for ext in model_manager._SIDE_EXTS:
                side = base_src + ext
                if os.path.exists(side):
                    try:
                        shutil.move(side, base_dst + ext)
                        side_n += 1
                    except Exception:
                        pass
            imgs = base_src + ".images"
            if os.path.isdir(imgs):
                try:
                    shutil.move(imgs, base_dst + ".images")
                    side_n += 1
                except Exception:
                    pass
            return {"ok": True, "msg": "已移动到 " + dest_abs + ("（附属文件 %d 个）" % side_n if side_n else ""),
                    "path": dst, "side": side_n}
        except Exception as e:
            return {"ok": False, "msg": "移动失败: %s" % str(e)[:140]}

    def mm_organize(self, paths=None):
        rows = self._selected_model_rows(paths)
        if not rows:return {"started":False,"msg":"当前选择没有可处理的模型，请刷新列表重新选择"}
        rules = self.cfg.get("organize_rules") or None
        env = self.cfg.get("target_env") or ""
        mode = self.cfg.get("organize_mode") or "manual"
        if not env:
            return {"started": False, "msg": "请先在 设置 → 📂 分类规则 选择 🎯 目标环境"}
        self.mm_progress = {"running": True, "total": len(rows), "done": 0, "msg": "", "result": []}

        def work():
            for r in rows:
                try:
                    root = self._root_of(r["path"])
                    new_path, msgs = model_manager.organize_model(
                        r["path"], root, dry_run=False, rules=rules, env=env, mode=mode)
                    if new_path != r["path"]:
                        self._relocate_model(r["path"], new_path)
                    self.mm_progress["result"].append(msgs)
                except Exception as e:
                    self.mm_progress["result"].append([str(e)])
                self.mm_progress["done"] += 1
            self.mm_progress["running"] = False
            self.mm_progress["msg"] = "整理完成"

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    def save_model_info(self, path, fields=None):
        """编辑模型信息并写回 .civitai.info / .json（SD 格式同步）。
        fields: {name, trained_words, description, type, base_model, version}（均为可选）"""
        import model_manager as mm
        if not path:
            return {"ok": False, "msg": "缺少模型路径"}
        info_path = mm.find_info_file(path)
        if not info_path:
            return {"ok": False, "msg": "未找到该模型的 info 文件（可先在反向解析/下载生成）"}
        fields = fields or {}
        try:
            with open(info_path, "r", encoding="utf-8") as f:
                meta = json.load(f)
        except Exception:
            meta = {}
        changed = []
        if "name" in fields and fields["name"] is not None:
            meta["name"] = str(fields["name"]).strip()
            changed.append("模型名")
        if "trained_words" in fields and fields["trained_words"] is not None:
            raw = fields["trained_words"]
            if isinstance(raw, list):
                # 多套触发词：数组直接存（每套含逗号，不能被拆开）
                tw = [str(t).strip() for t in raw if str(t).strip()]
            else:
                tw = [t.strip() for t in str(raw).split(",") if t.strip()]
            meta["trainedWords"] = tw
            meta["trained_words"] = tw
            changed.append("触发词")
        if "description" in fields and fields["description"] is not None:
            meta["description"] = str(fields["description"])
            changed.append("简介")
        if "type" in fields and fields["type"] is not None:
            meta["type"] = str(fields["type"]).strip()
            changed.append("类型")
        if "base_model" in fields and fields["base_model"] is not None:
            meta["baseModel"] = str(fields["base_model"]).strip()
            meta["base_model"] = str(fields["base_model"]).strip()
            changed.append("基础模型")
        if "version" in fields and fields["version"] is not None:
            meta["version"] = str(fields["version"]).strip()
            changed.append("版本")
        with open(info_path, "w", encoding="utf-8", newline="") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
        # 同步 SD 格式 json（若存在）
        base, _ = os.path.splitext(path)
        sd_path = base + ".json"
        if os.path.exists(sd_path):
            try:
                with open(sd_path, "r", encoding="utf-8") as f:
                    sd = json.load(f)
            except Exception:
                sd = {}
            if "name" in meta:
                sd["name"] = meta["name"]
            if "trainedWords" in meta:
                sd["trainedWords"] = meta["trainedWords"]
                sd["trigger_words"] = meta["trainedWords"]
            if "description" in meta:
                sd["description"] = meta["description"]
            if "baseModel" in meta:
                sd["base_model"] = meta["baseModel"]
            with open(sd_path, "w", encoding="utf-8", newline="") as f:
                json.dump(sd, f, ensure_ascii=False, indent=2)
        return {"ok": True, "msg": "已更新: " + "、".join(changed) if changed else "无修改"}

    # ---------------- 自定义封面 ----------------
    def set_custom_cover(self, path, b64):
        """上传本地图片覆盖为模型封面（<模型名>.preview.png）"""
        import base64
        if not path or not b64:
            return {"ok": False, "msg": "缺少参数"}
        try:
            raw = base64.b64decode(str(b64))
        except Exception:
            return {"ok": False, "msg": "图片数据无效"}
        if len(raw) > 20 * 1048576:
            return {"ok": False, "msg": "图片过大（>20MB）"}
        base, _ = os.path.splitext(path)
        dest = base + ".preview.png"
        # 若模型旁边已有本软件管理的封面文件，直接覆盖那一张，
        # 避免留下两张互相冲突的图（find_cover 只认优先级最高的那张）。
        try:
            from PIL import Image
            import io as _io
            im = Image.open(_io.BytesIO(raw))
            im = im.convert("RGB")
            im.thumbnail((1024, 1024), Image.LANCZOS)
        except Exception as e:
            return {"ok": False, "msg": "图片处理失败: %s" % e}
        written = _write_cover_everywhere(path, im)
        im.close()
        _cover_index_forget(path)
        _cover_memory_forget(self, path)
        names = "、".join(os.path.basename(w) for w in written) or "无"
        return {"ok": True, "msg": "封面已更新（含 WebUI 预览）：" + names, "cover": written[0] if written else None}

    def mm_restore_organize(self, preview=True):
        """恢复误整理：日志反向 + 非标准目录扫描。preview=True 只列不执行。
        返回 {ok, count, items:[{src, dest, why}], msg}"""
        import model_manager as mm
        root = (self.cfg.get("models_dir") or "").strip()
        env = self.cfg.get("target_env") or ""
        if not root or not env:
            return {"ok": False, "count": 0, "items": [], "msg": "请先在设置选择 🎯 目标环境"}
        env_map = mm.ENV_DIRS.get(env) or {}
        std_dirs = set(env_map.values())

        items = []
        seen = set()

        def add_item(src, dest, why):
            if src in seen:
                return
            seen.add(src)
            items.append({"src": src, "dest": dest, "why": why})

        # 1) 日志反向恢复（organize_log.json）
        log_path = os.path.join(self._app_dir(), "organize_log.json")
        if os.path.exists(log_path):
            try:
                with open(log_path, "r", encoding="utf-8") as f:
                    logs = json.load(f)
                for entry in reversed(logs or []):
                    src = entry.get("src")
                    dest = entry.get("dest")
                    if not src or not dest:
                        continue
                    if os.path.exists(dest):
                        add_item(dest, src, "日志回退（曾从 %s 移走）" % os.path.basename(src))
            except Exception:
                pass

        # 2) 扫描非标准目录：有 info 的已知类型模型不在标准目录下（多目录各扫一遍）
        known_exts = (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".onnx", ".gguf", ".sft")
        for root in self._models_roots() or [(self.cfg.get("models_dir") or "").strip()]:
            if not root or not os.path.isdir(root):
                continue
            for dirpath, dirnames, filenames in os.walk(root):
                rel = os.path.relpath(dirpath, root)
                top = rel.split(os.sep)[0] if rel != "." else ""
                if top in std_dirs:
                    dirnames[:] = []
                    continue
                for fn in filenames:
                    if not fn.lower().endswith(known_exts):
                        continue
                    fp = os.path.join(dirpath, fn)
                    info_path = mm.find_info_file(fp)
                    if not info_path:
                        continue
                    try:
                        with open(info_path, "r", encoding="utf-8") as f:
                            meta = json.load(f)
                    except Exception:
                        continue
                    mtype = (meta.get("type") or meta.get("model_type") or "").strip()
                    tdir = env_map.get(mtype)
                    if not tdir:
                        continue
                    std_dir = os.path.join(root, tdir)
                    if os.path.normpath(dirpath).startswith(os.path.normpath(std_dir)):
                        continue
                    dest = os.path.join(std_dir, fn)
                    if os.path.exists(dest):
                        continue
                    add_item(fp, dest, "类型「%s」不在标准目录 %s/" % (mtype or "?", tdir))

        if preview:
            return {"ok": True, "count": len(items), "items": items, "msg": "预览完成"}

        # 执行：只移动，不删除
        moved = 0
        fails = []
        for it in items:
            try:
                dest_dir = os.path.dirname(it["dest"])
                os.makedirs(dest_dir, exist_ok=True)
                if os.path.exists(it["dest"]):
                    continue
                shutil.move(it["src"], it["dest"])
                self._relocate_model(it["src"], it["dest"])
                base_src, _ = os.path.splitext(it["src"])
                base_dst, _ = os.path.splitext(it["dest"])
                for ext in mm._SIDE_EXTS:
                    side = base_src + ext
                    if os.path.exists(side):
                        try:
                            shutil.move(side, base_dst + ext)
                        except Exception:
                            pass
                moved += 1
            except Exception as e:
                fails.append("%s (%s)" % (os.path.basename(it["src"]), e))
        return {"ok": True, "count": moved, "items": items,
                "msg": "已恢复 %d 个" % moved + ("；失败: " + "; ".join(fails[:5]) if fails else "")}

    def _app_dir(self):
        import config
        return config.APP_DIR

    def mm_cleanup(self, paths=None):
        rows = self._selected_model_rows(paths)
        if not rows:return {"started":False,"msg":"当前选择没有可处理的模型，请刷新列表重新选择"}
        self.mm_progress = {"running": True, "total": len(rows), "done": 0, "msg": "", "result": 0}

        def work():
            removed = 0
            for r in rows:
                try:
                    removed += model_manager.cleanup_model(r["path"])
                except Exception:
                    pass
                self.mm_progress["done"] += 1
            self.mm_progress["running"] = False
            self.mm_progress["result"] = removed
            self.mm_progress["msg"] = "清理完成（共 %d 项）" % removed

        threading.Thread(target=work, daemon=True).start()
        return {"started": True}

    # ---------------- 反向解析 ----------------
    def rp_add_paths(self, paths):
        if not isinstance(paths,list):return False
        for p in paths:
            p=self._resolve_model_path(p)
            if not p:continue
            if not any(os.path.normcase(self._resolve_model_path(r["path"]))==os.path.normcase(p) for r in self.rp_rows):
                exists=os.path.isfile(p)
                self.rp_rows.append({"path":p,"sha":"","status":"等待" if exists else "文件不存在","model":"" if exists else "文件已改名、移动或删除，请刷新模型列表后重新发送。","version":""})
        return True

    def rp_add_dir(self, d):
        files = model_manager.scan_models(d)
        self.rp_add_paths([f["path"] for f in files])
        return True

    def rp_state(self):
        return self._rp_state

    def rp_remove(self, paths):
        active=set(self._rp_state.get("active_paths") or []) if self._rp_state.get("running") else set()
        self.rp_rows = [r for r in self.rp_rows if r["path"] not in (paths or []) or r["path"] in active]
        return True

    def rp_remove_selected(self, paths):
        """Only remove list entries; never delete models or remove an active lookup."""
        if not isinstance(paths, list): return {"ok": False, "msg": "请选择列表记录"}
        with self._rp_launch_lock:
            before = len(self.rp_rows)
            active = set(self._rp_state.get("active_paths") or []) if self._rp_state.get("running") else set()
            targets = set(p for p in paths if isinstance(p, str))
            skipped = sum(r["path"] in targets and r["path"] in active for r in self.rp_rows)
            self.rp_remove(list(targets))
            return {"ok": True, "removed": before - len(self.rp_rows), "skipped": skipped,
                    "msg": "已移除 %d 条列表记录，保留 %d 条进行中的记录；模型文件不变" % (before-len(self.rp_rows), skipped)}

    def rp_clear(self):
        if self._rp_state.get("running"):return False
        self.rp_rows = []
        self._rp_state = {"running": False, "paused": False, "done": 0, "total": 0}
        return True

    def rp_get_rows(self):
        return self.rp_rows

    @requires_civitai_key("dict")
    def rp_identify_model(self, path):
        """详情入口只启动当前模型，不启动队列中其它待反查模型。"""
        if not isinstance(path,str) or not os.path.isfile(path): return {'started':False,'msg':'当前模型文件不存在'}
        with self._rp_launch_lock:
            if self._rp_state.get('running'): return {'started':False,'msg':'已有反查正在运行，请结束后再识别当前模型'}
            self.rp_add_paths([path])
            return {'started':self.rp_start([path]),'path':path,'msg':'已开始识别当前模型'}

    @requires_civitai_key("bool")
    def rp_start(self, paths=None, only_failed=False):
        with self._rp_launch_lock:
            if self._rp_state["running"]:
                return False
            if paths is not None and not isinstance(paths, list): return False
            selected = {os.path.normcase(self._resolve_model_path(p)) for p in paths if isinstance(p,str)} if paths is not None else None
            tasks = [r for r in self.rp_rows if selected is None or os.path.normcase(os.path.abspath(r['path'])) in selected]
            if only_failed:
                tasks = [r for r in tasks if re.search(r"失败|错误|未收录|文件不存在", str(r.get("status", "")))]
            if not tasks:
                return False
            self._rp_pause_ev.clear()
            self._rp_stop_ev.clear()
            self._rp_state = {"running": True, "paused": False, "done": 0, "total": len(tasks), "scope": "single" if selected is not None and len(tasks)==1 else "batch", "path": tasks[0]["path"] if len(tasks)==1 else "", "progress": 0, "msg": "等待反查", "active_paths": [r["path"] for r in tasks]}
            n = max(1, int(self.cfg.get("hash_threads", 4)))
            lock = threading.Lock()
            idx = [0]

            def worker():
                api = self._new_api()
                while True:
                    if self._rp_stop_ev.is_set():
                        return
                    if self._rp_pause_ev.is_set():
                        self._rp_state["paused"] = True
                        while self._rp_pause_ev.is_set() and not self._rp_stop_ev.is_set():
                            time.sleep(0.2)
                        self._rp_state["paused"] = False
                        if self._rp_stop_ev.is_set():
                            return
                    with lock:
                        i = idx[0]
                        idx[0] += 1
                    if i >= len(tasks):
                        return
                    r = tasks[i]
                    r["path"]=self._resolve_model_path(r["path"])
                    if not os.path.isfile(r["path"]):
                        r["status"]="文件不存在";r["model"]="文件已改名、移动或删除，请刷新模型列表后重新发送。"
                        with lock:self._rp_state["done"]+=1
                        continue
                    r["status"] = "反查中"
                    try:
                        def progress(read, total):
                            if len(tasks)==1:
                                self._rp_state['progress']=min(90,round(90*read/max(1,total)))
                                self._rp_state['msg']='正在计算哈希' if read<total else '正在查询 C站模型信息'
                        res = reverse_parse.reverse_by_hash(
                            r["path"], api, self.cfg,
                            translate_desc=bool(self.cfg.get("auto_translate", True)), progress_cb=progress,
                            cancel_ev=self._rp_stop_ev)
                        if self._rp_stop_ev.is_set() and res.get("error") == "已取消":
                            r["status"] = "已取消"
                        else:
                            r["sha"] = (res["sha256"] or "")[:16] + "…" if res["sha256"] else ""
                            if res["found"]:
                                r["status"] = "成功"
                                r["model"] = (res["model"] or {}).get("name", "")
                                r["version"] = (res["version"] or {}).get("name", "")
                                try:
                                    with open(res['info_path'],encoding='utf-8') as f: info=json.load(f)
                                    if self.cfg.get('download_cover',True):
                                        try:self._ensure_download_preview(r['path'],info)
                                        except Exception:pass  # Cover failure must not undo a successful identification.
                                    creator=info.get('creator');creator=creator.get('username','') if isinstance(creator,dict) else creator or ''
                                    version=info.get('version');version=version.get('name','') if isinstance(version,dict) else version or ''
                                    for row in self.model_rows:
                                        if os.path.normcase(os.path.abspath(row.get('path','')))==os.path.normcase(os.path.abspath(r['path'])):
                                            row.update(info=info,civitai_name=info.get('name',''),author=creator,ver=version,modelId=info.get('modelId') or info.get('id') or '',verId=info.get('versionId') or '',type=info.get('type',''),base=info.get('baseModel',''),trainedWords=info.get('trainedWords') or [])
                                except (OSError,ValueError,KeyError,TypeError): pass
                            else:
                                r["status"] = "未收录" if "404" in res.get("error", "") else "失败"
                                r["model"] = res.get("error", "")
                    except Exception as e:
                        r["status"] = "失败"
                        r["model"] = str(e)[:80]
                    with lock:
                        self._rp_state["done"] += 1

            def run_all():
                pool = [threading.Thread(target=worker, daemon=True) for _ in range(n)]
                for t in pool:
                    t.start()
                for t in pool:
                    t.join()
                self._rp_state["progress"] = 100
                self._rp_state["msg"] = "反查结束"
                self._rp_state["running"] = False

            threading.Thread(target=run_all, daemon=True).start()
            return True


    def rp_pause(self):
        if self._rp_pause_ev.is_set():
            self._rp_pause_ev.clear()
        else:
            self._rp_pause_ev.set()
        return self._rp_pause_ev.is_set()

    def rp_stop(self):
        self._rp_stop_ev.set()
        return True

    # ---------------- 测试 ----------------
    def test_api(self):
        try:
            if self.cfg.get("relay_enabled"):
                return {"ok": True, "msg": civitai_relay.check(self.cfg)}
            d = self.api._get("/models", {"limit": 1})
            return {"ok": True, "msg": "API 正常，返回模型数: %d" % len(d.get("items", []))}
        except civitai_relay.RelayError as e:
            return {"ok": False, "msg": str(e)}
        except Exception as e:
            return {"ok": False, "msg": _friendly_api_error(e)}

    def test_translation_service(self, settings=None):
        allowed = ("translation_provider", "translation_protocol", "translation_base_url", "translation_model",
                   "translation_api_key", "deepseek_api_key", "deepseek_prompt", "baidu_appid", "baidu_key")
        cfg = dict(self.cfg)
        if isinstance(settings, dict):
            cfg.update({k: str(v) for k, v in settings.items() if k in allowed})
        try:
            result = translator.translate("Hello, world.", cfg=cfg, strict=True, description=True)
            return {"ok": True, "text": result}
        except Exception:
            return {"ok": False, "error": "translation.failed"}

    def test_baidu(self):
        appid = self.cfg.get("baidu_appid", "").strip()
        key = self.cfg.get("baidu_key", "").strip()
        try:
            out = translator.baidu_translate("Hello, this is a test.", appid, key)
            return {"ok": True, "msg": "翻译结果: %s" % out}
        except Exception as e:
            return {"ok": False, "msg": str(e)}
