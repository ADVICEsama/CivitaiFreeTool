"""Opt-in Civitai download transport. Never persist relay URLs or headers in tasks."""
import json
import re
from urllib import error, parse, request

from civitai_api import CivitaiAPI, CivitaiError


def retry_after_seconds(value):
    """Parse either form of Retry-After. Never block a worker indefinitely."""
    from email.utils import parsedate_to_datetime
    import math
    import time
    value = str(value or "").strip()
    if re.fullmatch(r"[0-9]{1,9}", value):
        return min(300, max(1, int(value)))
    try:
        return min(300, max(1, math.ceil(parsedate_to_datetime(value).timestamp() - time.time())))
    except (ValueError, TypeError, OverflowError, OSError):
        return 0


class RelayError(CivitaiError):
    def __init__(self, message, status=None, retry_after=0):
        super().__init__(message)
        self.status = status
        self.retry_after = retry_after


def settings(cfg):
    base = str(cfg.get("relay_url") or "").strip().rstrip("/")
    key = str(cfg.get("relay_key") or "").strip()
    if not re.fullmatch(r"https://[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+", base, re.I):
        raise RelayError("中转地址应为 HTTPS 域名，不带路径、参数或口令")
    if not re.fullmatch(r"[!-~]{24,512}", key) or key == str(cfg.get("api_key") or "").strip():
        raise RelayError("中转口令应为 24–512 个非空格可见 ASCII 字符，不能使用 Civitai API Key")
    return base.lower(), key


def enabled(cfg):
    if not cfg.get("relay_enabled"):
        return False
    try:
        settings(cfg)
        return True
    except RelayError:
        return False


class _NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _open(cfg, path, timeout, offset=0):
    base, key = settings(cfg)
    # Only the explicitly configured HTTP proxy; never inherit system proxies
    # or the direct API's TLS opt-out. The relay key stays inside the HTTPS tunnel.
    proxies = {}
    if cfg.get("proxy_enabled"):
        address = str(cfg.get("proxy_address") or "").strip()
        if "://" not in address:
            address = "http://" + address
        try:
            proxy = parse.urlsplit(address)
            if (proxy.scheme not in ("http", "https") or not proxy.hostname or
                    proxy.port == 0 or proxy.path not in ("", "/") or proxy.query or
                    proxy.fragment or any(c.isspace() for c in address)):
                raise ValueError
        except ValueError:
            raise RelayError("中转代理地址无效，请检查网络与代理设置") from None
        proxies["https"] = address.rstrip("/")
    opener = request.build_opener(request.ProxyHandler(proxies), _NoRedirect())
    req = request.Request(base + path, headers={"User-Agent": "CivitaiFreeTool", "Accept-Encoding": "identity"})
    req.add_unredirected_header("X-Relay-Key", key)
    if offset:
        req.add_header("Range", "bytes=%d-" % offset)
    try:
        return opener.open(req, timeout=timeout)
    except error.HTTPError as exc:
        delay = exc.headers.get("Retry-After", "") if exc.headers else ""
        exc.close()
        reason = {401: "请检查 Worker 的 Civitai 授权", 403: "中转口令错误或没有访问权限",
                  404: "模型、版本或接口不存在", 416: "续传范围无效", 429: "请求频繁，请稍后重试"}
        wait = retry_after_seconds(delay) or (5 if exc.code == 429 else 0)
        raise RelayError("HTTP %d: %s" % (exc.code, reason.get(exc.code, "中转请求失败")),
                         exc.code, wait) from None
    except OSError:
        raise RelayError("无法连接自建中转，请检查地址、证书和网络", retry_after=3) from None
    except ValueError:
        raise RelayError("无法连接自建中转，请检查地址、证书和网络") from None


def check(cfg):
    with _open(cfg, "/health", 10) as response:
        if response.read(16).strip() != b"ok":
            raise RelayError("中转健康检查失败")
        if response.headers.get("X-Relay-Authenticated") != "1":
            raise RelayError("中转未确认口令，请检查 Worker 版本")
        return "自建中转连接及口令验证成功（不代表上游模型可下载）"


def _relay_weight(file):
    return (isinstance(file, dict) and file.get("type") in ("Model", "Diffusion Model")
            and str(file.get("name") or "").lower().endswith(".safetensors"))


