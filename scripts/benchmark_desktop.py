"""Compare onedir builds on Windows. Only run with the desktop app closed.

python scripts/benchmark_desktop.py <baseline-folder> <candidate-folder> --runs 5
Defaults to synthetic models. For a trusted local library with at least 8 covers:
    --models-dir <directory> [--repeat-warm] [--verify-covers] [--maximize]
    [--dense] [--view grid] [--fast-first] [--sweep-ms 3200]
This scans the folder in place, without copying model weights. The settings,
download target and thumbnail cache are disposable, not the installed ones.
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
      if(state.models.length===EXPECTED_COUNT&&root.dataset.rendering==="false"&&report.first)
        report.gallery??=Date.now();
      if(report.eight && report.gallery && t-start>=1200)break;
    }
    report.count=state.models.length;
    report.finalWidth=innerWidth; report.finalHeight=innerHeight;
    report.view=state.mmView;
    report.columns=mmMasonryColumns(root);
    report.mounted=root.querySelectorAll('.ms-img').length;
    report.maxGap=Math.round(Math.max(...gaps));
    report.stalls=gaps.filter(n=>n>50).length;
    // A scroller reaching the bottom says nothing about the pixels inside.
    // Sample the last presented window without forcing layout on every frame.
    const visible=new Set(), covered=new Set(state.models.filter(r=>r.has_cover).map(r=>r.path));
    const loaded=card=>{
      const img=card.querySelector('img.ms-img');
      return card.dataset.modelVisible!=='false' && img?.dataset.path===card.dataset.path &&
             img.complete && img.naturalWidth>0;
    };
    const observe=new IntersectionObserver(entries=>{
      for(const e of entries){
        if(e.isIntersecting && covered.has(e.target.dataset.path) && e.intersectionRect.height>0)
          visible.add(e.target);
        else visible.delete(e.target);
      }
    },{root:vp,threshold:0.001});
    if (STRESS_LIBRARY) for(const card of root.children) observe.observe(card);
    const totals={scroll:[0,0],sweep:[0,0]};
    if (VERIFY_COVERS) totals.traverse=[0,0];
    report.peakVisible=0;
    function sample(which) {
      report.peakVisible=Math.max(report.peakVisible,visible.size);
      for (const card of visible) {
        totals[which][0]++;
        if(!loaded(card)) totals[which][1]++;
      }
    }
    const scroll=[];
    await frame(); last=now();
    if(!FAST_FIRST){
      for(let i=1;i<=80;i++){
        vp.scrollTop=i*34;
        await frame();const t=now();scroll.push(t-last);last=t;
        if(STRESS_LIBRARY) sample('scroll');
      }
      report.scrollMax=Math.round(Math.max(...scroll));
      report.scroll95=Math.round(scroll.sort((a,b)=>a-b)[75]);
    }
    if (STRESS_LIBRARY) {
      report.covered=covered.size;
      const sweep=[];
      async function settle(at) {
        const since=now();
        let stable=0;
        while(now()-since<5000){
          if(at==='bottom') vp.scrollTop=vp.scrollHeight;
          await frame();
          // First decodes can change masonry height. Do not report the old
          // end of the scroller as the bottom after a late aspect-ratio update.
          const anchored=at!=='bottom'||vp.scrollTop>=vp.scrollHeight-vp.clientHeight-2;
          if(anchored && visible.size && [...visible].every(loaded)) stable++; else stable=0;
          if(stable>=3) break;
        }
        const box=vp.getBoundingClientRect();
        const inView=[...root.children].filter(card=>{
          if(!covered.has(card.dataset.path))return false;
          const rect=card.getBoundingClientRect();
          return rect.bottom>box.top+1 && rect.top<box.bottom-1;
        });
        report[at+'Ms']=Math.round(now()-since);
        report[at+'Count']=inView.length;
        report[at+'Missing']=inView.filter(card=>!loaded(card)).length;
        if(at==='bottom') report.bottom=vp.scrollTop>0 && vp.scrollTop>=vp.scrollHeight-vp.clientHeight-2;
      }
      if(!FAST_FIRST)await settle('stop');
      report.scrollDuration=Math.round(scroll.reduce((a,b)=>a+b,0));
      if (VERIFY_COVERS && !FAST_FIRST) {
        // Do not turn coverage into a pass just by waiting at each step.
        // Continue the normal scroll all the way to the bottom before the
        // stress sweep warms the library, without waiting for image loads.
        const begin=now();
        let steps=0;
        while(vp.scrollTop<vp.scrollHeight-vp.clientHeight-2 && now()-begin<45000){
          vp.scrollTop+=34;
          await frame();
          sample('traverse');
          steps++;
        }
        report.traverseSteps=steps;
        report.traverseMs=Math.round(now()-begin);
        report.traverseEnd=vp.scrollTop>=vp.scrollHeight-vp.clientHeight-2;
        await settle('traverseStop');
      }
      // Frame-count sweeps measure throughput but travel faster on faster builds.
      // For equal-velocity comparisons, use elapsed time in both directions.
      vp.scrollTop=0;
      await frame();
      const duration=SWEEP_MS;
      for (const down of [true,false]) {
        const begin=now();
        last=begin;
        for (let i=1;;i++) {
          const progress=duration?Math.min(1,(last-begin)/duration):i/80;
          vp.scrollTop=(vp.scrollHeight-vp.clientHeight)*(down?progress:1-progress);
          await frame();
          const current=now();
          sweep.push(current-last);
          last=current;
          sample('sweep');
          if(progress>=1)break;
        }
        if(down) {
          [report.downSamples,report.downBlanks]=totals.sweep;
          report.downDuration=Math.round(last-begin);
          report.downFrames=sweep.length;
          await settle('bottom');
        }
      }
      await settle('top');
      if (VERIFY_COVERS) {
        // Separate pass: wait for real decoded images at each stop. Only
        // numbers leave the probe, never paths, names, prompts or pixels.
        const checked=new Set(), begin=now();
        let stops=0, slowest=0;
        async function checkScreen(){
          const start=now();
          let stable=0;
          do {
            await frame();
            const cards=[...visible];
            const images=cards.filter(loaded).map(c=>c.querySelector('img.ms-img'));
            await Promise.all(images.map(async img=>{
              try {
                await img.decode();
                const card=img.closest('.ms-card');
                if(card && visible.has(card) && loaded(card))checked.add(img.dataset.path);
              } catch {}
            }));
            if(cards.length && cards.every(c=>loaded(c)&&checked.has(c.dataset.path)))stable++; else stable=0;
          } while(stable<3 && now()-start<2500 && now()-begin<90000);
          slowest=Math.max(slowest,now()-start);
          stops++;
        }
        while(now()-begin<90000){
          await checkScreen();
          if(vp.scrollTop>=vp.scrollHeight-vp.clientHeight-2 || checked.size===covered.size)break;
          vp.scrollTop+=Math.max(1,Math.floor(vp.clientHeight*.8));
        }
        // Late layout shifts can move a card past a stop. Visit every miss.
        for(const card of root.children){
          if(now()-begin>=90000)break;
          if(covered.has(card.dataset.path)&&!checked.has(card.dataset.path)){
            card.scrollIntoView({block:'center',behavior:'instant'});
            await checkScreen();
          }
        }
        report.checked=checked.size;
        report.stops=stops;
        report.checkMs=Math.round(now()-begin);
        report.slowestStop=Math.round(slowest);
      }
      observe.disconnect();
      for(const [which,[total,missing]] of Object.entries(totals)){
        report[which+'Samples']=total;
        report[which+'Blanks']=missing;
      }
      report.sweep95=Math.round(sweep.sort((a,b)=>a-b)[Math.ceil(sweep.length*.95)-1]);
      report.sweepMax=Math.round(sweep[sweep.length-1]);
      report.sweepStalls=sweep.filter(n=>n>50).length;
      const changes=[];
      const order=['grid','masonry','grid','masonry'];
      if(report.view==='grid')order.reverse();
      for (const view of order) {
        const before=now();
        mmSetView(view);
        await frame(); await frame();
        changes.push(Math.round(now()-before));
      }
      report.switchMax=Math.max(...changes);
    }
  }catch(e){report.error=e.name || "probe failed";}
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


def maximize_sample(pid):
    """Maximize only the benchmark process, not an existing desktop window."""
    user = ctypes.windll.user32

    @ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
    def show(hwnd, _):
        owner = ctypes.c_ulong()
        window = ctypes.c_void_p(hwnd)
        user.GetWindowThreadProcessId(window, ctypes.byref(owner))
        if owner.value == pid and user.IsWindowVisible(window):
            title = ctypes.create_unicode_buffer(128)
            user.GetWindowTextW(window, title, len(title))
            if title.value == 'CivitaiFreeTool':
                user.ShowWindowAsync(window, 3)
                return 0
        return 1

    return not user.EnumWindows(show, 0)


def measure(src, home, models, expected=415, stress=False, verify=False, maximize=False,
            view="waterfall", dense=False, fast_first=False, sweep_ms=0):
    exe = home / 'CivitaiFreeToolWeb.exe'
    shutil.copy2(src / exe.name, exe)
    shutil.copytree(src / '_internal', home / '_internal')
    index = home / '_internal/web/index.html'
    html = index.read_text('utf8')
    assert html.count('<head>') == 1
    probe = PROBE.replace('EXPECTED_COUNT', str(expected)).replace('STRESS_LIBRARY', json.dumps(stress))
    probe = probe.replace("VERIFY_COVERS", json.dumps(verify))
    probe = probe.replace("FAST_FIRST", json.dumps(fast_first)).replace("SWEEP_MS", str(sweep_ms))
    index.write_text(html.replace('<head>', '<head>' + probe), encoding='utf8')
    downloads = home / 'downloads'
    downloads.mkdir()
    cfg = dict(default_page='models', model_toolbar_locked=True, masonry_card_width=170,
               model_pagination=False, models_dirs=[str(models)], performance_prompt_version=99,
               theme='dark_endfield', ui_zoom=110, performance_profile='extreme', effects_fps_limit=0,
               terrain_pixel_ratio=2, show_fps=True, default_view=view, onboarding_done=True,
               browser_fallback_enabled=False, close_action='exit', download_dir=str(downloads),
               models_dir=str(models))
    if dense:
        cfg.update(model_grid_size=100, masonry_card_width=140, masonry_info_mode='fade',
                   masonry_overlay_size='full')
    (home / 'user_config.json').write_text(json.dumps(cfg), encoding='utf8')
    env = dict(os.environ, LOCALAPPDATA=str(home), APPDATA=str(home), USERPROFILE=str(home),
               CFT_NO_BROWSER_OPEN='1')
    log = home / 'CivitaiFreeToolWeb/startup.log'
    error = home / 'error.log'
    epoch = round(time.time()*1000)
    start = time.monotonic()
    proc = subprocess.Popen([str(exe), '--window'], env=env, cwd=home)
    shown = None
    maximized = False
    try:
        while proc.poll() is None and time.monotonic()-start < (165 if verify else 70 if stress else 40):
            if not shown and log.exists() and 'native window shown' in log.read_text('utf8', errors='replace'):
                shown = round((time.monotonic()-start)*1000)
            if maximize and shown and not maximized:
                maximized = maximize_sample(proc.pid)
            if error.exists():
                tail = error.read_text('utf8', errors='replace').partition('BENCHDONE')[2]
                if '{' in tail:
                    try:
                        data = json.JSONDecoder().raw_decode(tail[tail.index('{'):])[0]
                    except json.JSONDecodeError:
                        time.sleep(.01)
                        continue
                    if not shown or data.get('count') != expected or data.get('error') or not data.get('eight'):
                        raise RuntimeError(data)
                    required = ['bottom', 'gallery', 'sweepSamples', 'bottomCount', 'topCount']
                    if not fast_first:
                        required.extend(['scrollSamples', 'stopCount'])
                    if data.get('view') != ('grid' if view == 'grid' else 'masonry'):
                        raise RuntimeError('Unexpected model view')
                    if stress and not all(data.get(k) for k in required):
                        raise RuntimeError(data)
                    if maximize and (not maximized or data['width'] != data['finalWidth'] or
                                     data['height'] != data['finalHeight']):
                        raise RuntimeError('Window not maximized before UI readiness')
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
    parser.add_argument('--view', choices=('waterfall', 'grid'), default='waterfall')
    parser.add_argument('--dense', action='store_true', help='100px grid, 140px masonry, full hover overlay')
    parser.add_argument('--fast-first', action='store_true', help='Start with the fast sweep; no normal scroll first')
    parser.add_argument('--sweep-ms', type=int, default=0, help='Time per scroll direction in ms instead of 80 frames')
    parser.add_argument('--maximize', action='store_true', help='Maximize before the first page render')
    parser.add_argument('--runs', type=int, default=5)
    source = parser.add_mutually_exclusive_group()
    source.add_argument('--large', action='store_true')
    source.add_argument('--models-dir', type=Path, help='Read an existing local model library instead of fixtures')
    parser.add_argument('--repeat-warm', action='store_true', help='Repeat each sample with only its generated thumbnails')
    parser.add_argument('--verify-covers', action='store_true', help='Measure a full-length scroll, then stop and decode every covered card')
    args = parser.parse_args()
    if args.sweep_ms and (not 100 <= args.sweep_ms <= 15000 or not args.models_dir):
        parser.error('--sweep-ms requires --models-dir and 100..15000 ms')
    if args.fast_first and not args.models_dir:
        parser.error('--fast-first requires --models-dir')
    if args.verify_covers and not args.models_dir:
        parser.error('--verify-covers requires --models-dir')
    if os.name != 'nt':
        parser.error('Windows required')
    if b'CivitaiFreeToolWeb.exe' in subprocess.check_output(['tasklist', '/FO', 'CSV', '/NH']):
        parser.error('Please close the desktop app before benchmarking')
    with tempfile.TemporaryDirectory(prefix='cft-p2-', ignore_cleanup_errors=True) as scratch:
        root = Path(scratch)
        real = args.models_dir is not None
        if real:
            import sys
            sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
            import model_manager
            models = args.models_dir.resolve()
            if not models.is_dir() or models == root or models in root.parents:
                parser.error('Use a dedicated model directory outside the test workspace')
            expected = len(model_manager.scan_models(str(models)))
            if expected < 8:
                parser.error('At least 8 models with viewable covers required')
        else:
            models = root / 'fixtures'
            models.mkdir()
            fixture(models, args.large)
            expected = 415
        for run in range(args.runs):
            for src in args.builds[::(-1 if run % 2 else 1)]:
                previous = None
                for warm in range(2 if args.repeat_warm else 1):
                    home = Path(tempfile.mkdtemp(dir=root))
                    if warm:
                        shutil.copytree(previous / 'detail_thumb_cache', home / 'detail_thumb_cache')
                    data = measure(src.resolve(), home, models, expected, real, args.verify_covers, args.maximize,
                                   args.view, args.dense, args.fast_first, args.sweep_ms)
                    print(json.dumps(dict(run=run+1, build=src.parent.name, large=args.large,
                                          library=real, warm=bool(warm), **data)), flush=True)
                    if args.verify_covers and not args.fast_first and not data.get('traverseEnd'):
                        raise RuntimeError('Full-length scroll timed out')
                    if args.verify_covers and data.get('checked') != data.get('covered'):
                        raise RuntimeError('Not all local covers decoded')
                    previous = home
                    time.sleep(.8)


if __name__ == '__main__':
    main()
