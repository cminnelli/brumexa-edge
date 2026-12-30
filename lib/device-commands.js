'use strict';

// Comandos que el agente le pide a la Pi durante la charla ("bajá el volumen").
// El agente llama por RPC a "brumexa.cmd" con { code, value } y esta Pi
// contesta { ok, ... } — el LLM arma la frase con eso (nada pregrabado).
// Lista cerrada: un código que no está acá se rechaza.
//
//   VOL    value: 30..100 | "up" | "down"  volumen de la voz
//   LUZ    value: 20..100 | "up" | "down"  intensidad de las luces
//   MODO   value: "tranquilo" | "normal"   baja volumen y luces de una / vuelve
//   ESTADO                                 Wi-Fi, temperatura, versión, encendida hace…
//   UNLOCK value: el PIN dicho             modo encargado (solo esta charla)
//   ACCION value: { equipo, accion, confirmado? }  maneja un actuador ("luz de la X2D", "prender"), lib/actuators
//
// Cualquier cliente le puede hablar: VOL, LUZ y MODO piden el modo encargado.
// El candado está ACÁ (no en el prompt del agente): sin desbloquear, la Pi no
// los hace aunque se los pidan. El PIN se guarda como hash (STAFF_PIN_HASH en
// .env); 3 errores en una charla la traban hasta la próxima.
//
//   configure(deps)  server.js le pasa cómo leer/cambiar cada cosa
//   attach(room)     al conectar la sala (lib/livekit-session.js)
//   remote(code, v)  lo mismo desde el admin (lib/remote-commands.js): sin PIN,
//                    y el volumen puede llegar a 0, como en el panel
//   isQuiet()        ¿está en modo tranquilo?

const STEP = 20;   // "subí / bajá" sin número: de a 20 puntos
// Piso de volumen: cualquier cliente le puede hablar; nadie la deja casi muda
// para el siguiente.
const VOL_MIN = 30;
const QUIET = { volumen: 35, luces: 30 };
let deps = null;
let beforeQuiet = null;   // cómo estaba antes del modo tranquilo (para volver)

const crypto = require('crypto');
const actuators = require('./actuators');
const PROTECTED = new Set(['VOL', 'LUZ', 'MODO']);
const MAX_FAILS = 3;
let unlocked = false, fails = 0;   // por charla: attach() los reinicia
// "uno dos tres cuatro" o "1 2 3 4" → "1234" (el STT a veces lo escribe en letras).
const WORDS = { cero: 0, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9 };
const _digits = (v) => String(v ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[a-z]+/g, (w) => (w in WORDS ? String(WORDS[w]) : ' ')).replace(/\D/g, '');
const hashPin = (pin) => crypto.createHash('sha256').update(`brumexa:${pin}`).digest('hex');

const pct = (v) => Math.round(Math.max(0, Math.min(100, v)));
function target(cur, value, min) {
  if (value === 'up') return Math.max(min, pct(cur + STEP));
  if (value === 'down') return Math.max(min, pct(cur - STEP));
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, pct(n)) : null;
}

