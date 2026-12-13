/* 收藏粒子喷射点赞反馈 —— Heart Particle Spray Burst（粒子已改为金色星标，与收藏按钮同一图形）
 *
 * 参数完整移植自参考实现 heart-particle-spray-burst（Expo / Skia 版 SwiftUI Canvas 移植）：
 *   粒子数 26（前 18 颗心形 + 后 8 个圆点）、阻力 drag 3.3、扇形角度、速度、延迟、
 *   生命、尺寸、摆动、重力、颜色配比、圆环扩散、柔光、按压挤压与心跳弹簧、xorshift64 种子，
 *   全部与参考实现一致，未改任何数值。
 *
 * 与参考实现的唯一差异：参考里 u 以整屏短边 /240 归一（场景是一个居中的点赞胶囊），
 * 这里把 u 改成「被点击的收藏按钮短边 /32」，让同一套物理量适配卡片角落的小按钮。
 * 所有系数、时序、缓动公式保持原样。
 *
 * 无新依赖：只用 Canvas 2D + requestAnimationFrame。
 */
(function () {
  'use strict';

  // ── 调色板：参考实现的红系按用户要求换成金色系（数量/配比/阈值不变） ──
  var GOLD = [1.0, 0.937, 0.004];      // #ffef01 主题强调色
  var GOLD_LIGHT = [1.0, 0.83, 0.25];  // #ffd440
  var GOLD_DEEP = [0.85, 0.62, 0.05];  // #d99e0d

  // ── 物理常量（与参考实现一致） ──
  var COUNT = 26;
  var DOT_FROM = 18;
  var DRAG = 3.3;

  function clamp01(x) { return Math.min(1, Math.max(0, x)); }
  function easeOut(x) { var c = clamp01(x); return 1 - Math.pow(1 - c, 3); }
  function smooth(x) { var c = clamp01(x); return c * c * (3 - 2 * c); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function rgba(c, a) {
    return 'rgba(' + Math.round(c[0] * 255) + ',' + Math.round(c[1] * 255) + ',' + Math.round(c[2] * 255) + ',' + clamp01(a) + ')';
  }

  // ── 64 位 xorshift，按 hi/lo 双字实现（与参考实现一致，保证粒子分布可复现） ──
  var C_HI = 0x9e3779b9, C_LO = 0x7f4a7c15, TWO32 = 4294967296;

  function rngSeed(seed) {
    var a = seed >>> 0;
    var ah = a >>> 16, al = a & 0xffff;
    var bh = C_LO >>> 16, bl = C_LO & 0xffff;
    var ll = al * bl;
    var mid = al * bh + ah * bl;
    var hh = ah * bh;
    var loFull = ll + (mid % 65536) * 65536;
    var lo = loFull % TWO32;
    var carry = Math.floor(loFull / TWO32);
    var hiFromLo = hh + Math.floor(mid / 65536) + carry;
    var hi = (hiFromLo + (Math.imul(a, C_HI) >>> 0)) % TWO32;
    return [hi >>> 0, (lo | 1) >>> 0];
  }

  function rngNext(g) {
    var h = g[0], l = g[1];
    h = (h ^ ((h << 13) | (l >>> 19))) >>> 0;
    l = (l ^ (l << 13)) >>> 0;
    l = (l ^ ((l >>> 7) | (h << 25))) >>> 0;
    h = (h ^ (h >>> 7)) >>> 0;
    h = (h ^ ((h << 17) | (l >>> 15))) >>> 0;
    l = (l ^ (l << 17)) >>> 0;
    g[0] = h; g[1] = l;
    return ((((h % 1000000) * 967296) % 1000000) + (l % 1000000)) % 1000000 / 1000000;
  }

  function rngRange(g, a, b) { return a + (b - a) * rngNext(g); }

  // ── 粒子图形：与收藏按钮同一个星标路径（40×40 viewBox，取自 endfield-models.js 的 favoriteIcon） ──
  var STAR = null;
  function thumbPath() {
    if (STAR) return STAR;
    STAR = new Path2D(
      'M7 18h6l-4 14H3Zm9-5h6l-5 19h-6Zm6 6h9l-3 10-9 3 2-6h3l1-3h-4Z' +
      'm7-15 2 5 5 2-5 2-2 5-2-5-5-2 5-2Z'
    );
    return STAR;
  }

  function drawHeart(ctx, x, y, r, rot) {
    var p = thumbPath();
    ctx.save();
    ctx.translate(x, y);
    if (rot !== 0) ctx.rotate(rot);
    var k = r / 15.5;             // 按星形墨迹实际范围归一，视觉尺寸与参考心形相当
    ctx.scale(k, k);
    ctx.translate(-20, -20);
    ctx.fill(p);
    ctx.restore();
  }

  // ── 画布层（单例，覆盖视口，pointer-events:none） ──
  var cv = null, ctx = null, dpr = 1, zoom = 1, vw = 0, vh = 0;

  function ensureCanvas() {
    if (cv && cv.isConnected) return;
    cv = document.createElement('canvas');
    cv.id = 'cftFavBurstLayer';
    cv.setAttribute('aria-hidden', 'true');
    cv.style.cssText = 'position:fixed;left:0;top:0;z-index:10080;pointer-events:none;display:block';
    document.body.appendChild(cv);
    ctx = cv.getContext('2d');
  }

  function syncSize() {
    ensureCanvas();
    zoom = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    vw = window.innerWidth;
    vh = window.innerHeight;
    dpr = Math.min(3, window.devicePixelRatio || 1);
    var w = Math.max(1, Math.round(vw * dpr));
    var h = Math.max(1, Math.round(vh * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    // CSS 尺寸按缩放换算，保证 1 画布像素 = 1 视觉像素
    cv.style.width = (vw / zoom) + 'px';
    cv.style.height = (vh / zoom) + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // ── 粒子（与参考实现 drawBurst 一一对应） ──
  function drawBurst(g2d, ox, oy, u, age, seed) {
    var g = rngSeed(seed);
    for (var i = 0; i < COUNT; i++) {
      var isDot = i >= DOT_FROM;
      var ang = rngRange(g, -0.95, 0.95) + rngRange(g, -0.2, 0.2);
      var speed = isDot ? rngRange(g, 150, 365) : rngRange(g, 135, 335);
      var delay = rngRange(g, 0, 0.09);
      var life = isDot ? rngRange(g, 0.9, 1.7) : rngRange(g, 1.25, 2.15);
      var base = isDot ? rngRange(g, 0.9, 1.6) : rngRange(g, 3.2, 7.6);
      var rot0 = rngRange(g, -0.45, 0.45);
      var wobF = rngRange(g, 2.0, 4.5);
      var wobP = rngRange(g, 0, 6.28);
      var swayA = rngRange(g, 2, 7);
      var tint = rngNext(g);
      var grav = rngRange(g, 10, 34);

      var a = age - delay;
      if (a <= 0 || a >= life) continue;

      var e = 1 - Math.exp(-DRAG * a);
      var vx = Math.sin(ang) * speed;
      var vy = -Math.cos(ang) * speed;
      var x = (vx / DRAG) * e;
      var y = (vy / DRAG) * e + grav * (a / DRAG - e / (DRAG * DRAG)) * DRAG;
      x += Math.sin(a * wobF + wobP) * swayA * smooth(a / 0.8);
      y -= 6 * a; // 轻微上浮

      var p = a / life;
      var grow = easeOut(a / 0.1);
      var shrink = isDot ? 1 - 0.6 * p : Math.max(0.12, Math.pow(1 - p, 1.15));
      var r = base * grow * shrink * u;
      var alpha = Math.min(1, (1 - p) * 3.2) * (isDot ? 0.85 : 1);
      var px = ox + x * u;
      var py = oy + y * u;
      var col = tint < 0.34 ? GOLD_LIGHT : tint < 0.8 ? GOLD : GOLD_DEEP;

      g2d.fillStyle = rgba(col, alpha);
      if (isDot || r < 1.1 * u) {
        g2d.beginPath();
        g2d.arc(px, py, Math.max(r, 0.55 * u), 0, Math.PI * 2);
        g2d.fill();
      } else {
        var rot = rot0 + Math.sin(a * wobF * 0.8 + wobP) * 0.22;
        drawHeart(g2d, px, py, r, rot);
        if (r > 3 * u) {
          g2d.fillStyle = 'rgba(255,255,255,' + (0.2 * alpha) + ')';
          g2d.beginPath();
          g2d.arc(px - r * 0.4, py - r * 0.35, r * 0.2, 0, Math.PI * 2);
          g2d.fill();
        }
      }
    }
  }

  // ── 柔光（radial gradient，与参考实现同参数） ──
  function drawGlow(g2d, cx, cy, dt, u) {
    var g = Math.exp(-dt * 3.4) * 0.34;
    if (g <= 0.002) return;
    var R = (44 + 46 * easeOut(dt / 0.6)) * u;
    var grad = g2d.createRadialGradient(cx, cy, 0, cx, cy, R);
    grad.addColorStop(0, rgba(GOLD, 1 * g));
    grad.addColorStop(0.55, rgba(GOLD, 0.25 * g));
    grad.addColorStop(1, rgba(GOLD, 0));
    g2d.fillStyle = grad;
    g2d.beginPath();
    g2d.arc(cx, cy, R, 0, Math.PI * 2);
    g2d.fill();
  }

  // ── 圆环扩散 ──
  function drawRing(g2d, cx, cy, dt, u) {
    var p = easeOut(dt / 0.55);
    var rr = (9 + 17 * p) * u;
    g2d.strokeStyle = rgba(GOLD_LIGHT, 0.7 * (1 - p));
    g2d.lineWidth = Math.max(0.5, (2.6 * (1 - p) + 0.3) * u);
    g2d.beginPath();
    g2d.arc(cx, cy, rr, 0, Math.PI * 2);
    g2d.stroke();
  }

  // ── 时间线 ──
  var bursts = [];
  var running = false;

  function start() {
    if (running) return;
    running = true;
    requestAnimationFrame(frame);
  }

  function frame(nowMs) {
    var t = nowMs / 1000;
    syncSize();
    ctx.clearRect(0, 0, vw, vh);

    var alive = 0;
    for (var i = 0; i < bursts.length; i++) {
      var b = bursts[i];
      var dt = t - b.t0;
      if (dt < 0) { alive++; continue; }

      var u = b.u;

      // 按压挤压 + 心跳弹簧（参考实现同公式）
      var squish = 1 - 0.07 * Math.exp(-dt * 9) * Math.cos(dt * 16);
      var pop = b.liked
        ? 1 + 0.42 * Math.exp(-dt * 6.5) * Math.sin(dt * 17)
        : 1 - 0.12 * Math.exp(-dt * 10) * Math.sin(dt * 14 + 0.6);
      var beatPh = (dt - 0.9) % 1.15;
      var beat = (b.liked && dt > 0.9)
        ? 0.075 * Math.exp(-beatPh * 7) * Math.sin(beatPh * 15) * Math.min(1, (dt - 0.9) * 3)
        : 0;

      // 图标自身的弹簧缩放（列表重渲染会换掉节点，这里按 path 重新绑定）
      b.frames++;
      if ((!b.icon || !b.icon.isConnected) && b.path && b.frames < 40) {
        var live = findToggle(b.path);
        if (live && live.isConnected) b.icon = live;
      }
      if (b.icon && b.icon.isConnected) {
        var s = squish * (b.liked ? pop + Math.max(0, beat) : pop);
        b.icon.style.transformOrigin = '50% 50%';
        b.icon.style.transform = 'scale(' + s.toFixed(4) + ')';
      }

      if (b.liked) {
        if (dt < 1.2) drawGlow(ctx, b.x, b.y, dt, u);
        if (dt < 0.55) drawRing(ctx, b.x, b.y, dt, u);
        if (dt < 2.6) drawBurst(ctx, b.x, b.y - 4 * u, u, dt, Math.floor(b.seedFix * 1000) + 77);
      }

      var done = b.liked ? dt > 2.6 : dt > 0.7;
      if (!done) alive++;
      else if (b.icon) { b.icon.style.transform = ''; }
    }

    if (alive > 0) {
      bursts = bursts.filter(function (b) { return t - b.t0 <= (b.liked ? 2.6 : 0.7); });
      requestAnimationFrame(frame);
    } else {
      bursts = [];
      ctx.clearRect(0, 0, vw, vh);
      running = false;
    }
  }

  // ── 对外接口 ──
  function rectOf(el) {
    var r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width || 24, height: r.height || 24 };
  }

  function findToggle(path) {
    var btns = document.querySelectorAll('.model-fav-toggle');
    if (!path) return btns[0] || null;
    for (var i = 0; i < btns.length; i++) {
      var card = btns[i].closest('[data-path]');
      if (card && card.dataset.path === path) return btns[i];
    }
    return btns[0] || null;
  }

  function captureRect(path) {
    var btn = findToggle(path);
    if (!btn) btn = document.getElementById('dFavorite');
    return btn ? rectOf(btn) : null;
  }

  function fire(rect, liked, iconEl, path) {
    if (!rect) return;
    syncSize();
    var u = Math.max(0.55, Math.min(rect.width, rect.height) / 32);
    var seedFix = (Date.now() % 100000) / 1000;
    bursts.push({
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      u: u,
      t0: performance.now() / 1000,
      liked: !!liked,
      seedFix: seedFix,
      icon: iconEl || null,
      path: path || null,
      frames: 0,
    });
    start();
  }

  window.CFTFavoriteBurst = {
    captureRect: captureRect,
    fire: fire,
    // 便于调试/自测：直接在坐标上喷一次
    burstAt: function (x, y, liked) {
      fire({ left: x - 14, top: y - 14, width: 28, height: 28 }, liked !== false, null);
    },
    stats: function () { return { running: running, bursts: bursts.length, canvas: !!(cv && cv.isConnected) }; },
    // 参考实现的常量快照，供测试比对
    constants: {
      COUNT: COUNT, DOT_FROM: DOT_FROM, DRAG: DRAG,
      GOLD: GOLD, GOLD_LIGHT: GOLD_LIGHT, GOLD_DEEP: GOLD_DEEP,
    },
  };

  window.addEventListener('resize', function () { if (running) syncSize(); });
})();
