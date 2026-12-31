# -*- coding: utf-8 -*-
"""并发下载器：队列、断点续传、进度、SHA256 校验、任务持久化"""
import hashlib
import itertools
import json
import os
import queue
import re
import stat
import threading
import time
import uuid
import urllib.error
import urllib.request

import civitai_api
import civitai_relay
import config

CHUNK = 256 * 1024

ST_PENDING = "pending"
ST_DOWNLOADING = "downloading"
ST_RETRYING = "retrying"
ST_DONE = "done"
ST_PAUSED = "paused"
ST_ERROR = "error"
ST_CANCELED = "canceled"


class DownloadIntegrityError(Exception):
    """Do not retry a rejected response or an unsafe file operation as a network error."""


def _path_key(path):
    return os.path.normcase(os.path.abspath(path))


def _move_new(src, dest):
    """Atomic publication without overwriting a file created after our last check."""
    if os.name == "nt":
        os.rename(src, dest)  # Windows rename fails if the target exists.
    else:
        os.link(src, dest)
        os.unlink(src)


def _isolate(part, suffix):
    for n in range(1000):
        target = part + (f".{n}" if n else "") + suffix
        try:
            _move_new(part, target)
            return target
        except FileExistsError:
            continue
    raise DownloadIntegrityError("临时文件重名过多，已停止保存")


def _stamp(path):
    s = os.stat(path, follow_symlinks=False) if isinstance(path, str) else os.fstat(path.fileno())
    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1:
        raise DownloadIntegrityError("文件不是独立的普通文件，已停止写入")
    return s.st_dev, s.st_ino, s.st_mtime_ns, s.st_size


def _sha256(path, pause, cancel):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(CHUNK), b""):
            if cancel.is_set() or pause.is_set():
                return None
            h.update(block)
    return h.hexdigest()


def _names(filename, info):
    """Keep the requested name first; disambiguate before the model extension."""
    yield filename
    stem, ext = os.path.splitext(filename)
    ident = str(info.get("fileId") or info.get("version_id") or "")
    if ident.isdecimal() and len(ident) <= 20:
        yield f"{stem} ({ident}){ext}"
    for n in itertools.count(2):
        if str(n) != ident:
            yield f"{stem} ({n}){ext}"


class DownloadTask:
    def __init__(self, url, dest_dir, filename, expected_sha256="", info=None):
        self.url = url
        self.dest_dir = dest_dir
        self.filename = filename
        self.expected_sha256 = expected_sha256 or ""
        self.actual_sha256 = ""
        self.verification_status = "unverified"
        self.info = info if isinstance(info, dict) else {}
        self.status = ST_PENDING
        self.progress = 0.0          # 0-100
        self.downloaded = 0
        self.total = 0
        self.speed = 0.0
        self.error = ""
        self.id = "%d_%s" % (time.time_ns(), uuid.uuid4().hex[:12])
        self.created_at = time.time()
        self.batch_id = str(self.info.get("batch_id") or self.id)
        self.batch_started_at = self.info.get("batch_started_at") or self.created_at
        self.updated_at = self.created_at
        self.finished_at = None
        self._last_notified_status = self.status
        self._partial_path = None
        self._resume = None
        self._integrity_error = False
        self._removed = False
        self.partial_cleanup_error = ''

    @property
    def output_path(self):
        name = self.filename
        if self.verification_status == "mismatch" and "quarantine" in self.info:
            bad = self.info["quarantine"]
            if not re.fullmatch(re.escape(name) + r"\.part(?:\.[0-9]+)?\.bad", bad):
                raise ValueError("隔离文件名无效")
            name = bad
        return os.path.join(self.dest_dir, name)

    def to_dict(self):
        return {
            "id": self.id, "created_at": self.created_at, "updated_at": self.updated_at,
            "batch_id": self.batch_id, "batch_started_at": self.batch_started_at,
            "finished_at": self.finished_at, "error": self.error, "progress": self.progress,
            "url": self.url, "dest_dir": self.dest_dir, "filename": self.filename,
            "expected_sha256": self.expected_sha256, "actual_sha256": self.actual_sha256,
            "verification_status": self.verification_status, "info": self.info,
            "status": self.status, "downloaded": self.downloaded, "total": self.total,
        }

    @classmethod
    def from_dict(cls, d):
        t = cls(d.get("url", ""), d.get("dest_dir", ""), d.get("filename", ""),
                d.get("expected_sha256", ""), d.get("info", {}))
        t.status = d.get("status", ST_PENDING)
        t.actual_sha256 = str(d.get("actual_sha256") or "")
        t.verification_status = str(d.get("verification_status") or "unverified")
        # 旧版没有保存 id：稳定生成一次，重启不再产生多份相同历史。
        t.id = str(d.get("id") or "legacy_" + hashlib.sha256(
            json.dumps([t.url, t.dest_dir, t.filename], ensure_ascii=False).encode("utf-8")).hexdigest()[:24])
        t.batch_id = str(d.get("batch_id") or t.info.get("batch_id") or "")
        t.batch_started_at = d.get("batch_started_at") or t.info.get("batch_started_at") or None
        t.created_at = d.get("created_at") or None
        t.updated_at = d.get("updated_at") or t.created_at
        t.finished_at = d.get("finished_at") or None
        t.error = str(d.get("error") or "")
        t.downloaded = d.get("downloaded", 0)
        t.total = d.get("total", 0)
        t.progress = 100.0 if t.status == ST_DONE else float(d.get("progress") or (
            t.downloaded / t.total * 100 if t.total else 0))
        t._last_notified_status = t.status
        # Restored terminal records are not fresh completion events.
        t._metadata_started = t.status == ST_DONE
        if "quarantine" in t.info:
            # Reject malformed records here, before the history writer uses the path.
            _ = t.output_path
        if t.downloaded and t.dest_dir and t.status != ST_DONE and not t.info.get("quarantine"):
            t._partial_path = os.path.abspath(os.path.join(t.dest_dir, t.filename)) + '.part'
        return t


