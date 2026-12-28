'use strict';

/**
 * lib/vad-gate.js
 *
 * "¿Esto que se está escuchando es voz humana?" — Silero VAD corriendo en
 * un worker thread aparte (wakeword/vad-worker.js). Expone feed(chunk) +
 * getScore()/setEnabled()/getEnabled()/reset(), mismo estilo que
 * lib/wakeword-gate.js, pero sin cooldown/onWake: esto no dispara nada por
 * sí solo, solo mantiene viva una probabilidad de voz (0-1) actualizada en
 * vivo para que lib/mic-speech-gate.js la combine con su propio umbral de
 * volumen.
 *
 * A diferencia del wake word (ventana de 2s, evaluada cada 400ms), Silero
 * es STATEFUL y hay que alimentarlo con CADA bloque de 512 muestras
 * (32ms @16kHz) en orden, sin saltos — por eso acá no hay throttle de
 * "evaluar cada tanto": se junta el PCM en bloques exactos y se procesan
 * todos, uno detrás del otro.
 */

const path = require('path');
const { Worker } = require('worker_threads');
const { WINDOW_SIZE_SAMPLES } = require('../wakeword/vad-model');

const WINDOW_BYTES = WINDOW_SIZE_SAMPLES * 2; // Int16 = 2 bytes/muestra

// Mismos valores que wakeword-gate.js, mismo motivo: un cuelgue o un
// crash no deben dejar esto trabado para siempre.
const PREDICT_TIMEOUT_MS      = 2000; // cada predict es chico (32ms de audio) — si tarda esto, algo anda mal
const RESPAWN_WINDOW_MS       = 60000;
const MAX_RESPAWNS_PER_WINDOW = 5;
const RESPAWN_COOLDOWN_MS     = 30000;

// Si el worker se queda atrás (predict en curso mientras sigue llegando
// audio), el PCM sin procesar se acumula acá — backlog chico a propósito
// (10 bloques = 320ms): si el worker está realmente colgado, mejor perder
// un poco de continuidad del VAD que acumular un delay creciente sin
// límite. El timeout/respawn de arriba se encarga del caso "colgado de
// verdad".
const MAX_BACKLOG_WINDOWS = 10;

let _armed            = false;
let _worker            = null;
let _workerReady       = false;
let _busy              = false;
let _score             = 0;
let _pcmBacklog        = Buffer.alloc(0);

// Historial corto de scores (últimos SCORE_HISTORY_MS) — getMaxScore() lo
// usa para contestar "¿hubo voz en los últimos X ms?" en vez de "¿hay voz
// en ESTE instante puntual?". Hace falta porque el score de Silero fluctúa
// frame a frame (32ms) incluso en voz real genuina (una sílaba más floja,
// una consonante sorda) — exigir el score exacto del instante en que se
// cumple el streak de volumen (mic-speech-gate.js) hacía que una voz
// sostenida se "cayera" del gate si esa ventana puntual daba bajo,
// parpadeando el ámbar en vez de quedarse sostenido. Mirando el máximo de
// una ventana corta (no instantáneo, pero tampoco tan ancha como para
// perder precisión) se filtra ese ruido del modelo sin perder capacidad
// de rechazar ruido real sostenido (una impresora da bajo TODO el tiempo,
// no solo en picos aislados — el máximo de la ventana sigue siendo bajo).
// Subido de 1000 a 20000 (20s) — no es solo para la lógica del gate (que
// usa ventanas cortas, 300ms), también sirve como volcado de diagnóstico
// (ver getHistoryDump()): poder capturar una prueba real completa
// (hablar unos segundos, pausa, golpe) y calcular el umbral/cantidad de
// bloques correctos a partir de datos reales en vez de adivinar más
// números mágicos a ciegas. ~625 muestras máximo (20s / 32ms) — trivial
// en memoria.
const SCORE_HISTORY_MS = 20000;
let _scoreHistory = []; // [{ t, score }, ...] ordenado por tiempo

