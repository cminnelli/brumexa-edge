// Estilos de luces. Cada estilo dice cómo se ve cada estado de Brumexa; leds.js
// los anima en la tira y /configuracion → Apariencia los dibuja en el navegador
// (este archivo se sirve tal cual en /led-styles.js, sin dependencias).
//
// Cada estado es fn(t, i, d, x, c) → {r,g,b} para el LED i:
//   t  ms desde que arrancó el estado     d  distancia al centro (0 medio, 1 puntas)
//   x  posición 0..1 a lo largo de la tira (tira RECTA: lo que se mueve va y vuelve, nunca da la vuelta)
//   c  colores, uno por estado (se eligen en Apariencia):
//      c.base(v, dh)     Dormida (color de marca), corrido dh grados
//      c.listen(v, w)    Te escucha; w 0..1 lo lava más hacia el blanco
//      c.think(v, dh)    Piensa
//      c.user(v)         Vos hablás
//      c.voice(v)        Brumexa habla
// Los de una pasada (wake, sleep) reciben p = 0..1 en vez de t y duran wakeMs / sleepMs.
// wait recibe además fade (1 → 0 a lo largo de "te espera"); speak y user reciben level (0..1, volumen de la voz).
// Un estilo "builtin" usa las animaciones de siempre de leds.js para los estados
// que no defina (el clásico usa la respiración de siempre para dormida y dormirse).
'use strict';

const clamp = (v) => Math.max(0, Math.min(1, v));
const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
const gauss = (x, mu, w) => Math.exp(-((x - mu) ** 2) / (2 * w * w));
// Va y vuelve de 0 a 1 (para lo que se mueve a lo largo de la tira).
const pingPong = (t, periodMs) => 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / periodMs);
const mix = (a, b, k) => ({ r: Math.round(a.r + (b.r - a.r) * k), g: Math.round(a.g + (b.g - a.g) * k), b: Math.round(a.b + (b.b - a.b) * k) });
// Colores que al ojo casi no brillan (azul, índigo): en la tira se veían igual
// de tenues que dormida aunque estuvieran a fondo. Se levantan un poco hacia el
// blanco (mismo tono) hasta un brillo percibido mínimo; los claros no cambian.
const MIN_LUMA = 0.4;
const luma = (c) => (0.3 * c.r + 0.59 * c.g + 0.11 * c.b) / 255;
function vivid(colorFn, v) {
  const full = colorFn(1), L = luma(full);
  const k = L < MIN_LUMA ? (MIN_LUMA - L) / (1 - L) : 0;
  const w = mix(full, { r: 255, g: 255, b: 255 }, k), x = clamp(v);
  return { r: Math.round(w.r * x), g: Math.round(w.g * x), b: Math.round(w.b * x) };
}

// ── Se despierta (común a todos) ─────────────────────────────────────────────
// Un solo color, el de "te escucha": la luz se abre suave desde el centro hacia
// las puntas y termina EXACTO donde arranca "te escucha" (sin salto ni cambio
// de color). Antes pasaba por el color de marca a fondo y quedaba tosco.
const WAKE_MS = 900;
function wakeBurst(p, d, c) {
  const front = ease(clamp(p)) * 1.35;                     // el borde que se abre del centro
  const k = clamp((front - d) / 0.35), kk = k * k * (3 - 2 * k);
  return mix(c.listen(0.06), listenMark(0, d, c), kk);
}

