'use strict';

// Conexión MQTT genérica, descripta por la plantilla (ya completada con los
// datos del equipo):
//   { url, usuario, clave, inseguro, suscribir, publicar,
//     respuestas: { id, ignorar: { campo: valor }, error: { campo, valores, motivo } },
//     errores: [{ si, mensaje }] }
// y, si el estado sale de acá, estado: { raiz, listo, pedir }.
//
// Queda abierta y se reusa (abrirla cuesta ~1 s en la Pi); se cierra sola
// tras IDLE_MS sin pedidos. Mientras está abierta el equipo puede mandar su
// estado solo, así que report() casi siempre contesta al toque.
//
//   open(cfg) → conn { send(mensaje, vars, topico?), report(), waitFor(test, ms), close() }

const mqtt = require('mqtt');
const { fill } = require('./fill');

const CONNECT_MS = 5000;
const IDLE_MS = 5 * 60 * 1000;
const FRESH_MS = 15_000;      // estado más nuevo que esto: no hace falta pedirlo
const REPLY_MS = 4000;        // sin respuesta en este tiempo: se da por hecho
// Ids altos: que no choquen con los que el equipo usa en sus propios avisos.
let seq = 100000 + Math.floor(Math.random() * 100000);
const nextSeq = () => String(++seq);
const pool = new Map();

// La respuesta a un pedido: el mensaje (o uno de sus objetos de primer nivel)
// que trae el mismo id y no es de los que hay que ignorar.
function replyIn(m, idKey, ignore) {
  const cands = [m, ...Object.values(m).filter((v) => v && typeof v === 'object' && !Array.isArray(v))];
  return cands.find((p) => p[idKey] !== undefined && !Object.entries(ignore || {}).every(([k, v]) => p[k] === v)) || null;
}

function open(cfg) {
  const key = JSON.stringify([cfg.url, cfg.usuario, cfg.clave, cfg.suscribir]);
  const have = pool.get(key);
  if (have) { have.touch(); return have.ready; }

  const client = mqtt.connect(cfg.url, {
    username: cfg.usuario || undefined, password: cfg.clave || undefined,
    rejectUnauthorized: !cfg.inseguro, connectTimeout: CONNECT_MS, reconnectPeriod: 0,
  });
  const st = cfg.estado || {};
  const resp = cfg.respuestas || {};
  const conn = { state: {}, stateAt: 0, listeners: new Set(), replies: new Map() };
  let idle = null;
  conn.close = () => { clearTimeout(idle); pool.delete(key); client.end(true); };
  conn.touch = () => { clearTimeout(idle); idle = setTimeout(conn.close, IDLE_MS); if (idle.unref) idle.unref(); };
  conn.touch();
  pool.set(key, conn);

  client.on('message', (_t, buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const part = st.raiz ? m[st.raiz] : m;
    if (part && typeof part === 'object') { conn.state = { ...conn.state, ...part }; conn.stateAt = Date.now(); }
    if (resp.id) {
      const p = replyIn(m, resp.id, resp.ignorar);
      const r = p && conn.replies.get(String(p[resp.id]));
      if (r) r(p);
    }
    for (const l of conn.listeners) l(conn.state);
  });
  client.on('close', () => pool.get(key) === conn && pool.delete(key));

  const rejected = (p) => {
    const e = resp.error;
    if (!e || !e.campo || !(e.valores || []).includes(p[e.campo])) return null;
    const why = String((e.motivo && p[e.motivo]) || '');
    const known = (cfg.errores || []).find((x) => x.si && new RegExp(x.si, 'i').test(why));
    return known ? known.mensaje : `el equipo rechazó el comando${why ? ` (${why})` : ''}`;
  };

  // Publica (con un id nuevo en {seq}) y, si la plantilla dice cómo
  // reconocer la respuesta, la espera; si el equipo la rechaza, corta.
  // esperar:false → solo publica (el pedido de estado: lo que vuelve es el estado, no una respuesta).
  conn.send = (mensaje, vars = {}, topico, { esperar = true } = {}) => new Promise((ok, fail) => {
    const id = nextSeq();
    const body = fill(mensaje, { ...vars, seq: id });
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const topic = topico || cfg.publicar;
    if (!topic) return fail(new Error('la plantilla no dice a qué tópico publicar'));
    const waits = esperar && resp.id && text.includes(`"${resp.id}":"${id}"`);
    if (!waits) return client.publish(topic, text, {}, (e) => (e ? fail(new Error('no se pudo mandar el pedido')) : ok()));
    const t = setTimeout(() => { conn.replies.delete(id); ok(); }, REPLY_MS);
    conn.replies.set(id, (p) => {
      clearTimeout(t); conn.replies.delete(id);
      const err = rejected(p);
      return err ? fail(new Error(err)) : ok(p);
    });
    client.publish(topic, text);
  });

  conn.waitFor = (test, ms) => new Promise((ok) => {
    if (test(conn.state)) return ok(conn.state);
    const l = (s) => { if (test(s)) { conn.listeners.delete(l); clearTimeout(t); ok(s); } };
    const t = setTimeout(() => { conn.listeners.delete(l); ok(null); }, ms);
    conn.listeners.add(l);
  });

  const hasState = (s) => (st.listo ? s[st.listo] !== undefined : Object.keys(s).length > 0);
  conn.report = async () => {
    if (hasState(conn.state) && Date.now() - conn.stateAt < FRESH_MS) return conn.state;
    if (st.pedir) await conn.send(st.pedir, {}, null, { esperar: false });
    return conn.waitFor((s) => hasState(s) && Date.now() - conn.stateAt < 2000, 6000);
  };

  conn.ready = new Promise((resolve, reject) => {
    client.once('connect', () => {
      if (!cfg.suscribir) return resolve(conn);
      client.subscribe(cfg.suscribir, (e) => (e ? reject(new Error('no se pudo escuchar al equipo')) : resolve(conn)));
    });
    client.once('error', (e) => {
      const auth = /not authorized|bad user|auth/i.test(e.message);
      reject(new Error(auth ? 'el equipo rechazó el usuario o la clave' : 'no se pudo conectar con el equipo'));
    });
    setTimeout(() => reject(new Error('no se pudo conectar con el equipo')), CONNECT_MS + 1000);
  });
  conn.ready.catch(() => conn.close());
  return conn.ready;
}

module.exports = { open };