// Últimos 5 min de { t, score, peak }, para revisar después de una charla por
// qué no se tomó algo que dijiste. A diferencia de _scoreHistory no decide nada
// y reset() no lo borra. Ver /diag/vad-history?long=1.
const LONG_HISTORY_MS = 5 * 60 * 1000;
let _longHistory = [];
let _sentPeak    = 0; // pico (0-1) del bloque que está evaluando el worker

function getLongHistoryDump() {
  return _longHistory.map(s => ({ at: new Date(s.t).toISOString(), score: +s.score.toFixed(3), dbfs: s.peak > 0 ? Math.round(20 * Math.log10(s.peak)) : -120 }));
}

// Aviso por cada score nuevo (uno solo: lib/mic-speech-gate.js).
let _onScore = null;
function onScore(cb) { _onScore = cb; }

let _predictTimeoutTimer = null;
let _respawnCount        = 0;
let _respawnWindowStart  = 0;
let _respawnBlockedUntil = 0;

function setEnabled(v) {
  _armed = !!v;
  if (_armed) _ensureWorker();
}

function getEnabled() { return _armed; }

// Probabilidad de voz (0-1) de la última ventana procesada — 0 si todavía
// no hay ninguna (recién prendido, o worker cargando el modelo).
function getScore() { return _score; }

// Máximo score visto en los últimos windowMs — ver comentario de
// _scoreHistory arriba. windowMs tiene un techo de SCORE_HISTORY_MS (no
// hay historial más viejo que eso guardado).
function getMaxScore(windowMs) {
  const cutoff = Date.now() - Math.min(windowMs, SCORE_HISTORY_MS);
  let max = 0;
  for (let i = _scoreHistory.length - 1; i >= 0; i--) {
    if (_scoreHistory[i].t < cutoff) break;
    if (_scoreHistory[i].score > max) max = _scoreHistory[i].score;
  }
  return max;
}

// Cuántos bloques de 32ms, dentro de los últimos windowMs, tuvieron un
// score >= threshold — a diferencia de getMaxScore (alcanza con UNO solo),
// esto exige que VARIOS bloques lo confirmen. Encontrado en uso real: un
// golpe seco puede hacer pico en UN SOLO bloque de 32ms (aunque el volumen
// se sostenga varios ticks de 100ms por resonancia) — getMaxScore solo
// alcanzaba con ese único pico aislado para confirmar "es voz", abriendo
// el gate con un golpe. La voz real, en cambio, sostiene el score alto en
// VARIOS bloques de los ~9 que entran en una ventana de 300ms, no en uno
// solo — contar cuántos pasan el umbral distingue mejor "pico aislado" de
// "sostenido de verdad" que mirar solo el máximo.
function countAboveThreshold(windowMs, threshold) {
  const cutoff = Date.now() - Math.min(windowMs, SCORE_HISTORY_MS);
  let count = 0;
  for (let i = _scoreHistory.length - 1; i >= 0; i--) {
    if (_scoreHistory[i].t < cutoff) break;
    if (_scoreHistory[i].score >= threshold) count++;
  }
  return count;
}

// Hora del primer bloque con score >= threshold en los últimos windowMs
// (null = ninguno).
function firstAboveAt(windowMs, threshold) {
  const cutoff = Date.now() - Math.min(windowMs, SCORE_HISTORY_MS);
  const hit = _scoreHistory.find(s => s.t >= cutoff && s.score >= threshold);
  return hit ? hit.t : null;
}

// Volcado crudo del historial (hasta SCORE_HISTORY_MS) para calibrar con
// datos reales en vez de adivinar — ver /diag/vad-history en server.js.
// t relativo a "ahora" (ms atrás), no timestamp absoluto — más fácil de
// leer/graficar sin tener que restar.
function getHistoryDump() {
  const now = Date.now();
  return _scoreHistory.map(s => ({ msAgo: now - s.t, score: s.score }));
}

