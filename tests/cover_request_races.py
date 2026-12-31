"""Race the actual UI cover pipeline with deterministic out-of-order replies."""
from pathlib import Path
import subprocess
from playwright.sync_api import sync_playwright

def check(page):
    page.wait_for_function('window.__ready')
    page.evaluate("""async()=>{
      const original=api.call.bind(api),pending=[];
      api.call=(method,...args)=>{
        if(method!=='get_covers'||args[0][0]!=='synthetic')return original(method,...args);
        return new Promise((resolve,reject)=>pending.push({resolve,reject}));
      };
      const path='synthetic',read=edge=>mmReadCovers([path],edge);
      const verify=(ok,what)=>{if(!ok)throw Error(what)};
      const first=read(384),second=read(384),third=read(256);
      verify(pending.length===1,'duplicate reads');
      const big=read(960);
      pending[1].resolve({synthetic:'large'});
      await big;
      pending[0].resolve({synthetic:'small'});
      await Promise.all([first,second,third]);
      verify(state.coverCache.get(path).endsWith('large')&&mmCoverEdges.get(path)===960,'downgrade');
      mmInvalidateCover(path);
      const stale=read(480);
      mmInvalidateCover(path);
      const updated=read(480);
      pending[2].resolve({});
      await stale;
      verify(!mmMissingCovers.has(path)&&mmCoverReads.has(path),'stale negative');
      pending[3].resolve({synthetic:'replacement'});
      await updated;
      verify(state.coverCache.get(path).endsWith('replacement'),'replacement missing');
      mmInvalidateCover(path);
      const old=read(384);
      mmResetCoverRequests();
      pending[4].resolve({synthetic:'obsolete'});
      await old;
      verify(!state.coverCache.has(path),'stale after rescan');
      const error=read(384);
      pending[5].reject(Error('simulated'));
      await error;
      verify(!mmCoverReads.has(path)&&!mmMissingCovers.has(path),'failed read poisoned cache');
      const retry=read(384);
      pending[6].resolve({synthetic:'retry'});
      await retry;
      verify(state.coverCache.get(path).endsWith('retry'),'retry failed');
      // Native bulk results may arrive after replacement or a newer scan.
      const fast='synthetic-fast',slow='synthetic-slow',disk='file:///demo.jpg';
      const batches=[];
      api.call=(method,...args)=>{
        if(method!=='warm_gallery')return original(method,...args);
        return new Promise(resolve=>batches.push({paths:args[0],resolve}));
      };
      const warm=()=>mmWarmLocalGallery([fast,slow],320,mmPrefetchToken);
      const partial=warm();
      batches[0].resolve({[fast]:disk});
      await Promise.resolve();
      verify(state.coverCache.get(fast)===disk,'completed file delayed');
      verify(batches[1].paths.length===1&&batches[1].paths[0]===slow,'slow file dropped');
      mmInvalidateCover(slow);
      batches[1].resolve({[slow]:disk});
      await partial;
      verify(!state.coverCache.has(slow),'replaced file resurrected');
      mmInvalidateCover(fast);
      const cancelled=warm();
      mmResetCoverRequests();
      batches[2].resolve({[fast]:disk,[slow]:disk});
      await cancelled;
      verify(!state.coverCache.has(fast)&&!state.coverCache.has(slow),'stale disk result');
      // A ready local file can win against the same preview, not a higher
      // resolution request. The losing bridge response must stay obsolete.
      let release;
      api.call=method=>method==='warm_gallery'?Promise.resolve({[fast]:disk}):
        new Promise(resolve=>{release=resolve;});
      const preview=mmReadCovers([fast],320);
      await mmWarmLocalGallery([fast],320,mmPrefetchToken);
      verify(state.coverCache.get(fast)===disk,'ready preview blocked by slow batch');
      release({[fast]:'late'});
      await preview;
      verify(state.coverCache.get(fast)===disk,'late bridge overwrote disk hit');
      mmInvalidateCover(fast);
      const detail=mmReadCovers([fast],960);
      await mmWarmLocalGallery([fast],320,mmPrefetchToken);
      verify(mmCoverReads.get(fast)?.edge===960,'detail read cancelled by preview');
      release({[fast]:'detail'});
      await detail;
      verify(mmCoverEdges.get(fast)===960,'detail resolution lost');
      api.call=original;
    }""")

if __name__=='__main__':
    server=subprocess.Popen(['node','-e',"require('./scripts/preview_endfield_settings.cjs').listen(0,'127.0.0.1',function(){console.log(this.address().port)})"],stdout=subprocess.PIPE,cwd=Path(__file__).resolve().parents[1])
    try:
        port=int(server.stdout.readline())
        with sync_playwright() as pw:
            browser=pw.chromium.launch()
            page=browser.new_page()
            errors=[]
            page.on('pageerror',lambda e:errors.append(str(e)))
            page.on('console',lambda m:errors.append(m.text) if 'CFT visual frame' in m.text else None)
            page.goto(f'http://127.0.0.1:{port}/?models=masonry')
            check(page)
            assert not errors,errors
            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=5)
