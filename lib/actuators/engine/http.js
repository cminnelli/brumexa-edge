'use strict';

// Pedido HTTP genérico. La conexión de la plantilla puede traer una base
// ("http://{ip}") y la acción una ruta ("/relay/0?turn=on") o una URL entera.
//   request(conexion, { metodo, url, cuerpo, headers }) → respuesta (JSON si se puede, si no texto)

const TIMEOUT_MS = 5000;

async function request(conn = {}, step = {}) {
  const raw = String(step.url || '');
  const url = /^https?:\/\//i.test(raw) ? raw : `${String(conn.base || '').replace(/\/+$/, '')}/${raw.replace(/^\/+/, '')}`;
  if (!/^https?:\/\//i.test(url)) throw new Error('falta la URL del equipo');
  const method = String(step.metodo || 'GET').toUpperCase();
  let body = method === 'GET' ? undefined : step.cuerpo;
  if (body && typeof body === 'object') body = JSON.stringify(body);
  const headers = { ...(conn.headers || {}), ...(step.headers || {}) };
  if (body && /^\s*[{[]/.test(body) && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  let r;
  try {
    r = await fetch(url, { method, body: body || undefined, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? 'el equipo no respondió' : 'no se pudo llegar al equipo');
  }
  if (!r.ok) throw new Error(`el equipo respondió ${r.status}`);
  const text = await r.text();
  try { return JSON.parse(text); } catch { return text; }
}

module.exports = { request };