// Diagnóstico del estado interno del worker -- para distinguir "no hay
// voz" de "el worker se cayó/está en cooldown de reinicios" sin adivinar.
// Si cooldownRemainingMs > 0, el score se queda pegado en 0 hasta que pase
// ese tiempo (ver _ensureWorker/_registerRespawnAttempt) -- un patrón real
// encontrado hoy: "el score me tira muy bajo" mientras hablaba podía ser
// esto, no falta de voz.
function getDebugState() {
  return {
    armed: _armed,
    workerAlive: !!_worker,
    workerReady: _workerReady,
    busy: _busy,
    respawnCount: _respawnCount,
    cooldownRemainingMs: Math.max(0, _respawnBlockedUntil - Date.now()),
  };
}

// true solo si el worker está vivo y listo para procesar — quien use este
// gate como condición extra (ver mic-speech-gate.js) tiene que chequear
// esto PRIMERO: si el VAD no está disponible por cualquier motivo (worker
// cargando, crasheado y en cooldown, modelo no encontrado, etc.), hay que
// seguir funcionando solo con volumen como antes, nunca quedar "sordo" del
// todo esperando una confirmación que no va a llegar.
function isReady() { return _armed && _workerReady && Date.now() >= _respawnBlockedUntil; }

// Limpia el estado interno del modelo (contexto + RNN), el backlog, y el
// score — llamar cada vez que arranca un arecord nuevo (idle monitor o
// sesión real), para no arrastrar contexto NI un score de un stream de
// audio que ya se cortó (sin esto, getScore() podía devolver un valor
// viejo del stream anterior hasta que llegara la primera predicción
// fresca del nuevo).
function reset() {
  _pcmBacklog = Buffer.alloc(0);
  _score = 0;
  _scoreHistory = [];
  if (_worker && _workerReady) _worker.postMessage({ type: 'reset' });
}

function _ensureWorker() {
  if (_worker) return;
  if (Date.now() < _respawnBlockedUntil) return;

  const modelPath = path.join(__dirname, '..', 'wakeword', 'models', 'silero_vad.onnx');
  const worker = new Worker(path.join(__dirname, '..', 'wakeword', 'vad-worker.js'), {
    workerData: { modelPath },
  });
  _worker = worker;

  worker.on('message', (msg) => {
    if (_worker !== worker) return;

    if (msg.type === 'ready') {
      _workerReady = true;
      console.log('[vad-gate] worker listo (Silero VAD cargado en hilo aparte)');
      _drainBacklog(worker);
      return;
    }

    if (msg.type === 'score') {
      _clearPredictTimeout();
      _busy = false;
      _score = msg.score;
      const now = Date.now();
      _scoreHistory.push({ t: now, score: msg.score });
      _longHistory.push({ t: now, score: msg.score, peak: _sentPeak });
      while (_longHistory[0].t < now - LONG_HISTORY_MS) _longHistory.shift();
      const cutoff = now - SCORE_HISTORY_MS;
      while (_scoreHistory.length && _scoreHistory[0].t < cutoff) _scoreHistory.shift();
      _drainBacklog(worker);
      if (_onScore) _onScore();
      return;
    }

    if (msg.type === 'error') {
      _clearPredictTimeout();
      _busy = false;
      console.warn('[vad-gate] error en el worker:', msg.error);
      _drainBacklog(worker);
    }
  });

  worker.on('error', (e) => {
    if (_worker !== worker) return;
    console.warn('[vad-gate] el worker crasheó:', e.message);
    _teardownWorker(worker, `crash: ${e.message}`);
  });

  worker.on('exit', (code) => {
    if (_worker !== worker) return;
    if (code !== 0) console.warn(`[vad-gate] ⚠ worker terminó inesperadamente (code=${code})`);
    _teardownWorker(worker, `exit code=${code}`);
  });
}

function _clearPredictTimeout() {
  if (_predictTimeoutTimer) { clearTimeout(_predictTimeoutTimer); _predictTimeoutTimer = null; }
}

function _teardownWorker(worker, reason) {
  if (_worker !== worker) return;
  _clearPredictTimeout();
  _worker        = null;
  _workerReady   = false;
  _busy          = false;
  _pcmBacklog    = Buffer.alloc(0);
  _score         = 0;
  _scoreHistory  = [];
  worker.terminate().catch(() => {});
  _registerRespawnAttempt();
}

