'use strict';

// Motor genérico: ejecuta lo que dice la plantilla del equipo. Nada de un
// equipo en particular está acá: protocolos, mensajes, campos y acciones
// vienen de la plantilla (admin › Tools › Actuadores › Plantillas; la API la
// valida en services/actuatorTemplates.ts).
//
//   actuador = { nombre, pin, config: { ip, … }, plantilla: { campos, conexiones, estado, acciones } }
//
//   actions(a)            → nombres de las acciones que puede hacer ese equipo
//   rules(a, accion)      → { pin, confirm }
//   run(a, accion, ctx)   → { ok, … }   ctx: { texto (lo que dijo la persona), confirmado }
//
// Pasos: mqtt · http · estado · ultimoArchivo · confirmar · esperarEstado.

const { fill, refs } = require('./fill');
const mqtt = require('./mqtt');
const http = require('./http');
const ftps = require('./ftps');

const OP_MS = 40_000;   // tope de una acción entera (ej. reimprimir: leer la tarjeta + esperar que arranque)

const tplOf = (a) => (a && a.plantilla) || {};
const actionOf = (a, accion) => (tplOf(a).acciones || []).find((x) => String(x.nombre).toLowerCase() === accion);

// Datos del equipo, con los valores por defecto de la plantilla.
function dataOf(a) {
  const out = { ...(a.config || {}) };
  for (const c of tplOf(a).campos || []) if ((out[c.clave] == null || out[c.clave] === '') && c.defecto != null) out[c.clave] = String(c.defecto);
  return out;
}

// Una acción que usa un campo vacío no está (ej. webhook sin "URL para apagar").
function actions(a) {
  const data = dataOf(a);
  const campos = new Set((tplOf(a).campos || []).map((c) => c.clave));
  return (tplOf(a).acciones || [])
    .filter((x) => !refs(x.pasos).some((k) => campos.has(k) && !data[k]))
    .map((x) => String(x.nombre).toLowerCase());
}

const rules = (a, accion) => {
  const x = actionOf(a, accion);
  return { pin: !!(x && x.pin), confirm: !!(x && (x.pasos || []).some((p) => p.tipo === 'confirmar')) };
};

const lastNumber = (text) => { const m = String(text || '').match(/\d+(?:[.,]\d+)?/g); return m ? Number(m[m.length - 1].replace(',', '.')) : null; };

// Estado → lo que se le cuenta a la persona (con los textos de la plantilla).
function summary(s, est) {
  if (!s) return { ok: false, error: 'el equipo no mandó su estado' };
  const round = new Set(est.redondear || []);
  const show = (field) => {
    const v = s[field];
    const map = (est.textos || {})[field];
    if (map && map[String(v)] !== undefined) return map[String(v)];
    if (round.has(field) && Number.isFinite(Number(v))) return Math.round(Number(v));
    return typeof v === 'string' && map ? v.toLowerCase() : v;
  };
  const out = { ok: true };
  for (const [k, field] of Object.entries(est.mostrar || {})) out[k] = show(field);
  if (busy(s, est)) for (const [k, field] of Object.entries(est.mostrarSiOcupado || {})) out[k] = show(field);
  return out;
}
const busy = (s, est) => !!(s && est.ocupado && (est.ocupado.valores || []).map(String).includes(String(s[est.ocupado.campo])));

// Las conexiones de una acción: se abren cuando un paso las usa, una sola vez.
function session(a, data) {
  const tpl = tplOf(a);
  const cons = tpl.conexiones || {};
  const est = tpl.estado || {};
  const opened = new Map();
  const nameFor = (proto, wanted) => wanted || Object.keys(cons).find((n) => cons[n].protocolo === proto);
  const cfg = (name) => {
    if (!cons[name]) throw new Error(`la plantilla no tiene la conexión "${name}"`);
    const c = fill(cons[name], data);
    if (c.protocolo === 'mqtt' && est.conexion === name) c.estado = { raiz: est.raiz, listo: est.listo, pedir: est.pedir };
    return c;
  };
  const mqttConn = (name) => {
    const n = nameFor('mqtt', name);
    if (!opened.has(n)) opened.set(n, mqtt.open(cfg(n)));
    return opened.get(n);
  };
  const state = async () => {
    if (!est.conexion) throw new Error('la plantilla no dice cómo leer el estado');
    const c = cfg(est.conexion);
    if (c.protocolo === 'mqtt') return (await mqttConn(est.conexion)).report();
    if (c.protocolo === 'http') { const r = await http.request(c, fill(est.pedir || {}, data)); return r && typeof r === 'object' ? r : { valor: r }; }
    throw new Error('ese protocolo no da estado');
  };
  const waitState = async (test, ms) => {
    const c = cfg(est.conexion);
    if (c.protocolo === 'mqtt') return (await mqttConn(est.conexion)).waitFor(test, ms);
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) {
      const s = await state().catch(() => null);
      if (s && test(s)) return s;
    }
    return null;
  };
  return { cons, est, cfg, mqttConn, nameFor, state, waitState };
}

