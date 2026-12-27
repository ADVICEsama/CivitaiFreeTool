# -*- coding: utf-8 -*-
"""CivitaiFreeTool Web 版入口（pywebview / Chromium 壳）
用法: python main_web.py  （或打包后 CivitaiFreeToolWeb.exe）"""
import os
import sys
import threading
import time

import posix_compat

_mutex_handle = None  # 单实例互斥体句柄（保持存活至进程结束）


def _app_dir_log():
    """日志/状态目录（%LOCALAPPDATA%\\CivitaiFreeToolWeb）"""
    return os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
                        "CivitaiFreeToolWeb")


def _write_app_pid():
    """把真实实例 PID 写给外部看门狗（必须在单实例检查通过后调用）。

    看门狗靠它核验宿主身份；优先保留原生实例，允许兜底时才进行恢复。"""
    try:
        d = _app_dir_log()
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "app_pid.txt"), "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    except Exception:
        pass


def _spawn_external_watchdog():
    """拉起独立进程看门狗。

    为什么必须独立进程：卡死点在 pywebview/WebView2 建窗的 .NET 互操作里，GIL 被永久占住，
    进程内所有 Python 线程（含旧版内置看门狗）都会饿死——连日志都写不出来，自愈必然失效。
    独立进程不碰 .NET；窗口等待、身份核验与可选兜底不依赖 UI 线程。"""
    try:
        import watchdog_ext
        if watchdog_ext.watchdog_alive():
            _startup_log("external watchdog already running, skip spawn")
            return
        import subprocess
        exe = sys.executable
        if getattr(sys, "frozen", False):
            args = [exe, "--watchdog", "--app-name", os.path.basename(exe)]
        else:
            args = [exe, os.path.abspath(__file__), "--watchdog", "--app-name",
                    os.path.basename(sys.executable)]
        flags = 0
        if posix_compat.IS_WINDOWS:
            flags = (getattr(subprocess, "DETACHED_PROCESS", 0)
                     | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
        # env 必须剥掉 PyInstaller 解包目录变量（_PYI_APPLICATION_HOME_DIR 等）：
        # 不剥的话看门狗会复用宿主的 _MEI 目录 —— 宿主 bootloader 清理失败弹警告框，
        # 且看门狗会把宿主目录钉住不放。
        subprocess.Popen(args, creationflags=flags, close_fds=True, env=watchdog_ext.clean_env(),
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL)
        _startup_log("external watchdog spawned: %s" % " ".join(args))
    except Exception as e:
        _startup_log("external watchdog spawn failed: %r" % (e,))


def _install_error_hooks(api=None):
    """全局异常 → error.log（主线程 + 子线程 + 未捕获异常），下次出问题有据可查"""
    def _write(where, tb_text):
        try:
            import config as _cfg
            import os as _os
            p = _os.path.join(_cfg.APP_DIR, "error.log")
            with open(p, "a", encoding="utf-8") as f:
                f.write("\n===== %s [%s] =====\n%s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), where, tb_text[:8000]))
        except Exception:
            pass

    def _hook(exc_type, exc, tb):
        import traceback
        _write("main", "".join(traceback.format_exception(exc_type, exc, tb)))
        _startup_log("UNCAUGHT: %s: %s" % (exc_type.__name__, exc))

    def _thread_hook(args):
        import traceback
        _write("thread", "".join(traceback.format_exception(args.exc_type, args.exc_value, args.exc_traceback)))

    try:
        sys.excepthook = _hook
    except Exception:
        pass
    try:
        import threading as _th
        _th.excepthook = _thread_hook
    except Exception:
        pass


def _startup_log(msg):
    """启动里程碑日志（%LOCALAPPDATA%\\CivitaiFreeToolWeb\\startup.log）。
    用于定位「有后台无前台」类启动卡死：写出每个启动步骤，卡在哪一目了然。"""
    try:
        d = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
                         "CivitaiFreeToolWeb")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "startup.log"), "a", encoding="utf-8") as f:
            f.write("%s [%d] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), os.getpid(), msg))
    except Exception:
        pass


def _app_dir():
    """PyInstaller 打包后 web 资源在 _MEIPASS；源码运行用脚本所在目录"""
    if getattr(sys, "frozen", False):
        return sys._MEIPASS
    return os.path.dirname(os.path.abspath(__file__))


def _rm_lock(lock_dir):
    try:
        os.rmdir(lock_dir)
    except Exception:
        pass


def _kill_by_name():
    """结束其它 CivitaiFreeToolWeb 进程（不含自己）。用于「已有实例卡死 → 用户确认重启」场景。"""
    try:
        import subprocess
        me = os.getpid()
        ps = ("Get-Process CivitaiFreeToolWeb -ErrorAction SilentlyContinue | "
              "Where-Object { $_.Id -ne %d } | Stop-Process -Force" % me)
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, timeout=25,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        time.sleep(1.0)
    except Exception:
        pass



def _window_api():
    import ctypes
    from ctypes import wintypes
    u = ctypes.windll.user32
    u.EnumWindows.argtypes = [ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM), wintypes.LPARAM]
    u.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    u.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    u.IsWindowVisible.argtypes = [wintypes.HWND]
    u.ShowWindowAsync.argtypes = [wintypes.HWND, ctypes.c_int]
    u.SetForegroundWindow.argtypes = [wintypes.HWND]
    return u


