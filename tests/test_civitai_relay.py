"""Offline transport, queue integration and resume integrity tests."""
import hashlib
import io
import json
from pathlib import Path
import secrets
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import civitai_api
import civitai_relay as relay
import config
import downloader
import webui


def response(data, status=200, **headers):
    if not isinstance(data, bytes):
        data = json.dumps(data).encode()
    res = io.BytesIO(data)
    res.status = status
    res.headers = {"Content-Length": str(len(data)), **headers}
    return res


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = dict(relay_enabled=True, relay_url="https://relay.example.com/",
                        relay_key=secrets.token_urlsafe(), api_key="", download_cover=False)
        self.app = webui.Api.__new__(webui.Api)
        self.app.api = civitai_api.CivitaiAPI()
        self.app.cfg = self.cfg
        self.app.dl = Mock()
        self.data = b"synthetic model bytes"
        self.sha = hashlib.sha256(self.data).hexdigest()
        self.url = "https://civitai.com/api/download/models/2?fileId=4"
        self.task = downloader.DownloadTask(self.url, self.tmp.name, "test.safetensors", self.sha)
        self.file = Path(self.tmp.name) / self.task.filename
        self.part = self.file.with_suffix(".safetensors.part")
        with patch.object(config, "load_history", return_value=[]):
            self.dl = downloader.Downloader(self.cfg)
        self.dl.save_tasks = Mock()
        self.opener = Mock()
        stub = patch("civitai_relay.request.build_opener", return_value=self.opener)
        stub.start()
        self.addCleanup(stub.stop)

    def version(self):
        return {"id": 2, "modelId": 1, "name": "V2", "files": [
            {"id": 3, "type": "Model", "primary": True, "name": "smaller.safetensors"},
            {"id": 4, "type": "Model", "name": "full.safetensors", "hashes": {"SHA256": self.sha}},
            {"id": 5, "type": "Model", "name": "other.gguf"}]}

    def test_access_and_direct_default(self):
        self.cfg["relay_enabled"] = False
        self.assertIs(self.app._download_api(), self.app.api)
        self.assertTrue(self.app.parse_urls(["1"])["requires_api_key"])
        self.cfg["relay_enabled"] = True
        self.assertFalse(self.app.rp_start([]))
        self.assertFalse(relay.uses_relay(self.cfg, "https://huggingface.co/file"))

    def test_proxy_is_explicit_for_health_metadata_and_file(self):
        self.cfg.update(proxy_enabled=False, proxy_address="127.0.0.1:7897")
        self.opener.open.side_effect = [
            response(b"ok", **{"X-Relay-Authenticated": "1"}),
            response(b"ok", **{"X-Relay-Authenticated": "1"}),
            response(self.version()), response(self.data)]
        with patch.object(relay.request, "ProxyHandler") as handler:
            relay.check(self.cfg)
            handler.assert_called_once_with({})
            self.cfg["proxy_enabled"] = True
            relay.check(self.cfg)
            self.cfg["proxy_address"] = "http://127.0.0.1:7897"
            self.app._download_api().get_model_version(2)
            self.dl._download_once(self.task)
            self.assertEqual([c.args[0] for c in handler.call_args_list[1:]],
                             [{"https": "http://127.0.0.1:7897"}] * 3)
        self.assertEqual(self.file.read_bytes(), self.data)

    def test_invalid_proxy_does_not_fall_back_to_direct(self):
        for address in ("", "127.0.0.1:99999", "socks5://localhost:1234", "http://host/a"):
            with self.assertRaises(relay.RelayError):
                relay.check(dict(self.cfg, proxy_enabled=True, proxy_address=address))
        self.opener.open.assert_not_called()

    def test_extension_real_queue_result_is_independent_of_other_submissions(self):
        manual = self.app._parse_state = {"running": True}
        pending, events = [], []
        self.app._send_ext_js = events.append
        with patch("webui.threading.Thread") as thread:
            thread.side_effect = lambda target, **kw: Mock(start=lambda: pending.append(target))
            for _ in range(3):
                self.assertTrue(self.app.dl_submit_url(self.url)["started"])
        self.assertEqual(events, [])
        self.opener.open.side_effect = [OSError(self.cfg["relay_key"]),
                                        HTTPError("", 429, "", {}, None), response(self.version())]
        for run in reversed(pending):
            run()
        self.assertIs(self.app._parse_state, manual)
        self.assertEqual(len(events), 6)
        self.assertTrue(all("__extDownloadStarted" in js for js in events[::2]))
        self.assertIn('"failed"', events[1])
        self.assertIn("无法连接自建中转", json.loads("[" + events[1].split("(", 1)[1][:-1] + "]")[1])
        self.assertIn("HTTP 429", events[3])
        self.assertIn('"queued"', events[5])
        self.assertNotIn(self.cfg["relay_key"], str(events))
        self.assertNotIn(self.url, str(events))
        self.app.dl.add_task.assert_called_once()

    def test_credentials_and_endpoint(self):
        for values in [dict(relay_url=u) for u in ("http://relay.example.com", "https://user@relay.example.com",
                       "https://example.com?key=a", "https://example.com/path")] + [
                dict(relay_key="short"), dict(api_key=self.cfg["relay_key"])]:
            with self.assertRaises(relay.RelayError):
                relay.check({**self.cfg, **values})
        self.opener.open.assert_not_called()
        self.cfg["api_key"] = secrets.token_urlsafe()
        self.opener.open.return_value = response(b"ok", **{"X-Relay-Authenticated": "1"})
        self.assertTrue(self.app.test_api()["ok"])
        req = self.opener.open.call_args.args[0]
        self.assertEqual(req.full_url, "https://relay.example.com/health")
        self.assertFalse(req.has_header("Authorization"))
        self.assertEqual(req.get_header("X-relay-key"), self.cfg["relay_key"])
        self.assertNotIn("X-relay-key", req.headers)
        self.opener.open.return_value = response(b"ok")
        self.assertFalse(self.app.test_api()["ok"])

    def test_url_and_numeric_fallback(self):
        api = self.app._download_api()
        self.assertEqual(api.resolve_url("https://civitai.red/models/1/slug?modelVersionId=2"), ("1", "2"))
        self.assertEqual(api.resolve_url("https://civitai.com/model-versions/2"), (None, "2"))
        self.opener.open.side_effect = [response({"id": 1}), HTTPError("",404,"",{},None),
                                        HTTPError("",403,"",{},None), response({"id": 9})]
        self.assertEqual(api.resolve_url("1"), ("1", None))
        self.assertEqual(api.resolve_url("2"), (None, "2"))
        with self.assertRaisesRegex(relay.RelayError,"403"):
            api.resolve_url("3")
        with self.assertRaisesRegex(relay.RelayError,"ID"):
            api.get_model_version(2)

    def test_queue_exact_variant_and_no_credential_in_task(self):
        self.opener.open.return_value = response(self.version())
        result = self.app._enqueue_one(self.url, self.tmp.name)
        self.assertTrue(result["ok"], result.get("msg"))
        task = self.app.dl.add_task.call_args.args[0]
        self.assertEqual(task.url, self.url)
        self.assertEqual(task.expected_sha256, self.sha)
        self.assertNotIn(self.cfg["relay_key"], str(vars(task)))
        self.assertNotIn("relay.example.com", str(vars(task)))
        self.opener.open.return_value = response(self.version())
        self.assertFalse(self.app._enqueue_one(self.url.replace("=4", "=5"))["ok"])
        self.app.dl.add_task.assert_called_once()

    def test_diffusion_model_version_queues_only_its_safetensors_weight(self):
        version = self.version()
        files = version["files"]
        files[0]["type"] = "Training Data"
        files[1]["type"] = files[2]["type"] = "Diffusion Model"
        self.opener.open.side_effect = [response(version), response({"id": 1, "name": "Demo"})]
        result = self.app._enqueue_one("https://civitai.red/models/1/demo?modelVersionId=2", self.tmp.name)
        self.assertTrue(result["ok"], result.get("msg"))
        self.app.dl.add_task.assert_called_once()
        task = self.app.dl.add_task.call_args.args[0]
        self.assertEqual(task.url, self.url)
        self.assertEqual(task.info["fileId"], 4)
        self.assertEqual(task.expected_sha256, self.sha)
        for rejected in (files[0], files[2]):
            with self.assertRaises(relay.RelayError):
                self.app._download_api().file_download_url(version, rejected)

    def test_batch_explicit_file(self):
        self.opener.open.return_value = response(self.version())
        with patch("webui.threading.Thread") as thread:
            thread.side_effect = lambda target, **kw: Mock(start=target)
            self.assertTrue(self.app.parse_urls([self.url])["started"])
        self.assertTrue(self.app.get_parse_state()["items"][0]["ok"])
        self.assertEqual(self.app.dl.add_task.call_args.args[0].url, self.url)

    def test_range_and_hash(self):
        n = len(self.data)
        self.part.write_bytes(self.data[:3])
        self.opener.open.return_value = response(self.data[3:], 206, **{"Content-Range":f"bytes 3-{n-1}/{n}"})
        self.dl._download_once(self.task)
        req = self.opener.open.call_args.args[0]
        self.assertEqual(req.full_url, "https://relay.example.com/download/2?fileId=4")
        self.assertEqual(req.get_header("Range"), "bytes=3-")
        self.assertEqual(self.task.verification_status, "verified")
        self.assertEqual(self.file.read_bytes(), self.data)

    def test_ignore_range_and_wrong_offset(self):
        self.part.write_bytes(b"old")
        self.opener.open.return_value = response(b"foo", 206, **{"Content-Range":"bytes 4-6/7"})
        self.dl._download_once(self.task)
        self.assertEqual(self.task.status, "error")
        self.assertEqual(self.part.read_bytes(), b"old")
        self.opener.open.return_value = response(self.data)
        self.dl._download_once(self.task)
        self.assertEqual(self.file.read_bytes(), self.data)

    def test_mismatch_including_finalized_partial(self):
        self.opener.open.return_value = response(b"corrupt")
        for full in (False,True):
            if full:
                self.part.write_bytes(b"corrupt")
            self.dl._download_once(self.task)
            self.assertEqual(self.task.status, "error")
            self.assertFalse(self.file.exists())
            self.assertEqual(Path(str(self.part)+".bad").read_bytes(), b"corrupt")
        self.opener.open.assert_called_once()

    def test_rate_limit_and_id_conflict(self):
        self.opener.open.side_effect = HTTPError("",429,"",{"Retry-After":"17"},None)
        self.dl._download_once(self.task)
        self.assertEqual(self.task._relay_wait, 17)
        self.task.info["fileId"] = 3
        with self.assertRaises(relay.RelayError):
            relay.open_file(self.cfg,self.task,0,10)
        self.opener.open.assert_called_once()


if __name__ == "__main__":
    unittest.main()
