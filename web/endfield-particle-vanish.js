/* 粒化消散转场 —— Pow Particle Vanish
 *
 * 参数移植自参考实现 pow-particle-vanish-mit（Expo / Skia）：
 *   侵蚀波速 WAVE_SPEED 3.4（卡边/秒）、WAVE_MAX 0.34、按压弹簧 response 0.28s / damping 0.62、
 *   23×23 微粒格（超椭圆 |x|^5+|y|^5 > 1 剔除、10% 随机空洞）、
 *   粒径 0.015+0.031·rnd^1.7、漂移 0.015..0.085、时长 0.75..1.2（12% 概率 1.25..1.5）、
 *   明度 0.72..1.08、摆动 -1..1、缓动 1-(1-p)^2.4、收缩 1-0.74·p^1.1、透明度曲线，
 *   以及 splitmix64 确定性种子。全部保持原值。
 *
 * 差异（为接入本项目）：颜色由参考的蓝色卡面渐变改为主题金色系；
 * 用 Canvas 2D 预渲染的柔光圆点贴图代替 Skia 的模糊图层；侵蚀用 CSS 径向遮罩实现。
 *
 * 无新依赖。
 */
(function () {
  'use strict';

  // ── 时序与常量（与参考实现一致） ──
  var WAVE_SPEED = 3.4;   // 卡边/秒
  var WAVE_MAX = 0.34;
  var SPRING_RESPONSE = 0.28;
  var SPRING_DAMPING = 0.62;
  var SPRING_W = (2 * Math.PI) / SPRING_RESPONSE;
  var SPRING_K = SPRING_W * SPRING_W;
  var SPRING_C = 2 * SPRING_DAMPING * SPRING_W;

  var GRID = 23;
  var STRIDE = 9;
  var RELAY_DELAY = 0.42;   // 侵蚀基本完成后，下方卡片开始接力
  var RELAY_DUR = 0.42;

  function ss(x) { var t = Math.min(Math.max(x, 0), 1); return t * t * (3 - 2 * t); }

  // ── splitmix64 确定性随机（与参考实现一致） ──
  function makeRandom() {
    if (typeof BigInt === 'function') {
      var M = BigInt('0xFFFFFFFFFFFFFFFF');
      var G = BigInt('0x9E3779B97F4A7C15');
      var A = BigInt('0xBF58476D1CE4E5B9');
      var B = BigInt('0x94D049BB133111EB');
      var n30 = BigInt(30), n27 = BigInt(27), n31 = BigInt(31), n11 = BigInt(11);
      var state = BigInt('0x55AA2024');
      return function () {
        state = (state + G) & M;
        var z = state;
        z = ((z ^ (z >> n30)) * A) & M;
        z = ((z ^ (z >> n27)) * B) & M;
        z = z ^ (z >> n31);
        return Number(z >> n11) / 9007199254740992;
      };
    }
    var a = 0x55aa2024;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  var MOTES = null;
  function buildMotes() {
    if (MOTES) return MOTES;
    var rnd = makeRandom();
    var range = function (lo, hi) { return lo + (hi - lo) * rnd(); };
    var out = [];
    for (var j = 0; j < GRID; j++) {
      for (var i = 0; i < GRID; i++) {
        if (rnd() < 0.1) continue;                       // 有机空洞
        var fx = (i + range(0.1, 0.9)) / GRID;
        var fy = (j + range(0.1, 0.9)) / GRID;
        var cx = Math.abs(fx - 0.5) * 2;
        var cy = Math.abs(fy - 0.5) * 2;
        if (Math.pow(cx, 5) + Math.pow(cy, 5) > 1.0) continue;   // 圆角拒绝
        var big = rnd();
        out.push(
          fx, fy,
          0.015 + 0.031 * Math.pow(big, 1.7),   // r
          range(0, 2 * Math.PI),               // ang
          range(0.015, 0.085),                 // drift
          rnd(),                               // jitter
          rnd() < 0.12 ? range(1.25, 1.5) : range(0.75, 1.2),  // dur
          range(0.72, 1.08),                   // shade
          range(-1, 1)                         // wob
        );
      }
    }
    MOTES = out;
    return out;
  }

  // ── 金色柔光圆点贴图（替代参考实现的 blur 图层） ──
  var sprites = null;
  function buildSprites() {
    if (sprites) return sprites;
    var shades = [[1.0, 0.937, 0.004], [1.0, 0.83, 0.25], [0.85, 0.62, 0.05]];
    sprites = shades.map(function (c) {
      var S = 64, cv = document.createElement('canvas');
      cv.width = cv.height = S;
      var g = cv.getContext('2d');
      var grad = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
      grad.addColorStop(0, 'rgba(' + Math.round(c[0] * 255) + ',' + Math.round(c[1] * 255) + ',' + Math.round(c[2] * 255) + ',1)');
      grad.addColorStop(0.45, 'rgba(' + Math.round(c[0] * 255) + ',' + Math.round(c[1] * 255) + ',' + Math.round(c[2] * 255) + ',0.85)');
      grad.addColorStop(1, 'rgba(' + Math.round(c[0] * 255) + ',' + Math.round(c[1] * 255) + ',' + Math.round(c[2] * 255) + ',0)');
      g.fillStyle = grad;
      g.beginPath(); g.arc(S / 2, S / 2, S / 2, 0, Math.PI * 2); g.fill();
      return cv;
    });
    return sprites;
  }

  // ── 画布层 ──
  var cv = null, ctx = null, dpr = 1, zoom = 1, vw = 0, vh = 0;

  function ensureCanvas() {
    if (cv && cv.isConnected) return;
    cv = document.createElement('canvas');
    cv.id = 'cftVanishLayer';
    cv.setAttribute('aria-hidden', 'true');
    cv.style.cssText = 'position:fixed;left:0;top:0;z-index:10070;pointer-events:none;display:block';
    document.body.appendChild(cv);
    ctx = cv.getContext('2d');
  }

  function syncSize() {
    ensureCanvas();
    zoom = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    vw = window.innerWidth; vh = window.innerHeight;
    dpr = Math.min(3, window.devicePixelRatio || 1);
    var w = Math.max(1, Math.round(vw * dpr)), h = Math.max(1, Math.round(vh * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    cv.style.width = (vw / zoom) + 'px';
    cv.style.height = (vh / zoom) + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // ── 微粒绘制（对应参考 render() 的 particles 段） ──
  function drawMotes(g2d, b, v) {
    var m = buildMotes();
    var sp = buildSprites();
    var s = b.s, x0 = b.x0, y0 = b.y0;
    var hasO = b.hasO;
    for (var i = 0; i < m.length; i += STRIDE) {
      var px = m[i], py = m[i + 1], ang = m[i + 3];
      var jitter = m[i + 5];
      var delay = jitter * 0.1;
      var dirx = Math.cos(ang), diry = Math.sin(ang);
      var bx, by, bias = 0.9;
      if (hasO) {
        bx = px - b.ox; by = py - b.oy;
        var d = Math.sqrt(bx * bx + by * by);
        delay = Math.min(d / WAVE_SPEED, WAVE_MAX) + jitter * 0.07;
        var inv = d > 0.0001 ? 1 / d : 0;
        bx *= inv * 0.9; by *= inv * 0.9;
        bias = 1.5;
      } else {
        bx = px - 0.5; by = py - 0.5;
      }
      dirx += bx * bias * 1.6;
      diry += by * bias * 1.6;

      var p = (v - delay) / m[i + 6];
      if (p <= 0 || p >= 1) continue;

      var ease = 1 - Math.pow(1 - Math.min(Math.max(p, 0), 1), 2.4);
      var dist = m[i + 4] * (hasO ? 1.7 : 1.0) * ease * s;
      var wob = Math.sin(p * 5.5 + ang) * m[i + 8] * 0.008 * s;
      var x = x0 + px * s + dirx * dist - diry * wob;
      var y = y0 + py * s + diry * dist + dirx * wob - 0.018 * s * ease;

      var pop = ss(p / 0.1);
      var shrink = 1 - 0.74 * Math.pow(Math.max(p, 0), 1.1);
      var r = m[i + 2] * s * (0.55 + 0.62 * pop) * shrink;
      if (r < 0.35) continue;
      var a = Math.min(1, pop * 1.2) * Math.min(1, Math.pow(1 - p, 0.9) * 1.15);
      var cool = m[i + 7] * (1 - 0.3 * p);
      var sprite = cool < 0.85 ? sp[2] : cool < 0.98 ? sp[0] : sp[1];

      g2d.globalAlpha = a * 0.95;
      var R = r * 2.6;                 // 贴图含柔边，视觉半径 = r
      g2d.drawImage(sprite, x - R, y - R, R * 2, R * 2);
    }
    g2d.globalAlpha = 1;
  }

  // ── FLIP：让下方卡片滑到新位置 ──
  function capturePositions(root) {
    var map = new Map();
    if (!root) return map;
    var kids = root.children;
    for (var i = 0; i < kids.length; i++) {
      var el = kids[i];
      if (!el.dataset || !el.dataset.path) continue;
      var r = el.getBoundingClientRect();
      map.set(el.dataset.path, { x: r.left, y: r.top, el: el });
    }
    return map;
  }

  function flipRelay(before, root) {
    if (!root) return;
    var kids = root.children;
    var moved = [];
    for (var i = 0; i < kids.length; i++) {
      var el = kids[i];
      if (!el.dataset || !el.dataset.path) continue;
      var prev = before.get(el.dataset.path);
      if (!prev) continue;
      var now = el.getBoundingClientRect();
      var dx = prev.x - now.left, dy = prev.y - now.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      moved.push({ el: el, dx: dx, dy: dy });
    }
    if (!moved.length) return;
    moved.forEach(function (m) {
      m.el.style.transition = 'none';
      m.el.style.transform = 'translate(' + m.dx + 'px,' + m.dy + 'px)';
    });
    // 强制回流后再放开过渡
    void root.offsetHeight;
    moved.forEach(function (m) {
      m.el.style.transition = 'transform ' + RELAY_DUR + 's cubic-bezier(.22,.61,.36,1)';
      m.el.style.transform = 'translate(0,0)';
    });
    setTimeout(function () {
      moved.forEach(function (m) {
        m.el.style.transition = '';
        m.el.style.transform = '';
      });
    }, RELAY_DUR * 1000 + 60);
  }

  // ── 主流程 ──
  function vanish(el, opts) {
    opts = opts || {};
    if (!el || !el.isConnected) return null;
    syncSize();

    var rect = el.getBoundingClientRect();
    var s = Math.min(rect.width, rect.height) || 120;
    // 侵蚀原点：优先用右键位置（参考实现从触点向外侵蚀），否则用卡片中心
    var ox = 0.5, oy = 0.5, hasO = false;
    if (opts.origin && opts.origin.x >= rect.left && opts.origin.x <= rect.right &&
        opts.origin.y >= rect.top && opts.origin.y <= rect.bottom) {
      ox = (opts.origin.x - rect.left) / rect.width;
      oy = (opts.origin.y - rect.top) / rect.height;
      hasO = true;
    }

    var root = el.parentElement;
    var before = capturePositions(root);

    var burst = {
      el: el, s: s, x0: rect.left, y0: rect.top,
      ox: ox, oy: oy, hasO: hasO,
      t0: performance.now() / 1000,
      erodeEnd: 0, removed: false, relayed: false, root: root, before: before,
    };

    if (!bursts.length) requestAnimationFrame(frame);
    bursts.push(burst);
    return burst;
  }

  var bursts = [];

  function frame(nowMs) {
    var t = nowMs / 1000;
    syncSize();
    ctx.clearRect(0, 0, vw, vh);
    var alive = 0;

    for (var i = 0; i < bursts.length; i++) {
      var b = bursts[i];
      var v = t - b.t0;
      if (v < 0) { alive++; continue; }

      // 侵蚀进度 → 遮罩
      if (!b.removed) {
        var erodeP = v * WAVE_SPEED + 0.02;
        applyMaskTo(b, erodeP);
        drawMotes(ctx, b, v);
        // 侵蚀完成即把卡片撤掉，让下方卡片接力
        if (erodeP > 1.45) {
          b.removed = true;
          try { b.el.style.visibility = 'hidden'; b.el.style.display = 'none'; } catch (e) {}
          try { b.el.remove(); } catch (e) {}
        }
      } else {
        drawMotes(ctx, b, v);
        if (!b.relayed && v >= RELAY_DELAY) {
          b.relayed = true;
          flipRelay(b.before, b.root);
        }
      }

      // 微粒生命最长 1.5s + 延迟 0.34，2.2s 后收尾
      if (v < 2.2) alive++;
    }

    if (alive > 0) {
      bursts = bursts.filter(function (b) { return t - b.t0 < 2.2; });
      requestAnimationFrame(frame);
    } else {
      bursts = [];
      ctx.clearRect(0, 0, vw, vh);
    }
  }

  function applyMaskTo(b, progress) {
    var s = b.s;
    var Rpix = progress * s;
    var el = b.el;
    if (!el || !el.style) return;
    var soft = Math.max(2, s * 0.012);
    var mx = b.ox * (el.offsetWidth || s);
    var my = b.oy * (el.offsetHeight || s);
    var css = 'radial-gradient(circle ' + Rpix + 'px at ' + mx + 'px ' + my + 'px, transparent ' +
              Math.max(0, Rpix - soft) + 'px, #000 ' + Rpix + 'px)';
    el.style.webkitMaskImage = css;
    el.style.maskImage = css;
  }

  window.CFTParticleVanish = {
    run: vanish,
    constants: {
      WAVE_SPEED: WAVE_SPEED, WAVE_MAX: WAVE_MAX,
      SPRING_RESPONSE: SPRING_RESPONSE, SPRING_DAMPING: SPRING_DAMPING,
      GRID: GRID, RELAY_DELAY: RELAY_DELAY, RELAY_DUR: RELAY_DUR,
    },
    stats: function () { return { bursts: bursts.length, canvas: !!(cv && cv.isConnected), motes: (buildMotes().length / STRIDE) | 0 }; },
  };
})();
