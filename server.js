'use strict';

// ssh -L 3000:localhost:3000 brumelab@brumexa.local
require('dotenv').config();

// Lo más arriba posible — intercepta console.log/warn/error para que
// /ws/logs (ver lib/log-stream.js, /logs en el navegador) tenga el
// arranque completo en su buffer, no solo lo que se loguea después de
// este punto.
const { setupLogStream, handleLogsWsConnection } = require('./lib/log-stream');
setupLogStream();

// ─── Monitor de bloqueo del event loop ──────────────────────────────────────
// Instrumentación para cazar en vivo el "se tilda la respiración" reportado
// en producción. Primera versión (umbral 150ms sobre un timer de 200ms) NO
// encontró nada incluso con el mic desactivado del todo (se descartó WiFi,
// audio/DMA, undervoltage) — pero 150ms era un umbral demasiado generoso:
// el render de los LEDs tickea cada 16ms, así que un bloqueo de apenas
// 40-80ms YA se nota como un salto/tildón a simple vista, y esa versión no
// lo hubiera atrapado. Ahora el timer de referencia usa el MISMO intervalo
// que el render de LEDs (16ms) y el umbral baja a 30ms — mucho más
// sensible, para no dejar pasar bloqueos cortos que igual se ven.
// Historial (no solo el warn en consola) — GET /diag/leds/live lo expone
// para que la app se pueda auto-diagnosticar sin ir a buscar pm2 logs a
// mano. EVENT_LOOP_HISTORY_SIZE 300 ≈ 4.8s de historia normal (a 16ms/tick,
// sin contar los ticks perdidos durante un bloqueo real).
const EVENT_LOOP_HISTORY_SIZE = 300;
const _eventLoopHistory = [];
let _eventLoopLastTick = Date.now();
// Log RESUMIDO, no uno por atraso: los atrasos chicos (30-200ms) eran ~95 de
// cada 300 líneas del log en uso real y tapaban todo lo demás. Se juntan y
// sale UN aviso cada EVENT_LOOP_SUMMARY_MS con cuántos hubo y el peor; uno
// grande (> EVENT_LOOP_LOUD_MS, eso sí se nota a simple vista) sale en el
// momento. El historial completo sigue en /diag/leds/live, sin resumir.
const EVENT_LOOP_LOUD_MS    = 200;
const EVENT_LOOP_SUMMARY_MS = 30000;
let _eventLoopLagCount = 0;
let _eventLoopLagMax   = 0;
let _eventLoopSummaryAt = Date.now();
setInterval(() => {
  const now   = Date.now();
  const drift = now - _eventLoopLastTick - 16;
  _eventLoopLastTick = now;
  _eventLoopHistory.push({ ts: now, drift });
  if (_eventLoopHistory.length > EVENT_LOOP_HISTORY_SIZE) _eventLoopHistory.shift();
  if (drift > EVENT_LOOP_LOUD_MS) {
    console.warn(`[event-loop] ⚠ la Pi se trabó ${drift}ms — algo bloqueó el hilo principal`);
    // La página Latencia del admin la muestra en el turno donde pasó.
    latencyMarks.mark('piStall', now - drift, { ms: drift });
  } else if (drift > 30) {
    _eventLoopLagCount++;
    if (drift > _eventLoopLagMax) _eventLoopLagMax = drift;
  }
  if (now - _eventLoopSummaryAt >= EVENT_LOOP_SUMMARY_MS) {
    if (_eventLoopLagCount) {
      console.warn(`[event-loop] ⚠ ${_eventLoopLagCount} trabones chicos en los últimos ${EVENT_LOOP_SUMMARY_MS / 1000}s (el peor: ${_eventLoopLagMax}ms)`);
    }
    _eventLoopLagCount = 0;
    _eventLoopLagMax   = 0;
    _eventLoopSummaryAt = now;
  }
}, 16);

// ─── Instrumentación: QUÉ bloqueó el hilo, no solo QUE algo lo bloqueó ──────
// El monitor de arriba solo sabe que hubo un atraso — nunca dice la causa.
// execSync (correr un comando de shell) y las escrituras síncronas a disco
// (fs.writeFileSync, ej. guardar el .env) son las dos formas más comunes de
// bloquear el hilo en este código. Parcheados ACÁ ARRIBA DE TODO — antes de
// que cualquier lib/*.js haga su propio require('child_process')/require('fs')
// — porque Node cachea el módulo: el resto de la app termina usando estas
// mismas versiones envueltas sin que haya que tocar cada archivo.
const SLOW_MS = 20; // mismo umbral de "se nota" que ya usa el monitor de arriba
{
  const cp = require('child_process');
  const _execSync = cp.execSync;
  cp.execSync = function (cmd, opts) {
    const t0 = Date.now();
    try {
      return _execSync.call(cp, cmd, opts);
    } finally {
      const ms = Date.now() - t0;
      if (ms > SLOW_MS) console.warn(`[event-loop] execSync lento (${ms}ms): ${cmd}`);
    }
  };

  const fsSync = require('fs');
  const _writeFileSync = fsSync.writeFileSync;
  fsSync.writeFileSync = function (file, data, opts) {
    const t0 = Date.now();
    try {
      return _writeFileSync.call(fsSync, file, data, opts);
    } finally {
      const ms = Date.now() - t0;
      if (ms > SLOW_MS) console.warn(`[event-loop] writeFileSync lento (${ms}ms): ${file}`);
    }
  };
}

const http    = require('http');
const express = require('express');
const path    = require('path');
const os      = require('os');

const { setupAudio, getMicGain, setMicGain,
        listAlsaDevices, listAlsaPlaybackDevices, findHatDevice } = require('./lib/audio');
const { startRecording, stopRecording, getStatus,
        listRecordings, RECORDINGS_DIR,
        reserveBrowserFilename, saveBrowserRecording,
        deleteRecording, boostCaptureGain } = require('./lib/recorder');
const { captiveMiddleware } = require('./lib/wifi');
const onboarding = require('./lib/onboarding');
const { setupWifi, autoStartAP, startHealthMonitor, getStatus: getWifiStatus, getStatusAsync: getWifiStatusAsync, setApSsid, setApPass, DEFAULT_AP_PASS, reconnectNow: reconnectWifiNow, getNetworkHealth: getWifiNetworkHealth } = require('./lib/wifi');
const { setupLocalDebug, getSystemInfo }                = require('./lib/local-debug');
const { setupSystemFixes }                              = require('./lib/system-fixes');

// lib/configuracion.js se carga con red de seguridad: si el archivo llegó
// corrupto (pasó de verdad -- un git pull/fetch interrumpido lo dejó en
// 0 bytes dos veces) NO tiene que tirar abajo TODO Brumexa (voz, WiFi,
// terminal) por un módulo que no es crítico para la sesión de voz. Si
// falla, /configuracion queda con un 503 explicando por qué, y el resto
// del dispositivo sigue andando normal.
let setupConfiguracion;
try {
  ({ setupConfiguracion } = require('./lib/configuracion'));
  if (typeof setupConfiguracion !== 'function') {
    throw new Error('setupConfiguracion no es una función — lib/configuracion.js corrupto o incompleto');
  }
} catch (e) {
  console.error(`[server] ✘ No se pudo cargar lib/configuracion.js (${e.message}) — /configuracion no va a estar disponible, pero el resto de Brumexa sigue funcionando.`);
  setupConfiguracion = (app) => {
    app.all('/configuracion*', (_req, res) => {
      res.status(503).send(`Configuración no disponible: lib/configuracion.js no se pudo cargar (${e.message}). Revisar por SSH/terminal y reiniciar.`);
    });
  };
}

const { session: lkSession }                           = require('./lib/livekit-session');
const micGate                                          = require('./lib/mic-speech-gate');
const latencyMarks                                     = require('./lib/latency-marks');
const deviceHeartbeat                                  = require('./lib/device-heartbeat');
const calibrationHistory                               = require('./lib/calibration-history');
const { createCalibrationRunner }                      = require('./lib/calibration');
const leds                                             = require('./lib/leds');
const volume                                            = require('./lib/volume');
const soundEffects                                     = require('./lib/sound-effects');
const ragAuth                                          = require('./lib/rag-auth');
const { requestRoomToken, setCredentials: setTokenCredentials } = require('./lib/rag-token');
const localGreeting                                      = require('./lib/local-greeting');
const { hasInternet }                                    = require('./lib/internet-check');
const { createAnswerWatch, answerLimitMs } = require('./lib/answer-watch');
const { createMissedSpeech } = require('./lib/missed-speech');
const { createConnections }                              = require('./lib/connections');
const businessData                                       = require('./lib/business-data');
const voicePrompts                                       = require('./lib/voice-prompts');
const agentLevel                                         = require('./lib/agent-level');
const questionCapture                                    = require('./lib/question-capture');
const serverHealth                                       = require('./lib/server-health');
const { POP_SETTLE_MS: MIC_MONITOR_WARMUP_MS }         = require('./lib/mic-calibration');
const wakewordGate                                     = require('./lib/wakeword-gate'); // WAKEWORD — detecta "ei brúmexa", ver lib/wakeword-gate.js
const vadGate                                           = require('./lib/vad-gate'); // VAD — "¿esto es voz humana?", ver lib/vad-gate.js y lib/mic-speech-gate.js
vadGate.setEnabled(true);

const {
  PORT = 3000,
} = process.env;

const DEVICE_CONFIGURED = !!(process.env.BRUMEXA_DEVICE_ID && process.env.BRUMEXA_API_KEY);
if (!DEVICE_CONFIGURED) {
  console.warn('[warn] BRUMEXA_DEVICE_ID / BRUMEXA_API_KEY no configurados. El endpoint /token y las sesiones no funcionarán.');
}

// Último serverUrl de LiveKit visto (llega dinámico en cada respuesta de
// requestRoomToken() — ya no es un valor fijo de .env). Se usa solo para
// mostrar estado en /config y /livekit-health antes de la primera sesión.
let lastKnownLivekitUrl = null;

// ─── App ─────────────────────────────────────────────────────────────────────
const app = express();
// ─── Log de cada petición HTTP ────────────────────────────────────────────────
// Rutas de polling MUY frecuente que no aportan nada al verlas en el log —
// /diag/mic-level sola son ~5 líneas por segundo mientras /diagnostico está
// abierto (VU en vivo, cada 200ms), sin ninguna info nueva línea a línea.
// Cada línea logueada pasa por lib/log-stream.js y se retransmite por
// WebSocket a quien tenga /logs abierto — a ese volumen es puro ruido (y
// trabajo de más) sin beneficio real de diagnóstico.
const NOISY_POLL_PATHS = new Set(['/diag/mic-level', '/diag/wakeword-history', '/diag/vad-history', '/diag/processes', '/session/status', '/panel/status', '/panel/live', '/local/status', '/onboarding/state', '/onboarding/presence', '/onboarding/dev/info', '/configuracion/update/status']);
const ASSET = /\.(?:js|css|map|svg|png|jpe?g|ico|webp|woff2?|wav|webmanifest)$/i;   // archivos del panel: decenas por página
app.use((req, _res, next) => {
  // Sin timestamp manual acá — lib/log-stream.js ya le agrega hora+ms a
  // TODO console.log centralizado (ver _patchConsole), con más precisión
  // (milisegundos) que el toLocaleTimeString() que había antes.
  if (!NOISY_POLL_PATHS.has(req.path) && !ASSET.test(req.path)) {
    console.log(`${req.method} ${req.url}`);
  }
  next();
});

// Portal cautivo (AP activo: dominios ajenos → /onboarding) y, en el primer
// uso, "/" → /onboarding. ANTES de express.static: si no, "/" sirve el panel.
app.use(captiveMiddleware);
app.use(onboarding.middleware);

// Los .html nunca se cachean (evita servir una versión vieja del panel tras
// un deploy) — los assets versionados (app.js?v=N, etc.) sí pueden cachear.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
  },
}));

// ─── GET / — la web entera (public/index.html + public/ux/*) ─────────────────
// Una sola página con secciones por hash: #/inicio, #/voz, #/luz, #/conexion,
// #/sistema. Las direcciones viejas siguen andando: llevan a su sección.
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
const OLD_PAGES = {
  '/terminal':    '/#/sistema/laboratorio/terminal',
  '/logs':        '/#/sistema/laboratorio/logs',
  '/diagnostico': '/#/sistema',
  '/endpoints':   '/#/sistema/laboratorio/avanzado',
};
for (const [from, to] of Object.entries(OLD_PAGES)) app.get(from, (_req, res) => res.redirect(302, to));
// Las páginas traen su ícono en línea; esto solo evita el 404 de los navegadores que lo piden igual.
app.get('/favicon.ico', (_req, res) => res.status(204).end());

// GET /diag/endpoints — todas las rutas HTTP del server, leídas en vivo del
// router de Express (ver lib/route-list.js). Se listan en Laboratorio › Avanzado.
app.get('/diag/endpoints', (_req, res) => {
  res.json({ routes: require('./lib/route-list').listRoutes(app) });
});

// Lee una clave KEY=valor de .env en el momento (sin caché — si alguien la
// cambió a mano por SSH, se ve reflejada al toque). Compartida por /config
// y /setup/config para no duplicar el mismo regex dos veces.
function getEnvVal(key) {
  let content = '';
  try { content = require('fs').readFileSync(path.join(__dirname, '.env'), 'utf8'); } catch {}
  const m = content.match(new RegExp(`^${key}=(.*)$`, 'm'));
  return m ? m[1].trim() : '';
}

// ─── GET /config — info del dispositivo y configuración (sin secretos) ───────
app.get('/config', (_req, res) => {
  res.json({
    livekitUrl:      lastKnownLivekitUrl,
    tokenConfigured: DEVICE_CONFIGURED,
    port:               Number(PORT),
    micGain:            getMicGain(),
    // Dispositivo ALSA elegido en Configuración — el Panel lo lee de acá al
    // conectar en vez de tener su propio selector (ver PiNativeModule.start
    // en app.js). Default 'default'/'plughw:0,0': mismo fallback que ya
    // usaba el selector viejo cuando no había nada elegido.
    alsaMicDevice:      getEnvVal('MIC_ALSA_DEVICE')     || 'default',
    alsaSpeakerDevice:  getEnvVal('SPEAKER_ALSA_DEVICE') || 'brumexa_speaker',
    server: {
      hostname: os.hostname(),
      platform: process.platform,
      arch:     os.arch(),
      uptime:   Math.floor(process.uptime()),
    },
  });
});

// ─── GET /debug — info completa del dispositivo para diagnóstico ─────────────
app.get('/debug', (_req, res) => {
  const { execSync } = require('child_process');
  const info = {
    platform: process.platform,
    arch:     os.arch(),
    hostname: os.hostname(),
    isLinux:  process.platform === 'linux',
  };

  // ALSA
  try {
    info.arecord = execSync('arecord -l 2>&1', { timeout: 3000 }).toString().trim();
  } catch (e) { info.arecord = `ERROR: ${e.message}`; }

  // Bluetooth
  try {
    info.bluetoothDevices = execSync('bluetoothctl devices Paired 2>&1', { timeout: 4000 }).toString().trim();
  } catch {
    try {
      info.bluetoothDevices = execSync("echo -e 'paired-devices\\nquit' | bluetoothctl 2>&1", { timeout: 4000, shell: true }).toString().trim();
    } catch (e) { info.bluetoothDevices = `ERROR: ${e.message}`; }
  }

  // BT connected
  try {
    info.bluetoothConnected = execSync("bluetoothctl devices Connected 2>&1", { timeout: 3000 }).toString().trim();
  } catch (e) { info.bluetoothConnected = `ERROR: ${e.message}`; }

  res.json(info);
});