def _native_windows_for_pid(pid):
    """Only the verified instance's main window, including a hidden one."""
    import ctypes
    from ctypes import wintypes
    u = _window_api()
    found = []
    def collect(hwnd, _):
        owner = wintypes.DWORD()
        u.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            title = ctypes.create_unicode_buffer(256)
            u.GetWindowTextW(hwnd, title, len(title))
            if title.value == "CivitaiFreeTool":
                found.append({"handle": hwnd, "visible": bool(u.IsWindowVisible(hwnd))})
        return True
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)(collect)
    u.EnumWindows(callback, 0)
    return found


def _activate_native_pid(pid):
    try:
        windows = _native_windows_for_pid(pid)
        if len(windows) != 1:
            return False
        u = _window_api()
        handle = windows[0]["handle"]
        u.ShowWindowAsync(handle, 9)  # SW_RESTORE, posted without blocking another UI thread.
        for _ in range(10):
            if u.IsWindowVisible(handle):
                u.SetForegroundWindow(handle)
                return True
            time.sleep(.05)
    except Exception:
        pass
    return False


def _activate_existing_instance():
    """Never activate a file manager by title or silently switch a native app to browser."""
    try:
        import watchdog_ext as wd
        pid = wd.read_app_pid()
        if not pid or not wd._app_pid_matches(pid, os.path.basename(sys.executable).lower()):
            return False
        if _activate_native_pid(pid):
            _startup_log("existing native window restored (pid %s)" % pid)
            return True
        health = wd._app_health()
        if not wd._health_matches_pid(health, pid):
            return False
        if health.get("mode") == "browser":
            import webbrowser
            webbrowser.open("http://127.0.0.1:47531/")
            return True
        _startup_log("existing native instance still starting; no browser opened")
        return True  # Keep its downloads and startup intact.
    except Exception:
        return False


def _reveal_initial_window(window):
    """A launcher can request SW_HIDE even though WebView's shown event has fired."""
    if not posix_compat.IS_WINDOWS:
        return True
    try:
        if not _self_visible_window():
            window.show()
        visible = _self_visible_window()
        _startup_log("native visibility verified: %s" % visible)
        return visible
    except Exception as error:
        _startup_log("native show failed: %s" % type(error).__name__)
        return False


def _single_instance():
    """单实例保护：已有实例运行时，激活其主窗口并让新进程退出。

    必须在任何重量级导入（pywebview/pythonnet/WebView2）之前调用：
    若启动中途卡住，后续双击也会先走到这里并直接退出，
    从而彻底杜绝「打开很多后台进程却没有前端窗口」的叠加问题。
    返回 True 表示当前进程是唯一实例，可继续启动。"""
    MUTEX_NAME = "CivitaiFreeToolWeb_SingleInstance"
    global _mutex_handle
    if posix_compat.IS_WINDOWS:
        import ctypes
        from ctypes import wintypes
        k = ctypes.windll.kernel32
        k.OpenMutexW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
        k.OpenMutexW.restype = wintypes.HANDLE
        k.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
        k.CreateMutexW.restype = wintypes.HANDLE
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        # 打开已有互斥体：存在 = 已有实例在运行（Global 优先，回退 Local）
        for scope in ("Global\\", "Local\\"):
            h = k.OpenMutexW(wintypes.DWORD(0x001F0001), False, scope + MUTEX_NAME)  # MUTEX_ALL_ACCESS
            if h:
                # 已有实例：优先让其界面出现——
                # 1) 窗口模式：激活它的主窗口；
                # 2) 浏览器模式（没有原生窗口）：探一次后端，能应答就把浏览器界面打开（用户双击就该看到界面）；
                # 3) 后端无响应（卡死）：弹窗问要不要结束它再启动。
                activated = _activate_existing_instance()
                if not activated:
                    try:
                        import ctypes
                        MB_YESNO, MB_ICONWARNING, IDYES = 0x4, 0x30, 6
                        ans = ctypes.windll.user32.MessageBoxW(
                            None,
                            "CivitaiFreeTool 已有一个实例在运行，但它的界面没有响应（可能卡住了）。\n\n"
                            "点「是」＝结束那个无响应的实例并重新启动；\n"
                            "点「否」＝什么都不做（可以自己开任务管理器结束它）。",
                            "CivitaiFreeTool", MB_YESNO | MB_ICONWARNING)
                        if ans == IDYES:
                            k.CloseHandle(h)
                            _kill_by_name()
                            time.sleep(1.5)
                            return True          # 继续启动（自己成为唯一实例）
                    except Exception:
                        pass
                k.CloseHandle(h)
                return False
        # 句柄必须保持存活至进程结束，互斥体才会持续存在
        for scope in ("Global\\", "Local\\"):
            h = k.CreateMutexW(None, False, scope + MUTEX_NAME)
            if h:
                _mutex_handle = h
                return True
        # 两个命名空间都创建失败时放行（尽力而为，不再阻塞启动）
        return True
    # Linux/macOS：锁文件（fcntl 不可用时用原子目录锁 + PID 过期检测）
    import tempfile
    lock_dir = os.path.join(tempfile.gettempdir(), "civitai_free_tool_web.lock")
    try:
        os.mkdir(lock_dir)
        try:
            with open(os.path.join(lock_dir, "pid"), "w", encoding="utf-8") as f:
                f.write(str(os.getpid()))
        except Exception:
            pass
        # 正常退出时清理锁目录（崩溃残留由 PID 检测接管）
        import atexit
        atexit.register(lambda: _rm_lock(lock_dir))
        return True
    except FileExistsError:
        # 已有锁：检查 PID 是否还活着（残留锁则接管）
        try:
            with open(os.path.join(lock_dir, "pid"), "r", encoding="utf-8") as f:
                old = int(f.read().strip() or "0")
            import subprocess
            if old and subprocess.run(["kill", "-0", str(old)],
                                      stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL).returncode != 0:
                try:
                    os.rmdir(lock_dir)
                except Exception:
                    pass
                return True
        except Exception:
            pass
        return False


