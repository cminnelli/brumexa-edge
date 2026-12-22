'use strict';

// Orbe de partículas de Inicio: canvas 2D, sin librerías, un solo color.
//   const orb = BxOrb(canvas);
//   orb.set({ mode, amp });  // mode: sleep | listen | think | speak | ok | err; amp 0..1
//   orb.stop();
// 30 cuadros por segundo; quieto si el sistema pide menos movimiento; en
// pausa con la pestaña oculta.
window.BxOrb = function BxOrb(cv) {
  const N = 140, sph = [], ring = [];
  for (let i = 0; i < N; i++) {
    const y = 1 - (i / (N - 1)) * 2, r = Math.sqrt(1 - y * y), th = i * 2.39996;
    sph.push([Math.cos(th) * r, y, Math.sin(th) * r]);
    const a = (i / N) * Math.PI * 2, w = ((i * 7) % 5 - 2) * 0.03;
    ring.push([Math.cos(a) * (1.05 + w), w * 0.6, Math.sin(a) * (1.05 + w)]);
  }
  const pos = sph.map((q) => q.slice());
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  let mode = 'sleep', ampIn = 0, a = 0, rot = 0, last = 0, modeT = 0, raf = 0;

  function frame(ts, still) {
    const w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    const t = ts / 1000, mt = t - modeT;
    a += (ampIn - a) * 0.15;
    const dark = document.documentElement.dataset.theme === 'dark';
    // Pensando: se abre en un anillo y vuelve a cerrarse, despacio.
    const shape = mode === 'think' && Math.floor(mt / 1.6) % 2 === 0 ? ring : sph;
    const col = mode === 'err' ? '228,96,96' : mode === 'ok' ? '52,178,140' : dark ? '196,181,253' : '124,108,226';
    rot += (mode === 'think' ? 0.022 : mode === 'sleep' ? 0.004 : 0.009) * (still ? 0 : 1);
    const cy = Math.cos(rot), sy = Math.sin(rot), cx = Math.cos(0.38), sx = Math.sin(0.38);
    const breath = mode === 'sleep' ? 0.95 + 0.03 * Math.sin(t * 1.2) : 1;
    const R = Math.min(w, h) * 0.33 * breath, f = 3.4;
    g.fillStyle = `rgb(${col})`;
    for (let i = 0; i < N; i++) {
      const p = pos[i], q = shape[i];
      let k = 1;
      if (mode === 'listen') k = 1 + a * 0.14;
      else if (mode === 'speak') k = 1 + a * 0.1 * Math.sin(q[1] * 5 + t * 6);
      const s = still ? 1 : 0.06;
      p[0] += (q[0] * k - p[0]) * s; p[1] += (q[1] * k - p[1]) * s; p[2] += (q[2] * k - p[2]) * s;
      const x1 = p[0] * cy - p[2] * sy, z1 = p[0] * sy + p[2] * cy;
      const y2 = p[1] * cx - z1 * sx, z2 = p[1] * sx + z1 * cx;
      const sc = f / (f + z2), near = (1 - z2) / 2;
      g.globalAlpha = Math.max(0.06, Math.min(0.9, 0.12 + near * 0.7)) * (mode === 'sleep' ? 0.7 : 1);
      g.beginPath(); g.arc(w / 2 + x1 * R * sc, h / 2 + y2 * R * sc, (0.7 + near * 1.3) * sc, 0, 6.2832); g.fill();
    }
    g.globalAlpha = 1;
  }

  function loop(ts) {
    if (!document.hidden && ts - last >= 32) { frame(ts, false); last = ts; }
    raf = requestAnimationFrame(loop);
  }
  function sync() {
    cancelAnimationFrame(raf); raf = 0;
    if (mq.matches) frame(performance.now(), true);
    else raf = requestAnimationFrame(loop);
  }
  mq.addEventListener?.('change', sync);
  sync();

  return {
    set(o) {
      if (o.mode && o.mode !== mode) { mode = o.mode; modeT = performance.now() / 1000; }
      if (o.amp !== undefined) ampIn = Math.max(0, Math.min(1, +o.amp || 0));
      if (mq.matches) frame(performance.now(), true);
    },
    stop() { cancelAnimationFrame(raf); raf = 0; mq.removeEventListener?.('change', sync); },
  };
};
