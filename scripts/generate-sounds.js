'use strict';

/**
 * Genera los sonidos de Brumexa (sounds/*.wav). Una sola familia, hecha con
 * tres capas, la misma idea que las luces:
 *
 *   partículas → muchos granitos de tono muy cortos. Al conectar se juntan
 *                sobre la nota; al cortar se dispersan.
 *   respiración → aire filtrado que se abre (inhala) o se cierra (exhala).
 *   notas       → pocas y abiertas (re, la, mi), con cola suave.
 *
 * Sube = llega algo; baja = se va. Sin dependencias y siempre sale igual
 * (azar con semilla). Correr con: node scripts/generate-sounds.js [carpeta]
 *
 * 48 kHz mono: pregunta.wav se mete en el aplay que ya tiene abierto la charla
 * (ver buildChimePcm en lib/sound-effects.js) y tiene que coincidir con ese formato.
 */

const fs   = require('fs');
const path = require('path');

const SR  = 48000;
const TAU = Math.PI * 2;
const D5 = 587.33, E5 = 659.25, A5 = 880, B5 = 987.77, D6 = 1174.66, E6 = 1318.51, A6 = 1760;

function random(seed) {   // mulberry32
  return () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const smooth = (x) => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };

// Nota con ataque redondo y caída larga.
function note(out, { at, freq, amp, decay = 0.35, attack = 0.014 }) {
  const from = Math.round(at * SR);
  for (let i = 0; from + i < out.length; i++) {
    const t = i / SR, env = smooth(t / attack) * Math.exp(-t / decay);
    if (t > attack && env < 1e-4) break;
    out[from + i] += amp * env * (Math.sin(TAU * freq * t) + 0.16 * Math.exp(-t / 0.09) * Math.sin(TAU * freq * 2 * t) + 0.05 * Math.exp(-t / 0.04) * Math.sin(TAU * freq * 3.01 * t));
  }
}

// Partículas: gather=true empiezan sueltas y terminan sobre la nota; false, al revés.
function particles(out, { at, dur, count, target, amp, gather = true, seed }) {
  const r = random(seed), cloud = [D5, E5, A5, B5, D6, E6, A6];
  for (let k = 0; k < count; k++) {
    const u = (k + r()) / count, focus = gather ? u : 1 - u;
    const wild = cloud[Math.floor(r() * cloud.length)] * Math.pow(2, (r() - 0.5) * 0.5);
    const freq = wild * Math.pow(target / wild, smooth(focus));
    const len = 0.03 + 0.06 * r(), from = Math.round((at + u * dur) * SR), n = Math.round(len * SR);
    const a = amp * (0.35 + 0.65 * r()) * (gather ? 0.4 + 0.6 * u : 1 - 0.8 * u), ph = r() * TAU;
    for (let i = 0; i < n && from + i < out.length; i++) out[from + i] += a * Math.sin(Math.PI * i / n) ** 2 * Math.sin(ph + TAU * freq * i / SR);
  }
}

// Respiración: ruido por un pasabanda que se mueve de f0 a f1. peak = dónde llega al máximo (0..1).
function breath(out, { at, dur, f0, f1, amp, peak = 0.5, seed }) {
  const r = random(seed), n = Math.round(dur * SR), from = Math.round(at * SR);
  let low = 0, band = 0;
  for (let i = 0; i < n && from + i < out.length; i++) {
    const u = i / n, f = 2 * Math.sin(Math.PI * f0 * Math.pow(f1 / f0, u) / SR);
    low += f * band;
    band += f * ((r() * 2 - 1) - low - 0.55 * band);
    out[from + i] += amp * band * (u < peak ? smooth(u / peak) : smooth((1 - u) / (1 - peak)));
  }
}

// Espacio: reverberación corta (4 peines + 2 pasatodo), apenas perceptible.
function room(x, wet) {
  const sum = new Float64Array(x.length);
  for (const [ms, g] of [[29.7, 0.72], [37.1, 0.70], [41.1, 0.68], [43.7, 0.66]]) {
    const d = Math.round(ms * SR / 1000), b = new Float64Array(x.length);
    let lp = 0;
    for (let i = 0; i < x.length; i++) { const back = i >= d ? b[i - d] : 0; lp += 0.45 * (back - lp); b[i] = x[i] + g * lp; sum[i] += b[i] / 4; }
  }
  let y = sum;
  for (const ms of [5, 1.7]) {
    const d = Math.round(ms * SR / 1000), z = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) z[i] = -0.7 * y[i] + (i >= d ? y[i - d] + 0.7 * z[i - d] : 0);
    y = z;
  }
  return x.map((v, i) => v * (1 - wet * 0.4) + y[i] * wet);
}