def _webview_gpu_arguments(extra, disable_gpu):
    """Keep compositing accelerated, but avoid WebView2 cold GPU raster stalls."""
    flags = set(extra.split())
    if "--disable-gpu" in flags:
        return extra
    if disable_gpu:
        return (extra + " --disable-gpu").strip()
    # Never override custom raster/Canvas/Skia settings. Keep the original
    # argument string intact (e.g. a quoted path may contain spaces).
    if flags.intersection(("--enable-gpu-rasterization", "--force-gpu-rasterization")):
        return extra
    additions = []
    if "--disable-gpu-rasterization" not in flags:
        additions.append("--disable-gpu-rasterization")
    # Fresh WebView2 profiles pay a GPU pipeline compilation cost during the
    # first Canvas2D paints. Keep GPU compositing, pixel ratio and frame policy.
    if not any("graphite" in arg.lower() or "accelerated-2d-canvas" in arg for arg in flags):
        additions.extend(("--disable-skia-graphite", "--disable-accelerated-2d-canvas"))
    return " ".join([extra, *additions]).strip()


def _warm_form_fonts(ready):
    """Overlap GDI+ first use with CLR startup. No control or selected font changes."""
    import ctypes as ct

    class Startup(ct.Structure):
        _fields_ = [('version', ct.c_uint32), ('callback', ct.c_void_p),
                    ('no_thread', ct.c_int), ('no_codecs', ct.c_int)]

    try:
        gdip = ct.WinDLL('gdiplus.dll', winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
        token, family = ct.c_size_t(), ct.c_void_p()
        gdip.GdiplusStartup.argtypes = [ct.POINTER(ct.c_size_t), ct.POINTER(Startup), ct.c_void_p]
        gdip.GdiplusShutdown.argtypes = [ct.c_size_t]
        gdip.GdiplusShutdown.restype = None
        gdip.GdipGetGenericFontFamilySansSerif.argtypes = [ct.POINTER(ct.c_void_p)]
        gdip.GdipDeleteFontFamily.argtypes = [ct.c_void_p]
        if gdip.GdiplusStartup(ct.byref(token), ct.byref(Startup(1)), None):
            return
        try:
            if gdip.GdipGetGenericFontFamilySansSerif(ct.byref(family)) == 0:
                gdip.GdipDeleteFontFamily(family)
                # Keep our session alive until WinForms has its own GDI+ token.
                # Never make the UI wait for this optional worker.
                ready.wait(10)
        finally:
            gdip.GdiplusShutdown(token)
    except (AttributeError, OSError, ct.ArgumentError):
        pass  # Optional; System.Drawing can initialize as usual.


def _configure_local_webview(window):
    """Avoid forwarding every file:// asset's HTTP headers through Python.

    This runs on the WinForms STA before Show. Leave pywebview's normal setup
    untouched on other renderers or if the app has a network event listener.
    """
    def attach():
        browser = getattr(getattr(window, 'native', None), 'browser', None)
        control = getattr(browser, 'webview', None)
        if control is None or not hasattr(browser, 'on_web_resource_response'):
            return

        def initialized(sender, args):
            try:
                if not args.IsSuccess or len(window.events.request_sent) or len(window.events.response_received):
                    return
                from Microsoft.Web.WebView2.Core import CoreWebView2WebResourceContext
                core = sender.CoreWebView2
                core.RemoveWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All)
                core.WebResourceResponseReceived -= browser.on_web_resource_response
                _startup_log("native local resources ready")
            except Exception as exc:
                _startup_log("native resource optimization unavailable: " + type(exc).__name__)

        if hasattr(control, 'CoreWebView2InitializationCompleted'):
            control.CoreWebView2InitializationCompleted += initialized

    if hasattr(window.events, 'before_show'):
        window.events.before_show += attach