async function execute(a, x, ctx) {
  const data = dataOf(a);
  const vars = { ...data };
  const ses = session(a, data);
  const extra = {};

  if (x.valor) {
    const v = x.valor;
    const n = lastNumber(ctx.texto) ?? (v.defecto != null ? Number(v.defecto) : null);
    if (n == null) return { ok: false, error: 'decime el valor' };
    if ((v.max != null && n > Number(v.max)) || (v.min != null && n < Number(v.min))) {
      return { ok: false, error: fill(v.error || 'ese valor está fuera de lo permitido ({min}–{max})', v), maximo: v.max, minimo: v.min };
    }
    vars.valor = n;
  }
  if (x.siOcupado || refs(x.pasos).some((k) => k.startsWith('estado.'))) {
    const s = await ses.state();
    if (x.siOcupado && busy(s, ses.est)) return { ok: false, error: x.siOcupado };
    vars.estado = s || {};
  }

  let optionalOk = 0, optionalFail = null, onlyOptional = true;
  for (const p of x.pasos) {
    try {
      if (p.tipo === 'mqtt') {
        const conn = await ses.mqttConn(p.conexion);
        await conn.send(p.mensaje, vars, p.topico ? fill(p.topico, vars) : null, { esperar: p.esperar !== false });
      } else if (p.tipo === 'http') {
        const name = ses.nameFor('http', p.conexion);
        const r = await http.request(name ? ses.cfg(name) : {}, fill(p, vars));
        if (p.guardar) vars[p.guardar] = r;
      } else if (p.tipo === 'estado') {
        const r = summary(await ses.state(), ses.est);
        if (!r.ok) return r;
        Object.assign(extra, r);
      } else if (p.tipo === 'ultimoArchivo') {
        const f = await ftps.lastFile(ses.cfg(ses.nameFor('ftps', p.conexion)), fill(p, vars));
        if (!f) return { ok: false, error: p.siNoHay || 'no encontré archivos en el equipo' };
        vars[p.guardar || 'archivo'] = f;
      } else if (p.tipo === 'confirmar') {
        if (!ctx.confirmado) return { ok: false, necesitaConfirmar: true, pregunta: fill(p.pregunta || '¿confirmás?', vars), ...fill(p.mostrar || {}, vars) };
      } else if (p.tipo === 'esperarEstado') {
        const want = (p.valores || []).map(String);
        const s = await ses.waitState((st) => want.includes(String(st[p.campo])), (Number(p.segundos) || 10) * 1000);
        if (!s) return { ok: false, error: p.error || 'el equipo no hizo lo que se le pidió', ...extra };
      }
      if (p.opcional) optionalOk++; else onlyOptional = false;
    } catch (e) {
      if (!p.opcional) throw e;
      optionalFail = e;
    }
  }
  if (onlyOptional && x.pasos.length && !optionalOk) throw optionalFail || new Error('el equipo no aceptó el pedido');
  return { ok: true, ...extra, ...fill(x.resultado || {}, vars) };
}

async function run(a, accion, ctx = {}) {
  const x = actionOf(a, accion);
  if (!x) return { ok: false, error: 'ese equipo no tiene esa acción' };
  let timer;
  const timeout = new Promise((ok) => { timer = setTimeout(() => ok({ ok: false, error: 'el equipo no respondió' }), OP_MS); });
  try {
    return await Promise.race([execute(a, x, ctx), timeout]);
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'falló el pedido' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { actions, rules, run };
