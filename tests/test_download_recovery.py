"""Queue/recovery regressions. All storage is temporary; no external requests."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import civitai_api
import config
import downloader as dl
import webui


class QueueRecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.enterContext(patch.multiple(config, APP_DIR=temp.name, TASKS_PATH=str(self.root/'tasks.json'),
                                         HISTORY_PATH=str(self.root/'history.json')))
        self.d = dl.Downloader({'download_dir': temp.name, 'download_retry': 2})
        self.d._ensure_workers = Mock()
        self.t = dl.DownloadTask('https://example.invalid/fixture', temp.name, 'model.safetensors')
        self.a = webui.Api.__new__(webui.Api)
        self.a.dl = self.d
        self.a.cfg = self.d.cfg
        self.a.api = civitai_api.CivitaiAPI()

    def test_refused_enqueue_no_worker_can_claim_unsaved_task(self):
        with patch.object(config, 'save_tasks', return_value=False):
            self.assertFalse(self.d.add_task(self.t))
            self.assertEqual(self.t.status, dl.ST_PAUSED)
            self.assertTrue(self.t.error)
            self.assertTrue(self.d._queue.empty())
            self.d._ensure_workers.assert_not_called()
            self.assertFalse(self.d.resume_task(self.t))
        self.assertTrue(self.d.resume_task(self.t))
        self.assertEqual([r['id'] for r in config.load_tasks()], [self.t.id])
        self.assertFalse(self.d.persistence_error)

    def test_refusal_rolls_back_sort_removal_and_partial_cleanup(self):
        self.d.add_task(self.t)
        second = dl.DownloadTask('fixture', str(self.root), 'second')
        self.d.add_task(second)
        part = self.root/(self.t.filename+'.part')
        part.write_bytes(b'old')
        self.t._partial_path = str(part)
        with patch.object(config, 'save_tasks', return_value=False):
            self.assertFalse(self.d.reorder_tasks([second.id]))
            self.assertFalse(self.d.remove_task(self.t)['ok'])
        self.assertEqual(self.d.tasks, [self.t, second])
        self.assertFalse(self.d._cancel_events[self.t.id].is_set())
        self.assertEqual(config.load_history(), [])
        self.assertEqual(part.read_bytes(), b'old')

    def test_archive_write_failure_preserves_completed_row(self):
        self.d.add_task(self.t)
        self.t.status = dl.ST_DONE
        with patch.object(config, 'save_history', return_value=False):
            self.assertFalse(self.a.archive_download_task(self.t.id)['ok'])
            self.assertFalse(self.a.dl_action('clear_done'))
        self.assertEqual(self.d.tasks, [self.t])
        self.assertTrue(self.d.clear_finished())
        self.assertEqual(config.load_history()[0]['id'], self.t.id)

    def test_corrupt_primary_wrong_type_never_replaces_good_backup(self):
        p = Path(config.TASKS_PATH)
        p.write_text('{}')
        backup = Path(config.TASKS_PATH+'.bak')
        backup.write_text('[{"filename":"old"}]')
        self.d.load_tasks(resume=False)
        self.assertEqual(self.d.tasks[0].status, dl.ST_PAUSED)
        self.assertEqual(json.loads(backup.read_text())[0]['filename'], 'old')

    def test_no_autosave_over_two_unreadable_copies(self):
        p = Path(config.TASKS_PATH)
        p.write_text('{')
        Path(config.TASKS_PATH+'.bak').write_text('broken')
        self.d.load_tasks(resume=False)
        self.assertTrue(self.d.persistence_error)
        self.assertEqual(p.read_text(), '{')

    def test_crash_after_part_flush_before_next_checkpoint(self):
        code = """
