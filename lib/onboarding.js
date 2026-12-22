'use strict';

/**
 * lib/onboarding.js
 *
 * Bienvenida de primer uso: ÚNICA fuente de verdad de en qué etapa está.
 * La página (/onboarding), la voz (lib/voice-prompts.js) y las luces
 * (leds.onboarding) solo reaccionan a la etapa — ninguna lleva su propia
 * secuencia. Las etapas cambian por eventos reales.
 *
 * Etapas: WELCOME → WAITING ⇄ CONFIGURING → CONNECTING → VERIFYING →
 *         SUCCESS → INITIALIZING → COMPLETED   (ERROR → se reintenta).
 *
 * Voz: la sesión arranca con la luz de "configurame" y, con el AP arriba, una
 * sola invitación a decir "hey Brumexa". Con "hey Brumexa" (onWake) explica los
 * pasos y recuerda cada 60 s hasta que un celular abre la página. Otro
 * "hey Brumexa" mientras guía = cancelar ("lo dejamos para otro momento").
 *
 * Cómo arranca:
 *  - Unidad nueva (sin Wi-Fi): solo, al encender. Real.
 *  - Desde /onboarding con la Brumexa ya configurada, se elige:
 *    · DEV: recorrido simulado. Voz, luces y página iguales, pero NUNCA toca
 *      el Wi-Fi (/wifi/connect se intercepta; la clave se compara con la
 *      guardada si se puede leer). No persiste nada. Temporal.
 *    · PROD: onboarding real. Pausa la red actual (sin borrarla) y levanta
 *      el AP. Redes de seguridad para no quedar nunca huérfana:
 *        1. 10 min sin nadie configurando → vuelve sola a la red de antes.
 *        2. "Cancelar y volver a mi red" en la página.
 *        3. Proceso aparte (lib/wifi.js, setsid) que a los 15 min, si sigue
 *           en el AP o sin red, levanta la red de antes aunque Node no ande.
 *        4. Reinicio a mitad: el estado está en disco y el punto 1 sigue.
 *
 * Unidades ya configuradas antes de esta versión: sin archivo + con una red
 * Wi-Fi guardada → completed (no ven el onboarding al arrancar).
 *
 * API: setup(app, deps), boot(), afterNetwork(wifiStatus), middleware,
 *      isActive(), isFirstRun(), onWake().
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { execFile } = require('child_process');

const wifi  = require('./wifi');
const leds  = require('./leds');
const voice = require('./voice-prompts');
const soundEffects = require('./sound-effects');

const DATA_FILE = path.join(__dirname, '..', 'data', 'onboarding.json');
const PUBLIC    = path.join(__dirname, '..', 'public');

// ONBOARDING_FAST=true en .env: esperas cortas, para probar rápido.
const FAST = process.env.ONBOARDING_FAST === 'true';
const T = {
  presenceStaleMs:   FAST ? 10000 : 30000,       // sin ping de la página → vuelve a "esperando"
  presenceBlockMs:   60000,                      // con alguien configurando, el reintento de fondo no baja el AP
  connectWatchdogMs: FAST ? 30000 : 60000,       // CONNECTING trabado
  verifyMs:          FAST ? 10000 : 20000,       // cuánto esperar internet
  initSlowMs:        FAST ? 20000 : 90000,       // "me está costando llegar a mis servicios"
  initRetryMs:       5000,
  dryConnectMs:      4000,                       // cuánto "tarda" la conexión simulada
  prodIdleMs:        FAST ? 2 * 60000 : 10 * 60000, // onboarding real abandonado → vuelve a la red de antes
};

const STAGES = ['WELCOME', 'WAITING', 'CONFIGURING', 'CONNECTING', 'VERIFYING', 'ERROR', 'SUCCESS', 'INITIALIZING', 'COMPLETED'];
// Luces (ver "Idioma de luces" en lib/leds.js): "configurame" desde que entra
// en modo configuración, aunque nadie haya dicho "hey Brumexa" todavía.
const LED_FOR = {
  WELCOME: 'setup', WAITING: 'setup', CONFIGURING: 'configuring',
  CONNECTING: 'loading', VERIFYING: 'loading', INITIALIZING: 'loading',
  ERROR: 'error', SUCCESS: 'success',
};
const VOICE_FOR = { WELCOME: 'bienvenida', CONNECTING: 'conectando', ERROR: 'error', SUCCESS: 'exito', COMPLETED: 'listo' };
// La frase de error según el motivo (el resto usa la genérica).
const ERROR_VOICE = { wrong_password: 'error_clave', not_found: 'error_red', weak_signal: 'error_red', no_internet: 'error_internet' };
const _errorVoice = (err) => ERROR_VOICE[err && err.reason] || 'error';
// Explicó los pasos y ningún celular abrió la página: lo recuerda cada
// NAG_MS de silencio, hasta NAG_MAX veces (después se calla; "hey Brumexa" lo retoma).
const NAG_MS  = 60000;
const NAG_MAX = 5;
// Se unió a la red de configuración pero la página no se abrió: a los 20 s le
// dice cómo abrirla a mano (y después cada NAG_MS).
const PAGE_HINT_MS = 20000;
const PAGE_OPEN_MS = 8000;   // la página manda presencia cada 5 s: más que esto = cerrada
const JOIN_STAGES  = ['WELCOME', 'WAITING', 'ERROR'];
const WAITING_STAGES = ['WELCOME', 'WAITING', 'CONFIGURING', 'ERROR'];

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

// Estado real (persistido). paused: red de antes en pausa por un onboarding
// real lanzado desde /onboarding (null si no hay). En dev se usa una copia.
const real = { completed: true, stage: 'COMPLETED', mode: 'first-run', ssid: null, error: null, detail: null, paused: null, updatedAt: null };
let st = real;
let dev = false;        // recorrido simulado (no toca el Wi-Fi ni persiste)
let session = false;    // hay una sesión de onboarding en curso
let sim = null;         // { stage, error } — etapa forzada desde el panel
let lastPresence = 0;
let watchdog = null;
let initSince = 0;
let slowSaid = false;
let gen = 0;            // invalida esperas de una sesión anterior
let restoring = false;
let phoneSeen = false;  // ya dijo "¡Ya te veo!" en esta sesión
let guiding = false;    // explicó los pasos y está guiando: "hey Brumexa" ahora cancela
let nagFrom = 0;        // desde cuándo está callada (para el recordatorio)
let nags = 0;
let phoneJoined = false; // hay un celular unido a la red de configuración (todavía sin la página)
let checkingJoin = false;
let joinedAt = 0, hintFrom = 0, hints = 0;   // "¿no se abrió la página?"

// ─── Persistencia (solo el estado real) ──────────────────────────────────────
function _load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return null; }
}
function _save() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(real, null, 2));
  } catch (e) { console.warn('[onboarding] no pude guardar el estado:', e.message); }
}

// ─── Estado → luces / chimes ─────────────────────────────────────────────────
function _effectiveStage() {
  if (sim) return sim.stage;
  return session ? st.stage : null;
}
// Al arrancar una unidad nueva, "cargando" fijo hasta que suena la primera
// frase (sin pasar por respiración ni barrido en el medio): ver _welcome().
let holdLoading = false;
function _apply() {
  const eff = _effectiveStage();
  leds.onboarding(holdLoading && eff === 'WELCOME' ? 'loading' : (LED_FOR[eff] || null));
  soundEffects.suppressChimes(!!eff && eff !== 'COMPLETED');
}
function _set(stage, extra = {}) {
  const prev = st.stage;
  Object.assign(st, extra, { stage, updatedAt: Date.now() });
  if (!dev) _save();
  if (prev !== stage) console.log(`[onboarding]${dev ? ' [dev]' : ''} ${prev} → ${stage}${st.error ? ` (${st.error.reason})` : ''}`);
  _apply();
}
const _presenceFresh = () => Date.now() - lastPresence < T.presenceStaleMs;
const _alive = (g) => g === gen && session;

// ─── Flujo ───────────────────────────────────────────────────────────────────
// "Escaneá el QR" recién cuando la red de configuración existe de verdad
// (evento ap-up). En dev no hay AP: sigue directo.
function _apReady() {
  if (dev || wifi.getApInfo().active) return Promise.resolve();
  return new Promise((resolve) => wifi.events.once('ap-up', () => resolve()));
}
// Luz de "configurame" al toque y, apenas la red de configuración existe, una
// sola invitación a decir "hey Brumexa": arranca cuando la persona quiere.
function _welcome({ fromBoot = false } = {}) {
  const g = gen;
  holdLoading = fromBoot;
  _set('WELCOME', { error: null, detail: null });
  _apReady().then(() => {
    const speak = _alive(g) && st.stage === 'WELCOME' && !guiding && !voice.isPlaying();
    if (holdLoading) { holdLoading = false; _apply(); }   // la voz entra con su luz de "habla"; después, el barrido
    if (speak) voice.play('invitacion');
  });
}
function _greet() {
  const g = gen;
  _guide();
  voice.play('bienvenida')
    .then(_apReady)
    .then(() => (_alive(g) && guiding && !phoneJoined && st.stage === 'WELCOME') ? voice.play('configuracion') : null)
    .then(() => { if (_alive(g) && guiding && st.stage === 'WELCOME') _set(_presenceFresh() ? 'CONFIGURING' : 'WAITING'); });
}

function _guide() { guiding = true; nagFrom = Date.now(); nags = 0; }

// "hey Brumexa" mientras guía: cancela. Unidad nueva (no hay red a la que
// volver): se calla y queda esperando; otro "hey Brumexa" lo retoma.
function _cancelByVoice() {
  guiding = false;
  console.log(`[onboarding]${dev ? ' [dev]' : ''} cancelado con "hey Brumexa"`);
  if (dev) { devStop(); voice.playNow('cancelado'); return; }
  if (real.paused) {
    prodCancel('cancelado con "hey Brumexa"').catch(e => console.warn('[onboarding] prodCancel:', e.message));
    voice.playNow('cancelado');   // prodCancel ya cortó la voz (es lo primero que hace)
    return;
  }
  voice.playNow('cancelado_pausa');
  _set('WELCOME', { error: null, detail: null });
}

// "hey Brumexa" con un onboarding en curso (real o dev). true = lo atendió:
// NO se abre una charla con el agente (no hay red, y su voz pisaría a esta).
// Responde WAKE_REPLY_MS después del "hey Brumexa" (más natural que al toque).
const WAKE_REPLY_MS = 1000;
let wakePending = false;
function onWake() {
  if (!session) {
    // Ya configurada pero en su red de configuración (perdió el Wi-Fi): en vez
    // de "no me pude conectar", le explica qué hacer (escanear el QR).
    if (!wifi.getApInfo().active) return false;
    leds.obWake();
    if (!voice.isPlaying()) setTimeout(() => { if (!voice.isPlaying()) voice.playNow('configuracion'); }, WAKE_REPLY_MS);
    return true;
  }
  if (voice.isPlaying() || wakePending) return true;   // ya está hablando o por hablar: no encima
  leds.obWake();                                        // la misma luz de "te escucho" de siempre
  wakePending = true;
  const g = gen;
  setTimeout(() => {
    wakePending = false;
    if (!_alive(g) || voice.isPlaying()) return;
    if (guiding && WAITING_STAGES.includes(st.stage)) _cancelByVoice();
    else if (st.stage === 'WELCOME') _greet();
    else if (['WAITING', 'CONFIGURING'].includes(st.stage)) { _guide(); voice.playNow('configuracion'); }
    else if (st.stage === 'ERROR') voice.playNow(_errorVoice(st.error));
  }, WAKE_REPLY_MS);
  return true;                                          // conectando/verificando: no hace nada
}

function _startSession(mode) {
  gen++;
  session = true;
  st.mode = mode;
  phoneSeen = false; guiding = false; nags = 0; phoneJoined = false;
  lastPresence = Date.now();   // cuenta desde ya para el "abandonado"
  wifi.setRecoveryBlocker(() => Date.now() - lastPresence < T.presenceBlockMs);
}
function _endSession() {
  gen++;
  session = false;
  clearTimeout(watchdog);
  if (dev) { dev = false; st = real; wifi.setConnectInterceptor(null); }
  _apply();
}

function _fail(reason) {
  clearTimeout(watchdog);
  _set('ERROR', { error: { reason, message: ERRORS[reason] || ERRORS.unknown } });
  voice.play(_errorVoice({ reason }));
}

function _connecting(ssid) {
  phoneJoined = false;   // el AP se baja para probar la red: al volver, se detecta de nuevo
  _set('CONNECTING', { ssid, error: null, detail: null });
  voice.play('conectando');
  clearTimeout(watchdog);
}

function _onConnectStart({ ssid }) {
  if (dev) return;   // en dev la conexión la simula _dryConnect
  if (!session) {
    // Completada, pero alguien reconfigura desde el AP de recuperación.
    if (!st.completed || !wifi.getApInfo().active) return;
    _startSession('reconnect');
  }
  _connecting(ssid);
  watchdog = setTimeout(async () => {
    if (st.stage !== 'CONNECTING') return;
    const net = await wifi.getStatusAsync();
    if (net.ipAddress) return _verify(net.connectedSSID || ssid);
    if (!net.apActive) await wifi.startAP();
    _fail('timeout');
  }, T.connectWatchdogMs);
}

function _onConnectResult({ ok, ssid, reason }) {
  if (dev || !session) return;
  clearTimeout(watchdog);
  if (ok) _verify(ssid);
  else _fail(reason || 'unknown');
}

// ─── Dev: conexión simulada (no toca el Wi-Fi) ───────────────────────────────
function _savedPsk(ssid) {
  return new Promise((resolve) => {
    execFile('nmcli', ['-s', '-g', '802-11-wireless-security.psk', 'connection', 'show', ssid], { timeout: 5000 }, (err, stdout) => {
      resolve(err ? null : (String(stdout).trim() || null));
    });
  });
}
function _dryConnect(ssid, password) {
  const g = gen;
  _connecting(ssid);
  setTimeout(async () => {
    if (!_alive(g) || st.stage !== 'CONNECTING') return;
    const psk = await _savedPsk(ssid);
    if (!_alive(g) || st.stage !== 'CONNECTING') return;
    if (psk && psk !== password) return _fail('wrong_password');
    if (!psk && password === 'error') return _fail('wrong_password');   // forzar el error en redes sin clave guardada
    console.log(`[onboarding] [dev] conexión simulada a "${ssid}" OK${psk ? ' (clave verificada contra la guardada)' : ''}`);
    _verify(ssid);
  }, T.dryConnectMs);
  return true;   // /wifi/connect no toca la red
}

async function _probe(url, okStatus) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'manual' });
    return okStatus ? r.status === okStatus : r.ok;
  } catch { return false; }
}

// ¿Hay internet de verdad? (no alcanza con "asoció y tiene IP")
async function _verify(ssid) {
  const g = gen;
  _set('VERIFYING', { ssid });
  const deadline = Date.now() + T.verifyMs;
  let online = false;
  while (!online && Date.now() < deadline && _alive(g)) {
    online = await _probe('http://connectivitycheck.gstatic.com/generate_204', 204)
          || await _probe('http://www.msftconnecttest.com/connecttest.txt');
    if (!online) await new Promise(r => setTimeout(r, 2000));
  }
  if (!_alive(g) || st.stage !== 'VERIFYING') return;
  if (!online) {
    if (!dev) {
      console.log(`[onboarding] "${ssid}" no tiene internet → la olvido y vuelvo al AP`);
      if (ssid && ssid !== real.paused) wifi.forgetProfile(ssid);
      await wifi.startAP();
    }
    return _fail('no_internet');
  }
  _set('SUCCESS');
  voice.play('exito').then(() => { if (_alive(g) && st.stage === 'SUCCESS') _initialize(); });
}

function _initialize() {
  const g = gen;
  _set('INITIALIZING', { detail: null });
  initSince = Date.now();
  slowSaid = false;
  const tick = async () => {
    if (!_alive(g) || st.stage !== 'INITIALIZING') return;
    let r;
    try { r = await deps.checkServices(); } catch (e) { r = { ok: false, detail: e.message }; }
    if (!_alive(g) || st.stage !== 'INITIALIZING') return;
    if (r.ok) return _complete(r);
    if (r.detail !== st.detail) _set('INITIALIZING', { detail: r.detail || null });
    if (!slowSaid && Date.now() - initSince > T.initSlowMs) { slowSaid = true; voice.play('demora'); }
    setTimeout(tick, T.initRetryMs);
  };
  tick();
}

// r.businessData (de checkServices): false = el negocio todavía no cargó sus
// datos → en vez de "estamos listos" le dice que le falta cargarlos.
function _complete(r = {}) {
  const firstRun = st.mode === 'first-run';
  const missingData = r.businessData === false;
  if (!dev && real.paused) {
    // Quedó conectada (a la misma red o a otra): la de antes vuelve a ser conocida.
    wifi.releaseSuspended(real.paused);
    real.paused = null;
  }
  _set('COMPLETED', { completed: true, error: null, detail: null, missingData });
  if (firstRun) voice.play(missingData ? 'faltan_datos' : 'listo');
  console.log(`[onboarding]${dev ? ' [dev]' : ''} ✔ completado`);
  // En dev la página queda en "¡Bienvenido!" un rato y se cierra la simulación.
  if (dev) { const g = gen; setTimeout(() => { if (g === gen && dev) _endSession(); }, 15000); }
  else _endSession();
}

// ─── Arranque manual desde /onboarding ───────────────────────────────────────
function devStart() {
  if (session && !dev) return { ok: false, error: 'Hay un onboarding real en curso' };
  voice.stop();
  sim = null;
  if (session) _endSession();
  dev = true;
  st = { completed: false, stage: 'WELCOME', mode: 'first-run', ssid: null, error: null, detail: null, updatedAt: Date.now() };
  wifi.setConnectInterceptor(_dryConnect);
  _startSession('first-run');
  _welcome();
  return { ok: true };
}
function devStop() {
  if (!dev) return;
  voice.stop();
  _endSession();
}

async function prodStart() {
  if (session && !dev) return;
  voice.stop();
  sim = null;
  if (session) _endSession();
  soundEffects.suppressChimes(true);       // sin chime de "Wi-Fi desconectado" encima
  const r = await wifi.suspendNetwork();   // pausa la red (sin borrarla), arma la red de seguridad y levanta el AP
  Object.assign(real, { completed: false, paused: r.ssid, ssid: null, error: null, detail: null });
  _startSession('first-run');
  _welcome();
  if (!r.ok) console.warn(`[onboarding] el AP no levantó (${r.error}) — vuelvo a la red de antes`);
  if (!r.ok) return prodCancel('el AP no levantó');
}

// Vuelve a la red de antes y deja todo como estaba.
async function prodCancel(why) {
  if (restoring) return;
  restoring = true;
  try {
    console.log(`[onboarding] cancelo el onboarding real (${why}) → vuelvo a "${real.paused}"`);
    voice.stop();
    const ssid = real.paused;
    _set('COMPLETED', { completed: true, error: null, detail: null, paused: null });
    _endSession();
    if (ssid) await wifi.restoreNetwork(ssid);
  } finally { restoring = false; }
}

// ─── Reiniciar onboarding (/configuracion, card Wi-Fi) ───────────────────────────────────────
// Borra TODAS las redes Wi-Fi guardadas y el estado del onboarding, y
// reinicia el proceso (pm2 lo levanta): arranca como unidad nueva. No hay red
// de antes a la que volver: se configura desde el celular, como un cliente.
// NO toca las credenciales del dispositivo (.env): sigue siendo del mismo
// negocio en el admin.
// Mientras el proceso se reinicia (~10 s) nadie anima la tira y quedaba
// congelada en el último cuadro ("se tildó"). La toma scripts/boot-led, el
// mismo pulso de "cargando" del arranque: suelta sola apenas el server nuevo
// escucha, igual que al encender.
function _bridgeLights() {
  const dir = path.join(__dirname, '..');
  const bin = path.join(dir, 'scripts', 'boot-led');
  if (process.platform !== 'linux' || !fs.existsSync(bin)) return;
  try {
    const { spawn } = require('child_process');
    // sleep 1: que arranque con este proceso ya cerrado (si no, ve el puerto abierto y se va).
    spawn('/bin/sh', ['-c', 'sleep 1; exec "$0" "$1" "$2"', bin, dir, String(process.env.PORT || 3000)],
      { detached: true, stdio: 'ignore' }).unref();
  } catch (e) { console.warn('[onboarding] boot-led:', e.message); }
}

async function factoryReset() {
  const nm = (args) => new Promise((resolve) => execFile('nmcli', args, { timeout: 8000 }, (err, stdout) => resolve(err ? '' : String(stdout))));
  const apName = wifi.getApInfo().ssid;
  // "Cargando" ya y durante todo el reinicio (boot-led y el arranque usan el
  // mismo pulso), hasta que Brumexa dice la primera frase.
  leds.onboarding('loading');
  // Escaneo completo mientras el radio todavía está en la red de casa (rápido
  // y completo): queda guardado y la página lo muestra al instante.
  await wifi.scanNetworksAsync().catch(() => {});
  // Por UUID (no por nombre): un nombre con caracteres raros no se escapa
  // bien en la salida de nmcli y la red quedaba sin borrar → al reiniciar se
  // creía configurada y no arrancaba la bienvenida (2026-12-19).
  const wifiProfiles = async () => (await nm(['-t', '-f', 'UUID,TYPE,NAME', 'connection', 'show'])).split('\n')
    .map((l) => { const [uuid, type, ...rest] = l.split(':'); return { uuid, type, name: rest.join(':').replace(/\\:/g, ':') }; })
    .filter((p) => p.uuid && p.type === '802-11-wireless' && p.name !== apName);
  for (const p of await wifiProfiles()) {
    await nm(['connection', 'delete', 'uuid', p.uuid]);
    console.log(`[onboarding] reiniciar onboarding: red "${p.name}" borrada`);
  }
  const left = await wifiProfiles();
  if (left.length) console.warn(`[onboarding] reiniciar onboarding: quedaron redes sin borrar: ${left.map((p) => p.name).join(', ')}`);
  // Estado de unidad nueva, explícito (no depende de detectar si quedó una red).
  Object.assign(real, { completed: false, stage: 'WELCOME', mode: 'first-run', ssid: null, error: null, detail: null, paused: null, missingData: false });
  _save();
  console.log('[onboarding] reiniciar onboarding: estado de unidad nueva → reinicio');
  _bridgeLights();
  setTimeout(() => process.exit(0), 500);
}

// ─── Arranque ────────────────────────────────────────────────────────────────
async function boot() {
  const saved = _load();
  if (saved) {
    Object.assign(real, saved);
    if (saved.test && saved.test.ssid && !saved.paused) real.paused = saved.test.ssid;   // formato de la versión anterior
    delete real.test;
    delete real.autoGuide;   // de una versión de prueba (devqr)
  } else {
    // Sin archivo: ¿unidad ya configurada antes de esta versión?
    const hasNet = process.platform !== 'linux' || !!(await wifi.savedWifiSSID().catch(() => null));
    Object.assign(real, { completed: hasNet, stage: hasNet ? 'COMPLETED' : 'WELCOME' });
    console.log(`[onboarding] primer arranque con esta versión → ${hasNet ? 'ya configurada (sin onboarding)' : 'unidad nueva: empieza la bienvenida'}`);
    _save();
  }

  wifi.events.on('connect-start',  _onConnectStart);
  wifi.events.on('connect-result', _onConnectResult);
  setInterval(_presenceTick, 1000).unref();

  if (real.completed) return;
  if (real.paused) wifi.protectPaused(real.paused);   // reinicio a mitad de un onboarding real
  _startSession('first-run');
  if (['CONNECTING', 'VERIFYING', 'SUCCESS', 'INITIALIZING'].includes(real.stage)) { _apply(); return; }
  _welcome({ fromBoot: true });
}

// Llamado por server.js cuando autoStartAP() terminó (ya se sabe si hay red).
function afterNetwork(net) {
  if (!session || dev || !net) return;
  const midway = ['CONNECTING', 'VERIFYING', 'SUCCESS', 'INITIALIZING'].includes(st.stage);
  // "Tiene red" = conectada a un Wi-Fi de verdad. Con el AP arriba, ipAddress
  // es 10.42.0.1 (la propia red de configuración): eso NO es tener red. Antes
  // se confundía, verificaba internet, fallaba y decía el error sola apenas
  // arrancaba una unidad nueva (2026-12-19).
  const online = !!net.ipAddress && !!net.connectedSSID && !net.apActive;
  if (online) _verify(net.connectedSSID);   // tiene red pero no terminó
  else if (midway) _fail('interrupted');
}

function _presenceTick() {
  if (!session) return;
  if (st.stage === 'CONFIGURING' && !_presenceFresh()) _set('WAITING');
  // Un celular se unió a la red de configuración (también al volver después de
  // un error): lo dice al toque, cortando "escaneá el QR" si estaba sonando.
  if (!dev && !checkingJoin && JOIN_STAGES.includes(st.stage)) {
    checkingJoin = true;
    const g = gen;
    wifi.apClientCount().then((n) => {
      checkingJoin = false;
      if (!_alive(g) || !JOIN_STAGES.includes(st.stage)) return;
      if (n > 0 && !phoneJoined) {
        phoneJoined = true;
        joinedAt = hintFrom = Date.now(); hints = 0;
        console.log('[onboarding] un celular se unió a la red de configuración');
        if (Date.now() - lastPresence > PAGE_OPEN_MS) {   // la página no está abierta
          _guide();
          voice.interrupt('unido', ['invitacion', 'bienvenida', 'configuracion', 'recordatorio']);
        }
      } else if (n === 0 && phoneJoined) phoneJoined = false;
    }, () => { checkingJoin = false; });
  }
  // Unido pero la página no se abrió: cómo abrirla a mano (a los 20 s de
  // silencio, después cada 60 s, hasta 3 veces).
  if (guiding && phoneJoined && lastPresence < joinedAt && hints < 3 && JOIN_STAGES.includes(st.stage)) {
    if (voice.isPlaying()) hintFrom = Date.now();
    else if (Date.now() - hintFrom >= (hints === 0 ? PAGE_HINT_MS : NAG_MS)) { hints++; hintFrom = Date.now(); voice.play('sin_pagina'); }
  }
  // Nadie se unió ni abrió la página: "¿seguís ahí?" cada 60 s de silencio.
  if (guiding && !phoneSeen && !phoneJoined && ['WELCOME', 'WAITING'].includes(st.stage)) {
    if (voice.isPlaying()) nagFrom = Date.now();
    else if (Date.now() - nagFrom >= NAG_MS) {
      if (nags >= NAG_MAX) { guiding = false; console.log('[onboarding] nadie respondió a los recordatorios → me callo'); }
      else { nags++; nagFrom = Date.now(); voice.play('recordatorio'); }
    }
  }
  // Onboarding real lanzado desde una Brumexa configurada y abandonado.
  if (!dev && real.paused && WAITING_STAGES.includes(st.stage) && Date.now() - lastPresence > T.prodIdleMs) {
    prodCancel(`${Math.round(T.prodIdleMs / 60000)} min sin nadie configurando`).catch(e => console.warn('[onboarding] prodCancel:', e.message));
    return;
  }
  // Sesión de reconexión y la red volvió sola (reintento de fondo): se cierra.
  if (!dev && st.mode === 'reconnect' && WAITING_STAGES.includes(st.stage) && !wifi.getApInfo().active && wifi.getNetworkHealth() === 'ok') {
    real.stage = 'COMPLETED'; _save(); _endSession();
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
  // Un celular abrió la página (escaneó el QR, haya dicho "hey Brumexa" o no).
  if (['WELCOME', 'WAITING'].includes(st.stage)) _set('CONFIGURING');
  if (!phoneSeen && st.stage === 'CONFIGURING') {
    phoneSeen = true;
    voice.interrupt('te_veo', ['invitacion', 'configuracion', 'recordatorio', 'sin_pagina']);
  }
}

// ─── Estado público ──────────────────────────────────────────────────────────
function getState() {
  const ap = wifi.getApInfo();
  return {
    stage:     sim ? sim.stage : st.stage,
    simulated: !!sim,
    dev,
    active:    session || !!sim,
    completed: !!st.completed,
    mode:      st.mode,
    ssid:      st.ssid,
    error:     sim ? sim.error : st.error,
    detail:    st.detail,
    missingData: !!st.missingData,
    paused:    dev ? null : real.paused,
    hostname:  os.hostname(),
    ap:        { ssid: ap.ssid, ip: ap.ip, active: ap.active, portal: ap.portal, url: ap.url, address: ap.address },
    fast:      FAST,
  };
}

function simulate(stage, reason) {
  if (!stage) { sim = null; voice.stop(); _apply(); return; }
  if (!STAGES.includes(stage)) return;
  const error = stage === 'ERROR' ? { reason: reason || 'wrong_password', message: ERRORS[reason] || ERRORS.wrong_password } : null;
  sim = { stage, error };
  _apply();
  if (VOICE_FOR[stage]) voice.playNow(stage === 'ERROR' ? _errorVoice(error) : VOICE_FOR[stage]);
}

// ─── Rutas ───────────────────────────────────────────────────────────────────
// Unidad nueva: "/" (ej. http://10.42.0.1:3000) lleva a la bienvenida, no al panel.
function middleware(req, res, next) {
  if (req.path === '/' && req.method === 'GET' && session && !dev && !real.completed) return res.redirect(302, '/onboarding');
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

  // Elegir modo desde /onboarding.
  app.post('/onboarding/dev/start', (_req, res) => res.json(devStart()));
  app.post('/onboarding/dev/stop', (_req, res) => { devStop(); ok(res); });
  // Responde YA: lo que sigue corta el Wi-Fi de quien está mirando.
  app.post('/onboarding/prod/start', (_req, res) => {
    if (session && !dev) return res.json({ ok: false, error: 'Ya hay un onboarding real en curso' });
    ok(res, { ap: { ssid: wifi.getApInfo().ssid, ip: wifi.getApInfo().ip } });
    setTimeout(() => prodStart().catch(e => console.warn('[onboarding] prodStart:', e.message)), 1500);
  });
  app.post('/onboarding/prod/cancel', (_req, res) => {
    ok(res);
    setTimeout(() => prodCancel('cancelado desde la página').catch(e => console.warn('[onboarding] prodCancel:', e.message)), 1000);
  });

  // Panel de herramientas (/onboarding/dev). Nada de acá toca el Wi-Fi.
  app.get('/onboarding/dev', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC, 'onboarding-dev.html'));
  });
  app.get('/onboarding/dev/info', (_req, res) => {
    const voices = Object.entries(voice.KEYS).map(([key, text]) => ({ key, text, file: fs.existsSync(path.join(voice.DIR, `${key}.wav`)) }));
    res.json({ ok: true, state: getState(), ap: wifi.getApInfo(), voices, stages: STAGES, errors: Object.keys(ERRORS) });
  });
  app.post('/onboarding/test/simulate', jsonBody, (req, res) => {
    simulate(req.body?.stage || null, req.body?.reason);
    ok(res, { state: getState() });
  });
  // Reiniciar onboarding (botón en /configuracion): solo Linux, y nunca con un
  // onboarding real en curso.
  app.post('/onboarding/factory-reset', (_req, res) => {
    if (process.platform !== 'linux') return res.json({ ok: false, error: 'Solo en la Raspberry' });
    if (session && !dev) return res.json({ ok: false, error: 'Hay un onboarding real en curso' });
    ok(res, { ap: wifi.getApInfo().ssid });
    setTimeout(() => factoryReset().catch(e => console.warn('[onboarding] factoryReset:', e.message)), 1000);
  });
  app.post('/onboarding/test/voice', jsonBody, (req, res) => {
    voice.playNow(String(req.body?.key || ''));
    ok(res);
  });

  console.log(`[onboarding] Endpoints OK — /onboarding  /onboarding/state  /onboarding/dev${FAST ? '  (ONBOARDING_FAST)' : ''}`);
}

// ¿Al arrancar va a empezar la bienvenida? (sync, para poner la luz antes de boot()).
function willWelcome() { const d = _load(); return !!(d && !d.completed); }

module.exports = {
  setup, boot, willWelcome, afterNetwork, middleware, getState, onWake,
  isActive: () => session || !!sim,
  isFirstRun: () => session && !dev && !real.completed,
};
