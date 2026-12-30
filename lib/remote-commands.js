'use strict';

// Órdenes en vivo del admin (volumen, luces, modo tranquilo, "hacela sonar",
// reiniciar). Llegan en la respuesta del latido (lib/device-heartbeat.js), que
// la API deja en espera: tardan un segundo. El que manda ya pasó por el login y
// los permisos del admin, por eso acá no se pide el PIN de encargado.
//
//   configure(deps)     → { run(code, value), isBusy(), ring(), restart() }
//   handle(commands)    → ejecuta las nuevas (cada id, una sola vez)
//   results()           → lo que hay que contarle a la API en el próximo latido
//   delivered(results)  → la API ya lo recibió: se olvida
//
// Lista cerrada: lo que no está acá se rechaza. En medio de una charla no
// suena ni se reinicia: contesta que está ocupada.

const MAX_SEEN = 200;
const BUSY = 'Está en una charla. Probá cuando termine.';
let deps = null;
let pending = [];           // resultados sin entregar
const seen = new Set();     // ids ya ejecutados (la API reenvía hasta que contestamos)

const COMMANDS = {
  VOL: (v) => deps.run('VOL', v),
  LUZ: (v) => deps.run('LUZ', v),
  MODO: (v) => deps.run('MODO', v),
  SONAR: () => (deps.isBusy() ? { ok: false, error: BUSY } : deps.ring()),
  REINICIAR: () => (deps.isBusy() ? { ok: false, error: BUSY } : deps.restart()),
};

function configure(d) { deps = d; }

async function handle(commands) {
  if (!deps || !Array.isArray(commands)) return;
  for (const c of commands) {
    if (!c || typeof c.id !== 'string' || seen.has(c.id)) continue;
    seen.add(c.id);
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);
    let r;
    try {
      r = Object.hasOwn(COMMANDS, c.code) ? await COMMANDS[c.code](c.value) : { ok: false, error: 'Esta versión no conoce esa orden' };
    } catch (e) { r = { ok: false, error: e.message }; }
    console.log(`[admin] ${c.code}${c.value !== undefined ? ` ${c.value}` : ''} → ${r.ok ? 'hecho' : r.error}`);
    pending.push({ ...r, id: c.id });
  }
}

const results = () => pending.slice();
function delivered(list) { pending = pending.filter((r) => !list.includes(r)); }

module.exports = { configure, handle, results, delivered };
