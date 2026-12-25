'use strict';

// Frena las líneas de log que se repiten: las primeras salen normal y el resto
// se junta en un aviso ("↻ 37 veces más en 10 s: …"). Si sigue, un aviso por
// minuto. Lo usa lib/log-stream.js para la consola y para /logs.
//
//   const f = createRepeatFilter({ limit, windowMs, slowMs })
//   f.pass(level, text, now)  → true si la línea se muestra
//   f.tick(now)               → [{ level, text }] avisos para mostrar ahora

function createRepeatFilter({ limit = 3, windowMs = 10_000, slowMs = 60_000 } = {}) {
  const seen = new Map();

  // Mismo aviso con otro número (ms, dBFS) = la misma línea. En los errores el
  // número puede ser el dato (401 o 500), así que se comparan tal cual.
  const keyOf = (level, text) => level + '|' + (level === 'error' ? text : text.replace(/\d+(?:[.,:]\d+)*/g, '#')).slice(0, 200);

  function pass(level, text, now = Date.now()) {
    const key = keyOf(level, text);
    let e = seen.get(key);
    if (!e) seen.set(key, e = { level, text, shown: 0, hidden: 0, since: now, last: now, wait: windowMs });
    e.last = now; e.text = text;
    if (e.shown < limit) { e.shown++; return true; }
    e.hidden++;
    return false;
  }

  function tick(now = Date.now()) {
    const out = [];
    for (const [key, e] of seen) {
      const quiet = now - e.last >= windowMs, due = now - e.since >= e.wait;
      if (e.hidden && (quiet || due)) {
        const s = Math.max(1, Math.round(((quiet ? e.last : now) - e.since) / 1000));
        out.push({ level: e.level, text: `↻ ${e.hidden} ${e.hidden === 1 ? 'vez' : 'veces'} más en ${s} s: ${e.text}` });
        e.hidden = 0; e.since = now; e.wait = slowMs;
      } else if (!e.hidden && due) {
        e.shown = 0; e.since = now; e.wait = windowMs;   // no se estaba repitiendo: cuenta de nuevo
      }
      if (quiet) seen.delete(key);
    }
    return out;
  }

  return { pass, tick };
}

module.exports = { createRepeatFilter };
