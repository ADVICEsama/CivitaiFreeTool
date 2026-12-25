"""Offline checks. No real config, model collection or translation credentials."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import config
import reverse_parse
import translator
import webui


def response(translations, reason="stop"):
    content = json.dumps({"translations": translations}, ensure_ascii=False)
    return json.dumps({"choices": [{"finish_reason": reason, "message": {"content": content}}]}).encode()


class DescriptionTranslation(unittest.TestCase):
    def setUp(self):
        self.cfg = dict(translation_provider="deepseek", deepseek_api_key="fixture",
                        deepseek_prompt="保持原文布局。\n请勿概括。")
        opener = patch("urllib.request.build_opener")
        self.http = opener.start().return_value.open
        self.addCleanup(opener.stop)
        self.reply = self.http.return_value.__enter__.return_value.read

    def test_official_request_and_layout(self):
        self.cfg.update(translation_base_url="https://other.invalid", translation_protocol="gemini")
        self.reply.return_value = response(["说明", "使用", "权重", "链接", "条目"])
        source = ('<H2>Guide</H2>\r\n<p>  Use <strong>weight</strong> 0.8<br/>'
                  '<a href="https://example.test/path?x=1&amp;y=2">Link</a></p>\n\n'
                  '<ol><li>Item</li></ol><pre>some\ncode</pre><!-- ignore -->')
        expected = source.replace("Guide","说明").replace("Use","使用").replace("weight","权重")
        expected = expected.replace("Link","链接").replace("Item","条目")
        self.assertEqual(translator.translate(source, cfg=self.cfg, description=True, strict=True), expected)
        req = self.http.call_args.args[0]
        self.assertEqual(req.full_url, "https://api.deepseek.com/chat/completions")
        self.assertTrue(req.has_header("Authorization"))
        data = json.loads(req.data)
        self.assertEqual(data["response_format"], {"type":"json_object"})
        self.assertEqual(data["thinking"], {"type":"disabled"})
        self.assertEqual(data["model"], "deepseek-flash")
        self.assertNotIn("fixture", str(data))
        self.assertIn(self.cfg["deepseek_prompt"], data["messages"][0]["content"])
        self.assertEqual(json.loads(data["messages"][1]["content"]), ["Guide","Use","weight","Link","Item"])

    def test_plain_markdown_links_and_indentation(self):
        source = "  # Guide\r\n\r\n  1. **Weight** `item`\r\n> - [Link](https://example.test/a(b))\n| Title | 0.8 |\n| --- | --- |\n"
        self.reply.return_value = response(["指南","权重","链接","标题"])
        actual = translator.translate(source, cfg=self.cfg, description=True, strict=True)
        self.assertEqual(actual, source.replace("Guide","指南").replace("Weight","权重")
                         .replace("Link","链接").replace("Title","标题"))

    def test_bad_or_truncated_reply_keeps_source(self):
        for reply in (response([""]), response([]), response(["半句"],"length"),
                      response(["多\n行"]), response(["<script>"]), b'{"choices":[]}'):
            self.reply.return_value = reply
            self.assertEqual(translator.translate("Original", cfg=self.cfg, description=True), "Original")
            with self.assertRaisesRegex(RuntimeError,"^translation.failed$"):
                translator.translate("Original", cfg=self.cfg, description=True, strict=True)

    def test_default_prompt_legacy_keys_and_new_config(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(config, "_import_legacy"), \
                patch.object(config, "CONFIG_PATH", str(Path(temp)/"config.json")):
            current = config.load()
            self.assertEqual(current["translation_provider"], "deepseek")
            self.assertIn("空行", current["deepseek_prompt"])
            old = {"translation_provider":"deepseek", "translation_api_key":"legacy", "deepseek_prompt":" "}
            Path(config.CONFIG_PATH).write_text(json.dumps(old), encoding="utf-8")
            loaded = config.load()
            self.assertEqual(loaded["deepseek_api_key"], "legacy")
            self.assertFalse(loaded["translation_api_key"])
            self.assertEqual(loaded["deepseek_prompt"], translator.DEEPSEEK_DESCRIPTION_PROMPT)
            loaded["translation_provider"] = "custom"
            loaded["translation_base_url"] = "https://other.invalid"
            loaded["translation_model"] = "test"
            translator.translate("test", cfg=loaded)
            self.http.assert_not_called()
            Path(config.CONFIG_PATH).write_text('{"baidu_key":"x","baidu_appid":"y"}', encoding="utf-8")
            self.assertEqual(config.load()["translation_provider"],"baidu")

    def test_test_button_uses_unsaved_prompt_not_file_name(self):
        api = webui.Api.__new__(webui.Api)
        api.cfg = {"translation_provider":"mymemory"}
        self.reply.return_value = response(["你好"])
        self.assertTrue(api.test_translation_service(self.cfg)["ok"])
        self.assertIn(self.cfg["deepseek_prompt"], json.loads(self.http.call_args.args[0].data)["messages"][0]["content"])
        self.assertEqual(api.cfg, {"translation_provider":"mymemory"})
        translator.translate("Name", cfg=self.cfg)
        self.assertNotIn(self.cfg["deepseek_prompt"], json.loads(self.http.call_args.args[0].data)["messages"][0]["content"])

    def test_detail_batch_and_retranslation_preserve_source(self):
        api = webui.Api.__new__(webui.Api)
        api.cfg = self.cfg
        original = {"description":"\n<p>Guide</p>\n","trainedWords":["rareTag"],"name":"Test"}
        with tempfile.TemporaryDirectory() as temp, patch("webui.threading.Thread") as thread:
            thread.side_effect = lambda target, **_: Mock(start=target)
            path = Path(temp)/"model.safetensors"
            path.touch()
            info, sd = path.with_suffix(".civitai.info"),path.with_suffix(".json")
            for f in (info,sd):
                f.write_text(json.dumps(original),encoding="utf-8")
            api.model_rows = [{"path":str(path)}]
            self.reply.return_value = response(["指南"])
            self.assertTrue(api.mm_translate_descs([str(path)])["started"])
            self.assertEqual(api.mm_progress["result"],1)
            api.mm_translate_descs([str(path)])
            self.assertEqual(self.http.call_count,1)
            self.reply.return_value = response(["新指南"])
            api.mm_translate_descs([str(path)],True)
            self.reply.return_value = response([])
            api.mm_translate_descs([str(path)],True)
            self.assertEqual(api.mm_progress["result"],0)
            self.assertIn("失败",api.mm_progress["msg"])
            for f in (info,sd):
                self.assertEqual(json.loads(f.read_text(encoding="utf-8")),
                                 dict(original,description_zh="\n<p>新指南</p>\n"))

    def test_reverse_parse_saves_visible_description(self):
        self.reply.return_value = response(["指南"])
        api = Mock()
        api.get_model_version_by_hash.return_value = {"modelId":2, "id":5, "name":"v1"}
        api.get_model.return_value = {"id":2,"name":"Fixture","description":"<p>Guide</p>"}
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)/"file.safetensors"
            path.write_bytes(b"test")
            result = reverse_parse.reverse_by_hash(str(path),api,self.cfg,translate_desc=True)
            info = json.loads(Path(result["info_path"]).read_text(encoding="utf-8"))
            self.assertEqual(info["description_zh"],"<p>指南</p>")
            self.assertEqual(reverse_parse.info_to_sd_metadata(info)["description_zh"],"<p>指南</p>")
            self.assertIn(self.cfg["deepseek_prompt"],json.loads(self.http.call_args.args[0].data)["messages"][0]["content"])
