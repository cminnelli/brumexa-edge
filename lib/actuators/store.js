'use strict';

// De dónde salen los actuadores: se cargan en el admin (Tools › Actuadores) y
// la Pi los baja de la API (GET /devices/:deviceId/actuators) cuando el agente
// pide manejar uno (con un minuto en memoria, ver load). Queda una copia en data/actuators.json (fuera de
// git) por si la API no responde en ese momento. Tiene secretos (código de
// la Bambu): nunca sale de la Pi.
//
//   actuador = { id, nombre, alias: [], tipo: 'http' | 'bambu', pin: bool,
//                http:  { acciones: [{ nombre, metodo, url, cuerpo }] },
//                bambu: { ip, serie, codigo } }
//
//   load() → lista fresca (o la copia si la API no responde)

const fs = require('fs');
const path = require('path');
const ragAuth = require('../rag-auth');

const FILE = path.join(__dirname, '..', '..', 'data', 'actuators.json');
const TIMEOUT_MS = 3000;

function _cached() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; }
}

function _save(list) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(list), { encoding: 'utf8', mode: 0o600 });
  } catch (e) { console.warn(`[actuador] no se pudo guardar la copia: ${e.message}`); }
}

// La API los manda como { nombre, alias, tipo, pin, config }; los drivers
// leen la config en a[tipo].
const _fromApi = (x) => ({ id: x.id, nombre: x.nombre, alias: x.alias || [], tipo: x.tipo, pin: !!x.pin, [x.tipo]: x.config || {} });

// En memoria: si la lista es de hace menos de FRESH_MS se usa esa y se
// refresca de fondo (no frena el pedido); si es más vieja, se espera la nueva.
const FRESH_MS = 60_000;
let mem = null, memAt = 0, refreshing = null;

async function load() {
  if (mem && Date.now() - memAt < FRESH_MS) {
    if (!refreshing) refreshing = _fetch().finally(() => { refreshing = null; });
    return mem;
  }
  return refreshing || _fetch();
}

async function _fetch() {
  try {
    const { ragApiUrl, deviceId } = ragAuth.getStatus();
    if (!deviceId) return _cached();
    await ragAuth.ensureAuth();
    const res = await fetch(`${ragApiUrl}/devices/${encodeURIComponent(deviceId)}/actuators`, {
      headers: { Authorization: ragAuth.getAuthHeader() },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401) ragAuth.invalidate();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = ((await res.json()).items || []).map(_fromApi);
    _save(list);
    mem = list; memAt = Date.now();
    return list;
  } catch (e) {
    console.warn(`[actuador] no se pudieron bajar de la API (${e.message}) — uso la copia`);
    return _cached();
  }
}

module.exports = { load };
