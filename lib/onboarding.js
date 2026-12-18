'use strict';

/**
 * lib/onboarding.js
 *
 * Bienvenida de primer uso: ÚNICA fuente de verdad de en qué etapa está.
 * La página (/onboarding), la voz (lib/voice-prompts.js) y las luces
 * (leds.onboarding) solo reaccionan a la etapa — ninguna lleva su propia
 * secuencia. Las etapas cambian por eventos reales (lib/wifi.js avisa
 * connect-start / connect-result; la verificación de internet y de
 * servicios es real), nunca por un timer "de efecto".
 *
 * Etapas: WELCOME → WAITING ⇄ CONFIGURING → CONNECTING → VERIFYING →
 *         SUCCESS → INITIALIZING → COMPLETED   (ERROR vuelve a CONFIGURING
 *         en cuanto se reintenta). BOOTING lo cubre scripts/boot.js.
 *
 * Persistido en data/onboarding.json: un reinicio a mitad de camino retoma.
 * Unidades ya configuradas antes de esta versión: sin archivo + con una red
 * Wi-Fi guardada → se marcan completed (no ven el onboarding).
 *
 * Después de completado, si se cae la red y alguien abre /onboarding con el
 * AP activo, se abre una sesión "reconnect" (mismo flujo, sin bienvenida).
 *
 * API: setup(app, deps), boot(), afterNetwork(wifiStatus), isActive(),
 *      isFirstRun(), middleware (redirige "/" a /onboarding en primer uso).
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');

const wifi  = require('./wifi');
const leds  = require('./leds');
const voice = require('./voice-prompts');
const soundEffects = require('./sound-effects');

const DATA_FILE = path.join(__dirname, '..', 'data', 'onboarding.json');
const PUBLIC    = path.join(__dirname, '..', 'public');

// ONBOARDING_FAST=true en .env: esperas cortas, para probar rápido.
const FAST = process.env.ONBOARDING_FAST === 'true';
const T = {
  presenceStaleMs:  FAST ? 10000 : 30000,   // sin ping de la página → vuelve a "esperando"
  presenceBlockMs:  60000,                  // con alguien configurando, el reintento de fondo no baja el AP
  testIdleMs:       FAST ? 2 * 60000 : 10 * 60000, // prueba abandonada → vuelve sola a la red de siempre
  connectWatchdogMs: FAST ? 30000 : 60000,  // CONNECTING trabado
  verifyMs:         FAST ? 10000 : 20000,   // cuánto esperar internet
  initSlowMs:       FAST ? 20000 : 90000,   // "me está costando llegar a mis servicios"
  initRetryMs:      5000,
};

const STAGES = ['WELCOME', 'WAITING', 'CONFIGURING', 'CONNECTING', 'VERIFYING', 'ERROR', 'SUCCESS', 'INITIALIZING', 'COMPLETED'];
const LED_FOR = {
  WELCOME: 'welcome', WAITING: 'waiting', CONFIGURING: 'configuring',
  CONNECTING: 'connecting', VERIFYING: 'connecting', ERROR: 'error',
  SUCCESS: 'success', INITIALIZING: 'initializing',
};
const VOICE_FOR = { WELCOME: 'bienvenida', CONNECTING: 'conectando', ERROR: 'error', SUCCESS: 'exito', COMPLETED: 'listo' };

const ERRORS = {
  wrong_password: 'No pude conectarme. Revisá que la contraseña sea correcta.',
  not_found:      'No encuentro esa red. ¿El router está prendido y cerca mío?',
  weak_signal:    'La señal de esa red me llega muy débil. Acercame un poco al router.',
  timeout:        'La red tardó demasiado en responder. Probemos de nuevo.',
  no_internet:    'Me conecté a la red, pero no tiene salida a internet. Revisá el router o probá con otra red.',
  interrupted:    'Me reinicié mientras me conectaba. Probemos de nuevo.',
  unknown:        'No pude conectarme. Revisemos los datos e intentemos de nuevo.',
};

let deps = { checkServices: async () => ({ ok: true }) };

// Persistido. stage: última etapa real. test: { ssid } si hay una red en
// pausa por una prueba (ver /onboarding/test/start).
let st = { completed: true, stage: 'COMPLETED', mode: 'first-run', ssid: null, error: null, detail: null, test: null, updatedAt: null };
let session = false;    // hay una sesión de onboarding en curso
let sim = null;         // { stage, error } — etapa simulada (pruebas), solo UI/luces/voz
let lastPresence = 0;
let watchdog = null;
let initSince = 0;
let slowSaid = false;

// ─── Persistencia ────────────────────────────────────────────────────────────
function _load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return null; }
}
function _save() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(st, null, 2));
  } catch (e) { console.warn('[onboarding] no pude guardar el estado:', e.message); }
}

// ─── Estado → luces / chimes ─────────────────────────────────────────────────
function _effectiveStage() {
  if (sim) return sim.stage;
  return session ? st.stage : null;
}
function _apply() {
  const eff = _effectiveStage();
  leds.onboarding(LED_FOR[eff] || null);
  soundEffects.suppressChimes(!!eff && eff !== 'COMPLETED');
}
function _set(stage, extra = {}) {
  const prev = st.stage;
  Object.assign(st, extra, { stage, updatedAt: Date.now() });
  _save();
  if (prev !== stage) console.log(`[onboarding] ${prev} → ${stage}${st.error ? ` (${st.error.reason})` : ''}`);
  _apply();
}
const _presenceFresh = () => Date.now() - lastPresence < T.presenceStaleMs;

// ─── Flujo ───────────────────────────────────────────────────────────────────
// "Escaneá el QR" recién cuando la red de configuración existe de verdad
// (evento ap-up, no un timer): si no, la persona busca una red que todavía
// no está.
function _apReady() {
  if (wifi.getApInfo().active) return Promise.resolve();
  return new Promise((resolve) => wifi.events.once('ap-up', () => resolve()));
}
function _welcome() {
  _set('WELCOME', { error: null, detail: null });
  voice.play('bienvenida')
    .then(_apReady)
    .then(() => (session && st.stage === 'WELCOME') ? voice.play('configuracion') : null)
    .then(() => { if (session && st.stage === 'WELCOME') _set(_presenceFresh() ? 'CONFIGURING' : 'WAITING'); });
}

function _startSession(mode) {
  session = true;
  st.mode = mode;
  wifi.setRecoveryBlocker(() => Date.now() - lastPresence < T.presenceBlockMs);
}
function _endSession() {
  session = false;
  clearTimeout(watchdog);
  _apply();
}

function _fail(reason) {
  clearTimeout(watchdog);
  _set('ERROR', { error: { reason, message: ERRORS[reason] || ERRORS.unknown } });
  voice.play('error');
}

function _onConnectStart({ ssid }) {
  if (!session) {
    // Completada, pero alguien reconfigura desde el AP de recuperación.
    if (!st.completed || !wifi.getApInfo().active) return;
    _startSession('reconnect');
  }
  _set('CONNECTING', { ssid, error: null, detail: null });
  voice.play('conectando');
  clearTimeout(watchdog);
  watchdog = setTimeout(async () => {
    if (st.stage !== 'CONNECTING') return;
    const net = await wifi.getStatusAsync();
    if (net.ipAddress) return _verify(net.connectedSSID || ssid);
    if (!net.apActive) await wifi.startAP();
    _fail('timeout');
  }, T.connectWatchdogMs);
}

function _onConnectResult({ ok, ssid, reason }) {
  if (!session) return;
  clearTimeout(watchdog);
  if (ok) _verify(ssid);
  else _fail(reason || 'unknown');
}

async function _probe(url, okStatus) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'manual' });
    return okStatus ? r.status === okStatus : r.ok;
  } catch { return false; }
}

// ¿Hay internet de verdad? (no alcanza con "asoció y tiene IP")
async function _verify(ssid) {
  _set('VERIFYING', { ssid });
  const deadline = Date.now() + T.verifyMs;
  let online = false;
  while (!online && Date.now() < deadline) {
    online = await _probe('http://connectivitycheck.gstatic.com/generate_204', 204)
          || await _probe('http://www.msftconnecttest.com/connecttest.txt');
    if (!online) await new Promise(r => setTimeout(r, 2000));
  }
  if (st.stage !== 'VERIFYING') return;   // otra cosa pasó mientras tanto
  if (!online) {
    console.log(`[onboarding] "${ssid}" no tiene internet → la olvido y vuelvo al AP`);
    wifi.forgetProfile(ssid);
    await wifi.startAP();
    return _fail('no_internet');
  }
  _set('SUCCESS');
  voice.play('exito').then(() => { if (session && st.stage === 'SUCCESS') _initialize(); });
}

function _initialize() {
  _set('INITIALIZING', { detail: null });
  initSince = Date.now();
  slowSaid = false;
  const tick = async () => {
    if (!session || st.stage !== 'INITIALIZING') return;
    let r;
    try { r = await deps.checkServices(); } catch (e) { r = { ok: false, detail: e.message }; }
    if (!session || st.stage !== 'INITIALIZING') return;
    if (r.ok) return _complete();
    if (r.detail !== st.detail) _set('INITIALIZING', { detail: r.detail || null });
    if (!slowSaid && Date.now() - initSince > T.initSlowMs) { slowSaid = true; voice.play('demora'); }
    setTimeout(tick, T.initRetryMs);
  };
  tick();
}

function _complete() {
  const firstRun = st.mode === 'first-run';
  _set('COMPLETED', { completed: true, error: null, detail: null, test: null });
  _endSession();
  if (firstRun) voice.play('listo');
  console.log('[onboarding] ✔ completado');
}

// ─── Arranque ────────────────────────────────────────────────────────────────
async function boot() {
  const saved = _load();
  if (saved) {
    st = { ...st, ...saved };
  } else {
    // Sin archivo: ¿unidad ya configurada antes de esta versión?
    const hasNet = process.platform !== 'linux' || !!(await wifi.savedWifiSSID().catch(() => null));
    st = { ...st, completed: hasNet, stage: hasNet ? 'COMPLETED' : 'WELCOME' };
    console.log(`[onboarding] primer arranque con esta versión → ${hasNet ? 'ya configurada (sin onboarding)' : 'unidad nueva: empieza la bienvenida'}`);
    _save();
  }

  wifi.events.on('connect-start',  _onConnectStart);
  wifi.events.on('connect-result', _onConnectResult);
  setInterval(_presenceTick, 5000).unref();

  if (st.completed) return;
  _startSession('first-run');
  // Retoma después de autoStartAP (afterNetwork) si quedó a mitad de conexión.
  if (['CONNECTING', 'VERIFYING', 'SUCCESS', 'INITIALIZING'].includes(st.stage)) { _apply(); return; }
  _welcome();
}

// Llamado por server.js cuando autoStartAP() terminó (ya se sabe si hay red).
function afterNetwork(net) {
  if (!session || !net) return;
  const midway = ['CONNECTING', 'VERIFYING', 'SUCCESS', 'INITIALIZING'].includes(st.stage);
  if (net.ipAddress) {
    // Tiene red pero no terminó (se reinició a mitad, o la configuraron por /setup).
    if (midway || st.stage === 'ERROR') _verify(net.connectedSSID || st.ssid);
  } else if (midway) {
    _fail('interrupted');
  }
}

let _testRestoring = false;
function _presenceTick() {
  if (!session) return;
  // Red de seguridad: una prueba abandonada nunca deja la Pi inaccesible.
  const idleSince = Math.max(lastPresence, st.updatedAt || 0);
  if (st.test && !_testRestoring && ['WELCOME', 'WAITING', 'CONFIGURING', 'ERROR'].includes(st.stage) && Date.now() - idleSince > T.testIdleMs) {
    console.log('[onboarding] prueba sin nadie configurando hace rato → vuelvo a la red de siempre');
    _testRestoring = true;
    testRestore().catch(e => console.warn('[onboarding] auto-restore:', e.message)).finally(() => { _testRestoring = false; });
    return;
  }
  if (st.stage === 'CONFIGURING' && !_presenceFresh()) _set('WAITING');
  // Sesión de reconexión y la red volvió sola (reintento de fondo): se cierra.
  if (st.mode === 'reconnect' && ['WAITING', 'CONFIGURING', 'ERROR'].includes(st.stage) && !wifi.getApInfo().active && wifi.getNetworkHealth() === 'ok') {
    st.stage = 'COMPLETED'; _save(); _endSession();
  }
}

function presence() {
  lastPresence = Date.now();
  if (!session) {
    if (!st.completed || !wifi.getApInfo().active) return;
    _startSession('reconnect');
    _set('CONFIGURING', { error: null });
    return;
  }
  if (st.stage === 'WAITING') _set('CONFIGURING');
}

// ─── Estado público ──────────────────────────────────────────────────────────
function getState() {
  const ap = wifi.getApInfo();
  return {
    stage:     sim ? sim.stage : st.stage,
    simulated: !!sim,
    active:    session || !!sim,
    completed: !!st.completed,
    mode:      st.mode,
    ssid:      st.ssid,
    error:     sim ? sim.error : st.error,
    detail:    st.detail,
    test:      st.test ? { ssid: st.test.ssid } : null,
    hostname:  os.hostname(),
    ap:        { ssid: ap.ssid, ip: ap.ip, active: ap.active },
    fast:      FAST,
  };
}

// ─── Pruebas ─────────────────────────────────────────────────────────────────
async function testStart({ keepNetwork }) {
  sim = null;
  voice.stop();
  clearTimeout(watchdog);
  let test = null;
  if (keepNetwork) {
    const r = await wifi.suspendNetwork();
    test = r.ssid ? { ssid: r.ssid } : null;
  } else {
    await wifi.forgetNetwork();
  }
  st.completed = false;
  st.test = test;
  st.ssid = null;
  _startSession('first-run');
  _welcome();
}

async function testRestore() {
  sim = null;
  voice.stop();
  const ssid = st.test && st.test.ssid;
  if (ssid) {
    const r = await wifi.restoreNetwork(ssid);
    if (!r.ok) { _set('WAITING'); return; }
  }
  _set('COMPLETED', { completed: true, test: null, error: null, detail: null });
  _endSession();
}

function simulate(stage, reason) {
  if (!stage) { sim = null; voice.stop(); _apply(); return; }
  if (!STAGES.includes(stage)) return;
  const error = stage === 'ERROR' ? { reason: reason || 'wrong_password', message: ERRORS[reason] || ERRORS.wrong_password } : null;
  sim = { stage, error };
  _apply();
  if (VOICE_FOR[stage]) voice.playNow(VOICE_FOR[stage]);
}

// ─── Rutas ───────────────────────────────────────────────────────────────────
// Primer uso: "/" (ej. http://10.42.0.1:3000) lleva a la bienvenida, no al panel.
function middleware(req, res, next) {
  if (req.path === '/' && req.method === 'GET' && session && !st.completed) return res.redirect(302, '/onboarding');
  next();
}

function setup(app, d = {}) {
  deps = { ...deps, ...d };
  const jsonBody = require('express').json();
  const ok = (res, extra) => res.json({ ok: true, ...extra });

  app.get('/onboarding', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC, 'onboarding.html'));
  });

  // CORS abierto: después de conectarse, la página (servida desde 10.42.0.1)
  // consulta esta misma Pi por <hostname>.local para mostrar el final.
  app.get('/onboarding/state', (_req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'no-store');
    res.json(getState());
  });

  app.post('/onboarding/presence', (_req, res) => { presence(); ok(res); });

  // ── Pruebas (panel /onboarding/dev) ──
  app.get('/onboarding/dev', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC, 'onboarding-dev.html'));
  });
  app.get('/onboarding/dev/info', (_req, res) => {
    const voices = Object.entries(voice.KEYS).map(([key, text]) => ({ key, text, file: fs.existsSync(path.join(voice.DIR, `${key}.wav`)) }));
    res.json({ ok: true, state: getState(), ap: wifi.getApInfo(), voices, stages: STAGES, errors: Object.keys(ERRORS) });
  });
  // Responden YA: lo que sigue puede cortar la red de quien está mirando.
  app.post('/onboarding/test/start', jsonBody, (req, res) => {
    ok(res, { ap: wifi.getApInfo() });
    setImmediate(() => testStart({ keepNetwork: req.body?.keepNetwork !== false }).catch(e => console.warn('[onboarding] test/start:', e.message)));
  });
  app.post('/onboarding/test/restore', (_req, res) => {
    ok(res, { ssid: st.test ? st.test.ssid : null });
    setImmediate(() => testRestore().catch(e => console.warn('[onboarding] test/restore:', e.message)));
  });
  app.post('/onboarding/test/simulate', jsonBody, (req, res) => {
    simulate(req.body?.stage || null, req.body?.reason);
    ok(res, { state: getState() });
  });
  app.post('/onboarding/test/voice', jsonBody, (req, res) => {
    voice.playNow(String(req.body?.key || ''));
    ok(res);
  });

  console.log(`[onboarding] Endpoints OK — /onboarding  /onboarding/state  /onboarding/dev${FAST ? '  (ONBOARDING_FAST)' : ''}`);
}

module.exports = {
  setup, boot, afterNetwork, middleware, getState,
  isActive: () => session || !!sim,
  isFirstRun: () => session && !st.completed,
};