const COMMANDS = {
  VOL(value) {
    const before = deps.getVolume();
    const to = target(before, value, VOL_MIN);
    if (to === null) return { ok: false, error: 'valor inválido' };
    deps.setVolume(to);
    return { ok: true, volumen: to, antes: before, minimo: VOL_MIN, maximo: 100 };
  },
  LUZ(value) {
    const before = deps.getLight();
    const to = target(before, value, 20);
    if (to === null) return { ok: false, error: 'valor inválido' };
    deps.setLight(to);
    return { ok: true, intensidad: to, antes: before, minimo: 20, maximo: 100 };
  },
  MODO(value) {
    const v = String(value || '').toLowerCase();
    if (v === 'tranquilo') {
      if (!beforeQuiet) beforeQuiet = { volumen: deps.getVolume(), luces: deps.getLight() };
      deps.setVolume(QUIET.volumen); deps.setLight(QUIET.luces);
      return { ok: true, modo: 'tranquilo', ...QUIET };
    }
    if (v === 'normal') {
      const back = beforeQuiet || { volumen: 60, luces: 100 };   // sin modo tranquilo previo: lo de fábrica
      beforeQuiet = null;
      deps.setVolume(Math.max(VOL_MIN, back.volumen)); deps.setLight(back.luces);
      return { ok: true, modo: 'normal', ...back };
    }
    return { ok: false, error: 'modo inválido (tranquilo | normal)' };
  },
  UNLOCK(value) {
    const want = deps.pinHash && deps.pinHash();
    if (!want) return { ok: false, error: 'este equipo no tiene PIN de encargado configurado' };
    if (fails >= MAX_FAILS) return { ok: false, error: 'demasiados intentos: probá en la próxima charla' };
    const pin = _digits(value);
    if (pin && hashPin(pin) === want) { unlocked = true; fails = 0; return { ok: true, modoEncargado: true } }
    fails++;
    return { ok: false, error: 'PIN incorrecto', intentosRestantes: MAX_FAILS - fails };
  },
  async ESTADO() {
    return { ok: true, ...(await deps.status()) };
  },
  // Tool controlActuator. Cada equipo dice si pide el PIN (admin › Tools ›
  // Actuadores): el candado va acá. Sin equipo → devuelve los que hay.
  async ACCION(value) {
    const v = value && typeof value === 'object' ? value : {};
    const r = await actuators.resolve(v.equipo, v.accion);
    if (r.equipos) return { ok: true, equipos: r.equipos };
    if (r.error) return { ok: false, ...r };
    const rule = actuators.rules(r.actuador, r.accion);   // calentar o reimprimir piden PIN aunque el equipo no
    if ((r.actuador.pin || rule.pin) && !unlocked) return { ok: false, error: 'hace falta el modo encargado', necesitaPin: true, equipo: r.actuador.nombre };
    return actuators.run(r.actuador, r.accion, { texto: v.accion, confirmado: rule.confirm && v.confirmado === true });
  },
};

async function _handle(data) {
  let req;
  try { req = JSON.parse(data.payload || '{}'); } catch { return JSON.stringify({ ok: false, error: 'pedido inválido' }); }
  const code = String(req.code || '').toUpperCase();
  const fn = COMMANDS[code];
  if (!fn || !deps) return JSON.stringify({ ok: false, error: `comando desconocido: ${code}` });
  if (PROTECTED.has(code) && !unlocked) {
    console.log(`[comando] ${code} rechazado: falta el modo encargado`);
    return JSON.stringify({ ok: false, error: 'hace falta el modo encargado', necesitaPin: true });
  }
  try {
    const r = await fn(req.value);
    const shown = code === 'UNLOCK' ? '••••' : (req.value && typeof req.value === 'object' ? JSON.stringify(req.value) : req.value);   // el PIN nunca al log
    console.log(`[comando] ${code}${shown !== undefined ? ` ${shown}` : ''} → ${JSON.stringify(r)}`);
    return JSON.stringify(r);
  } catch (e) {
    console.warn(`[comando] ${code} falló:`, e.message);
    return JSON.stringify({ ok: false, error: e.message });
  }
}

function configure(d) { deps = d; }

function remote(code, value) {
  if (!deps) return { ok: false, error: 'Todavía está arrancando' };
  if (code === 'VOL') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, error: 'valor inválido' };
    deps.setVolume(pct(value));
    return { ok: true, volumen: pct(value) };
  }
  if (code === 'LUZ' || code === 'MODO') return COMMANDS[code](value);
  return { ok: false, error: `comando desconocido: ${code}` };
}
const isQuiet = () => !!beforeQuiet;

function attach(room) {
  unlocked = false; fails = 0;   // charla nueva: vuelve a estar bloqueado
  try { room.localParticipant.registerRpcMethod('brumexa.cmd', _handle); }
  catch (e) { console.warn('[comando] no se pudo registrar brumexa.cmd:', e.message); }
}

// La charla terminó (aunque la sala siga abierta en la ventana caliente):
// el próximo "Hey Brumexa" vuelve a pedir el PIN.
function lock() {
  if (unlocked) console.log('[comando] charla terminada → modo encargado bloqueado');
  unlocked = false; fails = 0;
}

module.exports = { configure, attach, lock, remote, isQuiet, hashPin, COMMANDS: Object.keys(COMMANDS) };