def _webview_storage_path():
    """WebView2 用户数据目录：每次启动用独立目录（%LOCALAPPDATA%\\CivitaiFreeToolWeb\\wv2\\<pid>）。

    为什么不用固定目录：
    - pywebview 默认 private_mode=True，退出时会把数据目录整目录删除——固定目录没有持久化收益；
    - 固定目录会被残留/并发的浏览器进程锁住（WebView2 单例锁），环境初始化直接卡死，
      这正是「有后台无前台」间歇性出现的元凶之一；
    - 按 PID 独立目录彻底消除跨实例/跨会话锁争用，退出由 webview 自动清理。
    顺带清理 7 天前的过期残留目录。失败返回 None → 回退 pywebview 默认（临时目录）。"""
    try:
        base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
        root = os.path.join(base, "CivitaiFreeToolWeb", "wv2")
        os.makedirs(root, exist_ok=True)
        # 清理残留：目录名 wv2_<pid> —— 对应进程已退出（或超过 7 天）就删掉。
        # 历史教训：只按「7 天前」清理会攒下几十个目录（每次启动一个，实例退出后目录还在），
        # 实测攒到 50 个，既占空间又拖慢 WebView2 初始化。
        try:
            cur = "wv2_%d" % os.getpid()
            for name in os.listdir(root):
                d = os.path.join(root, name)
                try:
                    if not os.path.isdir(d) or name == cur:
                        continue
                    pid = int(name.split("_", 1)[1]) if "_" in name else 0
                    alive = False
                    if pid:
                        try:
                            import ctypes
                            h = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)   # QUERY_LIMITED_INFORMATION
                            alive = bool(h)
                            if h:
                                ctypes.windll.kernel32.CloseHandle(h)
                        except Exception:
                            alive = True              # 判断不了就别删
                    old = (time.time() - os.path.getmtime(d)) > 7 * 86400
                    if (not alive) or old:
                        import shutil
                        shutil.rmtree(d, ignore_errors=True)
                except Exception:
                    pass
        except Exception:
            pass
        p = os.path.join(root, "wv2_%d" % os.getpid())
        os.makedirs(p, exist_ok=True)
        if not os.access(p, os.W_OK):
            return None
        return p
    except Exception:
        return None


def _self_visible_window():
    """当前进程是否有可见顶层窗口（ctypes EnumWindows，失败返回 False）"""
    try:
        return any(w["visible"] for w in _native_windows_for_pid(os.getpid()))
    except Exception:
        return False


def _show_startup_fail_msg():
    """启动失败提示框（原生 MessageBox，双保险：正常应该由自家窗口兜底）"""
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(
            0,
            "CivitaiFreeTool 窗口启动超时（WebView2 初始化卡住）。\n\n"
            "已自动尝试重启一次仍未成功，请按以下步骤处理：\n"
            "1. 任务管理器结束所有 CivitaiFreeToolWeb.exe 和 msedgewebview2.exe\n"
            "2. 关闭正在使用 WebView2 的程序（如游戏串流/搜索类软件）后重试\n"
            "3. 若仍失败，重启电脑后再试\n\n"
            "启动日志：%LOCALAPPDATA%\\CivitaiFreeToolWeb\\startup.log",
            "CivitaiFreeTool 启动失败", 0x10)
    except Exception:
        pass


def _watchdog_log_only():
    """进程内窗口观察者（**只记录，不重启**）。

    重启职责已交给独立进程看门狗（watchdog_ext）：建窗死锁会把 GIL 占死，
    本线程连日志都可能写不出来，留在进程内做重启毫无意义。此处仅用于健康时的里程碑记录。"""
    deadline = time.time() + 120      # WebView2 初始化实测 15~30s，给足时间只做记录（不再影响判定）
    while time.time() < deadline:
        time.sleep(2)
        if _self_visible_window():
            _startup_log("in-process observer: window visible, ok")
            try:
                import browser_bridge
                browser_bridge.set_ui_state(mode="window", window=True)
            except Exception:
                pass
            return
    _startup_log("in-process observer: window NOT visible after 120s (external watchdog owns recovery)")