class DownloadAPI(CivitaiAPI):
    """Only used during download resolution, not for account or hash lookups."""
    def __init__(self, cfg):
        self.cfg = dict(cfg)
        self._models = {}

    def get_model(self, model_id):
        # A batch can ask for the same metadata repeatedly while selecting variants.
        if str(model_id) not in self._models:
            self._models = {str(model_id): super().get_model(model_id)}
        return self._models[str(model_id)]

    def _get(self, path):
        if not re.fullmatch(r"/(?:models|model-versions)/[1-9][0-9]*", path):
            raise RelayError("中转仅支持模型及版本 ID")
        with _open(self.cfg, "/api" + path, 20) as response:
            try:
                data = json.loads(response.read(16 * 1024 * 1024 + 1))
            except ValueError:
                raise RelayError("中转返回的模型数据无效或过大") from None
        if not isinstance(data, dict) or str(data.get("id")) != path.rsplit("/", 1)[1]:
            raise RelayError("中转返回的 ID 与请求不一致")
        return data

    def resolve_url(self, url):
        text = url.strip()
        if any(k.lower() in {"token", "key", "api_key"} for k, _ in parse.parse_qsl(parse.urlsplit(text).query)):
            raise RelayError("请从链接中移除密钥后再解析")
        version = re.fullmatch(r"https://civitai\.(?:red|com)/model-versions/([0-9]+)/?(?:[?#].*)?", text, re.I)
        if version:
            return None, version[1]
        if re.fullmatch("[1-9][0-9]*", text):
            try:
                self.get_model(text)
            except RelayError as exc:
                if exc.status == 404:
                    return None, text
                raise
            return text, None
        return super().resolve_url(text)

    def get_model_version(self, version_id):
        version = super().get_model_version(version_id)
        files = [f for f in version.get("files") or [] if _relay_weight(f)]
        if not files:
            raise RelayError("自建中转只下载 Safetensors 模型，其他格式请关闭中转后使用直连")
        for file in files:
            if not re.fullmatch("[1-9][0-9]*", str(file.get("id"))):
                raise RelayError("中转未提供准确文件 ID")
            file["downloadUrl"] = self.build_download_url(version_id, file["id"])
        version["files"] = files
        return version

    def file_download_url(self, version, file):
        # Store canonical Civitai identity only. Select the transport when starting/resuming.
        if not _relay_weight(file):
            raise RelayError("自建中转只下载 Safetensors 模型")
        if not re.fullmatch("[1-9][0-9]*", str(file.get("id"))):
            raise RelayError("缺少准确文件 ID，未下载默认文件")
        return self.build_download_url(version["id"], file["id"])


def uses_relay(cfg, url):
    return bool(cfg.get("relay_enabled") and parse.urlsplit(url).hostname in ("civitai.com", "civitai.red"))


def open_file(cfg, task, offset, timeout):
    url = parse.urlsplit(task.url)
    match = re.fullmatch(r"/api/download/models/([1-9][0-9]*)/?", url.path)
    if not match or not task.filename.lower().endswith(".safetensors"):
        raise RelayError("中转只支持 Civitai 的 Safetensors 模型下载")
    ids = {v for k, v in parse.parse_qsl(url.query, keep_blank_values=True) if k.lower() == "fileid"}
    if task.info.get("fileId") is not None:
        ids.add(str(task.info["fileId"]))
    if len(ids) != 1 or not re.fullmatch("[1-9][0-9]*", next(iter(ids))):
        raise RelayError("中转下载缺少准确文件 ID，请重新解析")
    return _open(cfg, "/download/%s?fileId=%s" % (match[1], ids.pop()), timeout, offset)


def file_size(response, offset):
    """Validate the entire requested suffix before either transport opens a writer."""
    headers = response.headers
    value = headers.get("Content-Length")
    if value is not None and not re.fullmatch(r"[0-9]+", str(value)):
        raise RelayError("文件长度无效")
    length = int(value) if value is not None else None
    if length == 0:
        raise RelayError("文件为空，已停止下载")
    if response.status == 200:
        if headers.get("Content-Range") is not None:
            raise RelayError("完整响应不应包含分段范围")
        return length or 0
    span = re.fullmatch(r"bytes ([0-9]+)-([0-9]+)/([0-9]+)", headers.get("Content-Range", ""), re.I)
    if response.status != 206 or not offset or not span:
        raise RelayError("未请求分段或续传范围无效")
    start, end, total = map(int, span.groups())
    if start != offset or start > end or end != total - 1 or (length is not None and length != total - start):
        raise RelayError("续传范围不匹配，已停止写入")
    return total