function save(dir, name, seconds, level, draw) {
  const dry = new Float64Array(Math.round(seconds * SR));
  draw(dry);
  const x = room(dry, 0.3), fade = Math.round(0.12 * SR);
  let dc = 0;
  for (const v of x) dc += v / x.length;
  let peak = 0;
  for (let i = 0; i < x.length; i++) { x[i] = (x[i] - dc) * Math.min(1, i / 96) * smooth((x.length - 1 - i) / fade); peak = Math.max(peak, Math.abs(x[i])); }
  const pcm = Buffer.alloc(44 + x.length * 2);
  pcm.write('RIFF', 0); pcm.writeUInt32LE(36 + x.length * 2, 4); pcm.write('WAVEfmt ', 8); pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(SR, 24); pcm.writeUInt32LE(SR * 2, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34);
  pcm.write('data', 36); pcm.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) pcm.writeInt16LE(Math.round(x[i] / peak * level * 32767), 44 + i * 2);
  fs.writeFileSync(path.join(dir, name), pcm);
  console.log(`${name} — ${seconds} s`);
}

const dir = process.argv[2] || path.join(__dirname, '..', 'sounds');
fs.mkdirSync(dir, { recursive: true });

// Se prendió (o volvió de actualizarse) y ya tiene internet: inhala y florece.
save(dir, 'lista.wav', 2.2, 0.34, (o) => {
  breath(o, { at: 0, dur: 1.3, f0: 350, f1: 2600, amp: 0.20, peak: 0.6, seed: 11 });
  particles(o, { at: 0.05, dur: 0.75, count: 46, target: A5, amp: 0.13, seed: 12 });
  note(o, { at: 0.62, freq: D5, amp: 0.42, decay: 0.55, attack: 0.03 });
  note(o, { at: 0.76, freq: A5, amp: 0.40, decay: 0.55, attack: 0.03 });
  note(o, { at: 0.92, freq: E6, amp: 0.30, decay: 0.60, attack: 0.03 });
});
save(dir, 'wifi_conectado.wav', 1.1, 0.27, (o) => {
  breath(o, { at: 0, dur: 0.5, f0: 600, f1: 2600, amp: 0.12, peak: 0.6, seed: 21 });
  particles(o, { at: 0, dur: 0.26, count: 18, target: A5, amp: 0.13, seed: 22 });
  note(o, { at: 0.16, freq: A5, amp: 0.42, decay: 0.24 });
  note(o, { at: 0.29, freq: E6, amp: 0.36, decay: 0.32 });
});
save(dir, 'wifi_desconectado.wav', 1.2, 0.27, (o) => {
  note(o, { at: 0, freq: E6, amp: 0.32, decay: 0.20 });
  note(o, { at: 0.14, freq: A5, amp: 0.42, decay: 0.28 });
  particles(o, { at: 0.18, dur: 0.6, count: 24, target: A5, amp: 0.10, gather: false, seed: 32 });
  breath(o, { at: 0.1, dur: 0.8, f0: 2200, f1: 400, amp: 0.12, peak: 0.25, seed: 31 });
});
// Terminaste de preguntar y ya lo tiene: un destello, bajito.
save(dir, 'pregunta.wav', 0.42, 0.15, (o) => {
  particles(o, { at: 0, dur: 0.11, count: 9, target: B5, amp: 0.16, seed: 42 });
  note(o, { at: 0.06, freq: B5, amp: 0.34, decay: 0.09, attack: 0.012 });
  note(o, { at: 0.11, freq: E6, amp: 0.16, decay: 0.10, attack: 0.012 });
});
// Fin de la charla: exhala, junto con la luz que se apaga (1,5 s).
save(dir, 'livekit_desconectado.wav', 1.7, 0.24, (o) => {
  note(o, { at: 0, freq: A5, amp: 0.34, decay: 0.26, attack: 0.02 });
  note(o, { at: 0.17, freq: D5, amp: 0.42, decay: 0.42, attack: 0.025 });
  particles(o, { at: 0.2, dur: 1.0, count: 40, target: D5, amp: 0.10, gather: false, seed: 52 });
  breath(o, { at: 0.1, dur: 1.4, f0: 1900, f1: 280, amp: 0.20, peak: 0.25, seed: 51 });
});
// Micrófono: corto y seco, se entiende sin mirar la luz.
save(dir, 'micro_prendido.wav', 0.5, 0.24, (o) => {
  particles(o, { at: 0, dur: 0.1, count: 7, target: E5, amp: 0.10, seed: 62 });
  note(o, { at: 0.02, freq: E5, amp: 0.40, decay: 0.07 });
  note(o, { at: 0.12, freq: B5, amp: 0.40, decay: 0.11 });
});
save(dir, 'micro_apagado.wav', 0.5, 0.24, (o) => {
  note(o, { at: 0, freq: B5, amp: 0.38, decay: 0.07 });
  note(o, { at: 0.1, freq: E5, amp: 0.42, decay: 0.10 });
  particles(o, { at: 0.12, dur: 0.16, count: 8, target: E5, amp: 0.08, gather: false, seed: 72 });
});
