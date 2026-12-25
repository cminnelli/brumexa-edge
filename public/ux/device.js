'use strict';

// Brumexa dibujada con su luz (pantalla Luz): la carcasa con volumen, el
// difusor donde se mezclan los 8 LEDs, y el resplandor que tiñe la carcasa y
// la mesa. Canvas 2D; la carcasa se dibuja una vez y por cuadro solo la luz.
//   const d = BxDevice(canvas);
//   d.shell('#6d3fd1');          color de la carcasa
//   d.draw(light, n, gain);      n colores r,g,b (0..1) a lo largo de la tira
//                                (impar: los pares son los LEDs), × gain
// El canvas es más grande que su caja (ver .device en ux.css): el resplandor
// necesita ese margen para apagarse solo, sin cortarse contra un borde.
window.BxDevice = function BxDevice(cv) {
  const g = cv.getContext('2d');
  const ROOM = 1.6;   // cuánto más grande que la caja, igual que en ux.css
  let color = '#1c1c1e', body = null, glass = null, key = '', G = {};

  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));
  const css = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  const lum = (c) => (0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]) / 255;
  function pill(c, x, y, w, h, r) {
    c.beginPath(); c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }
  const shellPath = (c) => pill(c, G.x, G.y, G.w, G.h, G.r);
  const slotPath = (c) => pill(c, G.sx, G.sy, G.sw, G.sh, G.sh / 2);
  const layer = (draw) => {
    const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height;
    const x = c.getContext('2d'); x.setTransform(G.dpr, 0, 0, G.dpr, 0, 0); draw(x); return c;
  };

  // Lo que no cambia con la luz. Se rehace si cambia el tamaño, el tema o el color.
  function build(W, H, dpr, dark) {
    const w = (W / ROOM) * 0.84, h = w * 0.27, x = (W - w) / 2, y = H * 0.4625 - h / 2;
    G = { W, H, dpr, dark, w, h, x, y, r: h * 0.36, sw: w * 0.8, sh: h * 0.3 };
    G.sx = (W - G.sw) / 2; G.sy = y + (h - G.sh) / 2; G.cy = y + h / 2;
    const base = rgb(color), light = lum(base) > 0.6;
    G.light = light;
    body = layer((c) => {
      // Sombra apoyada: una ancha y difusa, otra corta justo debajo.
      for (const [ry, a, dy] of [[0.30, dark ? 0.55 : 0.16, 0.10], [0.10, dark ? 0.7 : 0.22, 0.02]]) {
        c.save(); c.translate(W / 2, y + h * (1 + dy)); c.scale(1, ry);
        const s = c.createRadialGradient(0, 0, w * 0.1, 0, 0, w * 0.54);
        s.addColorStop(0, `rgba(0,0,0,${a})`); s.addColorStop(0.7, `rgba(0,0,0,${a * 0.45})`); s.addColorStop(1, 'rgba(0,0,0,0)');
        c.fillStyle = s; c.beginPath(); c.arc(0, 0, w * 0.54, 0, 6.2832); c.fill(); c.restore();
      }
      // Cuerpo: luz de arriba, más oscuro abajo.
      const v = c.createLinearGradient(0, y, 0, y + h);
      v.addColorStop(0, css(mix(base, [255, 255, 255], light ? 0.5 : 0.2))); v.addColorStop(0.16, css(mix(base, [255, 255, 255], light ? 0.2 : 0.05)));
      v.addColorStop(0.6, css(mix(base, [0, 0, 0], light ? 0.05 : 0.12))); v.addColorStop(1, css(mix(base, [0, 0, 0], light ? 0.2 : 0.42)));
      shellPath(c); c.fillStyle = v; c.fill();
      c.save(); shellPath(c); c.clip();
      // Los costados giran hacia atrás.
      const sd = c.createLinearGradient(x, 0, x + w, 0), dk = light ? 0.1 : 0.26;
      sd.addColorStop(0, `rgba(0,0,0,${dk})`); sd.addColorStop(0.09, 'rgba(0,0,0,0)'); sd.addColorStop(0.91, 'rgba(0,0,0,0)'); sd.addColorStop(1, `rgba(0,0,0,${dk})`);
      c.fillStyle = sd; c.fillRect(x, y, w, h);
      // Filo superior encendido y filo inferior en sombra.
      const rim = c.createLinearGradient(0, y, 0, y + h);
      rim.addColorStop(0, `rgba(255,255,255,${light ? 0.95 : 0.42})`); rim.addColorStop(0.25, 'rgba(255,255,255,.03)'); rim.addColorStop(1, `rgba(0,0,0,${light ? 0.12 : 0.35})`);
      c.strokeStyle = rim; c.lineWidth = 2.4; shellPath(c); c.stroke();
      c.restore();
      // Hueco del difusor: un bisel fino y el fondo oscuro.
      pill(c, G.sx - 3, G.sy - 3, G.sw + 6, G.sh + 6, G.sh / 2 + 3);
      const bz = c.createLinearGradient(0, G.sy - 3, 0, G.sy + G.sh + 3);
      bz.addColorStop(0, `rgba(0,0,0,${light ? 0.28 : 0.6})`); bz.addColorStop(1, `rgba(255,255,255,${light ? 0.75 : 0.2})`);
      c.fillStyle = bz; c.fill();
      slotPath(c); c.fillStyle = '#08070d'; c.fill();
    });
    // Reflejos del difusor, por encima de la luz.
    glass = layer((c) => {
      c.save(); slotPath(c); c.clip();
      const t = c.createLinearGradient(0, G.sy, 0, G.sy + G.sh);
      t.addColorStop(0, 'rgba(0,0,0,.5)'); t.addColorStop(0.16, 'rgba(0,0,0,.08)'); t.addColorStop(0.5, 'rgba(255,255,255,0)'); t.addColorStop(1, 'rgba(255,255,255,.07)');
      c.fillStyle = t; c.fillRect(G.sx, G.sy, G.sw, G.sh); c.restore();
      pill(c, G.sx + G.sh * 0.4, G.sy + G.sh * 0.13, G.sw - G.sh * 0.8, G.sh * 0.13, G.sh * 0.065);
      const s = c.createLinearGradient(G.sx, 0, G.sx + G.sw, 0);
      s.addColorStop(0, 'rgba(255,255,255,0)'); s.addColorStop(0.25, 'rgba(255,255,255,.16)'); s.addColorStop(0.6, 'rgba(255,255,255,.07)'); s.addColorStop(1, 'rgba(255,255,255,0)');
      c.fillStyle = s; c.fill();
    });
  }

  // Una mancha de luz: elipse que se apaga suave hacia el borde.
  function spot(x, y, rx, ry, c, a) {
    if (a < 0.004) return;
    g.save(); g.translate(x, y); g.scale(1, ry / rx);
    const s = g.createRadialGradient(0, 0, 0, 0, 0, rx);
    // Caída de campana: llega a cero sin borde.
    for (let q = 0; q <= 1; q += 0.125) s.addColorStop(q, css(c, a * Math.pow(1 - q * q, 2.2)));
    g.fillStyle = s; g.fillRect(-rx, -rx, rx * 2, rx * 2); g.restore();
  }

  return {
    shell(hex) { color = hex; },
    draw(light, n, gain = 1) {
      const W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1), dark = document.documentElement.dataset.theme === 'dark';
      const k = `${W}x${H}@${dpr}${dark}${color}`;
      if (k !== key) { key = k; cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); build(W, H, dpr, dark); }
      const L = [];
      for (let i = 0; i < n; i++) {
        const c = [0, 1, 2].map((j) => light[i * 3 + j]), v = Math.max(...c, 0.0001);
        L.push({ x: G.sx + G.sh / 2 + ((G.sw - G.sh) * i) / (n - 1), c: c.map((x) => Math.round((x / v) * 255)), v: Math.min(1, v * gain) });
      }
      // Para lo ancho y tenue, 4 zonas promediadas: muchas manchas casi
      // transparentes se redondean a cero en las puntas y dejan un borde.
      const zones = [0, 1, 2, 3].map((z) => {
        const part = L.slice(Math.floor((z * n) / 4), Math.floor(((z + 1) * n) / 4) + 1), v = part.reduce((q, p) => q + p.v, 0) / part.length;
        const c = [0, 1, 2].map((j) => Math.round(part.reduce((q, p) => q + p.c[j] * p.v, 0) / Math.max(v * part.length, 0.0001)));
        return { x: part.reduce((q, p) => q + p.x, 0) / part.length, c, v };
      });
      const step = (G.sw - G.sh) / (n - 1), add = 'lighter', over = 'source-over';
      g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
      // Resplandor en el aire, detrás.
      g.globalCompositeOperation = dark ? add : over;
      for (const p of zones) spot(p.x, G.cy, G.h * 1.75, G.h * 1.3, p.c, p.v * (dark ? 0.2 : 0.14));
      g.globalCompositeOperation = over;
      g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(body, 0, 0); g.setTransform(dpr, 0, 0, dpr, 0, 0);
      // En la mesa, el reflejo.
      g.globalCompositeOperation = dark ? add : over;
      for (const p of zones) spot(p.x, G.y + G.h * 1.05, G.h * 1.3, G.h * 0.62, p.c, p.v * (dark ? 0.13 : 0.13));
      // Sobre la carcasa: la tiñe alrededor del difusor.
      g.save(); shellPath(g); g.clip();
      g.globalCompositeOperation = G.light ? over : add;
      for (const p of L) spot(p.x, G.cy, G.h * 0.62, G.h * 0.52, p.c, p.v * (G.light ? 0.11 : 0.15));
      g.restore();
      // Adentro: la luz mezclada por el difusor y el corazón de cada LED.
      g.save(); slotPath(g); g.clip();
      g.fillStyle = '#08070d'; g.globalCompositeOperation = over; g.fillRect(G.sx, G.sy, G.sw, G.sh);
      g.globalCompositeOperation = add;
      for (const p of L) spot(p.x, G.cy, step * 2.4, G.sh * 1.15, p.c, Math.pow(p.v, 0.85) * 0.3);
      for (let i = 0; i < n; i += 2) {
        const p = L[i], hot = mix(p.c, [255, 255, 255], 0.2 + 0.5 * p.v);
        spot(p.x, G.cy, G.sh * 0.52, G.sh * 0.52, p.c, 0.05 + p.v * 0.5);
        spot(p.x, G.cy, G.sh * 0.3, G.sh * 0.3, hot, 0.05 + p.v * 0.85);
      }
      g.restore();
      g.globalCompositeOperation = over;
      g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(glass, 0, 0); g.setTransform(dpr, 0, 0, dpr, 0, 0);
      // El brillo desborda el difusor: la luz no termina justo en su borde.
      g.save(); shellPath(g); g.clip(); g.globalCompositeOperation = G.light ? over : add;
      for (let i = 0; i < n; i += 2) spot(L[i].x, G.cy, G.sh * 1.5, G.sh * 1.25, L[i].c, L[i].v * (G.light ? 0.16 : 0.2));
      g.restore();
    },
  };
};
