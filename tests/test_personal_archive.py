"""All application data and models here are temporary synthetic fixtures."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import config
import data_storage
import personal_archive
import webui


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / 'data'
        self.source.mkdir()
        directory = patch.object(config, 'APP_DIR', str(self.source))
        directory.start()
        self.addCleanup(directory.stop)
        self.api = webui.Api.__new__(webui.Api)
        self.path = self.root / '测试模型.safetensors'
        self.path.write_bytes(b'fixture')
        self.api.model_rows = [dict(path=str(self.path), verId=42)]
        self.read = lambda: self.api.get_personal_archive(str(self.path))
        self.save = lambda row: self.api.save_personal_archive(str(self.path), row['token'], row['fields'])

    def test_rename_and_isolation(self):
        info = self.path.with_suffix('.json')
        info.write_bytes(b'{"version_id":42}')
        record = self.read()
        record['fields'].update(notes='一行\n two', rating=4, tags='甲, B', parameters='CFG 5',
                                combinations='A+B', workflows='w.json', examples='my example.png')
        self.assertTrue(self.save(record)['ok'])
        self.assertEqual(info.read_bytes(), b'{"version_id":42}')
        self.assertEqual(self.path.read_bytes(), b'fixture')
        self.assertNotIn(self.path.name.encode(), (self.source/data_storage.ARCHIVE_NAME).read_bytes())
        self.path = self.path.rename(self.root/'renamed.safetensors')
        self.api.model_rows[0]['path'] = str(self.path)
        self.assertEqual(self.read()['fields'], record['fields'])
        self.api.model_rows[0]['verId'] = 43
        self.assertFalse(self.read()['fields']['notes'])
        self.assertEqual(self.save(record)['error'], 'conflict')

    def test_existing_unversioned(self):
        row = self.api.model_rows[0]
        row['verId'] = ''
        record = self.read()
        record['fields']['notes'] = 'before'
        self.save(record)
        row['verId'] = 324
        current = self.read()
        self.assertEqual(current['fields']['notes'], 'before')
        self.assertTrue(self.save(current)['ok'])
        row['verId'] = 325
        self.assertFalse(self.read()['fields']['notes'])

    def test_concurrent_edits_and_replacement(self):
        record = self.read()
        record['fields']['notes'] = 'private'
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(self.save, [record, record]))
        self.assertCountEqual([r.get('error') for r in results], [None,'conflict'])
        current = self.read()
        self.path.write_bytes(b'changed content')
        self.assertEqual(self.save(current)['error'], 'conflict')
        self.assertFalse(self.read()['fields']['notes'])

    def test_invalid_request(self):
        self.assertFalse(self.api.get_personal_archive(str(__file__))['ok'])
        self.assertFalse(list(self.source.iterdir()))
        record = self.read()
        for key, value in [('notes','x'*16001), ('rating',6), ('rating',True), ('url','no')]:
            self.assertFalse(self.api.save_personal_archive(str(self.path), record['token'],
                             {**record['fields'], key:value})['ok'])
        self.assertEqual(self.read(), record)

    def test_migration_and_cache(self):
        with patch.object(personal_archive.model_manager,'compute_sha256',
                          wraps=personal_archive.model_manager.compute_sha256) as compute:
            record = self.read()
            record['fields']['rating'] = 3
            saved = self.save(record)
            target = self.root/'new'
            result = data_storage.migrate(self.source, target, self.source)
            self.assertTrue(result['ok'], result)
            config.APP_DIR = str(target)
            self.assertEqual(self.read(), saved)
            self.assertEqual(compute.call_count, 1)
