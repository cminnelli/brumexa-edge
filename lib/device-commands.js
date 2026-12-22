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
//
//   configure(deps)  server.js le pasa cómo leer/cambiar cada cosa
//   attach(room)     al conectar la sala (lib/livekit-session.js)

const STEP = 20;   // "subí / bajá" sin número: de a 20 puntos
// Piso de volumen: cualquier cliente le puede hablar; nadie la deja casi muda
// para el siguiente.
const VOL_MIN = 30;
const QUIET = { volumen: 35, luces: 30 };
let deps = null;
let beforeQuiet = null;   // cómo estaba antes del modo tranquilo (para volver)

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
  async ESTADO() {
    return { ok: true, ...(await deps.status()) };
  },
};

async function _handle(data) {
  let req;
  try { req = JSON.parse(data.payload || '{}'); } catch { return JSON.stringify({ ok: false, error: 'pedido inválido' }); }
  const code = String(req.code || '').toUpperCase();
  const fn = COMMANDS[code];
  if (!fn || !deps) return JSON.stringify({ ok: false, error: `comando desconocido: ${code}` });
  try {
    const r = await fn(req.value);
    console.log(`[comando] ${code}${req.value !== undefined ? ` ${req.value}` : ''} → ${JSON.stringify(r)}`);
    return JSON.stringify(r);
  } catch (e) {
    console.warn(`[comando] ${code} falló:`, e.message);
    return JSON.stringify({ ok: false, error: e.message });
  }
}

function configure(d) { deps = d; }

function attach(room) {
  try { room.localParticipant.registerRpcMethod('brumexa.cmd', _handle); }
  catch (e) { console.warn('[comando] no se pudo registrar brumexa.cmd:', e.message); }
}

module.exports = { configure, attach, COMMANDS: Object.keys(COMMANDS) };