def _tray_icon(api, url):
    """浏览器模式：托盘图标（打开界面 / 打开下载文件夹 / 退出软件）"""
    try:
        import pystray
        from PIL import Image
        try:
            img = Image.open(os.path.join(_app_dir(), "web", "favicon.ico"))
        except Exception:
            img = Image.new("RGBA", (64, 64), (40, 44, 52, 255))

        def _open(icon=None, item=None):
            try:
                import webbrowser
                webbrowser.open(url)
            except Exception:
                pass

        def _open_dl(icon=None, item=None):
            try:
                d = (api.cfg.get("download_dir") or "").strip()
                if d and os.path.isdir(d):
                    os.startfile(d)
            except Exception:
                pass

        def _quit(icon=None, item=None):
            _startup_log("browser mode: tray quit")
            try:
                api.dl.save_tasks()
            except Exception:
                pass
            try:
                icon.stop()
            except Exception:
                pass
            os._exit(0)

        menu = pystray.Menu(
            pystray.MenuItem("打开界面", _open, default=True),
            pystray.MenuItem("打开下载文件夹", _open_dl),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("退出软件", _quit),
        )
        icon = pystray.Icon("CivitaiFreeTool", img, "CivitaiFreeTool（浏览器模式运行中）", menu)
        threading.Thread(target=icon.run, daemon=True).start()
        _startup_log("browser mode: tray ok")
        return True
    except Exception as e:
        _startup_log("browser mode: tray failed %r" % (e,))
        return False


def _activate_browser_ui(api):
    """原地切换显示器：仅打开浏览器，不杀宿主、不重建 Downloader。"""
    import browser_bridge
    import webbrowser
    browser_bridge.set_api(api, os.path.join(_app_dir(), "web"))
    browser_bridge.set_ui_state(mode="browser", window=False)
    url = "http://127.0.0.1:%d/" % (browser_bridge.port() or browser_bridge.DEFAULT_PORT)
    if api.cfg.get("tray_icon", True) and not getattr(api, "_browser_tray_started", False):
        api._browser_tray_started = _tray_icon(api, url)
    if not getattr(api, "_browser_ui_opened", False):
        if not os.environ.get("CFT_NO_BROWSER_OPEN"):
            webbrowser.open(url)
        api._browser_ui_opened = True
        _watch_page_close(api)
    _startup_log("browser fallback: switched UI in-place; download backend preserved")
    return {"ok": True, "pid": os.getpid(), "url": url, "backend_preserved": True}


def _watch_page_close(api):
    """浏览器模式：开着「关页面后自动退出」时，页面心跳消失且没有下载在跑 → 退出"""
    if not api.cfg.get("exit_when_page_closed", False):
        return
    import browser_bridge   # 本地导入：与窗口模式共享同一套桥服务
    # 时间参数（测试可用环境变量压缩，正式默认：20s 启动宽限 / 8s 静默判定 / 8s 确认）
    grace = float(os.environ.get("CFT_PAGE_CLOSE_GRACE") or 20)
    silence = float(os.environ.get("CFT_PAGE_CLOSE_SILENCE") or 8)
    confirm = float(os.environ.get("CFT_PAGE_CLOSE_CONFIRM") or 8)

    def work():
        time.sleep(grace)      # 启动宽限：浏览器还在打开、首屏还没发请求
        idle_since = 0.0
        while True:
            time.sleep(1)
            if browser_bridge.page_alive(silence):
                idle_since = 0.0
                continue
            # 有任务正在下载就先不退（否则等于关页面掐断下载）
            busy = any(getattr(t, "status", "") == "downloading" for t in api.dl.tasks)
            if busy:
                idle_since = 0.0
                continue
            if idle_since == 0.0:
                idle_since = time.time()
            elif time.time() - idle_since > confirm:
                _startup_log("browser mode: page closed and idle -> exit")
                os._exit(0)

    threading.Thread(target=work, daemon=True).start()


