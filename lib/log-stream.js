'use strict';

/**
 * lib/log-stream.js
 *
 * Reenvía TODO lo que la app ya loguea con console.log/warn/error a quien
 * esté escuchando por WebSocket (/ws/logs), en tiempo real — sin tocar
 * ninguno de los cientos de console.log() ya existentes en el proyecto
 * (leds.js, livekit-session.js, terminal, etc.): se interceptan los tres
 * métodos UNA sola vez acá. Sigue escribiendo a stdout/stderr como siempre
 * (PM2 lo sigue viendo igual) — esto solo AGREGA un segundo destino, no
 * reemplaza nada. Mucho más liviano que el polling anterior de /local (leía
 * y parseaba el archivo de PM2 cada 6s): acá es solo un append en memoria +
 * un send a los sockets ya conectados, nada de I/O de disco.
 */

const util = require('util');
const { createRepeatFilter } = require('./log-repeat');

const RING_SIZE = 300; // líneas que le mandamos a un cliente que recién conecta, para no arrancar en blanco
const ring = [];
const clients = new Set();

// ─── Panel "WiFi" del visor /logs ─────────────────────────────────────────────
// Mismo WebSocket (/ws/logs), mismo mecanismo de ring buffer que el panel de
// servidor de arriba, pero alimentado por lib/wifi.js (_logDebug) en vez de
// por console.log/warn/error — separado en su propio ring + campo `source`
// para que el navegador los pinte en un panel aparte sin mezclarse con el
// resto del log del servidor. wifiRing arranca sembrado con las últimas
// líneas del archivo persistente (logs/wifi-debug.log, ver seedWifiRing en
// wifi.js) para no arrancar en blanco tras un reinicio — después de eso
// crece en vivo igual que `ring`.
const WIFI_RING_SIZE = 300;
const wifiRing = [];

function _stringify(a) {
  if (typeof a === 'string') return a;
  try { return JSON.stringify(a); } catch { return String(a); }
}

// ─── Colores ANSI para la terminal (SSH / pm2 logs) ──────────────────────────
// Antes cada console.log salía en blanco y liso, sin hora — para entender
// "¿esto pasó hace 2 segundos o hace 10 minutos?" o "¿esto es la Pi (mic,
// WiFi, LEDs) o el servidor remoto (rag-api, LiveKit)?" había que leer cada
// línea con atención. Acá se le suma, SIN tocar ninguno de los cientos de
// console.log() ya escritos: hora con milisegundos siempre, más color según
// de qué se trata la línea (mismos emojis/prefijos que el código ya usaba
// para loguear, solo que ahora también pintan).
const C = {
  reset: '\x1b[0m', dim: '\x1b[2m',
  gray: '\x1b[90m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m',
};

// Etapa del flujo de voz con LiveKit — separa de un vistazo "mandando audio
// tuyo" (📤/🎤, arrancó en _publishMic de lib/livekit-session.js) de
// "recibiendo audio del agente" (🔊/🤖, _consumeRemoteAudio) de "esperando/
// conectando" (🔗 al abrir la sala, ⏲ watchdog del agente) — que es
// justamente lo que se pidió poder distinguir mientras se sigue el log en
// vivo por SSH.
const STAGE_TX   = /📤|🎤.*publicad/;
const STAGE_RX   = /🔊|🤖|frame del agente/;
const STAGE_WAIT = /🔗|⏲|conectando|reintentando conexión|Watchdog armado/;

// Hitos — los momentos que importan al seguir el log en vivo (empezaste a
// hablar, se detectó la wake word, LiveKit conectó…), para resaltarlos en
// /logs y poder filtrar "solo hitos" entre todo el ruido. Mismo criterio
// que las etapas de arriba: por los emojis/textos que el código ya loguea.
const EVENTS = [
  ['voice-on',     /🗣️ \[voz\]/],
  ['voice-off',    /🤫 \[voz\]/],
  ['voice-reject', /🚫 \[voz\]/],
  ['wake',         /"(?:ei brúmexa|Hey Brumexa)" detectado/],
  ['session-up',   /✅ LiveKit → conectado|🤖 Agente → conectado/],
  ['session-down', /🔌 LiveKit → desconectado|✔ Sesión cerrada/],
  ['session-wait', /🔗 LiveKit → conectando/],
  ['agent-on',     /🔊 Agente → empezó a hablar/],
  ['agent-off',    /🔊 Agente → dejó de hablar/],
  ['system',       /update: listo|\[wakeword-gate\] toggle|modo de detección →/],
];

function _classifyEvent(text) {
  for (const [name, re] of EVENTS) if (re.test(text)) return name;
  return null;
}

function _classifyStage(text) {
  if (STAGE_TX.test(text))   return 'tx';
  if (STAGE_RX.test(text))   return 'rx';
  if (STAGE_WAIT.test(text)) return 'wait';
  return null;
}

// De dónde viene el problema — solo se evalúa en warn/error (líneas que ya
// importan), para responder rápido "¿a quién le aviso?": ¿hardware/red LOCAL
// de la Raspberry (mic, parlante, WiFi, Bluetooth, LEDs, el propio hilo de
// Node atrasándose) o el lado REMOTO (rag-api / servidor LiveKit
// inalcanzable, auth, token)? No es exhaustivo — mejor esfuerzo por prefijo/
// palabra clave, ya existentes en el código de antes.
const ORIGIN_PI  = /\[wifi\]|\[audio\]|\[bluetooth\]|\[event-loop\]|\[leds?\]|\[mic-monitor\]|arecord|aplay|ALSA|undervoltage|throttl|nmcli|GPIO|NeoPixel/i;
const ORIGIN_RED = /\[rag-auth\]|\[rag-token\]|RAG_API_URL|fetch failed|agent-dead|agent no se suscribió|ls-remote|git (clone|ls-remote)|LiveKit.*(inalcanzable|no responde)/i;

