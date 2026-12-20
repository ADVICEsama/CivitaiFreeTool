"""Local, flattened poster composition. Reuse card fonts, never embed source metadata."""
import base64
import io
from pathlib import Path
import sys

from PIL import Image, ImageDraw, ImageOps
import qrcode

import image_gallery
from model_share import drawing_tools, model_url, plain


SIZES = {'16:9': (1600, 900), '1:1': (1200, 1200), '4:5': (1200, 1500), '9:16': (1080, 1920)}
LAYERS = ('cover', 'terrain', 'author', 'version', 'qr')


def local_cover(item, cfg, thumb_path):
    # Never trigger an online fetch while adjusting the design.
    if item.get('local_path'):
        with open(item['local_path'], 'rb') as stream:
            data = stream.read(image_gallery.LIMIT + 1)
        if len(data) > image_gallery.LIMIT:
            raise ValueError('oversize')
        return data
    cached = image_gallery.cache_load(item, cfg, 'original')
    if cached:
        return cached
    preview = image_gallery.cache_load(item, cfg, 'preview') or {}
    raw = preview.get('b64') or item.get('b64')
    if raw:
        return base64.b64decode(raw, validate=True)
    if thumb_path and item.get('url') and cfg.get('cache_detail_images', True):
        for size in (1024, 512, 256, 160):
            try:
                with open(thumb_path(item['url'], size), 'rb') as f:
                    thumb = f.read(4*1024*1024)
                with Image.open(io.BytesIO(thumb)) as im:
                    im.verify()
                return thumb
            except (OSError, ValueError):
                continue
    return None


def compose(detail, design, cfg, thumb_path=None):
    ratio = design['ratio']
    w, h = SIZES[ratio]
    template = design['template']
    theme = design['theme']
    if template not in ('index', 'print') or theme not in ('dark', 'light'):
        raise ValueError
    if any(type(design[key]) is not bool for key in LAYERS):
        raise ValueError
    x, y, index = (design[k] for k in ('x', 'y', 'index'))
    zoom = design.get('zoom', 100)
    if type(zoom) is not int or not 100 <= zoom <= 250:
        raise ValueError
    if any(type(v) is not int for v in (x, y, index)) or not (0 <= x <= 100 and 0 <= y <= 100):
        raise ValueError
    covers = detail.get('covers') or []
    if not 0 <= index < max(1, len(covers)):
        raise ValueError
    cover = local_cover(covers[index], cfg, thumb_path) if design['cover'] and covers else None
    light = theme == 'light'
    bg, fg, muted = ('#f2f2ea', '#19221d', '#47564c') if light else ('#1b2020', '#f0f2e8', '#b2c0b7')
    yellow = '#fff000'
    out = Image.new('RGB', (w, h), bg)
    draw = ImageDraw.Draw(out)
    assets = Path(getattr(sys, '_MEIPASS', Path(__file__).resolve().parent)) / 'web'
    text, measure, _, clip, block = drawing_tools(draw, assets/'fonts', cfg)
    if design['terrain']:
        with Image.open(assets/'model-share-contours.png') as texture:
            lines = texture.convert('RGBA').resize((w, h), Image.Resampling.BILINEAR)
        mask = lines.getchannel('A').point(lambda a: round(a*.18))
        out.paste(fg, (0, 0, w, h), mask)
    pad = 56
    left, top, right = pad, pad, w-pad
    if cover:
        if template == 'print':
            # Full-bleed photo, caption in a separate bottom band.
            box = (0, 0, w, h-392)
            top = box[3]+30
        elif w > h:
            box = (pad, pad, w//2, h-pad)
            left = box[2]+pad
        else:
            box = (pad, pad, w-pad, h-498)
            top = box[3]+42
        with Image.open(io.BytesIO(cover)) as src:
            if src.width*src.height > 64_000_000:
                raise ValueError('oversize')
            src.draft('RGB', (w, h))
            oriented = ImageOps.exif_transpose(src).convert('RGBA')
            tw, th = box[2]-box[0], box[3]-box[1]
            scale = min(oriented.width/tw, oriented.height/th)*100/zoom
            cw, ch = min(oriented.width, tw*scale), min(oriented.height, th*scale)
            dx, dy = (oriented.width-cw)*x/100, (oriented.height-ch)*y/100
            tile = oriented.resize((tw, th), Image.Resampling.LANCZOS,
                                   box=(dx, dy, min(oriented.width, dx+cw), min(oriented.height, dy+ch)))
            out.paste(tile, box[:2], tile)
        if template == 'index':
            draw.rectangle((box[0], box[3]-8, box[0]+154, box[3]), fill=yellow)
    else:
        top = h//3 if template=='index' else h-392
        text('CFT', left-6, top-46, min(270, top-72), fg, True)
    info = detail.get('info') or {}
    title = plain(info.get('name') or Path(detail.get('name') or 'CFT').stem, 220)
    creator = info.get('creator')
    author = plain(creator.get('username') if isinstance(creator,dict) else creator, 100)
    version = info.get('version') or {}
    base = info.get('baseModel') or (version.get('baseModel') if isinstance(version,dict) else '')
    meta = [info.get('type'), base, version.get('name') if isinstance(version,dict) else version]
    metadata = '   /   '.join(plain(v, 80) for v in meta if v)
    url = model_url(detail)
    qr = url if design['qr'] else ''
    avail = right-left
    draw.rectangle((left, top, left+72, top+32), fill=yellow)
    text('CFT', left+14, top+24, 22, '#1b2020', True)
    text('MODEL  /  '+('INDEX' if template=='index' else 'PRINT'), left+90, top+24, 20, muted)
    text(ratio, right-measure(ratio,20), top+24, 20, muted)
    draw.line((left, top+54, right, top+54), fill=muted, width=2)
    tall = h-top >= 650
    if qr:
        code = qrcode.QRCode(border=4, box_size=5, error_correction=qrcode.constants.ERROR_CORRECT_M)
        code.add_data(qr)
        code.make(fit=True)
        stamp = code.make_image().convert('RGB')
        out.paste(stamp, (right-stamp.width, h-pad-stamp.height))
        if not tall:
            avail -= stamp.width+26
    size = 64 if tall else 48
    cursor = block(title, left, top+70, avail, size, 3 if tall else 2, fg, True)
    if design['author'] and author:
        text(clip(author, avail, 28), left, cursor+42, 28, muted)
        cursor += 45
    if design['version'] and metadata:
        text(clip(metadata, avail, 24), left, cursor+38, 24, fg)
    if tall:
        draw.line((left, h-122, left+235, h-122), fill=muted, width=2)
        text('CivitaiFreeTool', left, h-pad, 30, fg, True)
    for x1,x2,tint in ((0,w//2,yellow),(w//2,w*3//4,'#00cbe0'),(w*3//4,w,'#e547cf')):
        draw.rectangle((x1,0,x2,5),fill=tint)
    stream = io.BytesIO()
    out.save(stream, 'PNG', compress_level=3)
    return stream.getvalue(), bool(cover), bool(url)