def _browser_mode():
    """浏览器模式（A/C 方案）：后端常驻 + 系统浏览器显示界面。

    与窗口模式的唯一区别是「显示器」：界面文件由本机 127.0.0.1 的桥服务提供，
    前端通过 /api/rpc 调同一套 Api 方法（web/app.js 顶部的 shim）。
    好处：界面卡死/崩溃不拖死下载任务（刷新或重开页面即可），启动也不再解 63MB 包建窗。
    """
    import webbrowser
    import webui
    import browser_bridge
    _startup_log("browser mode: start")
    try:
        import browser_bridge
        browser_bridge.set_ui_state(mode="browser", window=False)
    except Exception:
        pass
    if not _single_instance():
        try:
            webbrowser.open("http://127.0.0.1:%d/" % browser_bridge.DEFAULT_PORT)
        except Exception:
            pass
        os._exit(0)
    _startup_log("browser mode: single-instance ok")
    _write_app_pid()
    api = webui.Api()
    _install_error_hooks(api)
    web_root = os.path.join(_app_dir(), "web")
    browser_bridge.set_api(api, web_root)
    port = browser_bridge.port() or browser_bridge.DEFAULT_PORT
    url = "http://127.0.0.1:%d/" % port
    _startup_log("browser mode: ui at %s" % url)
    if os.environ.get("CFT_NO_BROWSER_OPEN"):
        _startup_log("browser mode: CFT_NO_BROWSER_OPEN set, skip opening browser")
    else:
        try:
            webbrowser.open(url)
        except Exception as e:
            _startup_log("browser mode: open browser failed %r" % (e,))
    if api.cfg.get("tray_icon", True):
        _tray_icon(api, url)
    _watch_page_close(api)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        _startup_log("browser mode: interrupted, exit")


def _launch_ui_mode(argv, cfg):
    """正常启动遵循保存的偏好；显式 CLI 参数仅用于用户主动强制模式。"""
    if '--browser' in argv:return 'browser'
    if '--window' in argv:return 'window'
    return 'browser' if cfg.get('ui_mode')=='browser' else 'window'