// ── Te escucha (común a todos) ───────────────────────────────────────────────
// Lo más marcado de todo: la tira entera arriba de 70 %, en el color de "te
// escucha" (casi blanco), con ondas que entran desde las puntas hacia el centro,
// como si la luz "se acercara" a lo que decís.
const LISTEN_PERIOD_MS = 1100;
function listenWave(t, d) {
  return 0.5 + 0.5 * Math.cos(2 * Math.PI * (t / LISTEN_PERIOD_MS + d * 0.85));   // la cresta viaja de las puntas al centro
}
function listenMark(t, d, c, strength = 1, extra = 0) {
  const w = listenWave(t, d);
  const v = (0.72 + 0.26 * w + extra) * (0.3 + 0.7 * strength);
  return c.listen(clamp(v), w * strength);                  // en la cresta, más blanco todavía
}
// "Te espera" es escuchar también (después de contestar): misma firma, fuerte
// la mayor parte del tiempo y recién en el último 40 % se apaga, avisando que
// se va a dormir.
function waitStrength(fade) {
  const q = -Math.log(Math.max(fade, 1e-6)) * 0.52;          // 0 → 1 a lo largo de la espera
  return q < 0.6 ? 1 : 1 - 0.75 * ease(clamp((q - 0.6) / 0.4));
}

// ── Brumexa habla (común a todos; lo opuesto a escuchar) ────────────────────
// Su color pleno: un núcleo que siempre brilla en el centro (se nota que es
// ELLA la que habla), una barra que se abre hacia las puntas con el volumen de
// la voz, y ondas suaves que SALEN del centro, como la voz que sale. Bordes
// difusos y respiración de fondo: en las pausas respira, no se apaga.
// Rango amplio a propósito (2026-12-22): en una pausa queda solo el núcleo,
// tenue (~0,12); la sílaba más fuerte prende la tira entera casi a fondo. Así,
// mirándola, se ve que habla al ritmo de la voz (antes el centro nunca bajaba
// de ~0,45 y se veía pareja).
function speakMark(t, d, c, level, extra = 0) {
  const breath = pingPong(t, 2600);
  const reach = 0.18 + 0.95 * level + 0.05 * breath;      // de un núcleo chico a la tira entera
  const on = clamp((reach - d) / 0.32 + 0.5);
  const ripple = 0.5 + 0.5 * Math.cos(2 * Math.PI * (t / 1100 - d * 1.1));   // sale del centro
  return vivid(c.voice, 0.05 + 0.05 * breath + on * (0.2 + 0.8 * Math.sqrt(level)) * (0.9 + 0.1 * ripple) + extra * on);
}

// ── Vos hablás (común a todos) ───────────────────────────────────────────────
// En tu color (cálido): la luz entra desde las puntas hacia el centro con el
// volumen de tu voz, como si la absorbiera. Es el espejo de "Brumexa habla".
function userMark(t, d, c, level) {
  const reach = 0.25 + 0.75 * level;                        // cuánto entra desde las puntas
  const on = clamp((d - (1 - reach)) / 0.4 + 0.5);
  const breath = pingPong(t, 2000);
  return vivid(c.user, 0.1 + 0.06 * breath + on * (0.34 + 0.6 * level));
}