class Downloader:
    def __init__(self, cfg, on_update=None):
        self.cfg = cfg
        self.on_update = on_update          # callable(task)
        self.tasks = []                     # list[DownloadTask]
        self._lock = threading.Lock()
        self._queue = queue.Queue()
        self._pause_events = {}             # task.id -> threading.Event
        self._cancel_events = {}            # task.id -> threading.Event
        self._workers = []
        self._stop = False
        self._active = 0
        self._active_ids = set()        # 正在下载的任务 id（防止 resume/retry 双写）
        self._active_paths = {}         # Keep occupied paths even after an active task is removed.
        self._persist_lock = threading.Lock()
        self._last_persist = 0.0
        self._loaded = False
        self.history = {str(row["id"]): row for row in config.load_history()
                        if isinstance(row, dict) and row.get("id")}
        self.persistence_error = ""

    # ---------- 任务管理 ----------
    def add_task(self, task):
        with self._lock:
            # Reserve distinct known versions before either one starts. The global
            # destination may still change; the worker rechecks ownership on disk.
            if any(os.path.normcase(t.filename) == os.path.normcase(task.filename)
                   for t in self.tasks):
                self._reserve_name(task, self._resolve_dest(task), enqueue=True)
            self.tasks.append(task)
            self._pause_events[task.id] = threading.Event()
            self._cancel_events[task.id] = threading.Event()
            self._queue.put(task)
        self._notify(task)
        self._ensure_workers()

    def reorder_tasks(self, identities):
        if not isinstance(identities,list) or any(not isinstance(i,str) for i in identities) or len(set(identities))!=len(identities):return False
        with self._lock:
            by_id={t.id:t for t in self.tasks}
            if any(identity not in by_id for identity in identities):return False
            order=[by_id[i] for i in identities];picked=set(identities)
            self.tasks=order+[t for t in self.tasks if t.id not in picked]
            while True:
                try:self._queue.get_nowait()
                except queue.Empty:break
            for task in self.tasks:
                if task.status==ST_PENDING and task.id not in self._active_ids:self._queue.put(task)
        self.save_tasks();self._ensure_workers();return True

    def remove_task(self, task, cleanup_partial=True):
        with self._lock:
            if task not in self.tasks:
                return {'ok': False, 'msg': '任务已不存在'}
            self._cancel_events.setdefault(task.id, threading.Event()).set()
            task._removed = True
            task._cleanup_partial = cleanup_partial
            if task.status not in (ST_DONE, ST_ERROR, ST_CANCELED):
                task.status = ST_CANCELED
            self.tasks.remove(task)
            active = task.id in self._active_ids
            # Never drop cancellation tokens while a writer or retry wait still uses them.
            if not active:
                if cleanup_partial: self._cleanup_removed_part(task)
                self._pause_events.pop(task.id, None)
                self._cancel_events.pop(task.id, None)
        self._notify(task)
        return {'ok': True, 'msg': '任务已移除；写入停止后清理未完成 .part，模型及历史保留' if active else
                ('任务已移除；' + task.partial_cleanup_error if task.partial_cleanup_error else '任务已移除，未完成 .part 已清理或不存在；模型及历史保留')}

    def _cleanup_removed_part(self, task):
        """Called under _lock after the writer closes. Only unlink this task's owned .part."""
        path = getattr(task, '_partial_path', None)
        if not path:
            if task.dest_dir and os.path.basename(task.filename) == task.filename and os.path.isfile(os.path.join(task.dest_dir,task.filename)+'.part'):
                task.partial_cleanup_error = '临时文件无此任务的归属记录，已保留'
            return
        expected = os.path.abspath(os.path.join(task.dest_dir, task.filename)) + '.part'
        if os.path.basename(task.filename) != task.filename or os.path.normcase(path) != os.path.normcase(expected):
            task.partial_cleanup_error = '临时文件路径已变化，未删除'
            return
        norm = os.path.normcase(os.path.abspath(path[:-5]))
        for other in self.tasks:
            other_path = os.path.abspath(os.path.join(other.dest_dir or self._resolve_dest(other), other.filename))
            if os.path.normcase(other_path) == norm:
                task.partial_cleanup_error = '临时文件仍被其他任务引用，已保留'
                return
        if any(identity != task.id and value == norm for identity,value in self._active_paths.items()):
            task.partial_cleanup_error = '临时文件仍有其他写入，已保留'
            return
        try:
            if os.path.islink(path):
                task.partial_cleanup_error = '临时文件是链接，未删除'
            elif os.path.isfile(path):
                os.unlink(path)
        except OSError:
            task.partial_cleanup_error = '临时文件清理失败（占用或权限），请在所在目录核对'

    def pause_task(self, task):
        with self._lock:
            if task.status not in (ST_PENDING, ST_DOWNLOADING, ST_RETRYING):
                return
            ev = self._pause_events.get(task.id)
            if ev:
                ev.set()
            task.status = ST_PAUSED
            task.speed = 0.0
        self._notify(task)

    def resume_task(self, task):
        # 仅当没有 worker 正在写该文件时恢复，避免双写 .part
        if task.id in self._active_ids:
            return
        ev = self._pause_events.get(task.id)
        if ev:
            ev.clear()
        if task.status == ST_PAUSED:
            task.status = ST_PENDING
            self._queue.put(task)
            self._ensure_workers()
            self._notify(task)

    def retry_task(self, task):
        if task.id in self._active_ids:
            return
        task.status = ST_PENDING
        task.error = ""
        task.progress = 0.0
        task.downloaded = 0
        task.finished_at = None
        task._metadata_started = False
        ev = self._cancel_events.get(task.id)
        if ev:
            ev.clear()
        ev = self._pause_events.get(task.id)
        if ev:
            ev.clear()
        self._queue.put(task)
        self._ensure_workers()
        self._notify(task)

    def clear_finished(self):
        # 收起终态任务只清队列，历史独立保留。
        self.save_tasks()
        with self._lock:
            keep = [t for t in self.tasks if t.status in (ST_PENDING, ST_DOWNLOADING, ST_RETRYING, ST_PAUSED)]
            for t in self.tasks:
                if t not in keep:
                    self._pause_events.pop(t.id, None)
                    self._cancel_events.pop(t.id, None)
            self.tasks = keep
        self.save_tasks()

    def clear_completed(self):
        # Queue-only operation; completed files and independent history remain.
        if not self.save_tasks():return False
        with self._lock:
            done={t.id for t in self.tasks if t.status==ST_DONE}
            self.tasks=[t for t in self.tasks if t.id not in done]
            for identity in done:self._pause_events.pop(identity,None);self._cancel_events.pop(identity,None)
        return self.save_tasks()

    def save_tasks(self):
        # 先取得写锁再快照，防止较旧的快照晚写覆盖较新任务状态。
        with self._persist_lock:
            with self._lock:
                for task in self.tasks:
                    self._record_history(task)
                data = [t.to_dict() for t in self.tasks]
                history = list(self.history.values())
            ok_tasks = config.save_tasks(data)
            ok_history = config.save_history(history)
            self._last_persist = time.monotonic()
            self.persistence_error = "" if ok_tasks and ok_history else "下载记录保存失败，请检查程序目录写入权限"
            return ok_tasks and ok_history

    def load_tasks(self, resume=True):
        if self._loaded:
            return
        self._loaded = True
        seen = {t.id for t in self.tasks}
        for d in config.load_tasks():
            if not isinstance(d, dict) or not d.get("filename"):
                continue
            try:
                t = DownloadTask.from_dict(d)
            except (ValueError, TypeError):
                continue
            if t.id in seen:
                continue
            seen.add(t.id)
            if t.status in (ST_DOWNLOADING, ST_RETRYING) or (not resume and t.status == ST_PENDING):
                t.status = ST_PAUSED
            with self._lock:
                self.tasks.append(t)
                self._pause_events[t.id] = threading.Event()
                self._cancel_events[t.id] = threading.Event()
            if t.status == ST_PENDING:
                self._queue.put(t)
        self._finish_pending_partial_cleanup()
        self.save_tasks()
        if resume:
            self._ensure_workers()

    def _finish_pending_partial_cleanup(self):
        """Resume only explicitly recorded removals, never sweep old canceled/history files."""
        with self._lock:
            for row in self.history.values():
                if row.get('partial_cleanup_pending') is not True or not row.get('removed_partial_path'):
                    continue
                task = DownloadTask.from_dict(row)
                task._partial_path = row['removed_partial_path']
                self._cleanup_removed_part(task)
                row['partial_cleanup_pending'] = False
                row['partial_cleanup_error'] = task.partial_cleanup_error

    def _record_history(self, task):
        """调用时必须持有 _lock；不保存签名下载 URL 或大型元数据。"""
        if task.status not in (ST_DONE, ST_ERROR, ST_CANCELED):
            return
        previous = self.history.get(task.id, {})
        self.history[task.id] = {
            **previous,
            "id": task.id, "filename": task.filename, "dest_dir": task.dest_dir,
            "file_path": task.output_path,
            "status": task.status, "downloaded": task.downloaded, "total": task.total,
            "error": task.error, "created_at": task.created_at, "updated_at": task.updated_at,
            "finished_at": task.finished_at,
            "batch_id": task.batch_id, "batch_started_at": task.batch_started_at,
            "actual_sha256": task.actual_sha256, "expected_sha256": task.expected_sha256,
            "verification_status": task.verification_status,
            "partial_cleanup_error": task.partial_cleanup_error,
            "partial_cleanup_pending": bool(getattr(task,'_removed',False) and getattr(task,'_cleanup_partial',False) and task.id in self._active_ids),
            "removed_partial_path": task._partial_path if getattr(task,'_removed',False) and getattr(task,'_cleanup_partial',False) else None,
            "manual_binding": (task.info or {}).get("manual_binding") if
                ((task.info or {}).get("manual_binding") or {}).get('actual_sha256') == task.actual_sha256 and task.actual_sha256 else None,
            "model_id": (task.info or {}).get("model_id"),
            "version_id": (task.info or {}).get("version_id"),
            "file_id": (task.info or {}).get("fileId"),
            "modelName": (task.info or {}).get("modelName", ""),
            "versionName": (task.info or {}).get("versionName", ""),
        }

    def get_history(self):
        with self._lock:
            return sorted((dict(row) for row in self.history.values()),
                          key=lambda row: row.get("finished_at") or row.get("updated_at") or 0, reverse=True)

    def relocate(self, old_path, new_path):
        """移动/重命名后同步独立历史，即使任务早已移出队列。"""
        old = os.path.normcase(os.path.abspath(old_path))
        with self._lock:
            for task in self.tasks:
                if os.path.normcase(os.path.abspath(os.path.join(task.dest_dir, task.filename))) == old:
                    task.dest_dir, task.filename = os.path.dirname(new_path), os.path.basename(new_path)
            for row in self.history.values():
                current = row.get("file_path") or os.path.join(row.get("dest_dir", ""), row.get("filename", ""))
                if os.path.normcase(os.path.abspath(current)) == old:
                    row.update(file_path=new_path, dest_dir=os.path.dirname(new_path), filename=os.path.basename(new_path))
        self.save_tasks()

    # ---------- 内部 ----------
    def _ensure_workers(self):
        n = max(1, min(32, int(self.cfg.get("max_concurrent_downloads", 3))))
        with self._lock:
            need = n - len([w for w in self._workers if w.is_alive()])
        for _ in range(max(0, need)):
            w = threading.Thread(target=self._worker, daemon=True)
            w.start()
            self._workers.append(w)

    def _notify(self, task):
        task.updated_at = time.time()
        if task.status in (ST_DONE, ST_ERROR, ST_CANCELED) and task._last_notified_status != task.status:
            task.finished_at = task.updated_at
        task._last_notified_status = task.status
        with self._lock:
            self._record_history(task)
        if task.status != ST_DOWNLOADING or time.monotonic() - self._last_persist >= 5:
            self.save_tasks()
        if self.on_update:
            try:
                self.on_update(task)
            except Exception:
                pass

    def _resolve_dest(self, task):
        """决定任务落地目录：单独指定过的最优先；否则「当前」全局目标（含 HF 相对子目录）；
        再退回任务自带目录 → 默认下载目录。

        注意：老任务（v2.1.18 及以前）的 dest_dir 是入队时烤进去的旧全局目标，
        没有 dest_explicit 标记，所以按「当前全局目标」走 —— 用户改了目标就跟着改。"""
        info = task.info or {}
        if info.get("dest_explicit") and task.dest_dir:
            return task.dest_dir
        t = (self.cfg.get("download_target_dir") or "").strip()
        base = t if (t and os.path.isdir(t)) else ""
        if not base:
            base = (task.dest_dir or "").strip() or (self.cfg.get("download_dir") or "").strip()
        rel = (info.get("hf_rel") or "").strip().strip("/\\")
        if rel and base:
            return os.path.join(base, rel.replace("/", os.sep))
        return base or os.getcwd()

    def _worker(self):
        while not self._stop:
            try:
                task = self._queue.get(timeout=1)
            except queue.Empty:
                return
            # Claim the next ordered task atomically; queue items only wake workers.
            limited=False
            with self._lock:
                limit=max(1,min(32,int(self.cfg.get("max_concurrent_downloads",3))))
                if len(self._active_ids)>=limit:
                    self._queue.put(task);limited=True
                else:
                    wake=task
                    destination=lambda t:os.path.normcase(os.path.abspath(os.path.join(t.dest_dir if t.id in self._active_ids and t.dest_dir else self._resolve_dest(t),t.filename)))
                    occupied=set(self._active_paths.values()) | {destination(t) for t in self.tasks if t.id in self._active_ids}
                    task=next((t for t in self.tasks if t.status==ST_PENDING and t.id not in self._active_ids and not self._cancel_events.get(t.id,threading.Event()).is_set() and destination(t) not in occupied),None)
                    if task is None:
                        if any(t.status==ST_PENDING for t in self.tasks) and self._active_ids:self._queue.put(wake);limited=True
                        else:continue
                    else:
                        task._claimed_dest=self._resolve_dest(task)
                        task.dest_dir=task._claimed_dest
                        task.status=ST_DOWNLOADING
                        self._active_ids.add(task.id)
                        self._active_paths[task.id]=destination(task)
            if limited:
                time.sleep(.1);continue
            try:
                self._download_impl(task)
            finally:
                with self._lock:
                    if getattr(task,'_removed',False):
                        if getattr(task,'_cleanup_partial',False): self._cleanup_removed_part(task)
                        self._pause_events.pop(task.id,None)
                        self._cancel_events.pop(task.id,None)
                    self._active_paths.pop(task.id,None)
                    self._active_ids.discard(task.id)
                if getattr(task,'_removed',False):self._notify(task)

    def _download_impl(self, task):
        """带退避自动重试的下载包装。

        为什么需要：C 站文件要经代理节点下载，节点/线路抽风会随时掐断 TLS 连接
        （SSL EOF / 连接超时），单次失败就报错会白扔掉已经下好的几百 MB。
        只有能核实来源或最终哈希的分片才可以从断点续传。
        """
        # 落地目录在「下载开始这一刻」决定：任务没显式指定时用当前全局目标，
        # 而不是入队时的旧值 —— 否则用户入队后再选文件夹就不生效（实测踩过）。
        task.dest_dir = getattr(task,"_claimed_dest",None) or self._resolve_dest(task)
        try:
            attempts = max(0, int(self.cfg.get("download_retry", 5) or 5))
        except Exception:
            attempts = 5
        for attempt in range(attempts + 1):
            if getattr(task,'_removed',False):task.status=ST_CANCELED;task.speed=0;self._notify(task);return
            if self._cancel_events.get(task.id,threading.Event()).is_set():task.status=ST_CANCELED;task.speed=0;self._notify(task);return
            if self._pause_events.get(task.id,threading.Event()).is_set():task.status=ST_PAUSED;task.speed=0;self._notify(task);return
            task.status=ST_DOWNLOADING
            task.speed=0.0
            task.error=""
            self._notify(task)
            task._relay_wait = 0
            self._download_once(task)
            if task._integrity_error or task.status in (ST_DONE, ST_CANCELED, ST_PAUSED):
                return
            err = task.error or ""
            # 重试无意义的错误：HTTP 状态错误（403/404/416…）、C 站限制、证书错误、哈希不符
            if ((err.startswith(("HTTP ", "中转错误：")) and not task._relay_wait) or "暂不可下载" in err
                    or "SHA256 校验失败" in err or "CERTIFICATE" in err.upper()
                    or "certificate" in err):
                return
            if attempt >= attempts:
                break
            delay = task._relay_wait or min(30, 2 ** (attempt + 1))  # 2,4,8,16,30 秒
            task.status = ST_RETRYING
            task.speed = 0.0
            task.error = "网络中断，%d 秒后自动重试(%d/%d)。原始错误：%s" % (
                delay, attempt + 1, attempts, err[:100])
            self._notify(task)
            waited = 0.0
            while waited < delay:
                if self._cancel_events.get(task.id, threading.Event()).is_set():
                    task.status = ST_CANCELED
                    self._notify(task)
                    return
                if self._pause_events.get(task.id, threading.Event()).is_set():
                    task.status = ST_PAUSED
                    self._notify(task)
                    return
                time.sleep(0.25)
                waited += 0.25
        # 重试耗尽
        task.status = ST_ERROR
        task.error = ("网络中断（连接被掐断/超时，常见于代理节点不稳定）：已自动重试 %d 次仍失败。"
                      "已下载部分保留，点「重试/开始」可从断点续传。原始错误：%s"
                      % (attempts, (task.error or "")[:120]))
        self._notify(task)

    def _reserve_name(self, task, folder, enqueue=False):
        """Under _lock, reserve against queued versions or actual partial owners."""
        occupied = set()
        if enqueue:
            for other in self.tasks:
                if other.status == ST_DONE:
                    continue
                if task.expected_sha256 and other.expected_sha256:
                    different = task.expected_sha256.lower() != other.expected_sha256.lower()
                else:
                    different = task.url != other.url or task.info.get("fileId") != other.info.get("fileId")
                if different:
                    directory = other.dest_dir if other.id in self._active_ids else self._resolve_dest(other)
                    occupied.add(_path_key(os.path.join(directory, other.filename)))
        else:
            occupied.update(v for k, v in self._active_paths.items() if k != task.id)
            occupied.update(_path_key(t._partial_path[:-5]) for t in self.tasks
                            if t is not task and t._partial_path and t.status != ST_DONE)
        for name in _names(task.filename, task.info):
            if _path_key(os.path.join(folder, name)) not in occupied:
                task.filename = name
                return

    @staticmethod
    def _interrupted(task, pause, cancel):
        if cancel.is_set() or task._removed:
            task.status = ST_CANCELED
        elif pause.is_set():
            task.status = ST_PAUSED
        else:
            return False
        task.speed = 0
        return True

    def _commit_download(self, task, tmp, pause, cancel):
        """One commit barrier for complete parts, direct transfers and the relay."""
        if self._interrupted(task, pause, cancel):
            return
        stamp = _stamp(tmp)
        size = stamp[-1]
        if not size or size != task.downloaded or (task.total and size != task.total):
            raise DownloadIntegrityError("临时文件长度异常，未生成模型文件")
        expected = task.expected_sha256.strip().lower()
        if expected:
            try:
                digest = _sha256(tmp, pause, cancel)
            except OSError as e:
                raise DownloadIntegrityError("无法校验临时文件，已保留分片") from e
            if self._interrupted(task, pause, cancel):
                return
            if not digest or _stamp(tmp) != stamp:
                raise DownloadIntegrityError("校验期间文件已变化，未生成模型文件")
            task.actual_sha256 = digest
            if digest != expected:
                with self._lock:
                    if self._interrupted(task, pause, cancel):
                        return
                    bad = _isolate(tmp, ".bad")
                    task._partial_path = None
                    task.info["quarantine"] = os.path.basename(bad)
                    task.verification_status = "mismatch"
                raise DownloadIntegrityError("SHA256 校验失败，文件已隔离，未生成模型文件")
            task.verification_status = "verified"

        # Never hash a large file while holding the queue lock. Re-check both
        # identities under the lock; even an external race cannot replace a target.
        for name in _names(task.filename, task.info):
            dest = os.path.join(task.dest_dir, name)
            matched = None
            if os.path.lexists(dest):
                if not expected:
                    continue
                try:
                    before = _stamp(dest)
                    if before[-1] != size or _sha256(dest, pause, cancel) != expected:
                        if self._interrupted(task, pause, cancel):
                            return
                        continue
                    matched = before
                except (OSError, DownloadIntegrityError):
                    continue
            with self._lock:
                if self._interrupted(task, pause, cancel):
                    return
                key = _path_key(dest)
                if any(k != task.id and v == key for k, v in self._active_paths.items()):
                    continue
                if _stamp(tmp) != stamp:
                    raise DownloadIntegrityError("提交前文件已变化，已停止保存")
                if matched is not None:
                    if _stamp(dest) != matched:
                        continue
                    os.unlink(tmp)
                else:
                    try:
                        _move_new(tmp, dest)
                    except FileExistsError:
                        continue
                task.filename = name
                task._partial_path = task._resume = None
                task.total = size
                task.status = ST_DONE
                task.progress = 100.0
                task.speed = 0
                return

    def _download_once(self, task):
        """A range requires a verifiable final hash or our own unchanged, strong-ETag part."""
        task.error = task.actual_sha256 = ""
        task._integrity_error = False
        task.verification_status = "unverified"
        task.info.pop("quarantine", None)
        self._notify(task)
        cfg = dict(self.cfg)
        relay = civitai_relay.uses_relay(cfg, task.url)
        pause = self._pause_events.get(task.id, threading.Event())
        cancel = self._cancel_events.get(task.id, threading.Event())
        try:
            if self._interrupted(task, pause, cancel):
                return
            with self._lock:
                self._reserve_name(task, task.dest_dir)
                dest = os.path.join(task.dest_dir, task.filename)
                if task.id in self._active_ids:
                    self._active_paths[task.id] = _path_key(dest)
            tmp = dest + ".part"
            os.makedirs(task.dest_dir, exist_ok=True)
            part = _stamp(tmp) if os.path.lexists(tmp) else None
            offset = part[-1] if part else 0
            known_total = task.total
            if task.expected_sha256 and not re.fullmatch("[a-fA-F0-9]{64}", task.expected_sha256.strip()):
                raise DownloadIntegrityError("SHA256 无效，已停止下载")
            if offset and task.expected_sha256 and offset == known_total:
                task.downloaded = offset
                self._commit_download(task, tmp, pause, cancel)
                return

            # Validators are deliberately process-local. Never trust an orphaned
            # prefix, a weak ETag or a validator from another URL/file.
            validator = None
            prior = task._resume
            owned = prior is not None and prior[:3] == (task.url, part, known_total)
            if offset and not task.expected_sha256:
                validator = prior[3] if owned and not relay else None
                if not validator:
                    offset = 0
            if known_total and offset >= known_total:
                offset = 0
                validator = None
            task.downloaded = offset
            timeout = int(cfg.get("download_timeout", 300))
            if relay:
                response = civitai_relay.open_file(cfg, task, offset, timeout)
            else:
                headers = {"User-Agent": "Mozilla/5.0 (CivitaiFreeTool)"}
                if cfg.get("api_key"):
                    headers["Authorization"] = "Bearer " + cfg["api_key"]
                if offset:
                    headers["Range"] = "bytes=%d-" % offset
                    if validator:
                        headers["If-Range"] = validator
                req = urllib.request.Request(task.url, headers=headers)
                opener = civitai_api.build_opener(
                    cfg.get("proxy_address") if cfg.get("proxy_enabled") else None,
                    cfg.get("ssl_verify", True),
                )
                response = opener.open(req, timeout=timeout)
            with response as resp:
                content_type = (resp.headers.get("Content-Type") or "").lower()
                if "text/html" in content_type or "application/json" in content_type:
                    raise DownloadIntegrityError("暂不可下载（C 站限制 / Early Access，可能需购买或等待免费，可加入待办）")
                total = civitai_relay.file_size(resp, offset)
                etag = resp.headers.get("ETag", "")
                if resp.status == 206:
                    if (known_total and total != known_total) or (validator and validator != etag):
                        task._resume = None
                        raise DownloadIntegrityError("续传文件已变化，已停止写入")
                else:
                    offset = 0  # Full 200, including servers which ignored Range.
                    if not total and not task.expected_sha256:
                        raise DownloadIntegrityError("缺少文件大小与校验信息，已停止下载")
                if self._interrupted(task, pause, cancel):
                    return
                if part and _stamp(tmp) != part:
                    raise DownloadIntegrityError("下载前分片已变化，已停止写入")
                if not offset and part:
                    # Only discard this attempt's own superseded bytes. Repeated
                    # retries must not leave a full-size stale file on each retry.
                    if owned:
                        os.unlink(tmp)
                    else:
                        _isolate(tmp, ".stale")
                    task._partial_path = None
                task.total, task.downloaded = total, offset
                task._resume = None
                resume_tag = (not relay and not task.expected_sha256 and
                              re.fullmatch(r'"[!#-~]*"', etag))
                written = None
                try:
                    with open(tmp, "r+b" if offset else "xb") as f:
                        if offset:
                            if _stamp(f) != part:
                                raise DownloadIntegrityError("续传分片已变化，已停止写入")
                            f.seek(offset)
                        task._partial_path = os.path.abspath(tmp)
                        written = _stamp(f)[:2]
                        last, last_bytes = time.time(), offset
                        while not self._interrupted(task, pause, cancel):
                            chunk = resp.read(CHUNK)
                            if not chunk:
                                break
                            if total and task.downloaded + len(chunk) > total:
                                raise DownloadIntegrityError("下载数据超过声明长度，已停止写入")
                            f.write(chunk)
                            task.downloaded += len(chunk)
                            now = time.time()
                            if now - last >= 0.5:
                                task.speed = (task.downloaded - last_bytes) / (now - last)
                                last, last_bytes = now, task.downloaded
                            if total:
                                task.progress = min(100.0, task.downloaded * 100.0 / total)
                            self._notify(task)
                finally:
                    # Windows can defer mtime updates until the writer closes.
                    if written and 0 < task.downloaded < total:
                        current = _stamp(tmp)
                        if current[:2] == written and current[-1] == task.downloaded:
                            task._resume = (task.url, current, total, etag if resume_tag else None)
                if self._interrupted(task, pause, cancel):
                    return
                if _stamp(tmp)[:2] != written:
                    raise DownloadIntegrityError("下载期间文件已变化，未生成模型文件")
                if total and task.downloaded < total:
                    raise IOError("连接提前结束（%d / %d 字节），网络中断" % (task.downloaded, total))
            self._commit_download(task, tmp, pause, cancel)
        except DownloadIntegrityError as e:
            task.status, task.error = ST_ERROR, str(e)
            task._integrity_error = True
        except civitai_relay.RelayError as e:
            task.status = ST_ERROR
            task._relay_wait = e.retry_after
            task.error = str(e) if e.status else ("中转错误：" if relay else "下载错误：") + str(e)
            task._integrity_error = not e.status
        except urllib.error.HTTPError as e:
            task.status = ST_ERROR
            task.error = "HTTP %d: %s" % (e.code, e.reason)
        except Exception as e:
            task.status = ST_ERROR
            task.error = str(e)[:200]
        finally:
            self._notify(task)
