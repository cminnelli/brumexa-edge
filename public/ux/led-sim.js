'use strict';

// La tira de luces, simulada en el navegador con la MISMA animación que corre
// en Brumexa (window.LedStyles, servido desde lib/led-styles.js) y los colores
// elegidos en Luz. La usan la vista previa de Luz y el orbe de Inicio.
//
//   look = { leds, style, breatheMs }      leds: { rol: { hue, sat } }, como en color-schemes.json
//   LedSim.load() → Promise<look>          lo que Brumexa tiene configurado ahora
//   LedSim.pixel(look, state, t, x, o)     color {r,g,b} en x (0..1 a lo largo de la tira), t ms
//                                          desde que empezó el estado; o = { level, waitMs, fromV }
//   LedSim.mirror(look)                    sigue los estados fundiendo uno con otro (ver abajo)
//   LedSim.orbMode(state)                  la forma que toma el orbe (orb.js) en ese estado
//   LedSim.toStd / hsv                     color-schemes.json guarda el tono en el espacio
//                                          "permutado" de lib/leds.js; toStd lo pasa al HSV
//                                          estándar (y es su propia inversa)
//
// Estados: dormida despierta escucha vos piensa habla espera duerme · conecta
// actualiza · sin-wifi wifi-debil sin-servidor (leds.getMoment() en el server).
window.LedSim = (function () {
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
  const smoother = (k) => k * k * k * (k * (k * 6 - 15) + 10);
  const toStd = (h) => { const i = Math.floor(h / 60) % 6; return ((i * 120 + 60 - h) % 360 + 360) % 360; };
  function hsv(h, s, v) {
    h = ((h % 360) + 360) % 360; s = clamp(s); v = clamp(v);
    const i = Math.floor(h / 60) % 6, f = h / 60 - Math.floor(h / 60);
    const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
    const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i];
    return { r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255) };
  }
  const roleStd = (leds, k) => { const c = leds[k] || {}; return typeof c.hue === 'number' ? { h: toStd(c.hue), s: c.sat ?? 1 } : { h: 0, s: 0 }; };
  // Lo que reciben las funciones de lib/led-styles.js.
  function colors(leds) {
    const R = (k) => roleStd(leds, k);
    return {
      base:   (v, dh = 0) => { const c = R('respiracion'); return hsv(c.h + dh, c.s, v); },
      listen: (v, w = 0)  => { const c = R('escucha');     return hsv(c.h, c.s * (1 - 0.8 * clamp(w)), v); },
      think:  (v, dh = 0) => { const c = R('piensa');      return hsv(c.h + dh, c.s, v); },
      voice:  (v)         => { const c = R('agente');      return hsv(c.h, c.s, v); },
      user:   (v)         => { const c = R('voz');         return hsv(c.h, c.s, v); },
      tint:   (v, dh = 0, s = 1) => { const c = R('respiracion'); return hsv(c.h + dh, c.s * s, v); },
    };
  }
  // Respiración: sube más rápido de lo que baja (igual que _asymmetricPulse en leds.js).
  const breath = (t, ms, rise = 0.42, up = 1.1, down = 1.9) => { const p = (t % ms) / ms; return p < rise ? Math.pow(p / rise, up) : Math.pow(1 - (p - rise) / (1 - rise), down); };
  const scale = (c, v) => ({ r: Math.round(c.r * v), g: Math.round(c.g * v), b: Math.round(c.b * v) });
  const mix = (a, b, k) => ({ r: a.r + (b.r - a.r) * k, g: a.g + (b.g - a.g) * k, b: a.b + (b.b - a.b) * k });

  function pixel(look, state, t, x, { level = 0, waitMs = 12000, fromV = 0.3 } = {}) {
    const st = (window.LedStyles?.STYLES || {})[look.style] || {}, c = colors(look.leds);
    const d = Math.abs(x - 0.5) * 2, i = x * 7;
    const idle = () => (st.idle ? st.idle(t, i, d, x, c) : c.base((0.35 + 0.65 * breath(t, look.breatheMs)) * 0.22));
    switch (state) {
      case 'despierta': {
        const ms = st.wakeMs || 1000;
        if (st.wake && t < ms) return st.wake(t / ms, i, d, x, c);
        return st.listen ? st.listen(t - ms, i, d, x, c) : c.listen(0.8);
      }
      case 'escucha': return st.listen ? st.listen(t, i, d, x, c) : c.listen(0.8);
      case 'piensa':  return st.think ? st.think(t, i, d, x, c) : c.think(0.6);
      case 'vos':     return st.user ? st.user(t, i, d, x, c, level) : c.user(0.2 + 0.8 * level);
      case 'habla':   return st.speak ? st.speak(t, i, d, x, c, level) : c.voice(0.2 + 0.8 * level);
      case 'espera':  return st.wait ? st.wait(t, i, d, x, c, Math.exp(-t / (waitMs * 0.52))) : c.listen(0.5);
      case 'duerme': {
        const p = Math.min(1, t / (st.sleepMs || 1500));
        if (st.sleep) return st.sleep(p, i, d, x, c, fromV);
        return mix(c.base(fromV), c.base(0.077), ease(clamp((p - (1 - d) * 0.4) / 0.6)));
      }
      case 'conecta': { const l = roleStd(look.leds, 'loading'); return hsv(l.h, l.s, 0.15 + 0.6 * breath(t, 1400)); }
      case 'actualiza': return c.base(0.06 + 0.64 * Math.exp(-(((x - (0.5 - 0.5 * Math.cos(2 * Math.PI * t / 1800))) / 0.16) ** 2)));
      // Avisos fijos: iguales en todos los estilos, no se configuran.
      case 'sin-wifi':     return scale({ r: 255, g: 22, b: 48 }, 0.12 + 0.88 * breath(t, 2400, 0.35, 1.1, 2));
      case 'wifi-debil':   return scale({ r: 255, g: 85, b: 0 }, 0.7 * (0.18 + 0.82 * breath(t, 3200)));
      case 'sin-servidor': return scale({ r: 200, g: 0, b: 120 }, 0.1 + 0.55 * Math.exp(-(((x - (0.5 - 0.5 * Math.cos(2 * Math.PI * t / 4200))) / 0.28) ** 2)));
    }
    return idle();
  }

  // Cuánto tarda en fundirse la entrada a cada estado (como en la tira, un poco más largo).
  const BLEND = { dormida: 1800, escucha: 800, vos: 500, piensa: 900, habla: 600, espera: 1000, conecta: 900 };

  // Sigue los estados sin saltos: al cambiar, funde desde lo que se está
  // viendo en ese instante, aunque el cambio anterior no haya terminado.
  //   m.to(state, t, { waitMs, fromV, ms, restart })   t: cuánto hace que Brumexa está en ese
  //                                estado; ms: duración del fundido; restart: de nuevo, aunque sea el mismo
  //   m.level(v)                   volumen de la voz 0..1
  //   m.fill(out, n, now)          n colores a lo largo de la tira, r,g,b 0..1
  function mirror(look) {
    let state = 'dormida', t0 = performance.now(), changed = -1e9, ms = 1, opts = {}, target = 0, level = 0, last = 0;
    let shown = null, from = null;
    return {
      look(l) { look = l; from = shown && shown.slice(); changed = performance.now(); ms = 800; },
      to(s, t = 0, o = {}) {
        opts = o;
        if (s === state && !o.restart) return;
        const now = performance.now();
        state = s; t0 = now - t; changed = now; ms = o.ms || BLEND[s] || 1000; from = shown && shown.slice();
      },
      level(v) { target = clamp(v); },
      fill(out, n, now) {
        const dt = Math.min(100, now - last); last = now;
        level += (target - level) * (1 - Math.exp(-dt / (target > level ? 70 : 190)));
        const k = from ? smoother(clamp((now - changed) / ms)) : 1;
        for (let i = 0; i < n; i++) {
          const c = pixel(look, state, now - t0, i / (n - 1), { ...opts, level });
          for (const [j, ch] of [[0, 'r'], [1, 'g'], [2, 'b']]) {
            const v = c[ch] / 255, at = i * 3 + j;
            out[at] = k < 1 ? from[at] + (v - from[at]) * k : v;
          }
        }
        if (!shown) shown = new Float32Array(n * 3);
        shown.set(out);
        if (k >= 1) from = null;
      },
    };
  }

  async function load() {
    const get = (u) => fetch(u, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
    const [cfg, schemes, est] = await Promise.all([get('/setup/config'), get('/setup/color-schemes'), get('/diag/leds/estilos')]);
    const preset = schemes.colors[cfg.brumexaColor] || schemes.colors[schemes.defaultColor];
    return { leds: preset.leds, style: est.active || 'clasico', breatheMs: parseFloat(cfg.ledBreathePeriodMs) || 1900 };
  }

  const ORB = { despierta: 'listen', escucha: 'listen', espera: 'listen', vos: 'listen', piensa: 'think', conecta: 'think', actualiza: 'think', habla: 'speak', 'sin-wifi': 'err', 'sin-servidor': 'err' };
  const orbMode = (state) => ORB[state] || 'sleep';

  return { load, pixel, mirror, orbMode, colors, roleStd, toStd, hsv };
})();