function _classifyOrigin(text) {
  if (ORIGIN_PI.test(text))  return 'PI';
  if (ORIGIN_RED.test(text)) return 'RED';
  return null;
}

function _timestamp() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

// Arma la línea coloreada que se manda a stdout/stderr real (lo que ve pm2
// logs / una sesión SSH con `node server.js` en primer plano) — la que va
// por WebSocket a /logs (_push más abajo) viaja sin códigos ANSI, con los
// mismos datos ya separados en campos (stage/origin) para que el navegador
// los pinte con CSS en vez de tener que parsear escapes.
function _colorize(level, text, stage, origin) {
  let color = C.reset;
  if (level === 'error')      color = C.red;
  else if (level === 'warn')  color = C.yellow;
  else if (stage === 'tx')    color = C.cyan;
  else if (stage === 'rx')    color = C.green;
  else if (stage === 'wait')  color = C.magenta;

  const originTag = origin ? `${C.dim}${C.gray}[${origin}]${C.reset} ` : '';
  return `${C.gray}${_timestamp()}${C.reset} ${originTag}${color}${text}${C.reset}`;
}

// level ('log' | 'warn' | 'error') — warn viaja por 'stdout' igual que un
// log normal (ver _patchConsole), así que sin este campo /logs no tenía
// forma de pintarlo en amarillo como la terminal.
function _push(stream, stage, origin, text, level) {
  const entry = { ts: Date.now(), stream, level, text, stage, origin, event: _classifyEvent(text), source: 'server' };
  ring.push(entry);
  if (ring.length > RING_SIZE) ring.shift();
  _broadcast(entry);
}

function _broadcast(entry) {
  const payload = JSON.stringify(entry);
  for (const ws of clients) {
    if (ws.readyState === 1) { try { ws.send(payload); } catch {} }
  }
}

// Llamado desde lib/wifi.js (_logDebug) por cada línea que escribe al archivo
// persistente — así el panel "WiFi" de /logs la recibe en vivo, sin exponer
// el archivo por ninguna ruta HTTP navegable.
function pushWifiEntry(text, ts) {
  const entry = { ts: ts || Date.now(), stream: 'stdout', text, stage: null, origin: 'PI', source: 'wifi' };
  wifiRing.push(entry);
  if (wifiRing.length > WIFI_RING_SIZE) wifiRing.shift();
  _broadcast(entry);
}

// Llamado una sola vez al boot (lib/wifi.js) con las últimas líneas ya
// escritas en logs/wifi-debug.log, para que el panel "WiFi" no arranque
// vacío después de un reinicio — no vuelve a leer el archivo después de esto,
// solo lo siembra; de ahí en más el ring crece con pushWifiEntry() en vivo.
function seedWifiRing(entries) {
  for (const e of entries) {
    wifiRing.push(e);
    if (wifiRing.length > WIFI_RING_SIZE) wifiRing.shift();
  }
}

let _patched = false;
function _patchConsole() {
  if (_patched) return;
  _patched = true;
  const origLog  = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origErr  = console.error.bind(console);

  // util.format(...args) es lo mismo que usa console.* por dentro para
  // convertir varios argumentos (strings, objetos, %s) en una sola línea de
  // texto — así el texto que coloreamos/mandamos por WS es idéntico al que
  // ya se imprimía antes, solo que ahora en un único console.log(línea) en
  // vez de pasar los args sueltos.
  //
  // warn se etiqueta como 'stdout' (mismo canal que ve PM2 por defecto para
  // console.warn) — solo console.error va a 'stderr', para que el panel
  // "en rojo" del visor coincida con lo que ya distingue /local hoy.
  const show = {
    log(text)   { const stage  = _classifyStage(text);  origLog(_colorize('log', text, stage, null));     _push('stdout', stage, null, text, 'log'); },
    warn(text)  { const origin = _classifyOrigin(text); origWarn(_colorize('warn', text, null, origin));  _push('stdout', null, origin, text, 'warn'); },
    error(text) { const origin = _classifyOrigin(text); origErr(_colorize('error', text, null, origin));  _push('stderr', null, origin, text, 'error'); },
  };
  // Lo que se repite se resume (lib/log-repeat.js). Los hitos de la charla
  // salen siempre, menos "sonido descartado", que con ruido cae sin parar.
  const repeats = createRepeatFilter();
  setInterval(() => { for (const n of repeats.tick()) show[n.level](n.text); }, 5000).unref();
  for (const level of ['log', 'warn', 'error']) {
    console[level] = (...args) => {
      const text = util.format(...args), event = _classifyEvent(text);
      if ((event && event !== 'voice-reject') || repeats.pass(level, text)) show[level](text);
    };
  }
}

function setupLogStream() {
  _patchConsole();
  console.log(`[log-stream] listo — buffer de las últimas ${RING_SIZE} líneas, WS en /ws/logs`);
}

// Llamado desde lib/audio.js, que es el dueño único del 'upgrade' del
// httpServer (ver el comentario ahí sobre el bug de ws v8 con dos
// WebSocketServer con distinto path en el mismo server) cuando llega una
// conexión nueva a /ws/logs.
function handleLogsWsConnection(ws) {
  clients.add(ws);
  for (const entry of ring) {
    try { ws.send(JSON.stringify(entry)); } catch {}
  }
  for (const entry of wifiRing) {
    try { ws.send(JSON.stringify(entry)); } catch {}
  }
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
}

module.exports = { setupLogStream, handleLogsWsConnection, pushWifiEntry, seedWifiRing };
