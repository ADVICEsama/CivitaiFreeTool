"""File integrity at the downloader boundary, with no credentials or external network."""
import hashlib
import io
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

import config
import download_binding
import downloader as dl


BODY = b'abcdefghij'
DIGEST = hashlib.sha256(BODY).hexdigest()
OLD = b'0123456789'


class Response(io.BytesIO):
    def __init__(self, data=BODY, status=200, length='auto', span=None, etag=None, eof=None):
        super().__init__(data)
        self.status, self.eof = status, eof
        self.headers = {}
        if length is not None:
            self.headers['Content-Length'] = str(len(data) if length == 'auto' else length)
        if span is not None:
            self.headers['Content-Range'] = span
        if etag is not None:
            self.headers['ETag'] = etag

    def read(self, *args):
        block = super().read(*args)
        if not block and self.eof:
            self.eof()
        return block


class DownloadIntegrityTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dest = self.root / 'model.safetensors'
        self.part = Path(str(self.dest) + '.part')
        self.patch(config, 'TASKS_PATH', str(self.root / 'queue.json'))
        self.patch(config, 'HISTORY_PATH', str(self.root / 'history.json'))
        self.cfg = {'download_dir': tmp.name, 'max_concurrent_downloads': 2}
        self.manager = self.new_manager()
        self.opener = Mock()
        self.patch(dl.civitai_api, 'build_opener', Mock(return_value=self.opener))

    def patch(self, obj, key, value):
        p = patch.object(obj, key, value)
        p.start()
        self.addCleanup(p.stop)

    def new_manager(self):
        manager = dl.Downloader(self.cfg)
        manager._ensure_workers = Mock()
        return manager

    def task(self, expected=DIGEST, **info):
        task = dl.DownloadTask('https://example.invalid/model', str(self.root),
                               self.dest.name, expected, info)
        self.manager.add_task(task)
        return task

    def transfer(self, task, response):
        task.status = dl.ST_DOWNLOADING
        self.opener.open.return_value = response
        self.manager._download_once(task)

    def test_mismatch_and_read_error_never_publish(self):
        self.dest.write_bytes(OLD)
        task = self.task()
        bad = Path(str(self.part) + '.bad')
        bad.write_bytes(b'earlier failure')
        for relay in (False, True):
            for complete in (False, True):
                for read_error in (False, True):
                    with self.subTest(relay=relay, complete=complete, read_error=read_error):
                        if self.part.exists():
                            self.part.unlink()
                        if complete:
                            self.part.write_bytes(OLD)
                        task.total = len(OLD)
                        with patch.object(dl.civitai_relay, 'uses_relay', return_value=relay), \
                             patch.object(dl.civitai_relay, 'open_file', return_value=Response(OLD)), \
                             patch.object(dl, '_sha256', wraps=dl._sha256,
                                          side_effect=OSError() if read_error else None):
                            self.transfer(task, Response(OLD))
                        self.assertEqual(task.status, dl.ST_ERROR)
                        self.assertEqual(self.dest.read_bytes(), OLD)
                        self.assertEqual(bad.read_bytes(), b'earlier failure')
                        if read_error:
                            self.assertEqual(self.part.read_bytes(), OLD)
                            self.assertEqual(task.verification_status, 'unverified')
                        else:
                            self.assertFalse(self.part.exists())
                            self.assertEqual(task.verification_status, 'mismatch')
                            self.assertNotEqual(Path(task.output_path), self.dest)
                            self.assertEqual(Path(task.output_path).read_bytes(), OLD)

    def test_manual_association_only_sees_quarantined_file_across_restart(self):
        self.dest.write_bytes(BODY)
        task = self.task(meta={'info': {'modelId': 11, 'versionId': 22}})
        self.transfer(task, Response(OLD))
        restored = self.new_manager()
        restored.load_tasks(False)
        failed = restored.tasks[0]
        proof = download_binding.inspect(failed)
        self.assertEqual(proof['actual_sha256'], hashlib.sha256(OLD).hexdigest())
        self.assertEqual(proof['path'], restored.get_history()[0]['file_path'])
        download_binding.associate(failed, proof['actual_sha256'], True, {})
        self.assertFalse(self.dest.with_suffix('.civitai.info').exists())
        self.assertEqual(self.dest.read_bytes(), BODY)
        Path(proof['path']).unlink()
        with self.assertRaises(ValueError):
            download_binding.inspect(failed)

    def test_eof_remove_or_pause_precedes_commit_with_or_without_hash(self):
        for action in ('remove_task', 'pause_task'):
            for expected in ('', DIGEST):
                with self.subTest(action=action, expected=bool(expected)):
                    t = self.task(expected)
                    self.transfer(t, Response(eof=lambda: getattr(self.manager, action)(t)))
                    self.assertEqual(t.status, dl.ST_PAUSED if action == 'pause_task' else dl.ST_CANCELED)
                    self.assertFalse(Path(t.output_path).exists())
                    self.assertFalse(self.dest.exists())

    def test_same_name_two_workers_keep_both_hashes_and_history(self):
        a = self.task(fileId=40)
        b = self.task(hashlib.sha256(OLD).hexdigest(), fileId=41)
        self.assertNotEqual(a.filename, b.filename)
        b.url += '-2'
        self.opener.open.side_effect = lambda req, **kw: Response(OLD if req.full_url == b.url else BODY)
        workers = [threading.Thread(target=self.manager._worker) for _ in range(2)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(5)
            self.assertFalse(worker.is_alive())
        self.assertNotEqual(a.filename, b.filename)
        restored = self.new_manager()
        restored.load_tasks(False)
        self.assertEqual(len(restored.get_history()), 2)
        for row in restored.get_history():
            self.assertEqual(row['status'], dl.ST_DONE)
            path = Path(row['file_path'])
            self.assertEqual(path.name, row['filename'])
            self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), row['expected_sha256'])

    def test_existing_identical_verified_target_is_reused(self):
        self.dest.write_bytes(BODY)
        before = self.dest.stat()
        self.transfer(self.task(), Response())
        self.assertEqual(self.manager.tasks[0].status, dl.ST_DONE)
        self.assertEqual(list(self.root.glob('*.safetensors')), [self.dest])
        self.assertEqual(self.dest.stat().st_mtime_ns, before.st_mtime_ns)
        self.assertFalse(self.part.exists())

    def test_external_winner_between_check_and_publish_is_not_replaced(self):
        move = dl._move_new
        def race(src, target):
            if Path(target) == self.dest:
                self.dest.write_bytes(OLD)
            move(src, target)
        task = self.task()
        with patch.object(dl, '_move_new', side_effect=race):
            self.transfer(task, Response())
        self.assertEqual(task.status, dl.ST_DONE)
        self.assertEqual(self.dest.read_bytes(), OLD)
        self.assertEqual(Path(task.output_path).read_bytes(), BODY)

    def test_paused_prefix_is_not_taken_by_another_task(self):
        a = self.task()
        self.transfer(a, Response(BODY[:3], length=10))
        self.assertEqual(a.status, dl.ST_ERROR)
        b = self.task('')
        self.transfer(b, Response(OLD))
        self.assertNotEqual(b.filename, a.filename)
        self.assertEqual(self.part.read_bytes(), BODY[:3])
        self.transfer(a, Response(BODY[3:], 206, span='bytes 3-9/10'))
        self.assertEqual(self.dest.read_bytes(), BODY)
        self.assertEqual(Path(b.output_path).read_bytes(), OLD)

    def test_bad_or_unsolicited_responses_leave_no_final_file(self):
        t = self.task('')
        for resp in (Response(b''), Response(length=None), Response(length='invalid'),
                     Response(b'x', length=0), Response(length=3), Response(status=204),
                     Response(status=206, span='bytes 0-9/10'),
                     Response(BODY[4:], 206, span='bytes 4-9/10')):
            with self.subTest(status=resp.status, headers=resp.headers):
                self.transfer(t, resp)
                self.assertEqual(t.status, dl.ST_ERROR)
                self.assertFalse(self.dest.exists())

    def test_range_checks_precede_append_even_with_hash(self):
        t = self.task()
        self.part.write_bytes(BODY[:3])
        t.total = 10
        for span, length in [(None, 7), ('bytes 2-9/10', 8), ('bytes 3-8/10', 6),
                             ('bytes 3-9/10', 8), ('bytes 3-10/11', 8)]:
            with self.subTest(span=span, length=length):
                self.transfer(t, Response(BODY[3:], 206, length=length, span=span))
                self.assertEqual(t.status, dl.ST_ERROR)
                self.assertEqual(self.part.read_bytes(), BODY[:3])
                self.assertFalse(self.dest.exists())
        self.transfer(t, Response(BODY[3:], 206, span='bytes 3-9/10'))
        self.assertEqual(self.dest.read_bytes(), BODY)

    def test_stale_unhashed_prefix_never_spliced_or_promoted(self):
        t = self.task('')
        self.part.write_bytes(b'otherpayload')
        t.total = 10
        self.transfer(t, Response())
        self.assertIsNone(self.opener.open.call_args.args[0].get_header('Range'))
        self.assertEqual(t.status, dl.ST_DONE)
        self.assertEqual(t.verification_status, 'unverified')
        self.assertEqual(self.dest.read_bytes(), BODY)
        self.assertEqual(Path(str(self.part) + '.stale').read_bytes(), b'otherpayload')

    def test_unhashed_resume_requires_same_strong_validator(self):
        t = self.task('')
        self.transfer(t, Response(BODY[:3], length=10, etag='"one"'))
        self.transfer(t, Response(BODY[3:], 206, span='bytes 3-9/10', etag='"two"'))
        req = self.opener.open.call_args.args[0]
        self.assertEqual(req.get_header('Range'), 'bytes=3-')
        self.assertEqual(req.get_header('If-range'), '"one"')
        self.assertEqual(t.status, dl.ST_ERROR)
        self.assertEqual(self.part.read_bytes(), BODY[:3])
        self.transfer(t, Response(BODY[:3], length=10, etag='"two"'))
        self.transfer(t, Response(BODY[3:], 206, span='bytes 3-9/10', etag='"two"'))
        self.assertEqual(t.status, dl.ST_DONE)
        self.assertEqual(self.dest.read_bytes(), BODY)

    def test_weak_etag_cannot_authorize_append(self):
        t = self.task('')
        self.transfer(t, Response(OLD[:3], length=10, etag='W/"one"'))
        self.transfer(t, Response())
        self.assertIsNone(self.opener.open.call_args.args[0].get_header('Range'))
        self.assertEqual(self.dest.read_bytes(), BODY)

    def test_interrupted_no_hash_full_retries_do_not_accumulate_partial_copies(self):
        t = self.task('')
        for _ in range(3):
            self.transfer(t, Response(OLD[:3], length=10))
            self.assertEqual(t.status, dl.ST_ERROR)
        self.transfer(t, Response())
        self.assertEqual(self.dest.read_bytes(), BODY)
        self.assertFalse(list(self.root.glob('*.stale')))

    def test_reloaded_unhashed_prefix_has_no_live_validator(self):
        t = self.task('')
        self.transfer(t, Response(OLD[:3], length=10, etag='"one"'))
        self.manager = self.new_manager()
        self.manager.load_tasks(False)
        self.transfer(self.manager.tasks[0], Response())
        self.assertIsNone(self.opener.open.call_args.args[0].get_header('Range'))
        self.assertEqual(self.dest.read_bytes(), BODY)
        self.assertEqual(Path(str(self.part) + '.stale').read_bytes(), OLD[:3])

    def test_mutation_during_checksum_does_not_publish(self):
        t = self.task()
        sha = dl._sha256
        def changed(path, *args):
            digest = sha(path, *args)
            self.part.write_bytes(b'changed')
            return digest
        with patch.object(dl, '_sha256', side_effect=changed):
            self.transfer(t, Response())
        self.assertEqual(t.status, dl.ST_ERROR)
        self.assertFalse(self.dest.exists())

    def test_ignored_range_restarts_verified_content(self):
        t = self.task()
        self.part.write_bytes(OLD[:3])
        self.transfer(t, Response())
        self.assertEqual(self.opener.open.call_args.args[0].get_header('Range'), 'bytes=3-')
        self.assertEqual(self.dest.read_bytes(), BODY)
        self.assertEqual(t.verification_status, 'verified')

    def test_same_name_with_occupied_suffix_keeps_all_existing_files(self):
        self.dest.write_bytes(OLD)
        other = self.root / 'model (41).safetensors'
        other.write_bytes(b'keep')
        t = self.task(fileId=41)
        self.transfer(t, Response())
        self.assertEqual(self.dest.read_bytes(), OLD)
        self.assertEqual(other.read_bytes(), b'keep')
        self.assertEqual(Path(t.output_path).read_bytes(), BODY)
        self.assertEqual(t.status, dl.ST_DONE)

    def test_part_link_cannot_change_existing_model(self):
        self.dest.write_bytes(OLD)
        try:
            os.link(self.dest, self.part)
        except OSError:
            self.skipTest('hard links not supported')
        t = self.task()
        self.transfer(t, Response())
        self.assertEqual(t.status, dl.ST_ERROR)
        self.assertEqual(self.dest.read_bytes(), OLD)


if __name__ == '__main__':
    unittest.main()