function _registerRespawnAttempt() {
  const now = Date.now();
  if (now - _respawnWindowStart > RESPAWN_WINDOW_MS) {
    _respawnWindowStart = now;
    _respawnCount = 0;
  }
  _respawnCount++;
  if (_respawnCount > MAX_RESPAWNS_PER_WINDOW) {
    _respawnBlockedUntil = now + RESPAWN_COOLDOWN_MS;
    console.warn(`[vad-gate] ⚠ demasiados reinicios del worker (${_respawnCount} en ${Math.round(RESPAWN_WINDOW_MS / 1000)}s) — pausando ${Math.round(RESPAWN_COOLDOWN_MS / 1000)}s`);
  }
}

// Si hay un bloque completo esperando y el worker está libre, lo manda.
// Se llama después de cada respuesta del worker (para seguir vaciando el
// backlog) y después de cada feed() nuevo.
function _drainBacklog(worker) {
  if (_busy || !_workerReady) return;
  if (_pcmBacklog.length < WINDOW_BYTES) return;

  const windowBuf = _pcmBacklog.subarray(0, WINDOW_BYTES);
  _pcmBacklog = Buffer.from(_pcmBacklog.subarray(WINDOW_BYTES)); // copia — subarray comparte memoria con el buffer viejo

  const samples = new Int16Array(windowBuf.buffer, windowBuf.byteOffset, WINDOW_SIZE_SAMPLES);
  const floatSamples = new Float32Array(WINDOW_SIZE_SAMPLES);
  _sentPeak = 0;
  for (let i = 0; i < WINDOW_SIZE_SAMPLES; i++) {
    floatSamples[i] = samples[i] / 32768;
    _sentPeak = Math.max(_sentPeak, Math.abs(floatSamples[i]));
  }

  _busy = true;
  worker.postMessage({ type: 'predict', buffer: floatSamples.buffer }, [floatSamples.buffer]);

  _predictTimeoutTimer = setTimeout(() => {
    _predictTimeoutTimer = null;
    console.warn(`[vad-gate] ⚠ el worker no respondió en ${PREDICT_TIMEOUT_MS}ms — reiniciando`);
    _teardownWorker(worker, 'timeout');
  }, PREDICT_TIMEOUT_MS);
}

function _amplify(chunk, gain) {
  const out = Buffer.allocUnsafe(chunk.length & ~1);
  for (let i = 0; i < out.length; i += 2) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(chunk.readInt16LE(i) * gain))), i);
  }
  return out;
}

// Llamar con cada chunk de PCM crudo (Buffer, S16_LE, 16kHz) — mismo lugar
// donde ya se llama wakewordGate.feed()/micGate.feed(). gain: el volumen de
// mic configurado, para que Silero escuche lo mismo que se manda (con el audio
// crudo, una voz baja o lejana a veces no llegaba a reconocerse como voz).
function feed(chunk, gain = 1) {
  if (!_armed) return;
  if (gain !== 1) chunk = _amplify(chunk, gain);
  _ensureWorker();

  _pcmBacklog = _pcmBacklog.length ? Buffer.concat([_pcmBacklog, chunk]) : Buffer.from(chunk);

  // Backlog topado — si el worker viene atrás hace rato, preferible perder
  // continuidad (tirar lo más viejo) que acumular delay sin límite. El
  // timeout/respawn de más arriba cubre el caso "colgado de verdad"; esto
  // cubre el caso más benigno "va unos bloques atrás nomás".
  const maxBytes = MAX_BACKLOG_WINDOWS * WINDOW_BYTES;
  if (_pcmBacklog.length > maxBytes) {
    _pcmBacklog = Buffer.from(_pcmBacklog.subarray(_pcmBacklog.length - maxBytes));
  }

  if (!_workerReady || !_worker) return;
  _drainBacklog(_worker);
}

module.exports = { feed, onScore, getScore, getMaxScore, countAboveThreshold, firstAboveAt, getHistoryDump, getLongHistoryDump, getDebugState, isReady, setEnabled, getEnabled, reset };
