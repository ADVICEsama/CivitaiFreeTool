"""Offline coverage for startup scan hand-off, disk hits and thumbnail fidelity."""
import base64
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from PIL import Image

import config
import webui


class DesktopPipelineTests(unittest.TestCase):
    def setUp(self):
        storage = tempfile.TemporaryDirectory()
        self.addCleanup(storage.cleanup)
        self.root = Path(storage.name)
        self.enterContext(patch.object(config, 'APP_DIR', str(self.root)))
        self.enterContext(patch.object(webui, '_cover_index', {}))
        self.enterContext(patch.object(webui, '_cover_index_dirty', False))
        self.client = webui.Api.__new__(webui.Api)
        self.client.cfg = dict(default_page='models', onboarding_done=True, models_dirs=[str(self.root)],
                               performance_profile='balanced')
        self.client.mm_scan_state = dict(running=False, rows=[], msg='')
        self.client._cover_cache = {}
        self.client._cover_cache_lock = threading.RLock()

    def tearDown(self):
        pool = getattr(self.client, '_cover_pool', None)
        if pool:
            pool.shutdown()

    def test_initial_scan_is_one_shot_and_manual_refresh_is_fresh(self):
        api = self.client
        (self.root/'first.safetensors').touch()
        with patch.object(webui.model_manager, 'scan_models', wraps=webui.model_manager.scan_models) as scan:
            api._start_initial_inventory()
            self.assertTrue(api._scan_done.wait(5))
            self.assertTrue(api.scan_models(initial=True)['reused'])
            self.assertEqual(scan.call_count, 1)
            self.assertEqual(len(api.mm_scan_state['rows']), 1)
            (self.root/'new.safetensors').touch()
            self.assertTrue(api.scan_models()['started'])
            self.assertTrue(api._scan_done.wait(5))
            self.assertEqual(len(api.mm_scan_state['rows']), 2)
            self.assertEqual(scan.call_count, 2)

    def test_other_pages_and_onboarding_do_not_start_scans(self):
        with patch.object(self.client, 'scan_models') as scan:
            for page, onboarded in [('settings', True), ('download', True), ('models', False)]:
                self.client.cfg.update(default_page=page, onboarding_done=onboarded)
                self.client._start_initial_inventory()
            scan.assert_not_called()

    def test_warming_stops_when_frontend_takes_over(self):
        api = self.client
        event = threading.Event()
        event.set()
        snap = api._initial_inventory = dict(rows=[
            dict(path=str(i), name=str(i), has_cover=True) for i in range(30)])
        api.cfg.update(model_favorites=['9'], masonry_card_width=220, ui_zoom=110)
        with patch.object(api, "get_covers", side_effect=lambda *_: setattr(api, "_initial_inventory", None)) as fetch:
            api._prime_startup_covers(snap, event)
            fetch.assert_called_once_with(['9', '0'], 320)

    def test_batch_matches_serial_resize_and_disk_hits_skip_pillow(self):
        paths = []
        for ext in ['png', 'jpg']:
            model = self.root/(ext + '.safetensors')
            paths.append(str(model))
            with Image.linear_gradient('L').resize((1472, 936)).convert('RGB') as source:
                source.save(model.with_suffix('.cover.' + ext))
        damaged = self.root/'damaged.safetensors'
        damaged.with_suffix('.cover.jpg').write_bytes(b'invalid')
        for size in (320, 768):
            response = json.loads(self.client.get_covers([*paths, *paths, str(damaged)], size))
            self.assertEqual(list(response), paths)
            for model, ext in zip(paths, ('png', 'jpg')):
                with Image.open(Path(model).with_suffix('.cover.' + ext)) as original:
                    original.draft('RGB', (size, size))
                    original.thumbnail((size, size), Image.Resampling.LANCZOS)
                    target = io.BytesIO()
                    original.convert('RGB').save(target, 'JPEG', quality=94 if size >= 640 else 88,
                                                 subsampling=0 if size >= 640 else 2)
                self.assertEqual(base64.b64decode(response[model]), target.getvalue())
            for path in paths:
                webui._cover_memory_forget(self.client, path)
            with patch('PIL.Image.open', side_effect=AssertionError('disk hit decoded original')) as decode:
                self.assertEqual(json.loads(self.client.get_covers(paths, size)), response)
                decode.assert_not_called()

    def test_worker_budget_and_failure_isolation(self):
        barrier = threading.Barrier(2)
        workers = set()

        def read(p, cover, size):
            workers.add(threading.get_ident())
            barrier.wait(3)
            if p == 'bad':
                raise ValueError()
            return 'thumb'

        with patch('webui._cover_for', return_value='cover'), patch.object(self.client, '_read_cover_thumb', read):
            output = json.loads(self.client.get_covers(['a', 'bad', 'c', 'd'], 320))
        self.assertEqual(len(workers), 2)
        self.assertEqual(list(output), ['a', 'c', 'd'])


if __name__ == '__main__':
    unittest.main()