def main():
    # 外部看门狗模式：必须在**任何重量级导入（pywebview/clr/pythonnet）之前**分流，
    # 保证看门狗进程完全不碰 .NET（那些东西正是会把 GIL 弄死的元凶）。
    if "--watchdog" in sys.argv:
        import watchdog_ext
        return watchdog_ext.main([a for a in sys.argv[1:] if a != "--watchdog"])

    # 界面模式路由：设置里选「浏览器」、或命令行 --browser 强制；--window 强制窗口
    try:
        import config
        _cfg = config.load()
    except Exception:
        _cfg = {}
    if _launch_ui_mode(sys.argv,_cfg)=='browser':
        return _browser_mode()

    _startup_log("start: begin")
    if not _single_instance():
        print("CivitaiFreeTool 已在运行，本次启动自动退出（已激活已有窗口）", file=sys.stderr)
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
        # os._exit：跳过 Python 完整收尾（pythonnet/CLR 卸载等），让第二实例瞬间消失，
        # 避免 bootloader 父进程长时间残留造成「很多后台进程」的观感。
        # 此处无任何需要清理的状态（互斥体句柄由系统在进程退出时释放）。
        os._exit(0)
    _startup_log("single-instance ok")
    # 单实例确认后才写 PID / 拉看门狗：第二实例（秒退）绝不能覆盖 app_pid.txt，
    # 否则看门狗会误判宿主已死。
    _write_app_pid()
    if posix_compat.IS_WINDOWS:
        form_ready = threading.Event()
        threading.Thread(target=_warm_form_fonts, args=(form_ready,),
                         name='cft-form-fonts', daemon=True).start()
    _spawn_external_watchdog()

    def prepare_backend():
        if posix_compat.IS_WINDOWS:
            # pywebview selects its GUI via platform.system(). Populate the
            # Windows platform cache off the critical path, alongside CLR.
            import platform
            platform.system()
        import webui
        _startup_log("imports ok")
        api = webui.Api()
        if posix_compat.IS_WINDOWS:
            # Local discovery needs neither WinForms nor the WebView. Keep
            # the foreground thread free to finish setting up the window.
            try:
                api._start_initial_inventory()
            except Exception as exc:
                _startup_log("initial inventory unavailable: " + type(exc).__name__)
        return api

    BASE_DIR = _app_dir()
    INDEX = os.path.join(BASE_DIR, "web", "index.html")
    if posix_compat.IS_WINDOWS:
        # An ordinary path makes pywebview start a second HTTP server. Its
        # page is mistaken for browser mode and races the native JS bridge.
        from pathlib import Path
        INDEX = Path(INDEX).resolve().as_uri()

    def set_window_icon():
        """设置窗口标题栏图标（WinForms 原生方式，失败静默）"""
        try:
            icon_path = os.path.join(BASE_DIR, "web", "favicon.ico")
            if not os.path.exists(icon_path):
                return
            import clr
            from System.Drawing import Icon
            for w in webview.windows:
                form = getattr(w, "native", None)
                if form is None:
                    continue
                f = form.FindForm() if hasattr(form, "FindForm") else form
                if f is not None:
                    # 只在窗口显示后向 UI 线程投递，不从启动后台线程直接访问 WinForms。
                    from System import Action
                    def apply_icon(form=f):
                        form.Icon = Icon(icon_path)
                    f.BeginInvoke(Action(apply_icon))
        except Exception:
            pass

    def _check_qt_backend():
        """非 Windows：pywebview Qt 后端需要 qtpy + QtWebEngine 绑定。
        缺失时提前给出安装指引，而不是让 pywebview 抛裸 traceback。"""
        try:
            from qtpy import QtWebEngineWidgets  # noqa: F401
        except Exception as e:
            print("=" * 60, file=sys.stderr)
            print("Qt 后端不可用：pywebview gui='qt' 需要 qtpy + QtWebEngine", file=sys.stderr)
            print("当前错误: %r" % (e,), file=sys.stderr)
            print("安装方法（任选其一）:", file=sys.stderr)
            print("  Arch:   sudo pacman -S pyside6 qt6-webengine python-qtpy", file=sys.stderr)
            print("  pip:    pip install PySide6 qtpy   (PySide6 自带 WebEngine)", file=sys.stderr)
            print("  其他发行版: 安装 PySide6/PyQt6 及其 WebEngine 组件 + qtpy", file=sys.stderr)
            print("=" * 60, file=sys.stderr)
            sys.exit(1)

    if posix_compat.IS_WINDOWS:
        # The watcher and single-instance guard must be active before loading CLR.
        # Keep CLR / WinForms on this thread. Backend imports, local history and
        # cleanup of old WebView profiles can proceed while the runtime starts.
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=2, thread_name_prefix="cft-init") as pool:
            backend = pool.submit(prepare_backend)
            storage = pool.submit(_webview_storage_path)
            try:
                import clr  # noqa: F401
            except Exception:
                # pywebview chooses its fallback runtime during GUI startup.
                pass
            api = backend.result()
            sp = storage.result()
    else:
        api = prepare_backend()
    import webview
    _startup_log("Api() ok")
    import browser_bridge
    browser_bridge.set_api(api, os.path.join(BASE_DIR, "web"))
    api._browser_ui_handler = lambda: _activate_browser_ui(api)
    from window_appearance import WindowAppearance, effective_appearance_options
    initial_appearance = effective_appearance_options({
        "mode": api.cfg.get("window_appearance", "theme"),
        "theme": api.cfg.get("theme"),
        "integrated": api.cfg.get("integrated_titlebar", True),
    })
    webview.settings["DRAG_REGION_DIRECT_TARGET_ONLY"] = True
    window = webview.create_window(
        "CivitaiFreeTool",
        url=INDEX,
        js_api=api,
        width=1280,
        height=820,
        min_size=(460, 480),
        background_color="#1c1c1e",
        easy_drag=False,  # 只允许显式拖动区；全窗 easy_drag 会抢走 select/字体菜单的鼠标。
        frameless=bool(initial_appearance["integrated"]) and initial_appearance["mode"] not in ("system","external"),
    )
    window_appearance = WindowAppearance(window)
    api._window_appearance_handler = window_appearance.request
    api._window_appearance_controller = window_appearance
    from download_hud import DownloadHud
    api._download_hud = DownloadHud(api, window, BASE_DIR)
    window.events.closed += api._download_hud.close
    # Linux: force the Qt backend (QWebEngineView + QWebChannel, PySide6/PyQt6
    # bindings via qtpy). Best fit for KDE Plasma; GTK stack not needed.
    # Windows keeps the default EdgeChromium (WebView2) backend.
    start_kwargs = {}
    if not posix_compat.IS_WINDOWS:
        start_kwargs["gui"] = "qt"
        _check_qt_backend()
    else:
        start_kwargs["gui"] = "edgechromium"
        _configure_local_webview(window)
        # 避免页面和 Canvas2D 首次绘制时等待图形管线编译。
        # 不关闭 GPU 合成；完整软件模式仍只由设置或用户环境变量启用。
        disable_gpu = bool(api.cfg.get("webview_disable_gpu")) or os.environ.get("CFT_WV_DISABLE_GPU") == "1"
        try:
            extra = os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "").strip()
            new_extra = _webview_gpu_arguments(extra, disable_gpu)
            if "--disable-gpu" in new_extra.split():
                _startup_log("webview: --disable-gpu (software rendering, per settings/env)")
            elif "--disable-gpu-rasterization" in new_extra:
                _startup_log("webview: CPU rasterization, GPU compositing allowed")
            if new_extra:
                os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = new_extra
            elif "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS" in os.environ:
                os.environ.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
        except Exception:
            pass
        if sp:
            start_kwargs["storage_path"] = sp
    _startup_log("create_window ok, storage=%s" % (start_kwargs.get("storage_path") or "default"))
    # 关窗行为：设置 close_action = exit（默认退出）/ minimize（最小化到任务栏，不退出）
    try:
        def _on_closing():
            if getattr(api, '_settings_dirty', False):
                def confirm_settings_close():
                    try: window.evaluate_js("window.requestSettingsClose && window.requestSettingsClose()")
                    except Exception: _startup_log("settings close confirmation unavailable; close deferred")
                threading.Thread(target=confirm_settings_close,daemon=True).start()
                return False
            if getattr(api,"_storage_migrating",False):
                _startup_log("close deferred: data migration running")
                return False
            try:
                import config as _cfgmod
                act = (_cfgmod.load().get("close_action") or "exit").strip()
            except Exception:
                act = "exit"
            if act == "minimize":
                try:
                    window.minimize()
                except Exception:
                    pass
                _startup_log("close: minimize to taskbar (close_action=minimize)")
                return False          # 阻止真正关闭
            _startup_log("close: exit (close_action=exit)")
            return True
        window.events.closing += _on_closing
    except Exception as e:
        _startup_log("close handler failed: %r" % (e,))
    # 进程内观察者：只记录窗口里程碑（重启已由独立进程看门狗负责——建窗死锁会饿死本线程）
    threading.Thread(target=_watchdog_log_only, daemon=True).start()
    def after_shown():
        if posix_compat.IS_WINDOWS:
            form_ready.set()
        _startup_log("native window shown")
        browser_bridge.set_ui_state(mode="window", window=_self_visible_window())
        window_appearance.request({"mode": api.cfg.get("window_appearance", "theme"), "theme": api.cfg.get("theme"), "integrated": api.cfg.get("integrated_titlebar", True)})
        set_window_icon()
    window.events.shown += after_shown
    initial_load = [True]
    def after_loaded():
        if initial_load[0]:
            initial_load[0] = False
            _reveal_initial_window(window)
            if posix_compat.IS_WINDOWS and api.cfg.get("download_hud_enabled"):
                api._download_hud.show()
        _startup_log("native page loaded")
        browser_bridge.set_ui_state(loaded=True, window=_self_visible_window() if posix_compat.IS_WINDOWS else True)
    window.events.loaded += after_loaded
    webview.start(
        debug=False,
        **start_kwargs,
    )
    _startup_log("app exited")


