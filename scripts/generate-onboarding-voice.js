'use strict';

/**
 * Genera sounds/onboarding/<clave>.wav (voz del onboarding) con ElevenLabs,
 * con la MISMA voz y el mismo modelo que el agente (Martina por default). Se corre una vez en la
 * PC, no en la Pi; los .wav quedan en el repo y la Pi los reproduce sin
 * internet (lib/voice-prompts.js). Textos: KEYS de lib/voice-prompts.js.
 *
 *   node scripts/generate-onboarding-voice.js [--env ruta/.env] [--only clave,clave]
 *   node scripts/generate-onboarding-voice.js --normalize   (solo nivela los .wav que ya están)
 *
 * Todos los audios salen al MISMO volumen: ElevenLabs devuelve cada frase a un
 * nivel distinto (hasta 11 dB de diferencia), así que se normaliza la voz
 * (RMS de los tramos con voz) a TARGET_DB, con un limitador suave para que el
 * pico no recorte.
 *
 * Toma ELEVENLABS_API_KEY / ELEVENLABS_TTS_MODEL del entorno o del --env que
 * le pases (ej. el .env de brumexa-rag-api-v2). ONBOARDING_VOICE_ID cambia la voz.
 * Salida: WAV PCM16 48 kHz mono (lo que espera el device brumexa_speaker).
 */

const fs   = require('fs');
const path = require('path');
const { KEYS, DIR } = require('../lib/voice-prompts');

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
if (arg('--env')) require('dotenv').config({ path: path.resolve(arg('--env')) });

const API_KEY = process.env.ELEVENLABS_API_KEY;
const VOICE   = process.env.ONBOARDING_VOICE_ID || 'oq8K6jJPiW08295EbH2y'; // Martina, la voz del agente
const MODEL   = process.env.ELEVENLABS_TTS_MODEL || 'eleven_v4_turbo';
const DIALOGUE = /^eleven_v[34]/.test(MODEL);   // van por text-to-dialogue, que no acepta velocidad
const only    = arg('--only') ? arg('--only').split(',') : null;
const LEAD_MS = 120;   // silencio al inicio: el parlante no se come la primera sílaba
// Un poco más pausada que la voz por default (que sonaba acelerada en frases
// cortas). ONBOARDING_VOICE_SPEED la cambia (0,7–1,2). Solo modelos sin diálogo.
const SPEED   = parseFloat(process.env.ONBOARDING_VOICE_SPEED || '0.9');

const NORMALIZE_ONLY = process.argv.includes('--normalize');
const TARGET_DB = -16;     // RMS de la voz (sin contar silencios)
const LIMIT     = 0.89;    // -1 dBFS: arriba de esto, limitador suave

if (!API_KEY && !NORMALIZE_ONLY) { console.error('Falta ELEVENLABS_API_KEY (entorno o --env ruta/.env)'); process.exit(1); }

async function tts(text) {
  const res = await fetch(`https://api.elevenlabs.io/v1/${DIALOGUE ? 'text-to-dialogue' : `text-to-speech/${VOICE}`}?output_format=pcm_24000`, {
    method: 'POST',
    headers: { 'xi-api-key': API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(DIALOGUE
      ? { inputs: [{ text, voice_id: VOICE }], model_id: MODEL, language_code: 'es' }
      : { text, model_id: MODEL, language_code: 'es', voice_settings: { speed: SPEED } }),
  });
  if (!res.ok) throw new Error(`ElevenLabs ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return Buffer.from(await res.arrayBuffer());
}

// 24 kHz → 48 kHz (interpolación lineal: de sobra para voz).
function upsample2x(pcm) {
  const n = pcm.length / 2;
  const out = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const a = pcm.readInt16LE(i * 2);
    const b = i + 1 < n ? pcm.readInt16LE((i + 1) * 2) : a;
    out.writeInt16LE(a, i * 4);
    out.writeInt16LE(Math.round((a + b) / 2), i * 4 + 2);
  }
  return out;
}

// Nivel de la voz: RMS de ventanas de 50 ms con voz (ignora silencios).
function speechRmsDb(pcm) {
  const n = pcm.length / 2, win = 2400;
  let sum = 0, count = 0;
  for (let j = 0; j + win <= n; j += win) {
    let w = 0;
    for (let k = 0; k < win; k++) { const v = pcm.readInt16LE((j + k) * 2) / 32768; w += v * v; }
    w /= win;
    if (w > 1e-4) { sum += w; count++; }
  }
  return count ? 10 * Math.log10(sum / count) : -Infinity;
}
function normalize(pcm) {
  const db = speechRmsDb(pcm);
  if (!isFinite(db)) return { pcm, gainDb: 0 };
  const gain = Math.pow(10, (TARGET_DB - db) / 20);
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length / 2; i++) {
    let v = pcm.readInt16LE(i * 2) / 32768 * gain;
    const a = Math.abs(v);
    if (a > LIMIT) v = Math.sign(v) * (LIMIT + (1 - LIMIT) * Math.tanh((a - LIMIT) / (1 - LIMIT)));
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  return { pcm: out, gainDb: TARGET_DB - db };
}
function readWavPcm(file) {
  const b = fs.readFileSync(file);
  for (let i = 12; i < b.length;) {
    const id = b.toString('ascii', i, i + 4), sz = b.readUInt32LE(i + 4);
    if (id === 'data') return b.subarray(i + 8, i + 8 + sz);
    i += 8 + sz;
  }
  throw new Error('WAV sin datos: ' + file);
}

function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

(async () => {
  fs.mkdirSync(DIR, { recursive: true });
  if (NORMALIZE_ONLY) {
    for (const key of Object.keys(KEYS)) {
      if (only && !only.includes(key)) continue;
      const file = path.join(DIR, `${key}.wav`);
      if (!fs.existsSync(file)) continue;
      const { pcm, gainDb } = normalize(readWavPcm(file));
      fs.writeFileSync(file, wav(pcm, 48000));
      console.log(`${key}: ${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)} dB`);
    }
    return;
  }
  for (const [key, text] of Object.entries(KEYS)) {
    if (only && !only.includes(key)) continue;
    process.stdout.write(`${key}… `);
    const pcm48 = normalize(upsample2x(await tts(text))).pcm;
    const lead  = Buffer.alloc(Math.round(48000 * LEAD_MS / 1000) * 2);
    fs.writeFileSync(path.join(DIR, `${key}.wav`), wav(Buffer.concat([lead, pcm48]), 48000));
    console.log(`ok (${(pcm48.length / 96000).toFixed(1)} s)`);
  }
})().catch(e => { console.error('\n✘', e.message); process.exit(1); });
