'use strict';

// Volumen en % ↔ ganancia. Escala de decibeles, como oye el oído: 100 % = el
// máximo y cada 10 % son 3 dB menos, así "al 10 %" se oye bajito de verdad
// (lineal, bajar del 14 al 10 % casi no se notaba). 0 % = sin sonido. Misma
// escala en la web y por voz ("bajá el volumen al 40").
const RANGE_DB = 30;
const VOICE_MAX = 4;    // ganancia de la voz al 100 %
const MIC_MAX = 8;      // amplificación del micrófono al 100 % (1× = 40 %, el nivel de uso normal)
const NOTICE_MAX = 3;   // y la de los avisos (tope de sound-effects.js)

const clampPct = (p) => Math.max(0, Math.min(100, Math.round(p)));

function toPct(gain, max = VOICE_MAX) {
  const g = Number(gain);
  if (!(g > 0)) return 0;
  // Muy bajito pero suena: nunca 0 %, que es "sin sonido".
  return Math.max(1, clampPct(100 + (20 * Math.log10(g / max)) / RANGE_DB * 100));
}
function toGain(pct, max = VOICE_MAX) {
  const p = clampPct(Number(pct));
  return p > 0 ? Math.round(max * Math.pow(10, ((p - 100) / 100) * RANGE_DB / 20) * 1000) / 1000 : 0;
}
// Número del .env: 0 es un valor válido (sin sonido), no "falta".
function envGain(value, def) {
  const n = parseFloat(value);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

module.exports = { toPct, toGain, envGain, VOICE_MAX, NOTICE_MAX, MIC_MAX };
