'use strict';

/**
 * Genera sounds/onboarding/<clave>.wav (voz del onboarding) con ElevenLabs,
 * con la MISMA voz que el agente (Sofía por default). Se corre una vez en la
 * PC, no en la Pi; los .wav quedan en el repo y la Pi los reproduce sin
 * internet (lib/voice-prompts.js). Textos: KEYS de lib/voice-prompts.js.
 *
 *   node scripts/generate-onboarding-voice.js [--env ruta/.env] [--only clave,clave]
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
const VOICE   = process.env.ONBOARDING_VOICE_ID || 'h60rOzgfLmYsntfqgGu2'; // Sofía, la voz del agente
const MODEL   = process.env.ELEVENLABS_TTS_MODEL || 'eleven_turbo_v2_5';
const only    = arg('--only') ? arg('--only').split(',') : null;
const LEAD_MS = 120;   // silencio al inicio: el parlante no se come la primera sílaba

if (!API_KEY) { console.error('Falta ELEVENLABS_API_KEY (entorno o --env ruta/.env)'); process.exit(1); }

async function tts(text) {
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICE}?output_format=pcm_24000`, {
    method: 'POST',
    headers: { 'xi-api-key': API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, model_id: MODEL, language_code: 'es' }),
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
  for (const [key, text] of Object.entries(KEYS)) {
    if (only && !only.includes(key)) continue;
    process.stdout.write(`${key}… `);
    const pcm48 = upsample2x(await tts(text));
    const lead  = Buffer.alloc(Math.round(48000 * LEAD_MS / 1000) * 2);
    fs.writeFileSync(path.join(DIR, `${key}.wav`), wav(Buffer.concat([lead, pcm48]), 48000));
    console.log(`ok (${(pcm48.length / 96000).toFixed(1)} s)`);
  }
})().catch(e => { console.error('\n✘', e.message); process.exit(1); });
