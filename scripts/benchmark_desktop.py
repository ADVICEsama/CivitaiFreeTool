"""Compare onedir builds on Windows. Only run with the desktop app closed.

python scripts/benchmark_desktop.py <baseline-folder> <candidate-folder> --runs 5
Each sample uses a disposable installation without personal settings or models.
"""
import argparse
import ctypes
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time


PROBE = """<script>
addEventListener("cft:ui-ready", async () => {
  const root=document.getElementById("mmMasonry"), vp=document.getElementById("mmMasonryViewport");
  const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve)), now=()=>performance.now();
  const report={width:innerWidth,height:innerHeight,dom:Math.round(performance.getEntriesByType("navigation")[0].domContentLoadedEventEnd)};
  try {
    await frame(); await frame();
    report.ready=Date.now();
    report.front=Math.round(now());
    const start=now(), seen=new Set(), gaps=[];
    let last=start, decoded=0;
    while(now()-start<12000){
      await frame();
      const t=now();
      gaps.push(t-last); last=t;
      for (const img of root.querySelectorAll("img.ms-img[src]")){
        if(seen.has(img))continue;
        seen.add(img);
        img.decode().then(()=>{
          if(!img.isConnected||!img.naturalWidth)return;
          decoded++;
          report.first??=Date.now();
          if(decoded===8)report.eight=Date.now();
        }).catch(()=>{});
      }
      if(state.models.length===415&&root.dataset.rendering==="false"&&report.first)
        report.gallery??=Date.now();
      if(report.eight && report.gallery && t-start>=1200)break;
    }
    report.count=state.models.length;
    report.maxGap=Math.round(Math.max(...gaps));
    report.stalls=gaps.filter(n=>n>50).length;
    const scroll=[];
    await frame(); last=now();
    for(let i=1;i<=80;i++){
      vp.scrollTop=i*34;
      await frame();const t=now();scroll.push(t-last);last=t;
    }
    report.scroll95=Math.round(scroll.sort((a,b)=>a-b)[75]);
  }catch(e){report.error=String(e).slice(0,120);}
  await window.pywebview.api.log_error("BENCHDONE",JSON.stringify(report));
},{once:true});
</script>"""


def fixture(root, large):
    from PIL import Image
    source = Path(__file__).resolve().parents[1] / 'web' / 'logo.png'
    # The same on-disk bytes are reused in both arms. No real models or downloads.
    for n in range(415):
        stem = root / ('Fixture model %04d' % n)
        stem.with_suffix('.safetensors').write_bytes(b'fixture')
        if large and n < 32:
            with Image.effect_noise((1920, 1280), 32).convert('RGB') as im:
                if n % 2:
                    im.save(stem.with_suffix('.cover.jpg'), quality=92)
                else:
                    im.save(stem.with_suffix('.cover.png'), compress_level=1)
        else:
            shutil.copyfile(source, stem.with_suffix('.cover.png'))


def close_sample(pid):
    user = ctypes.windll.user32

    @ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
    def close(hwnd, _):
        owner = ctypes.c_ulong()
        user.GetWindowThreadProcessId(ctypes.c_void_p(hwnd), ctypes.byref(owner))
        if owner.value == pid and user.IsWindowVisible(ctypes.c_void_p(hwnd)):
            user.PostMessageW(ctypes.c_void_p(hwnd), 0x10, 0, 0)
        return 1

    user.EnumWindows(close, 0)


def measure(src, home, models):
    exe = home / 'CivitaiFreeToolWeb.exe'
    shutil.copy2(src / exe.name, exe)
    shutil.copytree(src / '_internal', home / '_internal')
    index = home / '_internal/web/index.html'
    html = index.read_text('utf8')
    assert html.count('<head>') == 1
    index.write_text(html.replace('<head>', '<head>' + PROBE), encoding='utf8')
    cfg = dict(default_page='models', model_toolbar_locked=True, masonry_card_width=170,
               model_pagination=False, models_dirs=[str(models)], performance_prompt_version=99,
               theme='dark_endfield', ui_zoom=110, performance_profile='extreme', effects_fps_limit=0,
               terrain_pixel_ratio=2, show_fps=True, default_view='waterfall', onboarding_done=True,
               browser_fallback_enabled=False, close_action='exit', download_dir=str(models),
               models_dir=str(models))
    (home / 'user_config.json').write_text(json.dumps(cfg), encoding='utf8')
    env = dict(os.environ, LOCALAPPDATA=str(home), APPDATA=str(home), USERPROFILE=str(home),
               CFT_NO_BROWSER_OPEN='1')
    log = home / 'CivitaiFreeToolWeb/startup.log'
    error = home / 'error.log'
    epoch = round(time.time()*1000)
    start = time.monotonic()
    proc = subprocess.Popen([str(exe), '--window'], env=env, cwd=home)
    shown = None
    try:
        while proc.poll() is None and time.monotonic()-start < 40:
            if not shown and log.exists() and 'native window shown' in log.read_text('utf8', errors='replace'):
                shown = round((time.monotonic()-start)*1000)
            if error.exists():
                tail = error.read_text('utf8', errors='replace').partition('BENCHDONE')[2]
                if '{' in tail:
                    try:
                        data = json.JSONDecoder().raw_decode(tail[tail.index('{'):])[0]
                    except json.JSONDecodeError:
                        time.sleep(.01)
                        continue
                    if not shown or data.get('count') != 415 or data.get('error') or not data.get('eight'):
                        raise RuntimeError(data)
                    data['shown'] = shown
                    for key in ('ready', 'gallery', 'first', 'eight'):
                        data[key] -= epoch
                    return data
            time.sleep(.01)
        raise RuntimeError('Desktop sample did not complete')
    finally:
        if proc.poll() is None:
            close_sample(proc.pid)
        proc.wait(timeout=12)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('builds', type=Path, nargs='+')
    parser.add_argument('--runs', type=int, default=5)
    parser.add_argument('--large', action='store_true')
    args = parser.parse_args()
    if os.name != 'nt':
        parser.error('Windows required')
    if b'CivitaiFreeToolWeb.exe' in subprocess.check_output(['tasklist', '/FO', 'CSV', '/NH']):
        parser.error('Please close the desktop app before benchmarking')
    with tempfile.TemporaryDirectory(prefix='cft-p2-', ignore_cleanup_errors=True) as scratch:
        root = Path(scratch)
        models = root / 'fixtures'
        models.mkdir()
        fixture(models, args.large)
        for run in range(args.runs):
            for src in args.builds[::(-1 if run % 2 else 1)]:
                home = Path(tempfile.mkdtemp(dir=root))
                data = measure(src.resolve(), home, models)
                print(json.dumps(dict(run=run+1, build=src.parent.name, large=args.large, **data)), flush=True)
                time.sleep(.8)


if __name__ == '__main__':
    main()