const STYLES = {
  clasico: {
    label: 'Respira',
    desc: 'Calmo y simple: respira mientras duerme, piensa con una ola suave.',
    builtin: true,                                            // dormida y dormirse: la respiración de siempre
    wakeMs: WAKE_MS,
    wake: (p, i, d, x, c) => wakeBurst(p, d, c),
    listen: (t, i, d, x, c) => listenMark(t, d, c),
    think: (t, i, d, x, c) => {                               // una ola que va del centro a las puntas
      const w = 0.5 + 0.5 * Math.cos(2 * Math.PI * (t / 900 - d * 0.6));
      return c.think(0.45 + 0.53 * w, -15 * (1 - w));
    },
    user: (t, i, d, x, c, level) => userMark(t, d, c, level),
    speak: (t, i, d, x, c, level) => speakMark(t, d, c, level),
    wait: (t, i, d, x, c, fade) => listenMark(t, d, c, waitStrength(fade)),
  },

  aurora: {
    label: 'Aurora',
    desc: 'Orgánico: los colores fluyen por la tira como una aurora.',
    idle: (t, i, d, x, c) => c.base(0.09 + 0.12 * (0.5 + 0.5 * Math.sin(2 * Math.PI * (x * 0.7 - t / 6000))), 28 * Math.sin(2 * Math.PI * (x * 0.6 - t / 9000))),
    wakeMs: WAKE_MS,
    wake: (p, i, d, x, c) => wakeBurst(p, d, c),
    listen: (t, i, d, x, c) => listenMark(t, d, c, 1, 0.06 * Math.sin(2 * Math.PI * (x * 0.7 - t / 4500))),
    think: (t, i, d, x, c) => {
      const w = 0.5 + 0.5 * Math.sin(2 * Math.PI * (x * 1.2 - t / 900));
      return c.think(0.3 + 0.55 * w, 25 * Math.sin(2 * Math.PI * (x * 0.5 - t / 1400)));
    },
    user: (t, i, d, x, c, level) => userMark(t, d, c, level),
    speak: (t, i, d, x, c, level) => speakMark(t, d, c, level, 0.08 * Math.sin(2 * Math.PI * (x * 0.8 - t / 2600))),
    wait: (t, i, d, x, c, fade) => listenMark(t, d, c, waitStrength(fade), 0.05 * Math.sin(2 * Math.PI * (x * 0.6 - t / 5000))),
    sleepMs: 1600,
    sleep: (p, i, d, x, c, from) => c.base(clamp(from * (1 - ease(clamp((p - (1 - d) * 0.4) / 0.6))) + 0.09 * p)),
  },

  escaner: {
    label: 'Escáner',
    desc: 'Tecno: una línea de luz con estela barre la tira de punta a punta.',
    idle: (t, i, d, x, c) => c.base(0.05 + 0.1 * pingPong(t, 5000) + 0.28 * scanTrail(t, x, 6000, 0.12)),
    wakeMs: WAKE_MS,
    wake: (p, i, d, x, c) => wakeBurst(p, d, c),
    listen: (t, i, d, x, c) => scanListen(t, d, c, 1),
    think: (t, i, d, x, c) => {
      const s = scanTrail(t, x, 1500, 0.15);
      return c.think(clamp(0.12 + 0.85 * s), -15 * s);
    },
    user: (t, i, d, x, c, level) => userMark(t, d, c, level),
    speak: (t, i, d, x, c, level) => {                         // un brillo suave que se abre y se cierra encima de la voz
      const pos = pingPong(t, 2200);
      return speakMark(t, d, c, level, 0.18 * gauss(d, pos, 0.22));
    },
    wait: (t, i, d, x, c, fade) => scanListen(t, d, c, waitStrength(fade)),
    sleepMs: 900,
    sleep: (p, i, d, x, c, from) => c.base(clamp(from * (1 - ease(p)) * 0.6 + 0.4 * (1 - p) * gauss(d, 1 - ease(p), 0.18) + 0.05 * p)),   // las líneas vuelven al centro
  },
};

// Línea con estela que va y vuelve por la tira (ancho w en 0..1).
function scanTrail(t, x, periodMs, w) {
  let v = 0;
  for (let k = 0; k < 5; k++) v += Math.pow(0.5, k) * gauss(x, pingPong(t - k * periodMs * 0.025, periodMs), w);
  return clamp(v);
}
// Escáner escuchando: fondo brillante + dos líneas que van de las puntas al
// centro (con estela hacia afuera) al ritmo de la firma común.
function scanListen(t, d, c, strength) {
  let line = 0;
  for (let k = 0; k < 4; k++) {
    const ph = (((t - k * 45) / LISTEN_PERIOD_MS) % 1 + 1) % 1;
    const pos = 1 - ph;                                       // 1 → 0: de las puntas al centro
    line += Math.pow(0.5, k) * gauss(d, pos, 0.17) * Math.sin(Math.PI * ph);   // nace y se apaga suave (sin saltar)
  }
  line = clamp(line) * strength;
  const v = (0.62 + 0.38 * line) * (0.3 + 0.7 * strength);
  return c.listen(clamp(v), line);
}

if (typeof module !== 'undefined') module.exports = { STYLES };
