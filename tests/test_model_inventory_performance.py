"""Large synthetic inventory; visibility must never reread disk metadata."""
import json,time,unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
import config,webui,model_filters

class ModelInventoryPerformanceTests(unittest.TestCase):
    def test_inventory_badges_do_not_load_update_history(self):
        api = webui.Api.__new__(webui.Api)
        api.model_rows = [{"path": "a.pt"}, {"path": "b.pt"}, {"path": "c.pt"}]
        api.mm_scan_state = {}
        api._updates = {"items": {"a.pt": {"has_update": True, "url": "sample",
            "versions": ["large record"]}, "b.pt": {"other_base": True}},
            "batches": [{"items": {"c.pt": {"has_update": True}}}]}
        with patch.object(api, "get_model_updates", side_effect=AssertionError("history read")):
            rows = json.loads(api.get_scan_rows())
        self.assertEqual([r["upd"] for r in rows],
                         [{"has_update": True, "url": "sample"}, {"other_base": True}, None])

    def wait(self, api):
        deadline=time.monotonic()+15
        while api.get_scan_state()['running'] and time.monotonic()<deadline:time.sleep(.01)
        self.assertFalse(api.get_scan_state()['running'])
        self.assertNotIn('失败',api.get_scan_state()['msg'])

    def test_five_thousand_visibility_changes_use_cached_inventory(self):
        with TemporaryDirectory() as d:
            root=Path(d);info=root/'shared.info.json';info.write_text(json.dumps({'type':'LORA','baseModel':'Anima','name':'Synthetic'}),encoding='utf-8')
            files=[{'path':str(root/('A' if i%2 else 'B')/(str(i)+'.pt')),'rel':('A/' if i%2 else 'B/')+str(i)+'.pt','name':str(i)+'.pt','size':1,'mtime':1} for i in range(5000)]
            a=webui.Api.__new__(webui.Api);a.cfg=dict(config.DEFAULTS,models_dir=d,models_dirs=[d]);a.model_rows=[];a.mm_scan_state={'running':False,'rows':[],'msg':''}
            with patch.object(webui.model_manager,'scan_models',return_value=files),patch.object(webui.model_manager,'find_info_file',return_value=str(info)):
                self.assertTrue(a.scan_models()['started']);self.wait(a)
            self.assertEqual(len(json.loads(a.get_scan_rows())),5000)
            with patch.object(config,'save',return_value=True),patch.object(webui.model_manager,'scan_models',side_effect=AssertionError('visibility must not scan')),patch('builtins.open',side_effect=AssertionError('visibility must not read metadata')):
                for i in range(10):
                    self.assertTrue(a.save_folders(['A'] if i%2 else [],True,{'a':i%2==0}))
                    self.assertEqual(len(a.mm_scan_state['rows']),5000 if i%2==0 else 2500)
                a.save_folders([],True,{})
            self.assertEqual(len(a.model_rows),5000);self.assertEqual(len(json.loads(a.get_scan_rows())),5000)
            # A deliberate refresh reuses unchanged metadata but still enumerates files.
            with patch.object(webui.model_manager,'scan_models',return_value=files),patch.object(webui.model_manager,'find_info_file',return_value=str(info)),patch('builtins.open',side_effect=AssertionError('unchanged metadata must be reused')):
                a.scan_models();self.wait(a)
            self.assertEqual(len(a._model_scan_cache),5000)

    def test_scan_wait_is_bounded_and_absent_from_normal_status_reads(self):
        from unittest.mock import Mock
        api = webui.Api.__new__(webui.Api)
        api.mm_scan_state = {"running": True, "rows": [], "msg": ""}
        api.cfg = {"model_favorites": ["demo.pt"], "extra": "not needed"}
        api._scan_done = Mock()
        self.assertTrue(api.get_scan_state()["running"])
        api._scan_done.wait.assert_not_called()
        api._scan_done.wait.side_effect = lambda timeout: api.mm_scan_state.update(running=False)
        result = api.get_scan_state(5000)
        api._scan_done.wait.assert_called_once_with(0.35)
        self.assertFalse(result["running"])
        self.assertEqual(result["model_favorites"], ["demo.pt"])
        self.assertNotIn("extra", result)
        self.assertNotIn("rows", result)

    def test_sidecar_snapshot_matches_live_discovery_and_is_per_scan(self):
        import model_manager as mm
        with TemporaryDirectory() as d:
            demo = Path(d) / "demo.safetensors"
            demo.write_bytes(b"fixture")
            sibling = Path(d) / "other.pt"
            sibling.write_bytes(b"fixture")
            rows = mm.scan_models(d, index_sidecars=True)
            names = rows[0]["_siblings"]
            self.assertIs(names, rows[1]["_siblings"])
            self.assertNotIn("_siblings", mm.scan_models(d)[0])
            with patch("os.path.isfile", side_effect=AssertionError("absent sidecar probe")), \
                 patch("os.path.exists", side_effect=AssertionError("absent metadata probe")):
                self.assertIsNone(mm.find_cover(str(demo), siblings=names))
                self.assertIsNone(mm.find_info_file(str(demo), siblings=names))
            gallery = demo.with_suffix(".images")
            gallery.mkdir()
            for path in (gallery / "image_cover.png", demo.with_suffix(".preview.jpg"),
                         demo.with_suffix(".cover.png"), demo.with_suffix(".json"),
                         demo.with_suffix(".civitai.info"), demo.with_suffix(".info.json")):
                path.write_text('{"model_id": 42}', encoding="utf8")
                fresh = mm.scan_models(d, index_sidecars=True)[0]["_siblings"]
                for lookup in (mm.find_cover, mm.find_info_file):
                    self.assertEqual(lookup(str(demo), siblings=fresh), lookup(str(demo)))

    def test_thumbnail_budget_on_replace_and_invalidate(self):
        import threading
        api = webui.Api.__new__(webui.Api)
        api._cover_cache_lock = threading.RLock()
        api._cover_cache = {("demo", i): "a" for i in range(2048)}
        api._remember_thumb(("new", 1), "abc")
        self.assertNotIn(("demo", 0), api._cover_cache)
        api._remember_thumb(("new", 1), "ab")
        self.assertEqual(api._cover_bytes, 2049)
        webui._cover_memory_forget(api, "demo")
        self.assertEqual(api._cover_bytes, 2)
        self.assertEqual(api._cover_cache, {("new", 1): "ab"})

    def test_folder_choices_compiled_once_for_bulk_filter(self):
        with patch.object(model_filters,'folder_choices',wraps=model_filters.folder_choices) as compile_choices:
            predicate=model_filters.visibility_predicate({'model_folder_visibility':{'a':False,'a/b':True}})
            for i in range(5000):self.assertEqual(predicate(('A/B/' if i%2 else 'A/')+str(i)+'.pt'),bool(i%2))
            self.assertEqual(compile_choices.call_count,1)

if __name__=='__main__':unittest.main()
