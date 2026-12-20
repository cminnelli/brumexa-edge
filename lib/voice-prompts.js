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
 *   KEYS       → claves y textos (los textos los usa la UI y el generador).
 *
 * Si falta un .wav (todavía no se generaron), no falla: loguea y resuelve,
 * así el flujo del onboarding sigue igual.
 */

const fs   = require('fs');
const path = require('path');
const soundEffects = require('./sound-effects');

const DIR = path.join(__dirname, '..', 'sounds', 'onboarding');
const REPEAT_GUARD_MS = 10000;
const MAX_PLAY_MS     = 20000;   // por si aplay se cuelga: nunca bloquear la cola

const KEYS = {
  bienvenida:    '¡Hola! Soy Brumexa. Qué bueno que ya estemos juntos. Vamos a configurarme para empezar a trabajar.',
  configuracion: 'Para empezar, necesito conectarme al Wi-Fi de tu casa o negocio. Escaneá el código QR y seguí los pasos en tu celular.',
  conectando:    'Perfecto. Estoy intentando conectarme. Dame unos segundos.',
  exito:         '¡Lo conseguimos! Ya estoy conectada. Estoy preparando todo para empezar.',
  error:         'No pude conectarme. Revisemos la contraseña e intentemos de nuevo.',
  listo:         'Ahora sí, estamos listos. Cuando me necesites, decí "hey Brumexa" y, en la misma frase, preguntame lo que quieras. Por ejemplo: "hey Brumexa, ¿qué me recomendás?".',
  demora:        'Estoy conectada, pero me está costando llegar a mis servicios. Sigo intentando.',
  faltan_datos:  'Ya estoy conectada. Ahora te falta cargar los datos de tu negocio en el panel de Brumexa. Cuando estén, decí "hey Brumexa" y empezamos.',
};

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
    const proc = soundEffects.playFile(file);
    if (!proc) return resolve();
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

// ¿Está sonando una frase o terminó hace menos de ms? Algunas dicen
// "hey Brumexa" y el micrófono las oye: ese wake word es ella misma.
const heardItself = (ms = 1500) => !!_current || Date.now() - _endedAt < ms;

module.exports = { play, playNow, stop, isPlaying: () => !!_current, heardItself, KEYS, DIR };
