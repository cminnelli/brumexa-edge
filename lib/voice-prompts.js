'use strict';

/**
 * lib/voice-prompts.js
 *
 * Frases pregrabadas del onboarding (sounds/onboarding/<clave>.wav), locales,
 * sin internet. Un solo aplay a la vez: nunca se pisan.
 *
 *   play(key)  → Promise que resuelve cuando terminó (o se descartó).
 *                Si ya está sonando otra, queda en cola (UNA sola pendiente:
 *                la nueva reemplaza a la que esperaba). La misma clave dentro
 *                de REPEAT_GUARD_MS se ignora.
 *   stop()     → corta lo que suena y vacía la cola.
 *   isPlaying()
 *   setGain(fn) → (pcm) → ganancia: suena al volumen de la voz del agente, no al
 *                 de los avisos (quedaba 7 dB más bajo, medido 2026-12-30).
 *   KEYS       → claves y textos (los textos los usa la UI y el generador).
 *
 * Si falta un .wav (todavía no se generaron), no falla: loguea y resuelve,
 * así el flujo del onboarding sigue igual.
 */

const fs   = require('fs');
const path = require('path');
const soundEffects = require('./sound-effects');
const leds = require('./leds');

const DIR = path.join(__dirname, '..', 'sounds', 'onboarding');
const REPEAT_GUARD_MS = 10000;
const MAX_PLAY_MS     = 20000;   // por si aplay se cuelga: nunca bloquear la cola

const KEYS = {
  invitacion:    '¡Hola! Soy Brumexa. Cuando quieras empezar a configurarme, decí "Hey Brumexa".',
  bienvenida:    '¡Genial! Vamos a conectarme a tu Wi-Fi. Es muy fácil.',
  configuracion: 'Abrí la cámara de tu celular y escaneá el código QR de la caja.',
  te_veo:        '¡Ya te veo! Ahora elegí tu Wi-Fi en la lista y escribí la contraseña.',
  sin_pagina:    '¿No se abrió la página? Abrí el navegador del celular y escribí: brumexa punto local.',
  unido:         '¡Bien! Ya estás conectado a mí. En unos segundos se abre una página en tu celular.',
  recordatorio:  '¿Seguís ahí? Abrí la cámara del celular y escaneá el código QR de la caja. Si preferís dejarlo para otro momento, decí "Hey Brumexa".',
  cancelado:     'Listo, cancelé la configuración. La dejamos para otro momento.',
  cancelado_pausa: 'Listo, cancelé la configuración. La dejamos para otro momento. Cuando quieras seguir, decí "Hey Brumexa".',
  conectando:    'Perfecto. Estoy intentando conectarme. Dame unos segundos.',
  exito:         '¡Lo conseguimos! Ya estoy conectada. Estoy preparando todo para empezar.',
  error:         'No pude conectarme. Volvé a escanear el código QR y probemos de nuevo.',
  error_clave:   'No pude conectarme: la contraseña no es correcta. Volvé a escanear el código QR y probemos de nuevo.',
  error_red:     'No encuentro esa red. Fijate que el router esté prendido y cerca mío. Después volvé a escanear el código QR.',
  error_internet:'Me conecté a tu Wi-Fi, pero no tiene internet. Volvé a escanear el código QR y probá con otra red.',
  listo:         'Ahora sí, estamos listos. Cuando me necesites, decí "Hey Brumexa" y, en la misma frase, preguntame lo que quieras. Por ejemplo: "Hey Brumexa, ¿qué me recomendás?".',
  demora:        'Estoy conectada, pero me está costando llegar a mis servicios. Sigo intentando.',
  faltan_datos:  'Ya estoy conectada. Ahora te falta cargar los datos de tu negocio en el panel de Brumexa. Cuando estén, decí "Hey Brumexa" y empezamos.',
};