def verify_bundle(output_path):
    """Offline release self-check. Does not create Api, windows, queues or watchdogs."""
    import hashlib
    import importlib
    import json
    from pathlib import Path

    root = Path(getattr(sys, '_MEIPASS', Path(__file__).resolve().parent))
    report = {'ok': False, 'frozen': bool(getattr(sys, 'frozen', False))}
    try:
        for module in ('webview', 'PIL.Image', 'clr', 'pystray', 'webui'):
            importlib.import_module(module)
        import ssl
        import civitai_api
        # Importing ssl alone does not exercise SSLContext runtime file dependencies.
        # This stays offline but follows the same initialization path as Api._new_api.
        context = ssl.create_default_context()
        if context.verify_mode != ssl.CERT_REQUIRED or not context.check_hostname:
            raise RuntimeError('Strict TLS verification was not enabled')
        for proxy in (None, 'http://127.0.0.1:9'):
            client = civitai_api.CivitaiAPI(proxy=proxy, verify=True)
            if not any(isinstance(h, __import__('urllib.request', fromlist=['HTTPSHandler']).HTTPSHandler) for h in client.opener.handlers):
                raise RuntimeError('HTTPS handler unavailable')
        report['tls_context_initialized'] = True
        report['tls_verify_required'] = True
        from webui import APP_VERSION
        license_data = (root / 'LICENSE').read_bytes()
        if not license_data.decode('utf-8').startswith('CivitaiFreeTool 个人非商业使用许可协议 2.0'):
            raise RuntimeError('Missing or incorrect CFT license')
        report['license_sha256'] = hashlib.sha256(license_data).hexdigest()
        required = ('index.html', 'app.js', 'workflow.js', 'workflow-graph.js',
                    'workflow-atlas.js', 'workflow-atlas.css', 'terrain-map.js')
        for name in required:
            if not (root / 'web' / name).is_file():
                raise RuntimeError('Missing web resource: ' + name)
        files = {p.relative_to(root / 'web').as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                 for p in (root / 'web').rglob('*') if p.is_file()}
        native = root / 'native' / 'CftChrome.dll'
        if sys.platform == 'win32' and not native.is_file():
            raise RuntimeError('Missing native window library')
        report.update(ok=True, version=APP_VERSION, web_sha256=files,
                      native_included=native.is_file(), runtime_imports=True)
    except Exception as error:
        report.update(error_type=type(error).__name__, error=str(error)[:200])
    Path(output_path).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    return 0 if report['ok'] else 1


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == '--verify-bundle':
        raise SystemExit(verify_bundle(sys.argv[2]))
    main()