import config, downloader as dl, sys, os, pathlib
config.use_data_directory(sys.argv[1])
d = dl.Downloader({})
d._ensure_workers = lambda: None
t = dl.DownloadTask('fixture', sys.argv[1], 'sample', 'a'*64)
d.add_task(t)
t.status, t.downloaded, t.total = dl.ST_DOWNLOADING, 1, 10
assert d.save_tasks()
pathlib.Path(sys.argv[1], 'sample.part').write_bytes(b'abc')
os._exit(23)
"""
        result = subprocess.run([sys.executable, '-c', code, str(self.root)], cwd=ROOT, timeout=15)
        self.assertEqual(result.returncode, 23)
        with patch.object(config, 'TASKS_PATH', str(self.root/'download_tasks.json')):
            self.d.load_tasks(resume=False)
        job, = self.d.tasks
        self.assertEqual((job.status, job.downloaded, job.progress), (dl.ST_PAUSED, 3, 30))
        self.d._ensure_workers.assert_not_called()
        self.assertFalse((self.root/'sample').exists())

    def test_repeated_pause_resume_single_writer(self):
        self.d.add_task(self.t)
        calls = []
        def transfer(t):
            calls.append(t.id)
            if len(calls) == 1:
                for _ in range(25):
                    self.d.pause_task(t)
                    self.d.resume_task(t)
                self.assertTrue(self.d._pause_events[t.id].is_set())
            else:
                self.assertFalse(self.d._pause_events[t.id].is_set())
                t.status = dl.ST_DONE
                self.d._stop = True
        self.d._download_impl = transfer
        self.d._worker()
        self.assertEqual((len(calls), self.t.status, self.d._active_ids), (2, dl.ST_DONE, set()))

    def test_last_pause_wins_during_backoff(self):
        self.d.add_task(self.t)
        def transfer(t):
            t.status = dl.ST_RETRYING
            self.d.pause_task(t)
            self.d.resume_task(t)
            self.d.pause_task(t)
            self.d._stop = True
        self.d._download_impl = transfer
        self.d._worker()
        self.assertTrue(self.d._queue.empty())
        self.assertEqual(self.t.status, dl.ST_PAUSED)

    def test_bad_destination_claim_does_not_kill_next_download(self):
        self.d.add_task(self.t)
        second = dl.DownloadTask('fixture', str(self.root), 'second')
        self.d.add_task(second)
        def resolve(task):
            if task is self.t:
                raise OSError('fixture invalid destination')
            return str(self.root)
        def transfer(t):
            t.status = dl.ST_DONE
            self.d._stop = True
        self.d._resolve_dest, self.d._download_impl = resolve, transfer
        self.d._worker()
        self.assertEqual((self.t.status, second.status), (dl.ST_ERROR, dl.ST_DONE))
        self.assertFalse(self.d._active_ids)

    def test_retry_budget_permanent_errors_and_retry_after(self):
        for code, budget, count in [(503, 0, 1), (503, 2, 3), (429, 2, 3), (401, 2, 1), (403, 2, 1), (404, 2, 1)]:
            with self.subTest(code=code, budget=budget), patch.object(dl.time, 'sleep') as sleep:
                t = dl.DownloadTask(self.t.url, str(self.root), 'bad')
                self.d.cfg['download_retry'] = budget
                with patch.object(civitai_api, 'build_opener') as opener:
                    request = opener.return_value.open
                    request.side_effect = HTTPError('', code, 'test', {'Retry-After':'7'}, None)
                    self.d._download_impl(t)
                    self.assertEqual(request.call_count, count)
                    self.assertEqual(sum(c.args[0] for c in sleep.call_args_list), 7*(count-1))

    def test_transient_failure_does_not_publish_terminal_error(self):
        self.d.add_task(self.t)
        seen = []
        self.d.on_update = lambda task: seen.append(task.status)
        with patch.object(dl.time, 'sleep'), patch.object(civitai_api, 'build_opener') as opener:
            data = io.BytesIO(b'123')
            data.status, data.headers = 200, {'Content-Length':'3'}
            opener.return_value.open.side_effect = [HTTPError('', 503, '', {}, None), data]
            self.d._download_impl(self.t)
        self.assertEqual(self.t.status, dl.ST_DONE)
        self.assertNotIn(dl.ST_ERROR, seen)
        self.assertIn(dl.ST_RETRYING, seen)

    def test_hf_resume_does_not_require_or_forward_civitai_key(self):
        self.a.hf_enqueue('owner/repo', 'main', ['sub/file.safetensors'])
        task, = self.d.tasks
        task.dest_dir = self.d._resolve_dest(task)
        self.d.pause_task(task)
        self.assertTrue(self.a.dl_action('start', task_ids=[task.id]))
        self.assertEqual(Path(self.d._resolve_dest(task)), self.root/'sub')
        self.d.cfg['api_key'] = 'synthetic'
        with patch.object(civitai_api, 'build_opener') as opener:
            opener.return_value.open.side_effect = HTTPError('', 403, '', {}, None)
            self.d._download_impl(task)
            self.assertIsNone(opener.return_value.open.call_args.args[0].get_header('Authorization'))

    def test_history_retry_rejects_changed_identity(self):
        self.d.history['job'] = dict(id='job', status='error', model_id=1, version_id=2,
                                     file_id=3, expected_sha256='b'*64)
        self.a._enqueue_one = Mock(return_value={'ok': True})
        for mid, vid, digest in [(4, 2, 'b'), (1, 5, 'b'), (1, 2, 'c')]:
            with self.subTest(mid=mid, vid=vid, digest=digest):
                self.a.api.get_model_version = Mock(return_value={'id': vid, 'modelId': mid,
                    'files':[{'type':'Model', 'name':'test.safetensors', 'id':3, 'hashes':{'SHA256':digest*64}}]})
                self.assertFalse(self.a.history_retry('job')['ok'])
        self.a._enqueue_one.assert_not_called()

    def test_image_download_uses_requested_version_and_keeps_ids(self):
        self.a.cfg["api_key"] = "offline"
        self.a.parse_image_models = Mock(return_value=json.dumps(
            dict(ok=True, resources=[dict(modelId=30, versionId=20)])))
        self.a.api.get_model = Mock(return_value={"modelVersions":[{"id":21}]})
        self.a.api.get_model_version = Mock(return_value={"id":20, "modelId":30, "files":[
            {"name":"test.safetensors", "id":40, "type":"Model", "hashes":{"SHA256":"a"*64}}]})
        result = json.loads(self.a.download_image_models("fixture"))
        self.assertEqual(result["added"], 1)
        self.a.api.get_model_version.assert_called_once_with(20)
        task, = self.d.tasks
        task.status = dl.ST_ERROR
        self.d._notify(task)
        row, = self.d.get_history()
        self.assertEqual((row["model_id"], row["version_id"], row["file_id"]), (30, 20, 40))
        self.assertEqual(task.expected_sha256, "a"*64)

    def test_history_migration_rechecks_same_size_digest(self):
        old = Path(self.t.output_path)
        new = self.root/'new'/old.name
        new.parent.mkdir()
        new.write_bytes(b'bad')
        self.t.status = dl.ST_DONE
        self.t.total = 3
        self.t.verification_status = 'verified'
        self.t.actual_sha256 = hashlib.sha256(b'old').hexdigest()
        self.d.tasks.append(self.t)
        self.d._notify(self.t)
        self.a.cfg.update(models_dir=str(self.root), models_dirs=[str(self.root)], model_favorites=[str(old)])
        self.a._cache_history_task = Mock()
        with patch.object(config, 'save'):
            self.a._migrate_history_cache()
            self.assertEqual(self.a.cfg['model_favorites'], [str(old)])
            new.write_bytes(b'old')
            self.a._migrate_history_cache()
            self.assertEqual(self.a.cfg['model_favorites'], [str(new)])


if __name__ == '__main__':
    unittest.main()
