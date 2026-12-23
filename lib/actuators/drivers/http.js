'use strict';

// Cualquier equipo que se maneje con un pedido HTTP en la red del local
// (Shelly, Tasmota, Home Assistant, un webhook). Cada acción es un pedido:
//   http: { acciones: [{ nombre: 'prender', metodo: 'GET', url: 'http://…', cuerpo: '' }] }

const TIMEOUT_MS = 5000;
const METHODS = ['GET', 'POST', 'PUT'];

function validate(a) {
  const acc = a.http && a.http.acciones;
  if (!Array.isArray(acc) || !acc.length) return 'Cargá al menos una acción';
  for (const x of acc) {
    if (!String(x.nombre || '').trim()) return 'Cada acción necesita un nombre';
    if (!/^https?:\/\//i.test(String(x.url || ''))) return `La acción "${x.nombre}" necesita una URL http://…`;
    if (x.metodo && !METHODS.includes(String(x.metodo).toUpperCase())) return `Método inválido en "${x.nombre}" (${METHODS.join(', ')})`;
  }
  return null;
}

const actions = (a) => a.http.acciones.map((x) => x.nombre);

async function run(a, accion) {
  const x = a.http.acciones.find((y) => y.nombre === accion);
  const method = String(x.metodo || 'GET').toUpperCase();
  const body = method === 'GET' || !x.cuerpo ? undefined : x.cuerpo;
  const headers = body && /^\s*[{[]/.test(body) ? { 'Content-Type': 'application/json' } : undefined;
  try {
    const r = await fetch(x.url, { method, body, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return r.ok ? { ok: true } : { ok: false, error: `el equipo respondió ${r.status}` };
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? 'el equipo no respondió' : 'no se pudo llegar al equipo' };
  }
}

module.exports = { validate, actions, run };
