"""Shared file and API helpers. Do not import either window toolkit here."""
import os

import civitai_api
import posix_compat


def _friendly_api_error(s):
    """把底层异常翻译成可操作的中文提示（超时/代理/权限等）"""
    s = str(s)
    low = s.lower()
    if "unexpected eof" in low or "eof occurred" in low or "connection reset" in low or "connection aborted" in low:
        return ("连接 Civitai 被中断（SSL/网络错误）。\n"
                "可能原因：\n"
                "· 代理节点不稳定或已失效（在代理软件里切换节点后重试）\n"
                "· 网络波动（稍后重试）\n"
                "· 若已开启代理仍频繁出现，可尝试关闭「证书验证」（设置 → 网络）\n\n"
                "详细信息：\n%s" % s)
    if "10060" in s or "10061" in s or "timed out" in low or "超时" in s:
        return ("连接 Civitai 超时。\n"
                "可能原因：\n"
                "· 网络不稳定（可稍后重试）\n"
                "· 需要代理：在 设置 页勾选「启用代理」并确认地址（如 127.0.0.1:7897），保存后再测试\n\n"
                "详细信息：\n%s" % s)
    if "11001" in s or "name or service not known" in low or "getaddrinfo" in low:
        return ("无法解析 civitai.com 域名（DNS 问题）。\n"
                "可能需要启用代理，或检查网络连接。\n\n详细信息：\n%s" % s)
    if "403" in s:
        return ("被 Civitai 拒绝访问（403）。\n可能需要代理，或请求过于频繁稍后再试。\n\n详细信息：\n%s" % s)
    if "401" in s:
        return ("API Key 无效（401）。\n请在 设置 页检查 API Key 是否正确。\n\n详细信息：\n%s" % s)
    if "ssl" in low or "certificate" in low:
        return ("SSL 证书验证失败（代理或证书问题）。\n"
                "可能原因：\n"
                "· 代理软件开启了解密（HTTPS 抓包/MITM），返回的证书不受信任或已过期\n"
                "· 系统时间不正确\n"
                "解决：\n"
                "· 在 设置 → 网络 取消勾选「启用证书验证」再测试（仅在你信任当前网络时）\n"
                "· 或关闭代理软件的 HTTPS 解密功能\n"
                "· 或检查系统时间是否准确\n\n详细信息：\n%s" % s)
    return s


def _is_image_bytes(data):
    """校验下载内容是否为有效图片格式（PNG/JPEG/WebP/GIF），排除 MP4 等伪装文件"""
    return (data.startswith(b"\x89PNG") or data.startswith(b"\xff\xd8")
            or data.startswith(b"RIFF") or data.startswith(b"GIF8")
            or data.startswith(b"II*\x00"))


def _download_image(url, dest, timeout=60, proxy=None, verify=True):
    """下载图片到本地文件（先验证内容为图片格式再写 .tmp + 原子替换；非图片/失败返回 False）
    proxy: 代理地址（如 127.0.0.1:7897），None 直连；verify: TLS 证书验证"""
    try:
        import urllib.request
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        opener = civitai_api.build_opener(proxy, verify)
        with opener.open(req, timeout=timeout) as r:
            data = r.read()
        if data and len(data) > 100 and _is_image_bytes(data):
            tmp = dest + ".tmp"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, dest)
            return True
    except Exception:
        pass
    return False


def _rules_to_text(rules):
    """规则列表 -> 多行文本（每行：关键词1,关键词2 -> 文件夹名）"""
    lines = []
    for r in rules or []:
        kws = ", ".join(r.get("keywords") or [])
        if kws and r.get("folder"):
            lines.append("%s -> %s" % (kws, r["folder"]))
    return "\n".join(lines)


def _text_to_rules(text):
    """多行文本 -> 规则列表。每行 `关键词1,关键词2 -> 文件夹名`（-> 或 => 分隔）"""
    rules = []
    for line in (text or "").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        for sep in ("->", "=>", "→"):
            if sep in line:
                left, right = line.split(sep, 1)
                kws = [k.strip() for k in left.split(",") if k.strip()]
                folder = right.strip()
                if kws and folder:
                    rules.append({"folder": folder, "keywords": kws})
                break
    return rules


def _recycle_to_trash(paths):
    """把文件移入回收站（可恢复）。返回是否成功。

    实现要点（实测教训）：
    - SHFileOperation 内部走 COM/外壳，**在没初始化 COM 的工作线程里调用会死锁**
      （HTTP 服务线程里删文件曾卡住整个删除流程：15 个文件删到第 15 个彻底卡死，CPU 却是空闲的）。
      所以先 CoInitializeEx(APARTMENTTHREADED)，用完 CoUninitialize。
    - 仍失败/异常时兜底走 .NET（Microsoft.VisualBasic.FileIO.FileSystem.DeleteFile，走回收站），
      它自己会初始化 COM，实测对 SHFileOperation 卡住的那个文件秒过。
    """
    if not posix_compat.IS_WINDOWS:
        return posix_compat.trash(paths)
    import ctypes
    from ctypes import wintypes
    FO_DELETE = 3
    FOF_ALLOWUNDO = 0x40
    FOF_NOCONFIRMATION = 0x10
    FOF_SILENT = 0x4
    FOF_NOERRORUI = 0x80

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [("hwnd", wintypes.HWND), ("wFunc", ctypes.c_uint),
                    ("pFrom", wintypes.LPCWSTR), ("pTo", wintypes.LPCWSTR),
                    ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wintypes.BOOL),
                    ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", wintypes.LPCWSTR)]

    ok = False
    co = False
    try:
        if ctypes.windll.ole32.CoInitializeEx(None, 0x2) in (0, 1):   # S_OK / S_FALSE = 本线程已可用
            co = True
        op = SHFILEOPSTRUCTW()
        op.wFunc = FO_DELETE
        op.pFrom = "\0".join(paths) + "\0\0"
        op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI
        ok = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op)) == 0
    except Exception:
        ok = False
    finally:
        if co:
            try:
                ctypes.windll.ole32.CoUninitialize()
            except Exception:
                pass
    if ok:
        return True

    # 兜底：.NET 回收站 API（pythonnet 随 pywebview 一起打包；不在时跳过）
    try:
        import clr                                    # noqa: F401
        clr.AddReference("Microsoft.VisualBasic")
        from Microsoft.VisualBasic.FileIO import FileSystem, UIOption, RecycleOption
        all_ok = True
        for p in paths:
            try:
                FileSystem.DeleteFile(p, UIOption.OnlyErrorDialogs, RecycleOption.SendToRecycleBin)
            except Exception:
                all_ok = False
        return all_ok
    except Exception:
        return False


def _folder_visible(rel, hidden, show_root):
    """按文件夹显示设置判断扫描结果是否可见。rel 为相对路径。
    hidden 存相对目录路径（如 "Lora/Pony"），匹配该目录及其下所有内容。"""
    d = os.path.dirname(rel).replace("\\", "/")
    if not d:
        return show_root
    for h in hidden:
        h = (h or "").replace("\\", "/").strip("/")
        if h and (d == h or d.startswith(h + "/")):
            return False
    return True
