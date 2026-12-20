"""Local poster renderer/bridge tests. No network, user library, clipboard or real dialogs."""
import base64
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from PIL import Image, PngImagePlugin

import model_poster
import model_share
import webui


def design(**changes):
    return dict(dict(template='index', ratio='4:5', theme='dark', x=50, y=50,
                     index=0, cover=True, terrain=True, qr=True, version=True, author=True), **changes)


class PosterTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)/'synthetic.safetensors'
        self.path.write_bytes(b'fake model')
        img = Image.new('RGB',(320,240),'#095C3A')
        img.paste('#340A36',(0,0,120,240))
        img.paste('#f0d734',(0,0,320,30))
        meta = PngImagePlugin.PngInfo()
        meta.add_text('parameters','synthetic-private-marker')
        self.cover = self.path.with_suffix('.png')
        img.save(self.cover,pnginfo=meta)
        self.detail = {'ok':True, 'path':str(self.path), 'covers':[{'local_path':str(self.cover)}],
                       'info':{'name':'風景 / Still Life', 'url':'https://civitai.com/models/53/test?token=private#frag',
                               'type':'LoRA','baseModel':'Studio','creator':{'username':'Artist'},
                               'description':'synthetic-private-marker','version':{'name':'v1.0'}}}
        self.api=webui.Api.__new__(webui.Api)
        self.api.cfg={}
        self.api.model_rows=[dict(path=str(self.path))]
        self.api.get_model_detail=Mock(return_value=json.dumps(self.detail))

    def test_layouts_and_privacy(self):
        self.assertEqual(model_share.model_url(self.detail),'https://civitai.com/models/53')
        for template in ('print','index'):
            for ratio, size in model_poster.SIZES.items():
                for theme in ('dark','light'):
                    data,cover,link=model_poster.compose(self.detail,design(template=template,ratio=ratio,theme=theme),{})
                    self.assertTrue(cover and link)
                    with Image.open(io.BytesIO(data)) as im:
                        self.assertEqual(im.size,size)
                        self.assertEqual(im.format,'PNG')
                        self.assertFalse(im.info)
                        self.assertFalse(im.getexif())
                    self.assertNotIn(b'synthetic-private-marker',data)
                    self.assertNotIn(str(self.cover).encode(),data)

    def test_layers_and_crop(self):
        compose=lambda **kw: hashlib.sha256(model_poster.compose(self.detail,design(**kw),{})[0]).hexdigest()
        original=compose()
        for key in model_poster.LAYERS:
            self.assertNotEqual(original,compose(**{key:False}),key)
        self.assertNotEqual(compose(x=0,ratio='16:9'),compose(x=100,ratio='16:9'))
        self.assertNotEqual(compose(y=0,ratio='1:1'),compose(y=100,ratio='1:1'))
        self.assertNotEqual(compose(zoom=150),original)
        self.detail['covers']=[]
        self.assertEqual(compose(),compose(cover=False))

    def test_export_identical_and_stale(self):
        first=self.api.preview_model_poster(str(self.path),design())
        data=base64.b64decode(first['b64'])
        self.assertEqual(first['token'],hashlib.sha256(data).hexdigest())
        self.api._window_appearance_controller=Mock()
        with patch('image_gallery.copy_clipboard_image',return_value=True) as copy:
            self.assertTrue(self.api.export_model_poster(first['token'],'copy')['ok'])
            self.assertEqual(copy.call_args.args[0],data)
        dest=self.path.with_name('out.png')
        window=Mock()
        with patch.object(webui.webview,'windows',[window]):
            window.create_file_dialog.return_value=None
            self.assertTrue(self.api.export_model_poster(first['token'],'save')['canceled'])
            self.assertFalse(dest.exists())
            window.create_file_dialog.return_value=[str(dest)]
            self.assertTrue(self.api.export_model_poster(first['token'],'save')['ok'])
            self.assertEqual(dest.read_bytes(),data)
        second=self.api.preview_model_poster(str(self.path),design(cover=False))
        self.assertFalse(self.api.export_model_poster(first['token'],'save')['ok'])
        self.assertTrue(self.api.export_model_poster(second['token'],'release')['ok'])
        self.assertFalse(self.api.export_model_poster(second['token'],'copy')['ok'])

    def test_invalid_design_or_unscanned(self):
        for bad in [design(index=-1),design(cover=1),design(x=150),design(ratio='free'),{}]:
            self.assertFalse(self.api.preview_model_poster(str(self.path),bad)['ok'])
        self.assertFalse(self.api.preview_model_poster(str(self.cover),design())['ok'])

    def test_local_thumb_only_and_disabled_cache(self):
        self.detail['covers']=[{'url':'https://example.invalid/synthetic.png'}]
        lookup=Mock(return_value=self.cover)
        with patch('image_gallery.cache_load',return_value=None), patch('urllib.request.urlopen') as request:
            self.assertTrue(model_poster.compose(self.detail,design(),{},lookup)[1])
            lookup.assert_called_once_with('https://example.invalid/synthetic.png',1024)
            self.assertFalse(model_poster.compose(self.detail,design(),{'cache_detail_images':False},lookup)[1])
            self.assertEqual(lookup.call_count,1)
            request.assert_not_called()
