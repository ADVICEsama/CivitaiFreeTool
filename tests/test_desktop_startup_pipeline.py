"""Offline coverage for startup scan hand-off, disk hits and thumbnail fidelity."""
import base64
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from PIL import Image

import config
import main_web
import webui


class NativeStartupTests(unittest.TestCase):
    def test_optional_gdi_probe_releases_only_its_own_resources(self):
        for startup, lookup in [(1, 0), (0, 1), (0, 0)]:
            with self.subTest(startup=startup, lookup=lookup):
                gdip = Mock()
                gdip.GdiplusStartup.return_value = startup
                gdip.GdipGetGenericFontFamilySansSerif.return_value = lookup
                ready = Mock()
                with patch("ctypes.WinDLL", return_value=gdip, create=True):
                    main_web._warm_form_fonts(ready)
                self.assertEqual(gdip.GdipGetGenericFontFamilySansSerif.call_count, int(not startup))
                self.assertEqual(gdip.GdiplusShutdown.call_count, int(not startup))
                self.assertEqual(gdip.GdipDeleteFontFamily.call_count, int(not (startup or lookup)))
                self.assertEqual(ready.wait.call_count, int(not (startup or lookup)))

    def test_missing_native_library_does_not_block_startup(self):
        ready = Mock()
        with patch("ctypes.WinDLL", side_effect=OSError, create=True):
            main_web._warm_form_fonts(ready)
        ready.wait.assert_not_called()

    def test_fresh_profile_keeps_compositing_and_respects_overrides(self):
        args = main_web._webview_gpu_arguments
        quoted = '--log-file="C:/Test  Name/file.log"'
        default = args(quoted, False)
        self.assertTrue(default.startswith(quoted))
        self.assertNotIn('--disable-gpu', default.split())
        for arg in ('--disable-gpu-rasterization', '--disable-skia-graphite', '--disable-accelerated-2d-canvas'):
            self.assertIn(arg, default.split())
        self.assertEqual(args(default, False), default)
        self.assertEqual(args(quoted, True), quoted + ' --disable-gpu')
        for flag in ('--disable-gpu', '--enable-gpu-rasterization', '--force-gpu-rasterization'):
            self.assertEqual(args(flag, False), flag)
        for flag in ('--enable-features=SkiaGraphite', '--enable-accelerated-2d-canvas'):
            self.assertEqual(args(flag, False), flag + ' --disable-gpu-rasterization')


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

    def test_list_warms_preview_only_and_skips_short_inventories(self):
        api = self.client
        api.cfg.update(performance_profile="high", default_view="list",
                       masonry_card_width=420, ui_zoom=150)
        done = threading.Event()
        done.set()
        snap = api._initial_inventory = dict(rows=[
            dict(path=str(i), name=str(i), has_cover=True) for i in range(23)])
        with patch.object(api, "get_covers") as fetch:
            api._prime_startup_covers(snap, done)
            fetch.assert_not_called()
            snap["rows"].append(dict(path="23", name="23", has_cover=True))
            api._prime_startup_covers(snap, done)
            self.assertEqual([c.args[1] for c in fetch.call_args_list], [320] * 4)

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

    @patch('webui.os.cpu_count', return_value=16)
    def test_dense_startup_uses_grid_setting_and_releases_on_handoff(self, _):
        from concurrent.futures import Future
        api = self.client
        api.cfg.update(performance_profile='extreme', model_grid_size=100,
                       default_view='grid', masonry_card_width=240, model_favorites=['25'])
        snap = api.mm_scan_state = api._initial_inventory = dict(running=False, rows=[
            dict(path=str(i), name=str(i), has_cover=i != 0) for i in range(200)])
        scanned = threading.Event()
        scanned.set()
        full = threading.Event()
        jobs = {}

        def queue(path, cover, edge):
            jobs[path] = Future()
            if len(jobs) == 4:
                full.set()
            return jobs[path]

        with patch('webui._cover_for', side_effect=lambda p: p), \
                patch.object(api, '_queue_gallery_thumb', side_effect=queue):
            worker = threading.Thread(target=api._prime_startup_covers, args=(snap, scanned), daemon=True)
            worker.start()
            try:
                self.assertTrue(full.wait(3))
                self.assertEqual(list(jobs), ['25', '1', '10', '100'])
                self.assertTrue(api.scan_models(initial=True)['reused'])
            finally:
                api._initial_inventory = None
                for job in list(jobs.values()):
                    job.set_result('done')
                worker.join(3)
            self.assertFalse(worker.is_alive())
            self.assertEqual(len(jobs), 4)

    @patch('webui.os.cpu_count', return_value=16)
    def test_large_grid_cells_keep_small_warmup(self, _):
        api = self.client
        api.cfg.update(performance_profile='extreme', model_grid_size=320,
                       default_view='grid', masonry_card_width=140)
        snap = api._initial_inventory = dict(rows=[
            dict(path=str(i), name=str(i), has_cover=True) for i in range(100)])
        done = threading.Event()
        done.set()
        with patch.object(api, 'get_covers') as fetch:
            api._prime_startup_covers(snap, done)
            self.assertEqual([len(c.args[0]) for c in fetch.call_args_list], [2, 2, 2, 2])

    @patch('webui.os.cpu_count', return_value=16)
    def test_warm_hits_do_not_require_multiple_bridge_round_trips(self, _):
        api = self.client
        api.cfg['performance_profile'] = 'extreme'
        paths = [str(self.root/f'{i}.safetensors') for i in range(70)]
        api.mm_scan_state['rows'] = [dict(path=p, has_cover=True) for p in paths]
        cover = self.root/'shared.png'
        Image.new('RGB', (48, 48), 'blue').save(cover)
        with patch('webui._cover_for', return_value=str(cover)):
            first = api.warm_gallery(paths[:1], 320)
            with patch.object(api, '_queue_gallery_thumb', side_effect=AssertionError('redundant decode')):
                hits = api.warm_gallery(paths, 320)
            self.assertEqual(list(hits), paths[:64])
            self.assertEqual(set(hits.values()), {first[paths[0]]})
            self.assertTrue(first[paths[0]])

    @patch('webui.os.cpu_count', return_value=16)
    def test_warm_reply_collects_ready_hits_before_slow_prefix(self, _):
        from concurrent.futures import Future
        api = self.client
        api.cfg['performance_profile'] = 'extreme'
        paths = [str(self.root / f'{i}.safetensors') for i in range(33)]
        api.mm_scan_state['rows'] = [dict(path=p, has_cover=True) for p in paths]
        for label, side in [('large', 128), ('small', 16), ('ready', 32), ('later', 1)]:
            Image.new('RGB', (side, side), 'blue').save(self.root / f'{label}.png')
        covers = dict.fromkeys(paths, 'large')
        covers.update({paths[30]: 'small', paths[31]: 'ready', paths[32]: 'later'})

        def complete(*_):
            future = Future()
            future.set_result(None)
            return future

        with patch('webui._cover_for', side_effect=lambda p: str(self.root / (covers[p] + '.png'))):
            ready = api.warm_gallery([paths[31]], 320)[paths[31]]
            self.assertTrue(ready)
            with patch.object(api, '_queue_gallery_thumb', side_effect=complete) as enqueue:
                partial = api.warm_gallery(paths, 320)
        self.assertEqual(partial.get(paths[31]), ready)
        order = [call.args[0] for call in enqueue.call_args_list]
        self.assertEqual(order[:3], [paths[30], paths[0], paths[1]])
        self.assertNotIn(paths[31], order)
        self.assertNotIn(paths[32], order)  # smaller, but outside the incoming window

    @patch('webui.os.cpu_count', return_value=16)
    def test_warm_hit_discarded_after_scan_replacement(self, _):
        api = self.client
        api.cfg['performance_profile'] = 'extreme'
        path = str(self.root / 'model.safetensors')
        api.mm_scan_state['rows'] = [dict(path=path, has_cover=True)]
        cover = str(self.root / 'model.cover.png')
        Image.new('RGB', (16, 16), 'blue').save(cover)
        self.assertTrue(api.warm_gallery([path], 320)[path])

        def rescan(_):
            api.mm_scan_state = dict(rows=[])
            return cover

        with patch('webui._cover_for', side_effect=rescan):
            self.assertEqual(api.warm_gallery([path], 320), {})

    @patch('webui.os.cpu_count', return_value=16)
    def test_warm_forecast_accounts_for_pending_decodes_and_rescan(self, _):
        from concurrent.futures import Future, wait
        api = self.client
        api.cfg['performance_profile'] = 'extreme'
        api._ensure_gallery_pool()
        path = str(self.root / 'next.safetensors')
        Image.new('RGB', (32, 32), 'blue').save(self.root / 'next.cover.png')

        for rescan in (False, True):
            with self.subTest(rescan=rescan):
                api.mm_scan_state = dict(rows=[dict(path=path, has_cover=True)])
                pending = {i: Future() for i in range(api._cover_lookahead)}
                api._cover_pending = pending.copy()
                order = []

                def finish(jobs, **kwargs):
                    if not order:
                        order.append('prior')
                        self.assertTrue(set(jobs).issubset(pending.values()))
                        if rescan:
                            api.mm_scan_state = dict(rows=[])
                        for job in pending.values():
                            job.set_result('old')
                        api._cover_pending.clear()
                    return wait(jobs, **kwargs)

                def submit(*args):
                    order.append('next')
                    job = Future()
                    job.set_result(None)
                    return job

                with patch('concurrent.futures.wait', side_effect=finish), \
                        patch.object(api, '_queue_gallery_thumb', side_effect=submit):
                    result = api.warm_gallery([path], 320)
                self.assertEqual(order, ['prior'] if rescan else ['prior', 'next'])
                self.assertEqual(result, {} if rescan else {path: None})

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

    def test_lookahead_is_bounded_and_not_part_of_visible_result(self):
        api = self.client
        api.cfg["performance_profile"] = "extreme"
        paths = [str(self.root / str(i)) for i in range(14)]
        for path in paths:
            Path(path).touch()
        waiting = threading.Event()
        release = threading.Event()
        calls = []

        def read(path, cover, size):
            calls.append(path)
            if path != paths[0]:
                waiting.set()
                release.wait(4)
            return "thumb"

        with patch("webui.os.cpu_count", return_value=16), patch("webui._cover_for", side_effect=lambda p: p), \
                patch.object(api, "_read_cover_thumb", side_effect=read):
            try:
                result = json.loads(api.get_covers(paths[:1], 320, paths[1:]))
                self.assertEqual(result, {paths[0]: "thumb"})
                self.assertTrue(waiting.wait(2))
                self.assertLessEqual(len(api._cover_pending), 8)
                pending = api._queue_gallery_thumb(paths[1], paths[1], 320)
                self.assertFalse(pending.done())
                self.assertIs(pending, api._queue_gallery_thumb(paths[1], paths[1], 320))
                Path(paths[1]).write_bytes(b"changed")
                self.assertIsNot(pending, api._queue_gallery_thumb(paths[1], paths[1], 320))
            finally:
                release.set()
                api._cover_pool.shutdown()
        self.assertFalse(api._cover_pending)
        self.assertEqual(calls.count(paths[1]), 2)
        self.assertTrue(set(calls).issubset(paths[:9]))

    def test_lookahead_not_used_on_small_cpu_or_large_thumbnails(self):
        api = self.client
        api.cfg["performance_profile"] = "high"
        with patch("webui.os.cpu_count", return_value=4), patch("webui._cover_for", return_value="cover"), \
                patch.object(api, "_read_cover_thumb", return_value="thumb") as read:
            api.get_covers(["visible"], 320, ["future"])
            read.assert_called_once_with("visible", "cover", 320)
            self.assertEqual(api._cover_lookahead, 0)
            api._cover_lookahead = 6
            read.reset_mock()
            api.get_covers(["visible"], 1024, ["future"])
            read.assert_called_once_with("visible", "cover", 1024)

    @patch('webui.os.cpu_count', return_value=16)
    def test_native_warming_validates_scope_and_uses_same_disk_thumbnail(self, _):
        api = self.client
        path = self.root/'封面 #1.safetensors'
        cover = path.with_suffix('.cover.png')
        Image.new('RGB', (330, 600), 'green').save(cover)
        model = str(path)
        api.mm_scan_state['rows'] = [dict(path=model, has_cover=True)]
        self.assertIsNone(api.warm_gallery([model], 320))  # balanced
        api.cfg['performance_profile'] = 'extreme'
        self.assertIsNone(api.warm_gallery([model], 768))
        with patch('webui._cover_for', return_value=str(cover)) as resolve:
            urls = api.warm_gallery([model, 'not-in-scan', model], 320)
            resolve.assert_called_once_with(model)
            self.assertIsNone(urls['not-in-scan'])
            cached, = (self.root/'detail_thumb_cache').glob('cov-*.jpg')
            self.assertEqual(urls[model], cached.as_uri())
            self.assertEqual(cached.read_bytes(), base64.b64decode(json.loads(api.get_covers([model], 320))[model]))
            with patch.object(api, '_queue_gallery_thumb', side_effect=AssertionError('redundant decode')):
                self.assertEqual(api.warm_gallery([model], 320), {model: cached.as_uri()})
            cover.write_bytes(b'damaged')
            self.assertIsNone(api.warm_gallery([model], 320)[model])

    @patch('webui.os.cpu_count', return_value=16)
    def test_slow_image_does_not_block_next_visible_batch(self, _):
        api = self.client
        api.cfg['performance_profile'] = 'extreme'
        paths = [str(self.root/f'{i}.safetensors') for i in range(40)]
        api.mm_scan_state['rows'] = [dict(path=p, has_cover=True) for p in paths]
        for path in paths:
            Image.new('RGB', (48, 48), 'blue').save(Path(path).with_suffix('.cover.png'))
        release = threading.Event()
        original = api._read_cover_thumb

        def read(p, *args):
            if p == paths[0]:
                release.wait(5)
            return original(p, *args)

        with patch.object(api, '_read_cover_thumb', side_effect=read):
            try:
                result = api.warm_gallery(paths, 320)
                self.assertNotIn(paths[0], result)
                self.assertTrue(any(result.values()))
            finally:
                release.set()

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
