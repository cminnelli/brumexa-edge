'use strict';

// Onda de Inicio, tipo "pista": el centro es AHORA. Lo que se oye nace ahí y
// se va corriendo a la izquierda; mientras hablás es una cinta continua, y
// apenas te callás se corta y sigue viaje sola. A la derecha, la pista que
// viene (puntitos que avanzan hacia el centro).
//   const w = BxWave(canvas); w.push({ v: 0..1, kind }); w.stop();
//   kind: 'idle' | 'local' (te oye, no envía) | 'voice' (se envía) | 'agent'
window.BxWave = function (canvas) {
  const ctx = canvas.getContext('2d');
  const SPAN = 5200;          // ms que tarda algo en ir del centro al borde
  const GAP = 380;            // sin voz más de esto: la cinta se corta
  const pts = [];             // { t, v, kind }
  let live = { v: 0, kind: 'idle' }, shown = 0, raf = 0, W = 0, H = 0, dpr = 1;

  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const dark = () => document.documentElement.dataset.theme === 'dark';
  const COLORS = () => dark()
    ? { voice: ['#A78BFA', '#C9B8FF'], local: ['rgba(237,234,246,.38)', 'rgba(237,234,246,.6)'], agent: ['#6FD3FF', '#A8E6FF'] }
    : { voice: ['#8B7CF0', '#A99BF7'], local: ['rgba(29,29,31,.22)', 'rgba(29,29,31,.38)'], agent: ['#2FA8E0', '#63C3EE'] };

  function size() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }

  // Una cinta: borde de arriba y de abajo suavizados, puntas redondas.
  // Las puntas se afinan hasta 1 px (la que está "ahora" no: sigue saliendo).
  function ribbon(seg, x, col, liveEnd) {
    const cy = H / 2, half = (v) => 1 + v * (H * 0.36);
    const TAPER = 110;
    const a = seg[0], z = seg[seg.length - 1];
    const S = [{ t: a.t - TAPER, v: 0 }, ...seg, ...(liveEnd ? [] : [{ t: z.t + TAPER, v: 0 }])];
    const P = S.map((p) => [x(p.t), half(p.v)]);
    if (P.length === 1) P.push([P[0][0] + 0.5, P[0][1]]);
    ctx.beginPath();
    ctx.moveTo(P[0][0], cy - P[0][1]);
    for (let i = 1; i < P.length; i++) {
      const [x0, h0] = P[i - 1], [x1, h1] = P[i];
      ctx.quadraticCurveTo(x0, cy - h0, (x0 + x1) / 2, cy - (h0 + h1) / 2);
    }
    const L = P[P.length - 1];
    ctx.lineTo(L[0], cy - L[1]);
    ctx.arc(L[0], cy, L[1], -Math.PI / 2, Math.PI / 2);
    for (let i = P.length - 1; i > 0; i--) {
      const [x0, h0] = P[i], [x1, h1] = P[i - 1];
      ctx.quadraticCurveTo(x0, cy + h0, (x0 + x1) / 2, cy + (h0 + h1) / 2);
    }
    ctx.lineTo(P[0][0], cy + P[0][1]);
    ctx.arc(P[0][0], cy, P[0][1], Math.PI / 2, -Math.PI / 2);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, 0, W / 2, 0);
    g.addColorStop(0, col[0]); g.addColorStop(1, col[1]);
    ctx.fillStyle = g;
    ctx.fill();
  }

  function frame() {
    raf = requestAnimationFrame(frame);
    if (canvas.clientWidth !== W || canvas.clientHeight !== H) size();
    const now = performance.now(), cx = W / 2, cy = H / 2, k = cx / SPAN;
    const x = (t) => cx - (now - t) * k;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const C = COLORS(), idle = css('--idle') || '#888';

    // Pista que viene (derecha): puntitos que avanzan hacia el centro.
    const step = 14, off = ((now * k) % step);
    for (let px = cx + step - off; px < W - 2; px += step) {
      const a = 1 - (px - cx) / (W / 2);
      ctx.globalAlpha = 0.15 + 0.55 * a * a;
      ctx.fillStyle = idle;
      ctx.beginPath(); ctx.arc(px, cy, 1.4, 0, Math.PI * 2); ctx.fill();
    }
    ctx.globalAlpha = 1;
    // Lo que ya pasó (izquierda): base finita que se desvanece.
    const base = ctx.createLinearGradient(0, 0, cx, 0);
    base.addColorStop(0, 'rgba(0,0,0,0)'); base.addColorStop(1, idle);
    ctx.fillStyle = base; ctx.fillRect(0, cy - 0.75, cx, 1.5);

    // Cintas: tramos seguidos del mismo tipo.
    while (pts.length && x(pts[0].t) < -40) pts.shift();
    shown += ((live.kind === 'idle' ? 0 : live.v) - shown) * 0.35;
    const all = live.kind !== 'idle' ? pts.concat([{ t: now, v: shown, kind: live.kind }]) : pts;
    let seg = [];
    const flush = () => { if (seg.length && C[seg[0].kind]) ribbon(seg, x, C[seg[0].kind], seg[seg.length - 1].t === now); seg = []; };
    for (const p of all) {
      const prev = seg[seg.length - 1];
      if (p.kind === 'idle' || (prev && (p.kind !== prev.kind || p.t - prev.t > GAP))) flush();
      if (p.kind !== 'idle') seg.push(p);
    }
    flush();
    // Lo viejo se desvanece hacia el borde izquierdo.
    ctx.globalCompositeOperation = 'destination-out';
    const fade = ctx.createLinearGradient(0, 0, cx * 0.8, 0);
    fade.addColorStop(0, 'rgba(0,0,0,1)'); fade.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = fade; ctx.fillRect(0, 0, cx * 0.8, H);
    ctx.globalCompositeOperation = 'source-over';

    // El "ahora": línea fina y un punto que late con lo que se oye.
    const on = live.kind !== 'idle', col = on ? C[live.kind][1] : idle;
    ctx.fillStyle = col; ctx.globalAlpha = on ? 0.9 : 0.6;
    ctx.fillRect(cx - 0.5, 4, 1, H - 8);
    ctx.globalAlpha = 1;
    ctx.beginPath(); ctx.arc(cx, cy, 3 + (on ? shown * 3 : 0), 0, Math.PI * 2); ctx.fill();
  }

  size(); frame();
  return {
    push(s) { live = s; if (s.kind !== 'idle') pts.push({ t: performance.now(), v: s.v, kind: s.kind }); else pts.push({ t: performance.now(), v: 0, kind: 'idle' }); },
    stop() { cancelAnimationFrame(raf); },
  };
};
