'use strict';

// Brumexa dibujada con su luz (pantalla Luz): el cuerpo, la ventana con su
// forma y los 8 LEDs siguiendo la curva de arriba; la luz baja por el vidrio,
// enciende el borde y tiñe la mesa. Canvas 2D: el cuerpo se dibuja una vez y
// por cuadro solo la luz.
//   const d = BxDevice(canvas);
//   d.shell('#6d3fd1');          color de la carcasa
//   d.draw(light, n, gain);      n colores r,g,b (0..1) a lo largo de la tira
//                                (impar: los pares son los LEDs), × gain
// El canvas es más grande que su caja (ver .device en ux.css): el resplandor
// necesita ese margen para apagarse solo, sin cortarse contra un borde.
window.BxDevice = function BxDevice(cv) {
  const g = cv.getContext('2d');
  const ROOM_X = 2.6, ROOM_Y = 1.6;   // cuánto más grande que la caja, igual que en ux.css
  let color = '#1c1c1e', body = null, glass = null, key = '', G = {};

  // Medidas tomadas de una foto de frente (1000 de ancho). Cuerpo de x 48 a
  // 938 y de y 52 a 1635; abajo, la base hasta 1760.
  const REF = { x: 48, y: 52, w: 890, h: 1583, foot: 1760, cx: 493 };
  const WINDOW = 'M540 374C640 372 720 378 760 396C812 420 828 470 826 540C822 690 808 830 794 930C786 985 760 1022 716 1052C620 1116 510 1180 400 1234C330 1264 280 1280 236 1264C190 1244 170 1180 162 1120C148 990 146 820 152 680C158 560 180 490 240 436C310 384 420 376 540 374Z';
  const FOOT = 'M52 1640L934 1640L908 1744Q904 1760 888 1760L752 1760Q734 1760 716 1744C660 1700 600 1668 493 1668C386 1668 326 1700 270 1744Q252 1760 234 1760L98 1760Q82 1760 78 1744Z';
  const winP = new Path2D(WINDOW), footP = new Path2D(FOOT);
  const bodyP = new Path2D();
  { const { x, y, w, h } = REF, r = 26; bodyP.moveTo(x + r, y); bodyP.arcTo(x + w, y, x + w, y + h, r); bodyP.arcTo(x + w, y + h, x, y + h, r * 0.7); bodyP.arcTo(x, y + h, x, y, r * 0.7); bodyP.arcTo(x, y, x + w, y, r); bodyP.closePath(); }

  // Los LEDs van por adentro del borde de arriba, a distancias iguales.
  const curve = (() => {
    const segs = [[238, 590, 256, 486, 340, 470, 496, 468], [496, 468, 656, 466, 734, 474, 752, 572]], pts = [];
    for (const [a, b, c, d, e, f, x, y] of segs) for (let i = 0; i <= 60; i++) {
      const t = i / 60, u = 1 - t, k = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
      pts.push([k[0] * a + k[1] * c + k[2] * e + k[3] * x, k[0] * b + k[1] * d + k[2] * f + k[3] * y]);
    }
    const at = [0]; for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    return (p) => { const s = p * at[at.length - 1]; let i = 1; while (i < at.length - 1 && at[i] < s) i++; const k = (s - at[i - 1]) / Math.max(1e-6, at[i] - at[i - 1]); return [0, 1].map((j) => pts[i - 1][j] + (pts[i][j] - pts[i - 1][j]) * k); };
  })();

  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));
  const css = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  const lum = (c) => (0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]) / 255;
  const W3 = [255, 255, 255], K3 = [0, 0, 0];
  // Dibujar en las medidas de la foto.
  const inRef = (c) => c.setTransform(G.dpr * G.s, 0, 0, G.dpr * G.s, G.dpr * G.ox, G.dpr * G.oy);
  const layer = (draw) => { const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height; const x = c.getContext('2d'); inRef(x); draw(x); return c; };
  const grad = (c, x0, y0, x1, y1, stops) => { const q = c.createLinearGradient(x0, y0, x1, y1); for (const [p, v] of stops) q.addColorStop(p, v); return q; };

  // Lo que no cambia con la luz. Se rehace si cambia el tamaño, el tema o el color.
  function build(W, H, dpr, dark) {
    const bh = H / ROOM_Y, s = (bh * 0.9) / (REF.foot - REF.y);
    G = { dpr, dark, s, ox: W / 2 - REF.cx * s, oy: (H - bh) / 2 + bh * 0.03 - REF.y * s };
    const base = rgb(color), light = lum(base) > 0.6; G.light = light;
    const hi = (k) => css(mix(base, W3, k)), lo = (k) => css(mix(base, K3, k));
    body = layer((c) => {
      // Sombra en la mesa.
      for (const [rx, ry, a] of [[640, 130, dark ? 0.6 : 0.16], [470, 42, dark ? 0.8 : 0.3]]) {
        c.save(); c.translate(REF.cx, 1756); c.scale(1, ry / rx);
        const q = c.createRadialGradient(0, 0, 0, 0, 0, rx);
        for (let i = 0; i <= 8; i++) q.addColorStop(i / 8, `rgba(0,0,0,${a * Math.pow(1 - (i / 8) ** 2, 1.6)})`);
        c.fillStyle = q; c.fillRect(-rx, -rx, rx * 2, rx * 2); c.restore();
      }
      // Base.
      c.fillStyle = grad(c, 0, 1640, 0, 1760, [[0, lo(light ? 0.12 : 0.25)], [1, lo(light ? 0.3 : 0.6)]]); c.fill(footP);
      // Cuerpo: esquinas curvas que toman luz a los costados, frente casi liso.
      const L = light ? [0.1, 0.55, 0.12, 0.0] : [0.3, 0.42, 0.06, 0.14];
      c.fillStyle = grad(c, 48, 0, 938, 0, [[0, hi(L[0])], [0.035, hi(L[1])], [0.08, hi(L[0])], [0.14, lo(L[3] + 0.06)], [0.3, lo(L[3])], [0.62, hi(L[2])], [0.86, lo(L[3])], [0.93, lo(L[3] + 0.16)], [0.985, hi(L[2] + 0.05)], [1, hi(L[0])]]);
      c.fill(bodyP);
      c.fillStyle = grad(c, 0, 52, 0, 1635, [[0, `rgba(255,255,255,${light ? 0.35 : 0.1})`], [0.3, 'rgba(255,255,255,0)'], [0.55, 'rgba(0,0,0,0)'], [1, `rgba(0,0,0,${light ? 0.14 : 0.34})`]]); c.fill(bodyP);
      c.save(); c.clip(bodyP); c.lineWidth = 14; c.strokeStyle = grad(c, 0, 52, 0, 1635, [[0, `rgba(255,255,255,${light ? 0.95 : 0.5})`], [0.03, `rgba(255,255,255,${light ? 0.4 : 0.14})`], [1, 'rgba(255,255,255,.05)']]); c.stroke(bodyP); c.restore();
      // Unión con la base.
      c.fillStyle = `rgba(0,0,0,${light ? 0.3 : 0.6})`; c.fillRect(56, 1632, 874, 7);
      c.fillStyle = `rgba(255,255,255,${light ? 0.7 : 0.2})`; c.fillRect(58, 1640, 870, 5);
      // Nombre, apenas marcado.
      c.font = '500 78px Manrope, Inter, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
      c.fillStyle = `rgba(255,255,255,${light ? 0.8 : 0.12})`; c.fillText('brumexa', 482, 1525);
      c.fillStyle = `rgba(0,0,0,${light ? 0.55 : 0.6})`; c.fillText('brumexa', 482, 1521);
      // Vidrio apagado: oscuro, con un poco del color de la carcasa.
      const gl = mix(light ? [70, 72, 80] : base, [12, 13, 18], light ? 0.7 : 0.72);
      c.fillStyle = grad(c, 0, 374, 0, 1280, [[0, css(mix(gl, W3, 0.05))], [0.5, css(gl)], [1, css(mix(gl, W3, 0.08))]]); c.fill(winP);
    });
    glass = layer((c) => {
      c.save(); c.clip(winP);
      // Reflejo largo en diagonal y filo del vidrio.
      c.fillStyle = grad(c, 160, 420, 640, 1000, [[0, 'rgba(255,255,255,.07)'], [0.42, 'rgba(255,255,255,.025)'], [0.43, 'rgba(255,255,255,0)'], [1, 'rgba(255,255,255,0)']]); c.fillRect(100, 340, 760, 960);
      c.lineWidth = 12; c.strokeStyle = grad(c, 0, 374, 0, 1280, [[0, 'rgba(255,255,255,.6)'], [0.12, 'rgba(255,255,255,.16)'], [1, 'rgba(255,255,255,.1)']]); c.stroke(winP);
      c.restore();
      c.lineWidth = 5; c.strokeStyle = `rgba(0,0,0,${light ? 0.25 : 0.45})`; c.stroke(winP);
    });
  }

  // Una mancha de luz: elipse que se apaga suave, sin borde.
  function spot(x, y, rx, ry, c, a) {
    if (a < 0.004) return;
    g.save(); g.translate(x, y); g.scale(1, ry / rx);
    const s = g.createRadialGradient(0, 0, 0, 0, 0, rx);
    for (let q = 0; q <= 1; q += 0.125) s.addColorStop(q, css(c, Math.min(1, a) * Math.pow(1 - q * q, 2.2)));
    g.fillStyle = s; g.fillRect(-rx, -rx, rx * 2, rx * 2); g.restore();
  }

  return {
    shell(hex) { color = hex; },
    draw(light, n, gain = 1) {
      const W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
      const dpr = Math.min(3, window.devicePixelRatio || 1), dark = document.documentElement.dataset.theme === 'dark';
      const k = `${W}x${H}@${dpr}${dark}${color}`;
      if (k !== key) { key = k; cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); build(W, H, dpr, dark); }
      const L = [];
      for (let i = 0; i < n; i++) {
        const c = [0, 1, 2].map((j) => light[i * 3 + j]), v = Math.max(...c, 0.0001), [x, y] = curve(i / (n - 1));
        L.push({ x, y, c: c.map((q) => Math.round((q / v) * 255)), v: Math.min(1, v * gain) });
      }
      // Para lo ancho y tenue, 4 zonas promediadas: muchas manchas casi
      // transparentes se redondean a cero en las puntas y dejan un borde.
      const zones = [0, 1, 2, 3].map((z) => {
        const part = L.slice(Math.floor((z * n) / 4), Math.floor(((z + 1) * n) / 4) + 1), v = part.reduce((q, p) => q + p.v, 0) / part.length;
        return { x: part.reduce((q, p) => q + p.x, 0) / part.length, v, c: [0, 1, 2].map((j) => Math.round(part.reduce((q, p) => q + p.c[j] * p.v, 0) / Math.max(v * part.length, 0.0001))) };
      });
      // Color del borde del vidrio según el lugar.
      const along = (a, w = 0) => grad(g, L[0].x - 60, 0, L[n - 1].x + 50, 0, L.map((p, i) => [i / (n - 1), css(mix(p.c, W3, w), a * Math.pow(p.v, 0.75))]));
      // Borde difuso: muchas pasadas finas, cada una más angosta (con pocas se
      // notaban los anillos). El ancho total es w; a, lo fuerte del centro.
      const halo = (w, min, a, steps) => { g.strokeStyle = along(a / steps); for (let i = 0; i < steps; i++) { const q = i / (steps - 1); g.lineWidth = w + (min - w) * (1 - (1 - q) * (1 - q)); g.stroke(winP); } };
      const add = 'lighter', over = 'source-over';

      g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = over; g.clearRect(0, 0, cv.width, cv.height); inRef(g);
      // Resplandor en el aire, detrás.
      g.globalCompositeOperation = dark ? add : over;
      for (const p of zones) spot(p.x, 760, 860, 900, p.c, p.v * (dark ? 0.13 : 0.13));
      g.globalCompositeOperation = over;
      g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(body, 0, 0); inRef(g);
      // En la mesa, delante.
      g.globalCompositeOperation = dark ? add : over;
      for (const p of zones) spot(p.x, 1800, 620, 110, p.c, p.v * (dark ? 0.12 : 0.12));
      // Sobre la carcasa, alrededor de la ventana.
      g.save(); g.clip(bodyP); g.globalCompositeOperation = G.light ? over : add;
      g.lineJoin = 'round';
      halo(210, 16, G.light ? 0.5 : 0.55, 14);
      g.restore();
      // Adentro: la luz nace arriba y baja por el vidrio.
      g.save(); g.clip(winP);
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = over; g.drawImage(body, 0, 0); inRef(g);
      // "screen": se suma sin quemarse, así los puntos se siguen distinguiendo.
      g.globalCompositeOperation = 'screen';
      for (const p of zones) spot(p.x, 480, 330, 560, p.c, p.v * 0.36);
      for (const p of L) spot(p.x, p.y + 60, 105, 240, p.c, p.v * 0.15);
      // El borde conduce la luz por todo el contorno.
      halo(150, 44, 1.7, 14);
      g.lineWidth = 8; g.strokeStyle = along(0.6, 0.5); g.stroke(winP);
      g.globalCompositeOperation = add;
      // Los 8 LEDs.
      for (let i = 0; i < n; i += 2) {
        const p = L[i];
        spot(p.x, p.y, 56, 56, p.c, 0.06 + p.v * 0.4);
        spot(p.x, p.y, 40, 40, mix(p.c, W3, 0.4 + 0.5 * p.v), 0.08 + p.v);
        spot(p.x, p.y, 24, 24, mix(p.c, W3, 0.4 + 0.6 * p.v), 0.08 + p.v);
      }
      g.restore();
      g.globalCompositeOperation = over;
      g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(glass, 0, 0);
    },
  };
};