// Chequeo de latencia/salud del host LiveKit — factoreado en una función
// aparte para poder usarlo tanto bajo demanda (GET /livekit-health, ya
// llamado por app.js) como en el fondo cada LIVEKIT_HEALTH_POLL_MS (ver más
// abajo), que alimenta /local con un número de latencia sin que cada carga
// del dashboard dispare su propio fetch de red.
async function checkLivekitHealth() {
  if (!lastKnownLivekitUrl) return { online: false, reason: 'no-config', latency: null };

  const httpUrl = lastKnownLivekitUrl.replace(/^wss?:\/\//, 'https://');
  const t0      = Date.now();

  try {
    const controller = new AbortController();
    const timer      = setTimeout(() => controller.abort(), 5000);
    await fetch(httpUrl, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    return { online: true, latency: Date.now() - t0 };
  } catch (err) {
    const timedOut = err.name === 'AbortError';
    return { online: false, latency: Date.now() - t0, reason: timedOut ? 'timeout' : err.message };
  }
}

// ─── GET /livekit-health — verifica que el host LiveKit responde ──────────────
app.get('/livekit-health', async (_req, res) => {
  res.json(await checkLivekitHealth());
});

// Sondeo de fondo para /local — mismo espíritu que startHealthMonitor() de
// WiFi (lib/wifi.js): un chequeo periódico y liviano en vez de que cada
// carga de /local dispare su propio fetch a LiveKit. 20s (no 6s, el refresh
// de /local) porque esto sí pega contra la red real — no hace falta esa
// frecuencia para un indicador de "¿está bien la conexión?".
let _lastLivekitHealth = { online: null, latency: null, reason: 'sin-chequear', checkedAt: null };
// Solo loguea TRANSICIONES (mismo criterio que startHealthMonitor() de WiFi,
// ver lib/wifi.js) — pedido explícito: antes checkLivekitHealth() no
// escribía nada, ni siquiera al fallar, así que un timeout puntual (ej.
// "LiveKit sin respuesta: timeout" que se ve en /local o /configuracion) no
// dejaba ningún rastro para mirar después — iba directo al final del array
// de "hace 5 minutos, no sé por qué". Con esto queda en /logs con hora
// exacta y el motivo.
let _lastLoggedLivekitOnline = null;
function startLivekitHealthPoll() {
  const LIVEKIT_HEALTH_POLL_MS = 20000;
  const tick = async () => {
    const result = await checkLivekitHealth();
    _lastLivekitHealth = { ...result, checkedAt: Date.now() };
    if (result.online !== _lastLoggedLivekitOnline) {
      if (result.online) {
        console.log(`[livekit-health] ✔ Servidor LiveKit responde — ${result.latency}ms`);
      } else if (result.reason !== 'no-config') {
        console.warn(`[livekit-health] ✘ Servidor LiveKit sin respuesta — ${result.reason}`);
      }
      _lastLoggedLivekitOnline = result.online;
    }
  };
  tick();
  const timer = setInterval(tick, LIVEKIT_HEALTH_POLL_MS);
  if (timer.unref) timer.unref();
}

// ─── GET /token — pide un token de LiveKit nuevo al servidor central (rag-api) ─
app.get('/token', async (_req, res) => {
  if (!DEVICE_CONFIGURED) {
    return res.status(503).json({ error: 'BRUMEXA_DEVICE_ID / BRUMEXA_API_KEY no configurados en .env' });
  }
  try {
    const data = await requestRoomToken();
    lastKnownLivekitUrl = data.serverUrl;
    res.json({
      token:      data.token,
      room:       data.roomName,
      identity:   data.identity,
      livekitUrl: data.serverUrl,
      expiresIn:  '1h',
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ─── GET /setup/config — config editable del .env para el panel de setup ─────
app.get('/setup/config', (_req, res) => {
  const envFile = path.join(__dirname, '.env');
  let content = '';
  try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}
  const getVal = (key) => {
    const m = content.match(new RegExp(`^${key}=(.*)$`, 'm'));
    return m ? m[1].trim() : '';
  };
  res.json({
    ragApiUrl: getVal('RAG_API_URL') || 'http://localhost:4000',
    deviceId:  getVal('BRUMEXA_DEVICE_ID'),
    apiKey:    getVal('BRUMEXA_API_KEY'),
    micGain:      getVal('MIC_GAIN')      || '4.0',
    speakerGain:  getVal('SPEAKER_GAIN')  || '3.0',
    // Lo mismo en % (lo que muestra la web): el de la voz, el que está sonando ahora.
    speakerVolumePct: volume.toPct(lkSession.getSpeakerGain()),
    micVolumePct: volume.toPct(volume.envGain(getVal('MIC_GAIN'), 4), volume.MIC_MAX),
    notificationVolumePct: volume.toPct(volume.envGain(getVal('NOTIFICATION_VOLUME'), 1), volume.NOTICE_MAX),
    talkThreshold: getVal('MIC_TALK_THRESHOLD_DBFS') || '-25',
    silenceTimeoutMs: getVal('SILENCE_DISCONNECT_MS') || '20000',
    heartbeatIntervalMs: getVal('DEVICE_HEARTBEAT_MS') || '30000',
    // Gate de ruido sobre el audio publicado a LiveKit — ver
    // lib/livekit-session.js (_publishMic) y lib/mic-speech-gate.js.
    micGateEnabled:       getVal('MIC_GATE_ENABLED')       || 'true',
    micGateAttenuationDb: getVal('MIC_GATE_ATTENUATION_DB') || '-90',
    micPrerollMs:         getVal('MIC_PREROLL_MS')          || '300',
    // Umbral de Silero (lib/mic-speech-gate.js decide siempre con Silero).
    vadThreshold: getVal('VAD_SPEECH_THRESHOLD') || '0.5',
    // Chimes de conexión (WiFi/LiveKit) — ver lib/sound-effects.js.
    notificationSoundsEnabled: getVal('NOTIFICATION_SOUNDS_ENABLED') || 'true',
    notificationVolume:        getVal('NOTIFICATION_VOLUME')         || '1.0',
    brumexaColor: getVal('BRUMEXA_COLOR') || 'negro',
    // Ritmo de los LEDS — ver lib/leds.js (setBreathePeriodMs, setHangoverMs,
    // setOnsetDurationMs, setOffsetDurationMs) para el porqué de cada uno.
    ledBreathePeriodMs: getVal('LED_BREATHE_PERIOD_MS') || '1900',
    ledIntensity:       getVal('LED_INTENSITY')         || '1',
    ledHangoverMs:      getVal('LED_HANGOVER_MS')       || '600',
    ledOnsetMs:         getVal('LED_ONSET_MS')          || '536',
    ledOffsetMs:        getVal('LED_OFFSET_MS')         || '965',
    alsaMicDevice:      getVal('MIC_ALSA_DEVICE')     || 'default',
    alsaSpeakerDevice:  getVal('SPEAKER_ALSA_DEVICE') || 'brumexa_speaker',
    // Vacío/no seteado = usa el hostname del dispositivo (ver lib/wifi.js) —
    // se manda tal cual (sin default acá) para que el front distinga "nunca
    // se tocó" (mostrar el hostname como placeholder) de "se puso a mano".
    apSsid: getVal('WIFI_AP_SSID'),
    // A diferencia de apSsid (que puede quedar vacío = "usar el hostname"),
    // acá siempre se manda la contraseña real que está en uso — si nunca se
    // tocó, cae en el mismo default que usa lib/wifi.js al arrancar sin
    // WIFI_AP_PASS en .env.
    apPass: getVal('WIFI_AP_PASS') || DEFAULT_AP_PASS,
  });
});

// ─── GET /setup/color-schemes — roles + combinación de LEDs por color de
// carcasa (lib/color-schemes.json), para pintar el picker + preview en vivo
// del panel de setup sin duplicar los datos ahí adentro.
app.get('/setup/color-schemes', (_req, res) => {
  res.json(leds.getColorSchemes());
});

// GET /setup/custom-colors — para precargar los sliders del panel de
// colores personalizados con lo último guardado (null si nunca se armó uno).
app.get('/setup/custom-colors', (_req, res) => {
  res.json({ colors: leds.getCustomColors() });
});

// POST /setup/custom-colors — guarda un set de colores personalizados (uno
// por rol — ver colorSchemes.roles en lib/color-schemes.json) y lo deja activo YA, sin
// reiniciar. Ruta aparte de /setup/config porque el shape es distinto
// (objeto anidado, no un string plano) y porque "guardar" y "aplicar" acá
// son la misma acción — no tiene sentido persistir colores sin aplicarlos.
app.post('/setup/custom-colors', express.json(), (req, res) => {
  const { colors } = req.body || {};
  const ok = leds.setCustomColors(colors);
  if (!ok) {
    return res.status(400).json({ ok: false, error: 'Colores inválidos — cada rol necesita hue (0-359) y sat (0-1).' });
  }
  const envFile = path.join(__dirname, '.env');
  let content = '';
  try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}
  content = setEnvLine(content, 'BRUMEXA_COLOR', 'custom');
  content = setEnvLine(content, 'LED_CUSTOM_COLORS', `'${JSON.stringify(leds.getCustomColors())}'`); // entre comillas: sin ellas dotenv corta en el '#' del color
  try {
    require('fs').writeFileSync(envFile, content, 'utf8');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Cambia de servidor/equipo en caliente.
function _useCredentials({ ragApiUrl, deviceId, apiKey }) {
  ragAuth.setCredentials({ ragApiUrl, deviceId, apiKey });
  setTokenCredentials({ ragApiUrl, deviceId });
  deviceHeartbeat.reconnect();   // en línea en el servidor nuevo, y los accesos de Inicio van a su admin
  // Otro negocio/dispositivo → otro agente y otro saludo: bajarlo ya.
  setTimeout(() => localGreeting.refresh(), 2000);
  // La sala en reposo (pre-conectada o de la charla anterior) es del servidor
  // de antes: se cierra y se arma una nueva, si no la próxima charla iría ahí.
  if (lkSession.isWarm()) lkSession.stop('restart').catch(() => {});
}

// ─── Conexiones guardadas (Conexión) — ver lib/connections.js ───────────────
// OJO: como el resto de /setup, no pide clave. Cuando se protejan esas rutas,
// proteger también estas.
const connections = createConnections({
  getVal: (key) => getEnvVal(key) || '',
  write: (vars) => {
    const envFile = path.join(__dirname, '.env');
    let content = '';
    try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}
    for (const [k, v] of Object.entries(vars)) content = setEnvLine(content, k, v);
    require('fs').writeFileSync(envFile, content, 'utf8');
  },
  connect: (c) => {
    _useCredentials({ ragApiUrl: c.url, deviceId: c.deviceId, apiKey: c.apiKey });
    console.log(`[conexion] ahora se conecta a ${c.url} como "${c.deviceId}"`);
  },
});
const _connectionRoute = (fn) => async (req, res) => {
  try { res.json({ ok: true, ...(await fn(req.body || {}, req.socket.remoteAddress)) }); }
  catch (e) { res.status(400).json({ ok: false, error: e.message }); }
};
const _noTalk = () => { if (lkSession.isActive()) throw new Error('Hay una charla en curso: probá cuando termine.'); };
app.get('/setup/connections', (req, res) => res.json(connections.list(req.socket.remoteAddress)));
app.post('/setup/connections', express.json(), _connectionRoute((b, ip) => { _noTalk(); return connections.save(b, ip); }));
app.post('/setup/connections/test', express.json(), _connectionRoute((b, ip) => connections.test(b, ip)));
app.post('/setup/connections/use', express.json(), _connectionRoute((b, ip) => { _noTalk(); return connections.use(b.slot, ip); }));
app.post('/setup/connections/remove', express.json(), _connectionRoute((b) => connections.remove(b.slot)));

// Escribe/reemplaza una línea KEY=value en el contenido de un .env — usado
// por /setup/config (todos los campos, reinicia) y /setup/config/live (solo
// los que ya se aplican en caliente, no reinicia).
function setEnvLine(src, key, value) {
  const lines = src.split('\n');
  let found = false;
  const out = lines.map(line => {
    if (line.startsWith(key + '=') || line.startsWith(key + ' =')) {
      found = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!found) {
    if (src && !src.endsWith('\n')) out.push('');
    out.push(`${key}=${value}`);
  }
  return out.join('\n');
}

// Si todavía no hay tarjeta ALSA elegida a mano (ni por Configuración ni por
// una instalación anterior), la busca sola por nombre de driver y la
// persiste — así una instalación nueva no necesita que alguien entre a
// Configuración a buscarla a mano antes de que el mic/parlante funcionen
// (el número de tarjeta varía según qué otro audio tenga la Raspberry, ver
// findHatDevice en lib/audio.js). Nunca pisa una elección ya guardada (solo
// actúa si el campo está vacío) y si no encuentra el HAT (hardware
// distinto, no conectado) no hace nada — el resto del código sigue con el
// fallback de siempre (plughw:0,0) y el desplegable manual de Configuración
// sigue disponible para corregirlo a mano.
async function autoDetectAlsaDevices() {
  const hasMic     = !!getEnvVal('MIC_ALSA_DEVICE');
  const hasSpeaker = !!getEnvVal('SPEAKER_ALSA_DEVICE');
  if (hasMic && hasSpeaker) return;

  const micId     = hasMic     ? null : findHatDevice(await listAlsaDevices());
  const speakerId = hasSpeaker ? null : findHatDevice(await listAlsaPlaybackDevices());
  if (!micId && !speakerId) return;

  const envFile = path.join(__dirname, '.env');
  let content = '';
  try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}
  if (micId)     content = setEnvLine(content, 'MIC_ALSA_DEVICE',     micId);
  if (speakerId) content = setEnvLine(content, 'SPEAKER_ALSA_DEVICE', speakerId);
  require('fs').writeFileSync(envFile, content, 'utf8');

  if (micId)     console.log(`[audio] tarjeta ALSA del mic detectada sola → ${micId}`);
  if (speakerId) console.log(`[audio] tarjeta ALSA del parlante detectada sola → ${speakerId}`);
}

// ─── POST /setup/config — escribir .env y aplicar en caliente ────────────────
// Todos estos campos, BRUMEXA_COLOR incluido, se aplican sin reiniciar el
// proceso (credenciales → ragAuth/ragToken.setCredentials, ganancias/umbral →
// lkSession, mic gain del modo browser → lib/audio, color → leds.setDeviceColor).
app.post('/setup/config', express.json(), async (req, res) => {
  const envFile = path.join(__dirname, '.env');
  const {
    ragApiUrl, deviceId, apiKey, talkThreshold, silenceTimeoutMs, heartbeatIntervalMs, brumexaColor,
    ledBreathePeriodMs, ledHangoverMs, ledOnsetMs, ledOffsetMs, ledIntensity,
    alsaMicDevice, alsaSpeakerDevice,
    micGateEnabled, micGateAttenuationDb, micPrerollMs, vadThreshold,
    notificationSoundsEnabled,
    apSsid, apPass, speakerVolumePct, notificationVolumePct, micVolumePct,
  } = req.body || {};
  // El volumen puede venir en % (la web) o como ganancia.
  let { speakerGain, notificationVolume, micGain } = req.body || {};
  if (Number.isFinite(micVolumePct))          micGain = volume.toGain(micVolumePct, volume.MIC_MAX);
  if (Number.isFinite(speakerVolumePct))      speakerGain = volume.toGain(speakerVolumePct);
  if (Number.isFinite(notificationVolumePct)) notificationVolume = volume.toGain(notificationVolumePct, volume.NOTICE_MAX);

  // Log genérico de qué se pidió cambiar — sin esto, la única forma de saber
  // qué configuración se tocó era mirar el .env a mano. Oculta apiKey/apPass
  // (no queremos esos valores sueltos en los logs).
  const _logBody = { ...req.body };
  if (_logBody.apiKey !== undefined) _logBody.apiKey = '(oculta)';
  if (_logBody.apPass !== undefined) _logBody.apPass = '(oculta)';
  console.log('[setup/config] cambios recibidos:', JSON.stringify(_logBody));

  let content = '';
  try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}

  try {
    // apSsid/apPass se resuelven y VALIDAN acá arriba, antes de tocar el
    // contenido del .env — a diferencia del resto de los campos de este
    // endpoint (siempre válidos, o se ignoran solos si no parsean como
    // número), estos dos pueden rechazarse (SSID > 29 caracteres, contraseña
    // fuera de 8-63). Antes la validación corría DESPUÉS de escribir el
    // archivo: un valor rechazado igual quedaba persistido en el .env — quien
    // lo mandó veía el error en pantalla y pensaba que no había pasado nada,
    // pero el próximo AP de emergencia (reinicio o caída de WiFi real)
    // arrancaba con ese valor inválido guardado y nmcli fallaba al levantarlo.
    let apSsidResult;
    if (apSsid !== undefined) {
      apSsidResult = await setApSsid(apSsid || os.hostname());
    }
    let apPassResult;
    if (apPass !== undefined) {
      apPassResult = await setApPass(apPass);
    }

    if (ragApiUrl  !== undefined) content = setEnvLine(content, 'RAG_API_URL',       ragApiUrl);
    if (deviceId   !== undefined) content = setEnvLine(content, 'BRUMEXA_DEVICE_ID', deviceId);
    if (apiKey     !== undefined) content = setEnvLine(content, 'BRUMEXA_API_KEY',   apiKey);
    if (micGain     !== undefined) content = setEnvLine(content, 'MIC_GAIN',      micGain);
    if (speakerGain !== undefined) content = setEnvLine(content, 'SPEAKER_GAIN',  speakerGain);
    if (talkThreshold !== undefined) content = setEnvLine(content, 'MIC_TALK_THRESHOLD_DBFS', talkThreshold);
    if (silenceTimeoutMs !== undefined) content = setEnvLine(content, 'SILENCE_DISCONNECT_MS', silenceTimeoutMs);
    if (heartbeatIntervalMs !== undefined) content = setEnvLine(content, 'DEVICE_HEARTBEAT_MS', heartbeatIntervalMs);
    if (brumexaColor  !== undefined) content = setEnvLine(content, 'BRUMEXA_COLOR', brumexaColor);
    if (ledBreathePeriodMs !== undefined) content = setEnvLine(content, 'LED_BREATHE_PERIOD_MS', ledBreathePeriodMs);
    if (ledIntensity       !== undefined) content = setEnvLine(content, 'LED_INTENSITY',         ledIntensity);
    if (ledHangoverMs      !== undefined) content = setEnvLine(content, 'LED_HANGOVER_MS',       ledHangoverMs);
    if (ledOnsetMs         !== undefined) content = setEnvLine(content, 'LED_ONSET_MS',          ledOnsetMs);
    if (ledOffsetMs        !== undefined) content = setEnvLine(content, 'LED_OFFSET_MS',         ledOffsetMs);
    if (alsaMicDevice     !== undefined) content = setEnvLine(content, 'MIC_ALSA_DEVICE',     alsaMicDevice);
    if (alsaSpeakerDevice !== undefined) content = setEnvLine(content, 'SPEAKER_ALSA_DEVICE', alsaSpeakerDevice);
    if (micGateEnabled       !== undefined) content = setEnvLine(content, 'MIC_GATE_ENABLED',        micGateEnabled);
    if (micGateAttenuationDb !== undefined) content = setEnvLine(content, 'MIC_GATE_ATTENUATION_DB', micGateAttenuationDb);
    if (vadThreshold        !== undefined) content = setEnvLine(content, 'VAD_SPEECH_THRESHOLD',     vadThreshold);
    if (notificationSoundsEnabled !== undefined) content = setEnvLine(content, 'NOTIFICATION_SOUNDS_ENABLED', notificationSoundsEnabled);
    if (notificationVolume        !== undefined) content = setEnvLine(content, 'NOTIFICATION_VOLUME',         notificationVolume);
    if (micPrerollMs         !== undefined) content = setEnvLine(content, 'MIC_PREROLL_MS',           micPrerollMs);
    // Vacío es un valor válido acá (= "volver a usar el hostname") — se guarda
    // tal cual, no se pisa con un default. Solo si pasó la validación de arriba
    // (apSsidResult.ok) — si se rechazó, no se toca el .env para ese campo.
    if (apSsid !== undefined && apSsidResult.ok) content = setEnvLine(content, 'WIFI_AP_SSID', apSsid);
    // Vacío también es válido acá (= "volver al default de lib/wifi.js"), mismo
    // criterio que apSsid — no se pisa con un default acá. Mismo guard de
    // validación que arriba.
    if (apPass !== undefined && apPassResult.ok) content = setEnvLine(content, 'WIFI_AP_PASS', apPass);

    require('fs').writeFileSync(envFile, content, 'utf8');

    // Aplicar en caliente lo que no necesita reiniciar
    if (ragApiUrl !== undefined || deviceId !== undefined || apiKey !== undefined) {
      _useCredentials({ ragApiUrl, deviceId, apiKey });
    }
    if (micGain !== undefined) {
      const g = parseFloat(micGain);
      if (!isNaN(g)) { setMicGain(g); lkSession.setMicGain(g); }
    }
    if (speakerGain !== undefined) {
      const g = parseFloat(speakerGain);
      if (!isNaN(g)) lkSession.setSpeakerGain(g);
    }
    if (talkThreshold !== undefined) {
      const t = parseFloat(talkThreshold);
      if (!isNaN(t)) { lkSession.setTalkThreshold(t); leds.setSpeakThresholdDbfs(t); }
    }
    if (silenceTimeoutMs !== undefined) {
      const s = parseInt(silenceTimeoutMs, 10);
      if (!isNaN(s)) lkSession.setSilenceTimeout(s);
    }
    if (heartbeatIntervalMs !== undefined) {
      const h = parseInt(heartbeatIntervalMs, 10);
      if (!isNaN(h)) deviceHeartbeat.setIntervalMs(h);
    }
    if (brumexaColor !== undefined) leds.setDeviceColor(brumexaColor);
    if (ledBreathePeriodMs !== undefined) { const v = parseFloat(ledBreathePeriodMs); if (!isNaN(v)) leds.setBreathePeriodMs(v); }
    if (ledIntensity       !== undefined) leds.setIntensity(ledIntensity);
    if (ledHangoverMs      !== undefined) { const v = parseFloat(ledHangoverMs);      if (!isNaN(v)) leds.setHangoverMs(v); }
    if (ledOnsetMs         !== undefined) { const v = parseFloat(ledOnsetMs);         if (!isNaN(v)) leds.setOnsetDurationMs(v); }
    if (ledOffsetMs        !== undefined) { const v = parseFloat(ledOffsetMs);        if (!isNaN(v)) leds.setOffsetDurationMs(v); }
    if (micGateEnabled       !== undefined) lkSession.setMicGateEnabled(micGateEnabled !== 'false' && micGateEnabled !== false);
    if (micGateAttenuationDb !== undefined) { const v = parseFloat(micGateAttenuationDb); if (!isNaN(v)) lkSession.setMicGateAttenuationDb(v); }
    if (vadThreshold         !== undefined) { const v = parseFloat(vadThreshold); if (!isNaN(v)) micGate.setVadThreshold(v); }
    if (notificationSoundsEnabled !== undefined) soundEffects.setSoundsEnabled(notificationSoundsEnabled !== 'false' && notificationSoundsEnabled !== false);
    if (notificationVolume        !== undefined) { const v = parseFloat(notificationVolume); if (!isNaN(v)) soundEffects.setNotificationGain(v); }
    if (micPrerollMs         !== undefined) { const v = parseFloat(micPrerollMs);         if (!isNaN(v)) lkSession.setMicPrerollMs(v); }

    res.json({ ok: true, restarting: false, apSsid: apSsidResult, apPass: apPassResult });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── POST /setup/config/live — persistir en .env SOLO los parámetros que ya
// se aplican en caliente (mic gain, speaker gain, umbral de sensibilidad) sin
// reiniciar el proceso. El valor ya está corriendo (lo aplicó /session/mic-gain,
// /session/speaker-gain o /session/talk-threshold antes de llamar acá) — esto
// solo lo deja como default para el próximo arranque, sin cortar la sesión actual.
app.post('/setup/config/live', express.json(), (req, res) => {
  const envFile = path.join(__dirname, '.env');
  const { micGain, speakerGain, talkThreshold } = req.body || {};
  let content = '';
  try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}

  if (micGain       !== undefined) content = setEnvLine(content, 'MIC_GAIN', micGain);
  if (speakerGain   !== undefined) content = setEnvLine(content, 'SPEAKER_GAIN', speakerGain);
  if (talkThreshold !== undefined) content = setEnvLine(content, 'MIC_TALK_THRESHOLD_DBFS', talkThreshold);

  try {
    require('fs').writeFileSync(envFile, content, 'utf8');
    console.log(`[setup] .env actualizado sin reiniciar → ${JSON.stringify({ micGain, speakerGain, talkThreshold })}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('[setup] ✘ no se pudo escribir .env:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── GET /config/mic-gain — ganancia actual del mic en vivo ──────────────────
app.get('/config/mic-gain', (_req, res) => {
  res.json({ gain: getMicGain() });
});

// ─── POST /config/mic-gain — actualizar ganancia del mic en vivo ──────────────
app.post('/config/mic-gain', express.json(), (req, res) => {
  const gain = parseFloat(req.body?.gain);
  if (isNaN(gain) || gain < 1 || gain > 32) {
    return res.status(400).json({ ok: false, error: 'gain debe ser un número entre 1 y 32' });
  }
  setMicGain(gain);
  res.json({ ok: true, gain: getMicGain() });
});

// ─── POST /record/start — iniciar grabación en la Pi ─────────────────────────
app.post('/record/start', express.json(), async (req, res) => {
  try {
    // IMPORTANTE: hay que esperar a que el monitor idle suelte el dispositivo
    // ALSA antes de abrir uno nuevo — si no, arecord choca con el device
    // todavía ocupado y sale con "terminó inesperadamente" (código != 0).
    await stopMicMonitor();
    const device     = req.body?.device     || 'default';
    const normTarget = parseFloat(req.body?.normTarget);
    const info       = startRecording(device, isNaN(normTarget) ? 0.85 : Math.min(Math.max(normTarget, 0.3), 1.0));
    res.json({ ok: true, ...info });
  } catch (err) {
    res.status(409).json({ ok: false, error: err.message });
  }
});

// ─── POST /record/stop — detener grabación en curso ──────────────────────────
app.post('/record/stop', (_req, res) => {
  try {
    const info = stopRecording();
    startMicMonitor();  // reanudar monitor de mic
    res.json({ ok: true, ...info });
  } catch (err) {
    res.status(409).json({ ok: false, error: err.message });
  }
});

// ─── GET /record/status — estado de la grabación actual ──────────────────────
app.get('/record/status', (_req, res) => {
  res.json(getStatus());
});

// ─── GET /recordings — listar archivos grabados ───────────────────────────────
app.get('/recordings', (_req, res) => {
  res.json({ files: listRecordings() });
});

// ─── POST /record/reserve-browser — reservar nombre para grabación del browser ─
app.post('/record/reserve-browser', (_req, res) => {
  const filename = reserveBrowserFilename();
  res.json({ ok: true, filename });
});

// ─── POST /record/upload — recibir blob WAV del browser ──────────────────────
app.post('/record/upload/:filename', (req, res) => {
  const filename = req.params.filename;
  const chunks   = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    try {
      const buffer = Buffer.concat(chunks);
      const result = saveBrowserRecording(filename, buffer);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });
});

// ─── DELETE /recordings/:file — eliminar grabación ───────────────────────────
app.delete('/recordings/:file', (req, res) => {
  const name = req.params.file.replace(/[^a-zA-Z0-9_\-\.]/g, '');
  try {
    deleteRecording(name);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── GET /recordings/:file — servir archivo de audio (streaming + descarga) ───
app.get('/recordings/:file', (req, res) => {
  const name     = req.params.file.replace(/[^a-zA-Z0-9_\-\.]/g, '');
  const filePath = path.join(RECORDINGS_DIR, name);
  const mime     = name.endsWith('.webm') ? 'audio/webm' : 'audio/wav';

  // sendFile soporta range requests (necesario para que el <audio> del browser funcione bien)
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.sendFile(filePath, { root: '/' }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'Archivo no encontrado' });
  });
});

// ─── Reproducción de grabaciones en la Pi ────────────────────────────────────
const { spawn } = require('child_process');
let _playProc   = null;
let _playResult = null;  // { exitCode, stderr, filename } — resultado del último aplay

// Mata el aplay en curso y espera que realmente muera (máx. 1.5 s)
function killAplay() {
  if (!_playProc) return Promise.resolve();
  const proc = _playProc;
  _playProc  = null;
  const gone = new Promise(r => proc.once('close', r));
  try { proc.kill('SIGTERM'); } catch {}
  // timeout de seguridad: si en 1.5 s no murió, continuamos igual
  return Promise.race([gone, new Promise(r => setTimeout(r, 1500))]);
}

// POST /recordings/play — espera que el aplay previo muera antes de iniciar uno nuevo
app.post('/recordings/play', express.json(), async (req, res) => {
  const { filename, device } = req.body || {};
  const playDevice = device || getEnvVal('SPEAKER_ALSA_DEVICE') || 'brumexa_speaker';
  if (!filename || typeof filename !== 'string') {
    return res.status(400).json({ ok: false, error: 'filename requerido' });
  }
  const safeName = filename.replace(/[^a-zA-Z0-9_\-\. ]/g, '');
  const filePath = path.join(RECORDINGS_DIR, safeName);

  await killAplay(); // espera que el anterior muera
  // Matar cualquier aplay zombi (incluye los de /ws/speaker)
  try { require('child_process').execSync('pkill -9 aplay 2>/dev/null || true', { timeout: 1000 }); } catch {}

  // Verificar que el archivo existe y su tamaño
  try {
    const stat = require('fs').statSync(filePath);
    console.log(`[play] archivo: ${safeName}  size: ${stat.size} B`);
  } catch (err) {
    console.error(`[play] ✘ archivo no encontrado: ${filePath}`);
    return res.status(404).json({ ok: false, error: 'archivo no encontrado' });
  }

  _playResult = null;
  // Sin -v: el meter verboso de aplay imprime seguido por stderr, y cada
  // línea pasa por console.log → lib/log-stream.js la retransmite por
  // /ws/logs a todo el que esté escuchando — puro ruido acá (no se usa
  // para nada), y en la Pi contribuye a que el server tarde en responder
  // otros pedidos HTTP en simultáneo. stderr real (errores de device, etc.)
  // se sigue capturando igual sin -v.
  const proc  = spawn('aplay', ['-D', playDevice, filePath]);
  _playProc   = proc;
  console.log(`[play] ▶ aplay PID ${proc.pid} -D ${playDevice} ${safeName}`);

  let stderrBuf = '';
  proc.stderr.on('data', d => {
    const msg = d.toString().trim();
    if (msg) { console.log('[aplay]', msg); stderrBuf += msg + '\n'; }
  });
  proc.on('error', err => {
    console.error(`[play] ✘ aplay PID ${proc.pid} error:`, err.message);
    if (_playProc === proc) { _playProc = null; _playResult = { exitCode: -1, stderr: err.message, filename: safeName }; }
  });
  proc.on('close', code => {
    console.log(`[play] aplay PID ${proc.pid} exited code ${code}`);
    if (_playProc === proc) {
      _playProc   = null;
      _playResult = { exitCode: code, stderr: stderrBuf.trim(), filename: safeName };
    }
  });

  res.json({ ok: true, filename: safeName, device: playDevice, pid: proc.pid });
});

// GET /diag/audio — diagnóstico del estado de audio en la Pi
app.get('/diag/audio', (_req, res) => {
  const { execSync } = require('child_process');
  const run = (cmd) => {
    try { return execSync(cmd + ' 2>&1', { timeout: 3000, encoding: 'utf8' }).trim(); }
    catch (e) { return `ERR(${e.status ?? '?'}): ${(e.stdout || e.stderr || e.message || '').toString().trim()}`; }
  };
  res.json({
    platform:       process.platform,
    aplay_l:        run('aplay -l'),
    arecord_l:      run('arecord -l'),
    pgrep_aplay:    run('pgrep -a aplay'),
    pgrep_arecord:  run('pgrep -a arecord'),
    amixer_PCM:     run('amixer sget PCM'),
    amixer_Master:  run('amixer sget Master'),
    amixer_controls:run('amixer scontrols'),
    asound_state:   run('cat /proc/asound/cards'),
    mem_total_mb:   Math.round(os.totalmem() / 1024 / 1024),
    mem_free_mb:    Math.round(os.freemem() / 1024 / 1024),
    node_arch:      process.arch,        // arquitectura del build de Node (arm vs arm64)
    os_arch:        run('uname -m'),     // arquitectura real del kernel/OS (armv7l vs aarch64)
  });
});

// GET /diag/leds — por qué no prenden los LEDs (paquete faltante, permisos, etc.)
app.get('/diag/leds', (_req, res) => {
  res.json(leds.getDiagnostics());
});

// GET /diag/processes — top procesos por CPU/RAM ahora mismo, tipo "admin-
// istrador de tareas" chico — para ver de un vistazo qué se está comiendo el
// CPU sin ir a buscar `top`/`ps` por SSH (ver /diagnostico, sección Procesos).
app.get('/diag/processes', (_req, res) => {
  if (process.platform !== 'linux') {
    return res.json({ processes: [], error: 'Solo disponible en la Raspberry (Linux)' });
  }
  // exec (async), NO execSync — /diagnostico pide esto cada 3s, y con
  // execSync cada `ps` congelaba el hilo principal ~60ms (LEDs, audio, todo):
  // confirmado en producción con el monitor de [event-loop], un tildón
  // exacto cada 3s mientras la página estaba abierta.
  require('child_process').exec('ps -eo pid,%cpu,%mem,etime,comm --sort=-%cpu --no-headers', { timeout: 3000, encoding: 'utf8' }, (err, out) => {
    if (err) return res.status(500).json({ processes: [], error: err.message });
    const processes = out.trim().split('\n').slice(0, 10).map(line => {
      const m = line.trim().match(/^(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s+(.+)$/);
      if (!m) return null;
      const [, pid, cpu, mem, etime, comm] = m;
      return { pid: Number(pid), cpu: Number(cpu), mem: Number(mem), etime, comm };
    }).filter(Boolean);
    res.json({ processes });
  });
});

// GET /diag/leds/live — auto-diagnóstico del "se tilda la respiración",
// pensado para pedirse EN EL MOMENTO que se ve algo raro, sin ir a buscar
// pm2 logs a mano por SSH. Junta tres fuentes en una sola respuesta:
//  1. Qué le mandó Node de verdad a la tira, tick a tick (leds.js) — si
//     msSinceLastChange es grande, Node calculó el MISMO color un rato
//     largo (bug real, diagnosticable); si es chico, Node seguía calculando
//     bien y lo que se ve trabado es la tira/hardware en sí, no este código.
//  2. Si el hilo principal de Node se atrasó en algún momento reciente
//     (mismo detector que ya venía avisando por consola, pero acá con
//     historial completo, no solo el último aviso).
//  3. Estado general del sistema (temperatura, throttling, carga de CPU,
//     memoria) — para cruzar contra el momento del tildado.
app.get('/diag/leds/live', async (_req, res) => {
  const system = await getSystemInfo();
  const eventLoopRecentDrift = _eventLoopHistory.filter(e => e.drift > 15);
  res.json({
    render:    leds.getRenderDiagnostics(),
    eventLoop: {
      history:      _eventLoopHistory,
      recentStalls: eventLoopRecentDrift.slice(-20),
      maxDriftMs:   _eventLoopHistory.reduce((max, e) => Math.max(max, e.drift), 0),
    },
    system,
  });
});

// POST /diag/leds/test — verde fijo unos segundos para confirmar a ojo que el
// hardware responde; vuelve solo al estado normal al terminar.
// ─── Estilos de luces (se eligen en /configuracion → Apariencia) ────────────
// Los mismos estilos que anima la tira, para que la página los dibuje en vivo.
app.get('/led-styles.js', (_req, res) => {
  const code = require('fs').readFileSync(path.join(__dirname, 'lib', 'led-styles.js'), 'utf8');
  res.type('application/javascript').set('Cache-Control', 'no-cache')
    .send(`window.LedStyles = (function () { var module = { exports: {} };\n${code}\nreturn module.exports; })();`);
});
app.get('/diag/leds/estilos', (_req, res) => {
  res.json({ ok: true, styles: leds.listStyles(), active: leds.getStyle() });
});
app.post('/diag/leds/estilo', express.json(), (req, res) => {
  const key = String(req.body?.style || '');
  if (!leds.setStyle(key)) return res.status(400).json({ ok: false, error: 'estilo desconocido' });
  // Se guarda en el .env: sobrevive a un reinicio.
  const envFile = path.join(__dirname, '.env');
  try {
    let content = '';
    try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}
    require('fs').writeFileSync(envFile, setEnvLine(content, 'LED_STYLE', key), 'utf8');
  } catch (e) { console.warn('[leds] no se pudo guardar LED_STYLE:', e.message); }
  res.json({ ok: true, style: key });
});
// Ver un estado sin hablarle: dormida | despierta | escucha | piensa | espera | duerme
app.post('/diag/leds/demo', express.json(), (req, res) => {
  if (lkSession.isActive()) return res.status(409).json({ ok: false, error: 'Hay una charla en curso: probá cuando termine.' });
  if (!leds.demo(String(req.body?.state || ''))) return res.status(400).json({ ok: false, error: 'estado desconocido' });
  res.json({ ok: true });
});

app.post('/diag/leds/test', (_req, res) => {
  const ok = leds.test();
  res.json({ ok, error: ok ? null : 'LEDs no configurados — ver /diag/leds' });
});

// POST /diag/leds/preview { color } — aplica un color de carcasa en el
// hardware YA, para ver cómo queda de verdad antes de decidir "Guardar
// color" — NO escribe en .env, es solo probar. Si tocás "Guardar color"
// después, sí persiste (misma función leds.setDeviceColor por dentro).
app.post('/diag/leds/preview', express.json(), (req, res) => {
  const { color } = req.body || {};
  if (typeof color !== 'string') return res.status(400).json({ ok: false, error: 'color inválido' });
  const ok = leds.setDeviceColor(color);
  res.json({ ok, error: ok ? null : `Color desconocido: "${color}"` });
});

// POST /diag/leds/set { h, s, v } — laboratorio de LEDs: pinta un color
// exacto (hue 0-360, sat/val 0-1) en el hardware al toque, moviendo un
// slider. No toca .env ni color-schemes.json, es solo jugar/probar.
app.post('/diag/leds/set', express.json(), (req, res) => {
  const h = Number(req.body?.h), s = Number(req.body?.s), v = Number(req.body?.v);
  if (![h, s, v].every(Number.isFinite)) return res.status(400).json({ ok: false, error: 'h/s/v inválidos' });
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.min(1, Math.max(0, s));
  const val = Math.min(1, Math.max(0, v));
  const { r, g, b } = leds.hsvToRgbStd(hue, sat, val);
  leds.on({ r, g, b });
  res.json({ ok: true, r, g, b });
});

// POST /diag/leds/preview-breathe { h, s } — 2s sin mover los sliders del
// laboratorio → deja de ser un chispazo sólido y pasa a respirar con ese
// color, para ver cómo se ve de verdad en uso normal.
app.post('/diag/leds/preview-breathe', express.json(), (req, res) => {
  const h = Number(req.body?.h), s = Number(req.body?.s);
  if (![h, s].every(Number.isFinite)) return res.status(400).json({ ok: false, error: 'h/s inválidos' });
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.min(1, Math.max(0, s));
  const ok = leds.previewBreathe(hue, sat);
  res.json({ ok, error: ok ? null : 'LEDs no configurados — ver /diag/leds' });
});

// POST /diag/leds/set/exit — sale del laboratorio; restaura el hue/sat del
// color de carcasa REAL (setDeviceColor pisa lo que haya dejado el
// laboratorio) y vuelve a respirar normal.
app.post('/diag/leds/set/exit', (_req, res) => {
  leds.setDeviceColor(leds.getDeviceColor());
  // El estado probado en Luz ("piensa", "habla"…) también termina acá: si no,
  // la tira se quedaba en él hasta la próxima charla.
  if (!lkSession.isActive()) leds.demo('dormida');
  res.json({ ok: true });
});

// POST /recordings/stop-play — mata aplay y espera que muera antes de responder
app.post('/recordings/stop-play', async (_req, res) => {
  if (_playProc) {
    console.log('[play] deteniendo aplay…');
    await killAplay();
    console.log('[play] aplay detenido');
    res.json({ ok: true });
  } else {
    res.json({ ok: false, message: 'Sin reproducción activa' });
  }
});

// GET /recordings/play-status — si aplay sigue corriendo + resultado del último
app.get('/recordings/play-status', (_req, res) => {
  res.json({
    playing:  _playProc !== null,
    result:   _playResult,   // { exitCode, stderr, filename } o null si no hay resultado aún
  });
});


// ─── LiveKit Session (@livekit/rtc-node) ─────────────────────────────────────
//   POST /session/start  → pide token, conecta room, publica mic, escucha agente
//   POST /session/stop   → cierra mic, speaker y room
//   GET  /session/status → estado actual de la sesión
//   POST /session/mic-gain { gain } → ajustar gain del mic en vivo

// ─── Monitor de mic standalone (cuando no hay sesión LiveKit activa) ─────────
let _micMonitor = null;

// Última lectura de nivel de mic — la actualiza tanto el monitor idle (abajo)
// como los eventos 'mic-stats' de lkSession durante una sesión activa.
// Expuesta a /local/status para saber si el mic está captando algo sin tener
// que arrancar una sesión — es la misma señal que ya alimenta los LEDs.
let _micLevel = { level: 0, peak: 0, updatedAt: 0, source: null };

// GET /diag/mic-level — SOLO esto, nada más. /local/status (que también
// trae este dato) corre ~8 comandos de shell síncronos (arecord -l, aplay
// -l, pgrep, vcgencmd, bluetoothctl x2, tail de logs) + un fetch de red a la
// RAG API en CADA llamada — pensado para cargarse una vez en un dashboard
// de diagnóstico, no para sondearlo seguido. El medidor de mic en vivo de
// /diagnostico lo sondea cada 200ms — con /local/status eso eran ~8
// execSync (BLOQUEANTES, cortan el event loop entero de Node — audio,
// LEDs, todo) cinco veces por segundo, sin parar mientras la
// página estuviera abierta. Esta ruta solo lee la variable en memoria que
// ya se actualiza sola — sin spawnear nada.
app.get('/diag/mic-level', (_req, res) => {
  res.json({
    ..._micLevel,
    monitorActive: !!_micMonitor,
    // Estado del gate (lib/mic-speech-gate.js) leído EN VIVO, no cacheado en
    // _micLevel — isVoiceActive()/isSensing() cambian por sus propios timers
    // de hangover, no solo cuando llega una muestra nueva, así que un
    // snapshot tomado en el último write podría estar desactualizado.
    // voiceActive (dinámico, sube/baja con tu voz) — no confundir con
    // micGateEnabled más abajo (interruptor FIJO de configuración).
    voiceActive:               micGate.isVoiceActive(),
    sensing:                   micGate.isSensing(),
    ambientFloorDbfs:          micGate.getAmbientFloorDbfs(),
    effectiveThresholdDbfs:    micGate.getEffectiveThresholdDbfs(),
    calibratedThresholdDbfs:   micGate.getSpeakThresholdDbfs(),
    // Para el panel de "¿qué está pasando ahora?" en /diagnostico — sin
    // esto, voiceActive/sensing por sí solos no alcanzan para saber si de
    // verdad hay algo yendo a LiveKit: durante el monitor idle (sin
    // sesión) el gate igual corre (alimenta el LED), pero no hay ninguna
    // conexión a la que mandarle nada.
    sessionActive:             lkSession.isActive(),
    micGateEnabled:            lkSession.getMicGateEnabled(),
    // Diagnóstico temporal para la puesta a punto del VAD (ver vad-gate.js)
    // — si vadReady es false, mic-speech-gate.js cae al fail-safe (solo
    // volumen, sin pedirle confirmación al VAD), que es indistinguible del
    // comportamiento de antes de este cambio a simple vista.
    vadReady:                  vadGate.isReady(),
    vadScore:                  vadGate.getScore(),
    vadThreshold:              micGate.getVadThreshold(),
    micDetectionMode:          micGate.getDetectionMode(),
  });
});

// GET /diag/vad-history — volcado crudo de los últimos ~20s de scores de
// Silero (ver vad-gate.js), para calibrar umbral/cantidad de bloques con
// datos reales (hablar + golpe en una sola prueba) en vez de a ciegas.
// ?long=1: los últimos 5 min con hora y nivel, para revisar una charla ya terminada.
app.get('/diag/vad-history', (req, res) => {
  if (req.query.long) return res.json({ history: vadGate.getLongHistoryDump() });
  // onsets: cuánto tardó cada arranque de voz y cuánto de eso fue esperar a
  // Silero (ver getOnsetDump en lib/mic-speech-gate.js).
  res.json({ history: vadGate.getHistoryDump(), debug: vadGate.getDebugState(), onsets: micGate.getOnsetDump() });
});

// GET /diag/wakeword-history — cada evaluación del wake word de los últimos
// 60s (score, cuánto tardó el modelo, cada cuánto evalúa de verdad) + las
// últimas detecciones, para la card de /diagnostico. Solo lee memoria.
app.get('/diag/wakeword-history', (_req, res) => {
  res.json({ history: wakewordGate.getHistoryDump(), debug: wakewordGate.getDebugState() });
});

// GET /diag/turns — últimos pases de turno: cuándo calló el parlante y cuándo se abrió el mic.
app.get('/diag/turns', (_req, res) => res.json({ turns: lkSession.getTurns() }));

// GET /diag/calibration-history — todas las corridas guardadas (boot +
// manuales + guiadas), más viejas primero, para graficar la tendencia del
// umbral en /diagnostico. Liviano: solo lee un archivo local, nada de shell.
app.get('/diag/calibration-history', (_req, res) => {
  res.json({ runs: calibrationHistory.readCalibrationHistory(200) });
});

// POST /diag/calibration-history — la calibración guiada (wizard) aplica el
// umbral vía /setup/config (mismo endpoint genérico que el slider manual),
// que NO pasa por runCalibration() ni por acá — así que, a diferencia de la
// calibración de boot y "Recalibrar ahora", nunca quedaba una fila en el
// historial. Esta ruta la agrega aparte, llamada por el wizard justo cuando
// aplicás. measuredAt lo pone el server (no confiar en la hora del
// cliente); triggeredBy queda fijo en 'guided' (no lo manda el cliente) para
// no mezclarlo con los otros dos orígenes por error.
app.post('/diag/calibration-history', express.json(), (req, res) => {
  const { threshold, noiseFloorDbfs, unusualEnvironment } = req.body || {};
  const t = parseFloat(threshold);
  if (isNaN(t)) return res.status(400).json({ ok: false, error: 'threshold inválido' });
  const floor = parseFloat(noiseFloorDbfs);
  calibrationHistory.appendCalibration({
    measuredAt:     Date.now(),
    triggeredBy:    'guided',
    noiseFloorDbfs: isNaN(floor) ? null : Math.round(floor * 10) / 10,
    threshold:      Math.round(t * 10) / 10,
    marginDb:       null, // el wizard no usa un margen fijo como boot/manual — no aplica
    unusualEnvironment: !!unusualEnvironment,
  });
  res.json({ ok: true });
});

function startMicMonitor() {
  // Respeta el toggle "Mic desactivado" de /configuracion — si el usuario
  // lo apagó a mano, nada debe volver a abrir arecord (ni el watchdog de
  // error/disconnect, ni el reanudar tras record/stop), hasta que lo
  // reactive él mismo.
  if (!lkSession.getMicEnabled()) return;
  if (_micMonitor || process.platform !== 'linux') return;
  const MIC = getEnvVal('MIC_ALSA_DEVICE') || 'plughw:0,0';
  const proc = spawn('arecord', ['-D', MIC, '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'raw', '-q']);
  const startedAt = Date.now();
  let peak = 0;
  let last = Date.now();
  vadGate.reset(); // arecord nuevo = stream de audio nuevo, no arrastrar contexto viejo del modelo
  wakewordGate.reset(); // ídem — el wake word ahora también guarda estado entre pedazos (streaming)

  proc.stdout.on('data', chunk => {
    // arecord suele meter un pop/click de inicialización en los primeros
    // milisegundos de un device recién abierto (artefacto de ALSA, no ruido
    // real) — mismo MIC_MONITOR_WARMUP_MS que usa lib/mic-calibration.js,
    // sin esto un simple restart del monitor podía mostrar "vos hablando"
    // en pleno silencio.
    if (Date.now() - startedAt < MIC_MONITOR_WARMUP_MS) return;

    // WAKEWORD — necesita el PCM crudo de cada chunk (no el level, que acá
    // abajo se calcula cada ~100ms), por eso va afuera de ese throttle.
    wakewordGate.feed(chunk);

    // VAD — "¿esto es voz humana?", mismo PCM crudo. Alimenta la
    // probabilidad que lee mic-speech-gate.js para confirmar _active.
    vadGate.feed(chunk);

    // "hey brumexa": la pregunta se graba de acá (el mic ya está caliente).
    questionCapture.feed(chunk);

    // Mismo gain que usa la sesión real de LiveKit (_publishMic en
    // lib/livekit-session.js) — sin esto, el nivel en reposo quedaba fijo a
    // la señal cruda del mic, sin importar qué gain configures.
    const gain = lkSession.getMicGain();
    for (let i = 0; i < chunk.length - 1; i += 2) {
      let s = Math.abs(chunk.readInt16LE(i)) * gain;
      if (s > 32767) s = 32767;
      if (s > peak) peak = s;
    }
    if (Date.now() - last > 100) {
      const level = peak / 32767;
      // Fuera de sesión no hay LiveKit de por medio (no hay audio que
      // gatear), pero el piso de ruido ambiente igual tiene que seguir
      // actualizándose acá — si no, arrancar una sesión justo después de
      // que algo ruidoso empezó (ej. la impresora) heredaría un piso
      // desactualizado hasta que _publishMic lo alcance a corregir solo.
      micGate.feed(level);
      leds.speaking(level);
      _micLevel = { level, peak, updatedAt: Date.now(), source: 'idle-monitor' };
      peak = 0;
      last = Date.now();
    }
  });
  // Antes: proc.on('error', () => {}) no hacía nada. Si arecord fallaba al
  // abrir el device (ej. "device or resource busy" — una carrera típica
  // justo después de que la sesión anterior soltó el mic) o moría por
  // cualquier otro motivo, _micMonitor quedaba apuntando a un proceso
  // muerto para siempre: monitorActive seguía reportando true en
  // /diag/mic-level, pero ningún chunk volvía a llegar — ni al wake word,
  // ni al nivel de /diagnostico — en silencio total, sin ningún log.
  // Confirmado en producción: ~6 minutos de audio congelado con
  // "monitorActive":true. Mismo patrón que el fix de _busy en
  // wakeword-gate.js — limpiar el estado y reintentar, no tragarse el error.
  const onDown = (reason) => {
    if (_micMonitor !== proc) return; // ya se limpió por otra vía (stop manual, sesión que arrancó, etc.)
    _micMonitor = null;
    console.warn(`[mic-monitor] ✘ se cayó (${reason}) — reintentando en 2s`);
    setTimeout(() => {
      if (!_micMonitor && !lkSession.isActive()) startMicMonitor();
    }, 2000);
  };
  proc.on('error', e => onDown(`error: ${e.message}`));
  proc.on('close', code => onDown(`exit code=${code}`));

  _micMonitor = proc;
  console.log('[mic-monitor] iniciado');
}

function stopMicMonitor() {
  if (!_micMonitor) return Promise.resolve();
  const proc = _micMonitor;
  _micMonitor = null;
  console.log('[mic-monitor] detenido');
  const gone = new Promise(r => proc.once('close', r));
  try { proc.kill('SIGTERM'); } catch {}
  return Promise.race([gone, new Promise(r => setTimeout(r, 800))]);
}

// ─── Calibración de ruido ambiente ───────────────────────────────────────────
// La orquestación (medir + aplicar + persistir + LEDs + historial) vive en
// lib/calibration.js — acá solo se instancia con sus dependencias (mismo
// patrón que ya usa setupConfiguracion() más abajo). runCalibration/
// getLastCalibration/runBootCalibrationIfNeeded quedan como variables
// normales de este archivo, así el resto de server.js (y lib/configuracion.js,
// que las recibe inyectadas) no tiene que cambiar cómo las usa.
const { runCalibration, getLastCalibration, runBootCalibrationIfNeeded } = createCalibrationRunner({
  lkSession, leds, getEnvVal, setEnvLine,
  envFile: path.join(__dirname, '.env'),
  startMicMonitor, stopMicMonitor,
});

// Si pedir el token o conectar a LiveKit se cuelga (red lenta, backend que
// no responde nunca en vez de fallar rápido), antes se quedaba en
// "conectando" para siempre — ni error, ni vuelta a reposo. 30s es tiempo
// de sobra para un pedido de token + conexión normal.
const CONNECT_TIMEOUT_MS = 30000;

// Un fallo puntual (backend con un hipo, red que titubeó) no debería mandar
// derecho al rojo de error — reintentar una vez más suele alcanzar. Recién
// si los 2 intentos fallan se muestra el error de verdad.
const MAX_CONNECT_ATTEMPTS = 2;
const RETRY_DELAY_MS = 800;

function _withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function _connectOnce({ micDevice, speakerDevice, listenFirst }) {
  const { token, roomName, serverUrl: url, errorEtag, phraseEtags } = await _withTimeout(
    requestRoomToken({ listenFirst }), CONNECT_TIMEOUT_MS, 'Timeout pidiendo token (30s)'
  );
  localGreeting.noteEtags(phraseEtags || { error: errorEtag });
  lastKnownLivekitUrl = url;
  latencyMarks.mark('startup.tokenOk');

  await _withTimeout(
    // listenFirst: el mic lo tiene el monitor grabando la pregunta; se publica después.
    lkSession.start({ token, url, roomName, micDevice, speakerDevice, listenFirst: !!listenFirst, publishMic: !listenFirst }),
    CONNECT_TIMEOUT_MS, 'Timeout conectando a LiveKit (30s)'
  );

  return { status: lkSession.getStatus(), url, roomName };
}

// Cronómetro de mano para acorralar bloqueos puntuales en el tramo
// detección→conectando (ver instrumentación de execSync/writeFileSync más
// arriba — esto es lo mismo pero para el camino específico de arrancar una
// sesión, que no pasa por ninguna de esas dos cosas). Solo loguea pasos que
// de verdad tardaron algo.
function _stepTimer(label) {
  let last = process.hrtime.bigint();
  return function step(stepLabel) {
    const now = process.hrtime.bigint();
    const ms = Number(now - last) / 1e6;
    last = now;
    if (ms > 8) console.warn(`[startSession] "${label}" → "${stepLabel}" tardó ${ms.toFixed(1)}ms`);
  };
}

// ─── startSession(): la misma lógica que corría inline en POST /session/start,
// separada para más claridad — hoy la usa solo esa ruta HTTP ────────────────
async function startSession({ micDevice, speakerDevice, listenFirst = false }) {
  if (lkSession.isActive()) {
    const err = new Error('Sesión ya activa');
    err.sessionActive = true;
    throw err;
  }

  const step = _stepTimer('inicio');
  latencyMarks.mark('startup.sessionStart');

  // Frenar el monitor de mic ambiente ANTES de mostrar el cometa: si sigue
  // vivo durante el pedido de token (red, puede tardar), cualquier ruido
  // ambiente dispara leds.speaking() y pisa la animación de "conectando" con
  // ámbar. Frenarlo acá además le da más margen a ALSA para quedar libre
  // antes de que lkSession tome el mic más abajo.
  // Con "hey brumexa" (listenFirst) no: el monitor sigue grabando tu pregunta
  // y las luces quedan en "escuchando".
  if (!listenFirst) await stopMicMonitor();
  step('stopMicMonitor');
  _agentConfirmed = false;
  if (!listenFirst) leds.connecting();  // pulso de carga mientras se pide token y conecta a LiveKit — se mantiene durante los reintentos, sin cortes visuales
  step('leds.connecting');

  let lastError;
  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt++) {
    try {
      // OJO: _connectOnce espera de red (fetch a RAG API + LiveKit) — un
      // tiempo largo acá es esperar, no bloquear. Por eso no se lo mide con
      // step() como a lo de arriba (daría falsos positivos todo el tiempo).
      const r = await _connectOnce({ micDevice, speakerDevice, listenFirst });
      // Te dormiste antes de que terminara de conectar: cortar sin ruido.
      if (listenFirst && _listen.cancelled) { _listen.silentEnd = true; await lkSession.stop('no-question'); }
      return r;
    } catch (e) {
      lastError = e;
      console.warn(`[session/start] intento ${attempt}/${MAX_CONNECT_ATTEMPTS} falló:`, e.message);
      // Si el intento fallido alcanzó a dejar la sesión a medio armar, hay
      // que soltarla antes de reintentar — lkSession.start() rechaza de
      // nuevo si ya está "activa".
      if (lkSession.isActive()) { try { await lkSession.stop('retry'); } catch {} }
      if (attempt < MAX_CONNECT_ATTEMPTS) await _sleep(RETRY_DELAY_MS);
    }
  }

  // Los MAX_CONNECT_ATTEMPTS intentos fallaron — sin esto, un fallo acá
  // (token rechazado, timeout, lo que sea) dejaba las luces en "conectando"
  // para siempre y el mic idle nunca se reanudaba — visto en producción de
  // verdad, no es hipotético. La luz queda en "sin servidor" (_failLight).
  startMicMonitor();
  // Se avisa siempre, aunque todavía no hayas preguntado nada.
  _listenReset();
  _failLight();
  _sayConnectionError();
  throw lastError;
}

// Frase de error con la voz del agente (grabada). Hay dos: sin internet, o hay
// internet pero no responde el servidor o el agente (esa se edita en el admin).
// Una sola vez por corte (2026-11-11). Si la siguen
// llamando sin conexión, solo se pone roja. Se rearma cuando la conexión vuelve
// a andar (una charla que conecta, o la API que vuelve a responder).
// Luz de "no pude": roja si falta el Wi-Fi; si no, la misma morada de "sin
// servidor", que queda hasta que Brumexa vuelva a contestar.
function _failLight() {
  if (_offlineReason() === 'wifi') leds.brumexaError(4000);
  else leds.answerFailed();
}
let _connErrorSaid = false;
function _connectionWorks() { _connErrorSaid = false; }
async function _sayConnectionError({ agentDown = false } = {}) {
  if (onboarding.isActive()) return;   // durante el onboarding habla solo el onboarding
  if (_connErrorSaid) { console.log('[greeting] sin conexión: la frase ya se dijo en este corte, solo luces rojas'); return; }
  _connErrorSaid = true;
  // agentDown: el propio agente avisó que no puede, así que internet hay.
  const offline = !agentDown && (_offlineReason() === 'wifi' || !(await hasInternet()));
  const phrase = (offline && localGreeting.next('offline')) || localGreeting.next('error');
  if (!phrase) { _connErrorSaid = false; return; }
  const speakerDevice = getEnvVal('SPEAKER_ALSA_DEVICE') || 'brumexa_speaker';
  console.log(`[greeting] ${offline ? 'sin internet' : 'no responde el servidor o el agente'} → "${phrase.text}"`);
  lkSession.playChime(_scalePcm(phrase.pcm, _voiceGain(phrase.pcm)), speakerDevice);
}
// Toda frase grabada (errores y onboarding) suena al volumen de la voz del agente.
const _voiceGain = (pcm) => lkSession.getSpeakerGain() * agentLevel.matchGain(pcm);
voicePrompts.setGain(_voiceGain);

// ─── WAKEWORD: "hey brumexa" estilo Alexa ────────────────────────────────────
// Al oírlo se pone a escuchar YA (luces de escuchando, sin ningún sonido) y se
// conecta de fondo. Lo que preguntás mientras tanto lo graba el monitor del
// mic, que ya está andando (lib/question-capture.js); apenas el agente está,
// la pregunta se le manda de golpe (lkSession.sendQuestion) y recién ahí se
// abre el mic de la sesión para las repreguntas. Si no decís nada en
// QUESTION_WAIT_MS, se vuelve a dormir en silencio.
//   _listen.phase: 'listening' (grabando) | 'thinking' (esperando la respuesta) | null
//   _listen.streamP: la pregunta va en vivo (promesa del stream abierto, o null si falló)
const _listen = { phase: null, question: null, cancelled: false, silentEnd: false, streamP: null };
function _listenReset() {
  questionCapture.cancel();
  lkSession.setCapturing(false);
  _listen.phase = null; _listen.question = null; _listen.cancelled = false; _listen.streamP = null; _listen.warm = false; _listen.greet = false; _listen.asked = false;
}

// Pregunta en vivo (2026-11-09): apenas el agente está, se le manda lo
// grabado hasta ahora y, de ahí en más, cada pedazo del mic a medida que
// hablás. Al terminar solo falta cerrar el stream: el agente ya tiene casi
// todo y pide la respuesta enseguida (antes se mandaba todo junto al final:
// 0,4–1,6 s más por la red de la Pi). Si todavía conecta, se graba como siempre.
function _startQuestionStream() {
  if (_listen.phase !== 'listening' || _listen.streamP || !questionCapture.isActive() || !(_agentConfirmed || lkSession.isAgentReady()) || !lkSession.isActive()) return;
  const gain = lkSession.getMicGain();
  _listen.streamP = lkSession.openQuestionStream(questionCapture.RATE).then(st => {
    // Sincrónico a propósito: tap() y el primer write en el mismo tick, así
    // ningún chunk nuevo se adelanta a lo ya grabado.
    const sofar = questionCapture.tap(chunk => { st.write(_scalePcm(chunk, gain)).catch(() => {}); });
    if (sofar) { st.write(_scalePcm(sofar, gain)).catch(() => {}); st.tapped = true; console.log(`[wake] pregunta en vivo: ${(sofar.length / 32000).toFixed(1)} s grabados de golpe, el resto mientras hablás`); }
    return st;
  }).catch(e => { console.warn('[wake] no se pudo abrir la pregunta en vivo (va completa al final):', e.message); return null; });
}

// Terminaste de preguntar y la pregunta iba en vivo: cerrar el stream.
async function _finishQuestionStream(raw) {
  const st = await _listen.streamP;
  if (!st) { _listen.question = raw; return _sendQuestionWhenReady(); }
  try {
    if (!st.tapped) await st.write(_scalePcm(raw, lkSession.getMicGain()));   // se abrió justo cuando terminabas
    await st.close();
    _questionDelivered(raw);
  } catch (e) {
    console.warn('[wake] no se pudo cerrar la pregunta en vivo:', e.message);
    if (_listen.phase === 'thinking') { _listen.phase = null; leds.idle(); }
  }
}

// La pregunta llegó al agente: se mide y el mic pasa a la sesión (repreguntas).
function _questionDelivered(raw) {
  latencyMarks.mark(_listen.warm ? 'piVoiceSent' : 'startup.questionSent');
  _listen.asked = true;
  let peak = 0;
  for (let i = 0; i + 1 < raw.length; i += 2) { const a = Math.abs(raw.readInt16LE(i)); if (a > peak) peak = a; }
  peak = Math.min(32767, peak * lkSession.getMicGain());
  console.log(`[wake] pregunta mandada al agente (${(raw.length / 32000).toFixed(1)} s, ganancia ×${lkSession.getMicGain()}, pico ${(20 * Math.log10(Math.max(peak, 1) / 32767)).toFixed(1)} dBFS)`);
  // Destello corto: "ya te escuché". Va recién acá, con la pregunta ya mandada,
  // para que el mic no lo grabe. Al decir "Hey Brumexa" no suena nada a propósito.
  const heard = soundEffects.buildChimePcm('pregunta.wav', lkSession.getSpeakerFormat());
  if (heard) lkSession.playChime(heard);
  // Mientras habla el agente, el mic se mutea solo.
  stopMicMonitor()
    .then(() => lkSession.publishMic())
    .catch(e => console.warn('[wake] publishMic:', e.message));
}

// "Hey Brumexa" solo, sin pregunta: el agente saluda (lo dice el LLM) y
// la charla sigue normal con el mic de la sesión. Si todavía conecta, se
// saluda apenas el agente está (agent-ready / agent-audio).
function _greetWhenReady() {
  if (!_listen.greet || !(_agentConfirmed || lkSession.isAgentReady()) || !lkSession.isActive()) return;
  _listen.greet = false;
  const lp = lkSession.room?.localParticipant;
  if (!lp) return;
  lp.sendText('{}', { topic: 'brumexa.greet' })
    .then(() => { console.log('[wake] le pedí al agente que salude'); _listen.asked = true; return stopMicMonitor(); })
    .then(() => lkSession.publishMic())
    .catch(e => { console.warn('[wake] no se pudo pedir el saludo:', e.message); if (_listen.phase === 'thinking') { _listen.phase = null; leds.idle(); } });
}

// La pregunta ya está grabada y el agente ya está: se manda.
function _sendQuestionWhenReady() {
  if (!_listen.question || !(_agentConfirmed || lkSession.isAgentReady()) || !lkSession.isActive()) return;
  // El monitor graba el audio crudo: se le aplica la misma ganancia del mic
  // que usa la sesión (_publishMic). Sin esto la pregunta llegaba ~12 dB más
  // baja (micGain 4) y OpenAI la transcribía vacía.
  const raw = _listen.question;
  _listen.question = null;
  lkSession.sendQuestion(_scalePcm(raw, lkSession.getMicGain()), questionCapture.RATE)
    .then(() => _questionDelivered(raw))
    .catch(e => {
      console.warn('[wake] no se pudo mandar la pregunta:', e.message);
      if (_listen.phase === 'thinking') { _listen.phase = null; leds.idle(); }
    });
}

// "hey brumexa" sin Wi-Fi o con el servidor caído (ya lo sabemos por los
// chequeos de fondo): avisar al toque con la frase de error, una vez por
// wake, sin escuchar ni intentar conectar. Sin Wi-Fi, además reintenta la red
// ya (si vuelve, suena el aviso de Wi-Fi conectado y podés volver a llamarla).
let _offlineWakeUntil = 0;
function _offlineReason() {
  const net = getWifiNetworkHealth();
  if (net === 'disconnected' || net === 'connecting' || net === 'ap') return 'wifi';
  if (DEVICE_CONFIGURED && !serverHealth.isUp()) return 'server';
  return null;
}
function _wakeOffline(reason) {
  if (Date.now() < _offlineWakeUntil) return;   // ya está avisando / reintentando
  _offlineWakeUntil = Date.now() + 5000;
  console.log(`[wake] sin ${reason === 'wifi' ? 'Wi-Fi' : 'servidor'} → aviso de error`);
  if (reason === 'wifi') leds.brumexaError(4000);
  else leds.answerFailed();
  _sayConnectionError();
  if (reason === 'wifi') reconnectWifiNow().catch(e => console.warn('[wake] reintento Wi-Fi:', e.message));
}

function _onWake({ forceOffline } = {}) {
  // Las frases del onboarding dicen "hey Brumexa": si el mic la oyó a ella
  // misma (pasó el 2026-12-19: "listo" abrió una charla sola), se ignora.
  if (!forceOffline && voicePrompts.heardItself()) { console.log('[wake] "hey Brumexa" de su propia voz (frase del onboarding) → ignorado'); return; }
  // Onboarding en curso (real o dev): "hey Brumexa" lo atiende el onboarding
  // (arranca la bienvenida o recuerda qué hacer). Nunca abre una charla: no
  // hay red, y reintentar el Wi-Fi bajaría el AP del celular.
  if (onboarding.onWake()) return;
  if (lkSession.isActive() || questionCapture.isActive()) return;
  const offline = forceOffline || _offlineReason();
  // Sala pre-conectada (sin agente): se llama al agente, sin armar sala.
  const pre = !offline && lkSession.isPreconnected();
  // Ventana caliente: la sala y el agente siguen de la charla anterior.
  const warm = !pre && !lkSession.isPreconnected() && lkSession.isWarm() && lkSession.resume();
  if (!warm && offline) return _wakeOffline(offline);
  if (!warm) latencyMarks.mark('startup.wake');
  const micDevice     = getEnvVal('MIC_ALSA_DEVICE')     || 'plughw:0,0';
  const speakerDevice = getEnvVal('SPEAKER_ALSA_DEVICE') || 'brumexa_speaker';
  _listenReset();
  _listen.phase = 'listening';
  _listen.silentEnd = false;
  _listen.warm = warm;
  leds.listening();
  questionCapture.start({
    waitMs:       parseInt(getEnvVal('QUESTION_WAIT_MS') || '6000', 10) || 6000,
    endSilenceMs: parseInt(getEnvVal('QUESTION_END_SILENCE_MS') || '800', 10) || 800,
    // En caliente no hay arranque: las marcas van al turno (Latencia las muestra igual).
    onSpeech: () => latencyMarks.mark(warm ? 'piVoiceStart' : 'startup.questionStart', warm ? (micGate.getLastOnsetStartAt() || Date.now()) : Date.now()),
    onDone: (pcm) => {
      lkSession.setCapturing(false);
      latencyMarks.mark(warm ? 'piVoiceEnd' : 'startup.questionEnd', warm ? micGate.getLastVoiceAt() : Date.now());
      _listen.phase = 'thinking';
      leds.thinking();
      if (_listen.streamP) _finishQuestionStream(pcm);
      else { _listen.question = pcm; _sendQuestionWhenReady(); }
    },
    // Dijiste solo "Hey Brumexa": te saluda y sigue la charla (antes se
    // volvía a dormir callada y parecía que no te había oído).
    onNoSpeech: () => {
      console.log('[wake] dijiste solo "Hey Brumexa": te saluda');
      lkSession.setCapturing(false);
      _listen.phase = 'thinking';
      _listen.greet = true;
      leds.thinking();
      _greetWhenReady();
    },
  });
  lkSession.setCapturing(true);
  // En caliente el agente ya está: la pregunta va en vivo desde ya.
  if (warm) return _startQuestionStream();
  if (pre) { _agentConfirmed = false; latencyMarks.mark('startup.sessionStart'); lkSession.summon(); return; }
  startSession({ micDevice, speakerDevice, listenFirst: true }).catch(e => console.warn('[wakeword-gate] startSession:', e.message));
}

// ─── Sala pre-conectada ─────────────────────────────────────────────────────
// Sin charla, la Pi queda adentro de una sala sin agente: con "hey brumexa"
// solo falta llamar al agente (antes había que pedir token + entrar a la sala,
// 1–6 s). Se arma al arrancar y después de cada charla. PRECONNECT=false la apaga.
let _preTimer = null;
let _preBusy = false;
function _schedulePreconnect(ms = 2000) {
  if (getEnvVal('PRECONNECT') === 'false' || !DEVICE_CONFIGURED) return;
  clearTimeout(_preTimer);
  _preTimer = setTimeout(_preconnect, ms);
}
async function _preconnect() {
  if (_preBusy) return;
  // Ocupada (charla, ventana caliente, grabando) u otra cosa en curso: al terminar se vuelve a llamar.
  if (lkSession.isActive() || lkSession.isWarm() || questionCapture.isActive() || lkSession.getStatus().isReconnecting) return;
  if (onboarding.isActive() || _offlineReason()) return _schedulePreconnect(15000);
  _preBusy = true;
  const server = ragAuth.getStatus().ragApiUrl;
  const moved = () => ragAuth.getStatus().ragApiUrl !== server;   // cambió de servidor a mitad de camino
  try {
    const { token, roomName, serverUrl: url } = await _withTimeout(requestRoomToken({ listenFirst: true, preconnect: true }), CONNECT_TIMEOUT_MS, 'Timeout pidiendo token (30s)');
    lastKnownLivekitUrl = url;
    // Te llamaron mientras pedía el token: esa charla arranca por su cuenta.
    if (lkSession.isActive() || lkSession.isWarm() || questionCapture.isActive()) return;
    if (moved()) return _schedulePreconnect(1000);
    await _withTimeout(lkSession.start({
      token, url, roomName, preconnect: true, listenFirst: true, publishMic: false,
      micDevice: getEnvVal('MIC_ALSA_DEVICE') || 'plughw:0,0',
      speakerDevice: getEnvVal('SPEAKER_ALSA_DEVICE') || 'brumexa_speaker',
    }), CONNECT_TIMEOUT_MS, 'Timeout conectando a LiveKit (30s)');
    if (moved() && lkSession.isPreconnected()) return void lkSession.stop('restart').catch(() => {});
    // Renovar la sala cada tanto (el token dura 1 h).
    clearTimeout(_preTimer);
    _preTimer = setTimeout(() => { if (lkSession.isPreconnected()) lkSession.stop('preconnect-refresh').catch(() => {}); }, 45 * 60 * 1000);
  } catch (e) {
    console.warn('[preconnect] no se pudo pre-conectar:', e.message);
    if (lkSession.isPreconnected()) await lkSession.stop('preconnect-failed').catch(() => {});
    _schedulePreconnect(15000);
  } finally {
    _preBusy = false;
  }
}
setTimeout(() => _schedulePreconnect(0), 6000);
wakewordGate.onWake(() => _onWake());

// Para probar la ventana caliente sin esperar el corte por silencio.
app.post('/diag/rest', (_req, res) => {
  if (lkSession.getStatus().status !== 'connected') return res.json({ ok: false, status: lkSession.getStatus().status });
  lkSession.rest('diag').catch(() => {});
  res.json({ ok: true });
});

// Para probar el "hey brumexa" sin hablar: POST /diag/wake (?offline=wifi|server
// simula estar sin red / sin servidor).
app.post('/diag/wake', (req, res) => {
  const off = req.query.offline;
  _onWake({ forceOffline: off === 'wifi' || off === 'server' ? off : null });
  res.json({ ok: true, offline: off || null });
});

// Mismo volumen que la voz del agente (speakerGain), con clipping.
function _scalePcm(pcm, gain) {
  if (gain === 1) return pcm;
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * gain))), i);
  }
  return out;
}

// Saludo: se trae al arrancar y al cambiar negocio/dispositivo. Si se edita
// en el admin, el token de la próxima charla avisa (greetingEtag) y se baja
// al terminarla — no hay consultas periódicas.
localGreeting.load();
setTimeout(() => localGreeting.refresh(), 5000);
lkSession.on('disconnected', () => setTimeout(() => localGreeting.refreshIfStale(), 3000));

let _sessionConnectedAt = 0;

// El mic de la sesión arranca a publicar apenas conecta la SALA (ver
// _publishMic en lib/livekit-session.js), bastante antes de saber si el
// agente va a aparecer. Sin este freno, ruido ambiente cruzando el umbral
// disparaba leds.speaking() (ámbar) y pisaba el cometa durante toda la
// espera al agente — incluido cada reintento de auto-reconnect, donde
// _sessionConnectedAt se resetea de nuevo y el gate de 2s expira rápido.
// Solo se habilita una vez que 'agent-audio' confirma que el agente
// realmente está — se apaga otra vez al arrancar una sesión nueva o al
// entrar a un ciclo de reintento.
let _agentConfirmed = false;
lkSession.on('mic-stats',     ({ peak, dbfs }) => {
  const level = peak / 32767;
  _micLevel = { level, peak, updatedAt: Date.now(), source: 'session' };
  _sessionLight(level);
});
// En plena charla tu luz entra con la primera palabra: apenas se oye voz, sin
// esperar al próximo mic-stats ni a la confirmación que necesita el audio.
function _sessionLight(level) {
  if (_agentConfirmed && Date.now() - _sessionConnectedAt > 2000) leds.speaking(level, true);
}
micGate.onHeard((level) => { if (lkSession.getStatus().micActive) _sessionLight(level); });
// Luces según el estado nativo del agente (ver 'agent-state' en livekit-session):
//   thinking  → piensa (también en las repreguntas, no solo en la primera)
//   speaking  → se queda en "piensa" hasta que el audio suena de verdad en la
//               Pi (~0,5 s después); en las pausas queda su luz, tenue
//   listening → te toca, recién cuando el mic se abre de verdad (ver _turnPending)
// Mientras la Pi graba la primera pregunta ("hey brumexa") o está en reposo,
// manda ella: el agente todavía no sabe que estás hablando.
// Te despediste ("chau"): el agente avisa por brumexa.end. Se espera a que la
// despedida termine de sonar en el parlante y se cierra igual que en el corte
// por silencio (exhala, suena "desconectado", queda la ventana caliente).
lkSession.on('agent-end', () => {
  const t0 = Date.now();
  const tick = setInterval(() => {
    if (!lkSession.isActive()) return clearInterval(tick);
    if (lkSession.isSpeakerBusy() && Date.now() - t0 < 10000) return;
    clearInterval(tick);
    console.log('[lk-session-evt] te despediste: cierro la charla');
    lkSession.rest('goodbye').catch(() => {});
  }, 200);
});
// Brumexa terminó y falta que se abra el mic: la luz de "te toca" sale en ese
// momento, ni antes (se perdía lo que decías) ni después.
let _turnPending = false;
lkSession.on('agent-state', (state) => {
  _turnPending = state === 'listening';
  if (_listen.phase || !lkSession.isActive()) {
    console.log(`[luces] agente ${state} → sin cambio (${_listen.phase ? 'todavía escuchando la pregunta' : 'sin charla'})`);
    return;
  }
  console.log(`[luces] agente ${state} → ${{ thinking: 'piensa', speaking: 'piensa hasta que suena, después sigue la voz', listening: 'te toca apenas se abra el mic' }[state] || 'sin cambio'} (estilo ${leds.getStyle()})`);
  if (state === 'thinking') leds.thinking();
  else if (state === 'speaking') leds.answering();
});
lkSession.on('speaker-stats', ({ peak }) => {
  if (peak / 32767 > 0.03 && lkSession.isActive()) leds.answerOk();   // contestó: anda de nuevo
  // El log ya lo hace lib/livekit-session.js — acá solo sincronizamos el LED
  // (verde) con el volumen real de la voz del agente, mismo patrón que 'mic-stats'.
  // "hey brumexa": la respuesta empezó a sonar → se termina el "pensando".
  if (_listen.phase === 'thinking' && peak / 32767 > 0.03) { _listen.phase = null; leds.answering(); }
});
// Las luces de "Brumexa habla" siguen la voz cuando SUENA, no cuando llega a
// la Pi (el audio espera hasta ~1 s en la cola del parlante): se muestrea el
// volumen alineado a la reproducción cada 50 ms.
setInterval(() => {
  if (!lkSession.isActive()) { _turnPending = false; return; }
  if (_turnPending && !_listen.phase && !lkSession.isSpeakerBusy()) {
    _turnPending = false;
    console.log('[luces] te toca (mic abierto)');
    leds.yourTurn(lkSession.getSilenceTimeout());
  }
  leds.agentSpeaking(lkSession.speakerPeakAt(Date.now(), 120));
}, 50);
// Preguntaste y el agente está, pero no contesta (OpenAI sin saldo o caído):
// se cierra la charla con la frase de error, en vez de dormirse callada. La
// sala se cierra del todo para que la próxima vez arranque un agente nuevo.
const ANSWER_TIMEOUT_MS = parseInt(getEnvVal('ANSWER_TIMEOUT_MS') || '12000', 10) || 12000;
const answerWatch = createAnswerWatch();
// El agente avisó que no va a poder contestar: no tiene sentido esperar los 12 s.
// Igual te deja terminar de preguntar. Vale hasta la próxima charla, que prueba de cero.
let _agentDown = false;
lkSession.on('agent-down', () => { _agentDown = true; console.warn('[wake] el agente avisó que no puede contestar'); });
lkSession.on('connected',  () => { _agentDown = false; });
setInterval(() => {
  const first = _listen.phase === 'thinking' && _listen.asked;
  const again = !_listen.phase && _agentState === 'thinking';
  const waiting = lkSession.isActive() && !lkSession.isTeamWaiting() && (first || again);
  const limitMs = _agentDown ? 0 : answerLimitMs(ANSWER_TIMEOUT_MS, lkSession.getSilenceTimeout());
  if (!answerWatch.feed({ at: Date.now(), waiting, sounding: lkSession.isSpeakerBusy(), limitMs })) return;
  console.warn(_agentDown ? '[wake] el agente no puede contestar → aviso de error' : `[wake] el agente está pero no contestó en ${limitMs / 1000} s → aviso de error`);
  _connErrorSaid = false;   // le hablaron y no hubo respuesta: se avisa siempre
  lkSession.stop('no-answer').catch(() => {});
}, 250);

// Hablaste y no reaccionó: que pida que repitas (ver lib/missed-speech.js).
const missedSpeech = createMissedSpeech();
micGate.onDoubt(() => missedSpeech.doubt(Date.now()));
setInterval(() => {
  const talking = lkSession.isActive() && !_listen.phase && !lkSession.isTeamWaiting();
  micGate.setDoubtfulVoice(talking);
  if (!talking) { missedSpeech.reset(); return; }
  if (!missedSpeech.feed({ at: Date.now(), voice: micGate.isVoiceActive(), thinking: _agentState === 'thinking', sounding: lkSession.isSpeakerBusy() })) return;
  const lp = lkSession.room?.localParticipant;
  if (!lp) return;
  console.log('[voz] oí que hablabas pero no se entendió → le pido que repitas');
  lp.sendText('{}', { topic: 'brumexa.missed' }).catch((e) => console.warn('[voz] no se pudo pedir que repitas:', e.message));
}, 250);

// 'connected' es solo la SALA (room.connect() resuelto) — el agente puede
// tardar hasta AGENT_DETECT_TIMEOUT_MS más en aparecer (o ni aparecer, y
// disparar un reintento). El cometa tiene que seguir hasta la conexión
// FINAL con el agente, así que acá no se toca el LED — solo se libera el
// monitor de mic idle para que lkSession pueda tomar el mic.
// Con "hey brumexa" el monitor sigue: está grabando tu pregunta (se para al mandarla).
lkSession.on('connected',     () => { if (!_listen.phase) stopMicMonitor(); _sessionConnectedAt = Date.now(); });
// Recién acá el agente confirmó que está — ya sea porque se suscribió justo
// ahora (TrackSubscribed) o porque ya estaba en la sala al conectar. Este es
// el momento real de "conectado" para el usuario, así que el LED pasa a
// idle acá, no en el 'connected' de arriba. El sonido solo suena en el
// FLANCO (primera confirmación tras conectar o reconectar) — sin el chequeo
// de _agentConfirmed, sonaría de nuevo cada vez que este evento se repite
// dentro de una sesión ya confirmada (ver el comentario de _agentConfirmed
// más arriba).
// El agente avisó que ya puede recibir la pregunta: mandarla sin esperar a oírlo.
lkSession.on('agent-ready', () => {
  _greetWhenReady();
  _sendQuestionWhenReady();
  _startQuestionStream();
});
lkSession.on('agent-audio',   () => {
  const yaEstabaConfirmado = _agentConfirmed;
  _agentConfirmed = true;
  _connectionWorks();
  // Escuchando / pensando ("hey brumexa"): las luces siguen en ese estado.
  if (!_listen.phase) leds.waiting(lkSession.getSilenceTimeout());
  // Sin chime de "conectado": con "hey brumexa" se conecta en silencio.
  void yaEstabaConfirmado;
  // Si la pregunta ya estaba grabada, sale ahora; si todavía hablás, va en vivo.
  _greetWhenReady();
  _sendQuestionWhenReady();
  _startQuestionStream();
});
lkSession.on('error', e => {
  console.error('[lk-session-evt] error:', e.message);
  if (lkSession.getStatus().status !== 'error') leds.brumexaError(4000);   // parlante o mic
  else if (!_preBusy) _failLight();                                        // no pudo conectar (la pre-conexión falla callada)
  startMicMonitor();
});
// _isReconnecting en lkSession vuelve a false apenas la SALA reconecta
// (room.connect() de start() resuelto), no cuando el agente confirma — así
// que este evento es la única señal de "arrancó un nuevo intento" que llega
// ANTES de esa ventana ciega. Sin resetear _agentConfirmed acá, el mic-stats
// del reintento podía volver a mostrar ámbar por ruido ambiente incluso con
// el agente todavía sin responder.
lkSession.on('reconnecting',  () => { _agentConfirmed = false; });
// Si esto es parte de un ciclo de auto-reconexión (agente no respondió →
// lkSession.stop()+start() por su cuenta, ver _triggerReconnect en
// lib/livekit-session.js), NO es un disconnect real — el cometa tiene que
// seguir (no volver a idle) y el monitor de mic idle NO debe reanudarse
// (si lo hace, vuelve el falso "vos → hablando" por ruido ambiente que ya
// arreglamos, pisando el cometa).
// La charla terminó pero la sala queda caliente (ver rest() en livekit-session):
// para vos es como antes (exhala, suena "desconectado", vuelve a escuchar
// "hey brumexa"), solo que la próxima vez contesta sin armar sala nueva.
let _restingRoom = false;
// Se borra al volver a conectar (no en 'idle': la sala caída pasa por idle antes de avisar).
lkSession.on('status', st => { if (st === 'connected' || st === 'connecting') _restingRoom = false; });
lkSession.on('resting', ({ reason }) => {
  _restingRoom = true;
  _listenReset();
  startMicMonitor();
  if (reason === 'no-question') return;
  leds.sleep();
  try { soundEffects.playSound('livekit_desconectado.wav'); } catch (e) { console.warn('[lk-session-evt] playSound desconectado:', e.message); }
});
lkSession.on('disconnected',  d => {
  // Se cerró la sala pre-conectada (renovación, red, sala nueva encima): sin avisos.
  if (d.preconnect) {
    if (typeof d.reason === 'number') { if (d.reason !== 1) lkSession.stop('preconnect-dropped').catch(() => {}); return; }
    if (!lkSession.isActive()) _schedulePreconnect(3000);
    return;
  }
  // Terminó una charla (o su ventana caliente): volver a pre-conectar.
  if (!lkSession.getStatus().isReconnecting) _schedulePreconnect(2000);
  // Fin de la ventana caliente (o sala nueva encima): ya se avisó al entrar en reposo.
  if (d.reason === 'warm-timeout' || d.reason === 'restart') { _restingRoom = false; _listenReset(); startMicMonitor(); return; }
  console.log('[lk-session-evt] disconnected:', d.reason);
  if (lkSession.getStatus().isReconnecting) {
    if (!_listen.phase) leds.connecting();   // preguntando: sigue "te escucha" / "piensa", el reintento no se nota
    return;
  }
  // La sala avisa con un número (DisconnectReason de LiveKit); stop() avisa
  // después con su propio motivo (texto). 1 = lo cerramos nosotros: el aviso
  // que cuenta es el de stop(), no hacer nada dos veces.
  if (typeof d.reason === 'number') {
    if (d.reason === 1) return;
    // Se cayó estando en reposo: nadie estaba hablando, no hay nada que avisar.
    if (_restingRoom) { lkSession.stop('warm-timeout').catch(() => {}); return; }
    // Se cayó la sala en medio de la charla (red, servidor): limpiar y avisar.
    console.warn(`[lk-session-evt] la charla se cortó sola (motivo ${d.reason}) → aviso de error`);
    lkSession.stop('dropped').catch(() => {});
    return;
  }
  if (d.reason === 'retry') return;   // intento fallido de startSession: avisa startSession al final
  if (d.reason === 'dropped' || d.reason === 'no-answer') {
    _listenReset();
    _failLight();
    startMicMonitor();
    _sayConnectionError({ agentDown: d.reason === 'no-answer' && _agentDown });
    return;
  }
  // "hey brumexa" sin pregunta: se vuelve a dormir sin ningún sonido.
  const silent = _listen.silentEnd;
  _listen.silentEnd = false;
  _listenReset();
  // Fin de la charla: Brumexa exhala y se duerme (luces) + sonido de
  // "desconectado". Para cuando llega este evento, stop() ya cerró el aplay
  // del agente, así que playSound() (su propio aplay) es seguro.
  if (!silent) leds.sleep();
  startMicMonitor();
  if (silent) return;
  try { soundEffects.playSound('livekit_desconectado.wav'); } catch (e) { console.warn('[lk-session-evt] playSound desconectado:', e.message); }
});
// Se agotaron los reintentos (agente inalcanzable) — señal clara de error
// en vez de caer en idle como si todo estuviera bien.
lkSession.on('agent-dead',    () => {
  _listenReset();
  _listen.silentEnd = true;   // el stop() que sigue no suena "desconectado": acá va la frase de error
  _failLight();
  startMicMonitor();
  // agent-dead llega ANTES de que lkSession se cierre (y el cierre mata el
  // aplay): la frase espera a que termine de cerrarse, hasta 5 s.
  const t0 = Date.now();
  const tick = setInterval(() => {
    // Status pasa a idle antes de matar aplay: esperar las dos cosas.
    if ((!lkSession.isActive() && !lkSession.aplayProc) || Date.now() - t0 > 5000) { clearInterval(tick); _sayConnectionError(); }
  }, 200);
});

app.post('/session/start', express.json(), async (req, res) => {
  const reqId = Math.random().toString(36).slice(2, 7);
  const t0 = Date.now();
  console.log(`\n[session/start:${reqId}] ▶ BEGIN`);
  try {
    const micDevice     = req.body?.micDevice     || getEnvVal('MIC_ALSA_DEVICE')     || 'plughw:0,0';
    const speakerDevice = req.body?.speakerDevice || getEnvVal('SPEAKER_ALSA_DEVICE') || 'brumexa_speaker';
    console.log(`[session/start:${reqId}]   mic=${micDevice}  speaker=${speakerDevice}`);

    const result = await startSession({ micDevice, speakerDevice });

    console.log(`[session/start:${reqId}] ✔ DONE  total=${Date.now()-t0}ms`);
    res.json({ ok: true, ...result });

  } catch (err) {
    if (err.sessionActive) {
      console.warn(`[session/start:${reqId}] ⚠ sesión ya activa — status=${JSON.stringify(lkSession.getStatus())}`);
      return res.status(409).json({ ok: false, error: err.message, status: lkSession.getStatus() });
    }
    console.error(`[session/start:${reqId}] ✘ FAIL  total=${Date.now()-t0}ms  ${err.message}`);
    if (err.stack) console.error(err.stack);
    _failLight();
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/session/stop', async (_req, res) => {
  try {
    await lkSession.stop();
    res.json({ ok: true, status: lkSession.getStatus() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/session/status', (_req, res) => {
  res.json(lkSession.getStatus());
});

// ─── GET /panel/status — lo que muestra la tarjeta grande del Panel ─────────
// Una sola foto para "ver cómo está Brumexa": estado en palabras, color real
// de la tira, Wi-Fi, servidor, última charla y versión.
app.get('/panel/status', async (_req, res) => {
  const health = await require('./lib/device-health').snapshot();
  const offline = _offlineReason();
  const talking = lkSession.isActive() || questionCapture.isActive() || !!_listen.phase;
  const state = offline === 'wifi' ? 'no-wifi'
    : offline === 'server' ? 'no-server'
    : talking ? 'talking'
    : leds.hasAnswerFailed() ? 'no-answer'
    : getWifiNetworkHealth() === 'weak' ? 'weak-wifi'
    : 'ready';
  const last = leds.getRenderDiagnostics().lastRender;
  res.json({
    state,
    led: last ? { r: last.r, g: last.g, b: last.b } : null,
    serverUp: serverHealth.isUp(),
    version: require('./lib/device-health').version(),
    ...health,
  });
});

// ─── GET /panel/live — lo mínimo para el orbe de Inicio ─────────────────────
// Se pide 4 veces por segundo mientras Inicio está abierto: solo lee memoria.
//   phase: sleep | connecting | listen | think | speak
//   voice: hay voz tuya confirmada (se está mandando) · mic/spk: nivel 0..1
//   led: lo que muestra la tira (el orbe hace lo mismo)
let _agentState = null;
lkSession.on('agent-state', (s) => { _agentState = s; });
lkSession.on('disconnected', () => { _agentState = null; });
app.get('/panel/live', (_req, res) => {
  const now = Date.now();
  const st = lkSession.getStatus();
  const inCall = lkSession.isActive();
  const spk = inCall ? lkSession.speakerPeakAt(now, 150) : 0;
  const mic = now - _micLevel.updatedAt < 1000 ? _micLevel.level : 0;
  let phase = 'sleep';
  if (st.status === 'connecting' || st.isReconnecting) phase = 'connecting';
  else if (inCall && (spk > 0.03 || lkSession.isSpeakerBusy())) phase = 'speak';
  else if (_listen.phase === 'thinking' || (inCall && _agentState === 'thinking')) phase = 'think';
  else if (inCall || _listen.phase === 'listening') phase = 'listen';
  res.json({
    phase,
    voice: micGate.isVoiceActive(),
    mic: Math.round(mic * 1000) / 1000,
    spk: Math.round(spk * 1000) / 1000,
    micEnabled: st.micEnabled,
    offline: _offlineReason(),
    answerFailed: leds.hasAnswerFailed(),
    led: leds.getMoment(),
  });
});

// ─── GET /session/diag — estado detallado del pipeline de audio en la Pi ─────
app.get('/session/diag', (_req, res) => {
  const status = lkSession.getStatus();
  const { execSync } = require('child_process');
  const run = cmd => { try { return execSync(cmd, { timeout: 2000, encoding: 'utf8' }).trim(); } catch { return null; } };
  res.json({
    ...status,
    arecordRunning: status.micActive,
    aplayRunning:   status.speakerActive,
    arecordPid:     lkSession.arecordProc?.pid || null,
    aplayPid:       lkSession.aplayProc?.pid   || null,
    // Procesos ALSA activos en el sistema
    alsaProcs: process.platform === 'linux' ? run('pgrep -a arecord ; pgrep -a aplay') : null,
    // Nivel de captura ALSA
    alsaCapture: process.platform === 'linux' ? run('amixer sget Capture 2>/dev/null || amixer sget Mic 2>/dev/null') : null,
  });
});

app.post('/session/mic-gain', express.json(), (req, res) => {
  const g = parseFloat(req.body?.gain);
  if (isNaN(g)) return res.status(400).json({ ok: false, error: 'gain inválido' });
  const ok = lkSession.setMicGain(g);
  res.json({ ok, gain: lkSession.getMicGain() });
});

// ─── POST /session/speaker-gain — volumen de la voz del agente, en vivo ──────
app.post('/session/speaker-gain', express.json(), (req, res) => {
  const g = parseFloat(req.body?.gain);
  if (isNaN(g)) return res.status(400).json({ ok: false, error: 'gain inválido' });
  const ok = lkSession.setSpeakerGain(g);
  res.json({ ok, gain: lkSession.getSpeakerGain() });
});

// ─── POST /session/talk-threshold — umbral (dBFS) de voz, conectado a AMBOS: ─
// el texto del log en consola ("empezó/dejó de hablar") Y el LED (corta el
// breathing y pasa a "hablando"). Un solo umbral, un solo slider.
//
// También persiste en .env (MIC_TALK_THRESHOLD_DBFS) — antes solo aplicaba
// en vivo (en memoria) y nunca se guardaba, así que cualquier reinicio del
// server (una actualización, "Reiniciar Brumexa", o el propio proceso
// cayéndose) volvía al valor viejo guardado — se sentía como "cambio el
// umbral y no me actualiza nada", cuando en realidad SÍ se aplicaba, solo
// que no sobrevivía. Mismo campo que ya persiste /setup/config/live.
app.post('/session/talk-threshold', express.json(), (req, res) => {
  const t = parseFloat(req.body?.threshold);
  if (isNaN(t)) return res.status(400).json({ ok: false, error: 'threshold inválido' });
  const ok = lkSession.setTalkThreshold(t) && leds.setSpeakThresholdDbfs(t);
  if (ok) {
    try {
      const envFile = path.join(__dirname, '.env');
      let content = '';
      try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}
      content = setEnvLine(content, 'MIC_TALK_THRESHOLD_DBFS', t.toFixed(1));
      require('fs').writeFileSync(envFile, content, 'utf8');
    } catch (e) {
      console.warn('[session] no se pudo persistir talk-threshold en .env:', e.message);
    }
  }
  res.json({ ok, threshold: lkSession.getTalkThreshold(), ledThreshold: leds.getSpeakThresholdDbfs() });
});

// ─── POST /terminal/run — ejecutar comando en la Pi ──────────────────────────
app.post('/terminal/run', express.json(), (req, res) => {
  const { command } = req.body || {};
  if (!command || typeof command !== 'string') {
    return res.status(400).json({ ok: false, output: 'Comando inválido' });
  }

  // Bloquear comandos destructivos
  const blocked = /rm\s+-rf\s+\/|mkfs|dd\s+if=|shutdown|reboot|halt|>\s*\/dev\/sd/i;
  if (blocked.test(command)) {
    return res.status(403).json({ ok: false, output: 'Comando bloqueado por seguridad' });
  }

  const { exec } = require('child_process');
  const start = Date.now();
  console.log(`[terminal] $ ${command}`);

  exec(command, { timeout: 15000, shell: true, cwd: process.cwd() }, (err, stdout, stderr) => {
    const ms     = Date.now() - start;
    const output = (stdout + stderr).trim() || '(sin output)';
    console.log(`[terminal] done (${ms}ms) exit=${err?.code ?? 0}`);
    res.json({ ok: !err || err.code === 0, output, exitCode: err?.code ?? 0, ms });
  });
});

// ─── Inicio ───────────────────────────────────────────────────────────────────
// Usamos http.createServer para que el WebSocket de audio comparta el mismo puerto
const httpServer = http.createServer(app);
setupAudio(app, httpServer, { '/ws/logs': handleLogsWsConnection });
setupWifi(app);

// Bienvenida de primer uso (ver lib/onboarding.js). checkServices: qué tiene
// que andar para dar el onboarding por terminado.
onboarding.setup(app, {
  checkServices: async () => {
    if (!DEVICE_CONFIGURED) return { ok: false, detail: 'not_provisioned' };
    const url = ragAuth.getStatus().ragApiUrl || process.env.RAG_API_URL || 'http://localhost:4000';
    try {
      const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) return { ok: false, detail: 'api_down' };
    } catch { return { ok: false, detail: 'api_down' }; }
    try { await ragAuth.ensureAuth(); } catch { return { ok: false, detail: 'auth_failed' }; }
    leds.setServerHealth(true);
    deviceHeartbeat.nudge();
    setTimeout(() => localGreeting.refresh(), 1000);
    // ¿El negocio ya cargó sus datos? (false → el onboarding avisa que faltan)
    return { ok: true, businessData: await businessData.check() };
  },
});
setupLocalDebug(app, {
  getWifiStatus: getWifiStatusAsync,
  lkSession,
  getMicLevel: () => ({ ..._micLevel, monitorActive: !!_micMonitor }),
  getRecorderStatus: getStatus,
  getRagAuthStatus: ragAuth.getStatus,
  getDeviceConfig: () => ({
    tokenConfigured: DEVICE_CONFIGURED,
    livekitUrl:      lastKnownLivekitUrl,
    // Último resultado del sondeo de fondo (startLivekitHealthPoll, cada
    // 20s) — no dispara un fetch de red nuevo por cada carga de /local.
    livekitHealth:   _lastLivekitHealth,
  }),
});
const { requestUpdate, cancelUpdate } = setupConfiguracion(app, { lkSession, ragAuth, requestRoomToken, runCalibration, getLastCalibration, getEnvVal, leds, startMicMonitor, stopMicMonitor });
// Recién actualizada (lib/configuracion.js deja data/just-updated.json antes de
// reiniciar): sonido de "lista" + cometa de festejo, para que se note que
// volvió con la versión nueva.
function _celebrateIfJustUpdated() {
  const fs = require('fs');
  const marker = path.join(__dirname, 'data', 'just-updated.json');
  if (!fs.existsSync(marker)) return;
  try { fs.unlinkSync(marker); } catch { /* que no festeje dos veces */ }
  console.log('[update] arrancó con la versión nueva → festejo');
  setTimeout(() => {
    try { leds.calibrationDone(true); } catch {}
    try { soundEffects.playReadySound(); } catch {}
  }, 2500);
}

// Admin → actualización a distancia (llega por el latido) y estado de la Pi
// para el admin (versión, Wi-Fi, último error, última charla).
require('./lib/remote-update').init({
  requestUpdate,
  cancelUpdate,
  isBusy: () => lkSession.isActive() || questionCapture.isActive() || !!_listen.phase,
});
// Cada cambio de etapa (tomó el pedido, instalando, falló…) sale en un latido ya.
require('./lib/remote-update').onChange(() => deviceHeartbeat.nudge());
require('./lib/device-health').init({
  lkSession, getWifiStatus: getWifiStatusAsync, getNetworkHealth: getWifiNetworkHealth,
  getControl: () => ({ volumen: volume.toPct(lkSession.getSpeakerGain()), luces: Math.round(leds.getIntensity() * 100), tranquilo: require('./lib/device-commands').isQuiet() }),
});

// Comandos del agente durante la charla (lib/device-commands.js): volumen,
// luces y estado. El volumen va en %, la misma escala que la web (lib/volume.js).
function _saveEnv(key, value) {
  const envFile = path.join(__dirname, '.env');
  try {
    let content = '';
    try { content = require('fs').readFileSync(envFile, 'utf8'); } catch {}
    require('fs').writeFileSync(envFile, setEnvLine(content, key, value), 'utf8');
  } catch (e) { console.warn(`[comando] no se pudo guardar ${key}:`, e.message); }
}
require('./lib/device-commands').configure({
  pinHash: () => getEnvVal('STAFF_PIN_HASH') || null,   // modo encargado (se lee en vivo)
  getVolume: () => volume.toPct(lkSession.getSpeakerGain()),
  setVolume: (p) => {
    const g = volume.toGain(p);
    lkSession.setSpeakerGain(g);
    _saveEnv('SPEAKER_GAIN', g);
  },
  getLight: () => Math.round(leds.getIntensity() * 100),
  setLight: (p) => { leds.setIntensity(p / 100); _saveEnv('LED_INTENSITY', p / 100); },
  status: async () => {
    const w = await getWifiStatusAsync().catch(() => ({}));
    let tempC = null;
    try { tempC = Math.round(parseInt(require('fs').readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8'), 10) / 1000); } catch {}
    return {
      wifi: w.connectedSSID ? { red: w.connectedSSID, señal: w.signal != null ? `${w.signal}%` : null, salud: getWifiNetworkHealth() } : { red: null },
      temperaturaC: tempC,
      encendidaHaceMin: Math.round(require('os').uptime() / 60),
      volumen: volume.toPct(lkSession.getSpeakerGain()),
      luces: Math.round(leds.getIntensity() * 100),
      version: String(require('./lib/device-health').version() || '').slice(0, 7),
    };
  },
});

// Lo mismo desde el admin, por el latido (lib/remote-commands.js).
const RESTART_DELAY_MS = 3000;   // tiempo para contarle a la API que ya va
require('./lib/remote-commands').configure({
  run: (code, value) => require('./lib/device-commands').remote(code, value),
  isBusy: () => lkSession.isActive() || questionCapture.isActive() || !!_listen.phase,
  ring: () => {
    leds.calibrationDone(true);
    soundEffects.playReadySound();
    return { ok: true, sonido: soundEffects.getSoundsEnabled() };
  },
  restart: () => {
    if (process.platform !== 'linux') return { ok: false, error: 'Solo se puede en la Raspberry' };
    setTimeout(() => process.exit(0), RESTART_DELAY_MS);   // pm2 la levanta, igual que /configuracion/restart
    return { ok: true };
  },
});

// Dónde está el admin, para los accesos de Inicio (null hasta el primer latido).
app.get('/panel/admin', (_req, res) => res.json({ admin: deviceHeartbeat.getAdmin() }));

// PIN del modo encargado, desde Sistema › Modo encargado. Nunca se devuelve
// ni se loguea: solo si hay uno puesto. Vacío = sin PIN (nadie cambia nada).
app.get('/setup/staff-pin', (_req, res) => res.json({ configured: !!getEnvVal('STAFF_PIN_HASH') }));
app.post('/setup/staff-pin', express.json(), (req, res) => {
  const pin = String(req.body?.pin ?? '').trim();
  if (pin && !/^\d{4,8}$/.test(pin)) return res.status(400).json({ ok: false, error: 'El PIN tiene que ser de 4 a 8 números.' });
  _saveEnv('STAFF_PIN_HASH', pin ? require('./lib/device-commands').hashPin(pin) : '');
  console.log(`[comando] PIN de encargado ${pin ? 'cambiado' : 'borrado'} desde la web`);
  res.json({ ok: true, configured: !!pin });
});
setupSystemFixes(app);

// Antes esto dependía de "fuser -k", un binario externo (paquete psmisc)
// que puede no estar instalado en la Pi -- si fallaba, reintentaba en
// silencio para siempre sin decir por qué, y el único síntoma visible era
// que nunca aparecía la línea final "Brumexa-Edge corriendo en...".
//
// Ahora busca el PID que tiene el puerto directamente con "ss" (siempre
// disponible) y lo mata desde Node mismo (sin depender de fuser). Casi
// siempre es un "npm run brumexa" viejo que quedó huérfano de una terminal
// que se cerró sin Ctrl+C — mismo usuario, así que este proceso SÍ tiene
// permiso de matarlo sin sudo. Si es de otro usuario (ej. quedó algo
// corriendo como root), avisa y se rinde rápido en vez de reintentar 5 veces.
let _eaddrinuseAttempts = 0;
const EADDRINUSE_MAX_ATTEMPTS = 2;

// IMPORTANTE: solo devuelve un PID si el proceso que tiene el puerto es
// literalmente "node" — nunca matamos otra cosa. Un intento anterior mataba
// lo que fuera que tuviera el puerto, y una vez terminó matando el proceso
// sshd-session que sostenía el propio túnel SSH del usuario, cortándole la
// conexión. Mejor no liberar el puerto que arriesgar matar algo ajeno.
function _findPortHolderPid(port) {
  const { execSync } = require('child_process');
  try {
    const out = execSync(`ss -tlnp sport = :${port}`, { encoding: 'utf8', timeout: 3000 });
    const line = out.split('\n').find(l => /users:\(\("node/.test(l));
    if (!line) return null;
    const m = line.match(/pid=(\d+)/);
    return m ? parseInt(m[1], 10) : null;
  } catch {
    return null;
  }
}

httpServer.on('error', err => {
  if (err.code !== 'EADDRINUSE') {
    console.error(`[boot] ✘ Error inesperado al levantar el server: ${err.message}`);
    return;
  }

  _eaddrinuseAttempts++;
  console.error(`\n⚠ Puerto ${PORT} ya está ocupado por otro proceso (intento ${_eaddrinuseAttempts}/${EADDRINUSE_MAX_ATTEMPTS}).`);

  if (_eaddrinuseAttempts > EADDRINUSE_MAX_ATTEMPTS) {
    console.error(
      `❌ No se pudo liberar el puerto ${PORT} — me rindo.\n` +
      `   Buscá quién lo tiene con: sudo ss -tlnp | grep ${PORT}\n` +
      `   Y matalo con: sudo kill -9 <PID>\n`
    );
    process.exit(1);
  }

  const pid = _findPortHolderPid(PORT);
  if (!pid) {
    console.error(`   → Lo que tiene el puerto no es un proceso "node" (o "ss" no está disponible) — no lo toco. Reintentando en 1s por si se libera solo…`);
  } else {
    try {
      process.kill(pid, 'SIGKILL');
      console.error(`   → Maté el proceso viejo (PID ${pid}) que tenía el puerto tomado. Reintentando en 1s…`);
    } catch (killErr) {
      console.error(
        `   → El puerto lo tiene el PID ${pid}, pero no pude matarlo (${killErr.code === 'EPERM' ? 'permiso denegado — es de otro usuario, hace falta sudo' : killErr.message}).\n` +
        `      Si es de otro usuario: sudo kill -9 ${pid}`
      );
    }
  }
  setTimeout(() => httpServer.listen(PORT), 1000);
});

httpServer.listen(PORT, async () => {
  console.log(`\n  Brumexa-Edge corriendo en → http://localhost:${PORT}`);
  console.log(`  RAG API                 → ${process.env.RAG_API_URL || 'http://localhost:4000'}`);
  console.log(`  Device                  → ${DEVICE_CONFIGURED ? `✔ ${process.env.BRUMEXA_DEVICE_ID}` : '(no configurado)'}`);
  console.log(`  Versión                 → ${(require('./lib/device-health').version() || '(sin git)').slice(0, 7)}`);
  console.log(`  Setup WiFi              → http://localhost:${PORT}/setup\n`);

  if (DEVICE_CONFIGURED) {
    ragAuth.initAuth();
    deviceHeartbeat.start(); // "estoy online" para el admin, cada 30 s
    // Servidor caído al arrancar o después: luces de "sin servidor" y, cuando
    // vuelve, se re-autentica y baja la frase de error sola (ver lib/server-health.js).
    serverHealth.start({
      getUrl: () => ragAuth.getStatus().ragApiUrl || process.env.RAG_API_URL || 'http://localhost:4000',
      onChange: (up) => {
        leds.setServerHealth(up);
        if (up) {
          _connectionWorks();
          ragAuth.ensureAuth().catch(e => console.warn('[server] login al volver:', e.message));
          setTimeout(() => localGreeting.refresh(), 1000);
        }
      },
    });
  }

  // Arranca ya mismo, no solo si hay sesión — así /local muestra latencia al
  // servidor LiveKit aunque nadie haya apretado "Conectar" todavía (una vez
  // que /token trajo la URL real por primera vez).
  startLivekitHealthPoll();

  // ACÁ, no antes — scripts/boot.js (systemd, corre ANTES que PM2/server.js)
  // tiene su PROPIO leds.init() y se queda con el GPIO/DMA del NeoPixel
  // hasta que detecta que este puerto ya está escuchando (recién ahí suelta
  // y hace process.exit()). Si este leds.init() corriera antes de que
  // httpServer esté escuchando, los dos procesos pelearían por el mismo
  // GPIO al mismo tiempo. Ver scripts/boot.js para el detalle del handoff.
  leds.init();
  // Unidad nueva / volver a la bienvenida: "cargando" ya, sin respiración en el medio.
  if (onboarding.willWelcome()) leds.onboarding('loading');
  _celebrateIfJustUpdated();

  // En Linux: maximizar el gain de captura ALSA (Capture/Mic/ADC → 100% cap)
  // Así el mic anda aunque no se haya abierto nunca la UI de grabación.
  // Va ANTES de calibrar — la calibración tiene que medir con el mismo gain
  // de ALSA que se va a usar después, si no el piso medido no vale.
  if (process.platform === 'linux') {
    // Antes de tocar gain o calibrar — si no hay tarjeta ALSA elegida
    // todavía, la busca sola (ver autoDetectAlsaDevices arriba) para que
    // calibración y el resto del arranque ya usen el dispositivo correcto.
    // await de verdad (no fire-and-forget): autoDetectAlsaDevices ahora es
    // async (arecord/aplay via exec, no execSync) — boostCaptureGain() de
    // abajo necesita que la tarjeta ya esté resuelta en .env ANTES de
    // correr, si no actuaría sobre el dispositivo viejo/default.
    await autoDetectAlsaDevices();

    console.log('[boot] Maximizando gain de captura ALSA…');
    boostCaptureGain();

    // Mide ciego (blinks + 4s de silencio asumido) SOLO si es la primera
    // vez que este dispositivo arranca sin ningún umbral guardado — ver el
    // comentario grande en lib/calibration.js (runBootCalibrationIfNeeded).
    runBootCalibrationIfNeeded();
  }

  // Si estamos en Linux y no hay WiFi configurado → activar AP (LEDs vuelven
  // a respiración normal si el AP quedó activo; rojo fijo solo si ni el AP
  // pudo levantarse)
  const onboardingBoot = onboarding.boot().catch(e => console.warn('[onboarding] boot:', e.message));
  if (process.platform === 'linux') {
    autoStartAP().then(async () => {
      const st = await getWifiStatusAsync();
      if (!st.connectedSSID) leds.setNetworkHealth(st.apActive ? 'ap' : 'disconnected');
      await onboardingBoot;
      onboarding.afterNetwork(st);
    });
    // Monitor continuo — a diferencia del chequeo de arriba (una sola vez al
    // boot), esto detecta caídas de señal/conexión que pasan después.
    startHealthMonitor();
  }
});

process.on('SIGTERM', () => { leds.cleanup(); process.exit(0); });
process.on('SIGINT',  () => { leds.cleanup(); process.exit(0); });