// ─── Luz de "Brumexa habla" con el volumen real de la frase ───────────────────
// Las mismas luces de voz que en una charla (leds.agentSpeaking), alimentadas
// con el pico de cada tramo de 50 ms del .wav, alineado a cuando suena.
const ENV_STEP_MS = 50;
const PLAYBACK_LATENCY_MS = 150;   // aplay → parlante
const _envCache = {};
function _envelope(file) {
  if (_envCache[file]) return _envCache[file];
  try {
    const buf = fs.readFileSync(file);
    let pos = 12, channels = 1, rate = 48000, bits = 16, data = null;
    while (pos + 8 <= buf.length) {
      const id = buf.toString('ascii', pos, pos + 4), size = buf.readUInt32LE(pos + 4);
      if (id === 'fmt ') { channels = buf.readUInt16LE(pos + 10); rate = buf.readUInt32LE(pos + 12); bits = buf.readUInt16LE(pos + 22); }
      if (id === 'data') { data = buf.subarray(pos + 8, Math.min(buf.length, pos + 8 + size)); break; }
      pos += 8 + size + (size & 1);
    }
    if (!data || bits !== 16) return (_envCache[file] = []);
    const frame = 2 * channels, perStep = Math.round(rate * ENV_STEP_MS / 1000) * frame, env = [];
    for (let o = 0; o < data.length; o += perStep) {
      let peak = 0;
      for (let k = o; k < Math.min(o + perStep, data.length - 1); k += 2) peak = Math.max(peak, Math.abs(data.readInt16LE(k)));
      env.push(peak / 32767);
    }
    return (_envCache[file] = env);
  } catch { return (_envCache[file] = []); }
}
let _lightTimer = null;
function _lightFollow(file) {
  clearInterval(_lightTimer);
  const env = _envelope(file);
  const t0 = Date.now() + PLAYBACK_LATENCY_MS;
  leds.setPromptPlaying(true);
  _lightTimer = setInterval(() => {
    const k = Math.floor((Date.now() - t0) / ENV_STEP_MS);
    if (k < 0) return;
    if (k < env.length) return leds.agentSpeaking(env[k]);
    leds.agentSpeaking(0);                                  // silencio: el tracker se apaga solo
    if (k > env.length + 1500 / ENV_STEP_MS) { clearInterval(_lightTimer); _lightTimer = null; leds.setPromptPlaying(false); }
  }, ENV_STEP_MS);
}

let _gain = null;
function setGain(fn) { _gain = fn; }

let _current = null;   // { key, proc, done }
let _endedAt = 0;      // cuándo terminó la última frase (para heardItself)
let _pending = null;   // { key, resolve }
const _lastPlayed = {};

function _start(key) {
  _current = { key, proc: null };
  return new Promise((resolve) => {
    const file = path.join(DIR, `${key}.wav`);
    _lastPlayed[key] = Date.now();
    if (!fs.existsSync(file)) {
      console.warn(`[voice] falta ${path.relative(path.join(__dirname, '..'), file)} — sigo sin audio`);
      return resolve();
    }
    console.log(`[voice] ▶ ${key}`);
    const proc = soundEffects.playFile(file, _gain ? { gain: _gain } : {});
    if (!proc) return resolve();
    _lightFollow(file);
    let finished = false;
    const finish = () => { if (finished) return; finished = true; clearTimeout(guard); resolve(); };
    const guard = setTimeout(() => { try { proc.kill(); } catch {} finish(); }, MAX_PLAY_MS);
    proc.on('close', finish);
    proc.on('error', finish);
    _current = { key, proc };
  });
}

async function _drain(first) {
  let next = first;
  while (next) {
    await _start(next.key);
    next.resolve();
    _current = null;
    _endedAt = Date.now();
    next = _pending;
    _pending = null;
  }
}

function play(key) {
  if (!KEYS[key]) return Promise.resolve();
  if (_current && _current.key === key) return Promise.resolve();
  if (Date.now() - (_lastPlayed[key] || 0) < REPEAT_GUARD_MS && !_current) return Promise.resolve();
  return new Promise((resolve) => {
    const item = { key, resolve };
    if (_current) {
      if (_pending) _pending.resolve();   // la que esperaba queda descartada
      _pending = item;
      return;
    }
    _drain(item);
  });
}

function stop() {
  if (_pending) { _pending.resolve(); _pending = null; }
  if (_current && _current.proc) { try { _current.proc.kill(); } catch {} }
}

// Para probar (dev): ignora el guard de repetición.
function playNow(key) {
  delete _lastPlayed[key];
  return play(key);
}

// Dice key ya: si está sonando una de `over` (una frase que dejó de aplicar,
// ej. "escaneá el QR" cuando el celular ya se unió), la corta.
function interrupt(key, over = []) {
  if (_current && over.includes(_current.key)) stop();
  return playNow(key);
}

// ¿Está sonando una frase o terminó hace menos de ms? Algunas dicen
// "Hey Brumexa" y el micrófono las oye: ese wake word es ella misma.
const heardItself = (ms = 1500) => !!_current || Date.now() - _endedAt < ms;

module.exports = { setGain, play, playNow, interrupt, stop, isPlaying: () => !!_current, heardItself, KEYS, DIR, envelope: _envelope };
