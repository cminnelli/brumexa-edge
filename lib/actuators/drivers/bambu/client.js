'use strict';

// Conexión con una Bambu Lab por la red local: MQTT en el puerto 8883,
// usuario "bblp", contraseña = código de acceso. Para comandos de G-code
// (calentar, imprimir) la impresora tiene que estar en modo LAN con el modo
// desarrollador prendido; la luz y el estado andan igual.
//
// La conexión queda abierta y se reusa (abrirla cuesta ~1 s en la Pi): se
// cierra sola tras IDLE_MS sin pedidos. Mientras está abierta, la impresora
// manda su estado solo, así que report() casi siempre contesta al toque.
//
//   withPrinter(bambu, fn) → corre fn({ send, report, waitFor }) con la conexión
//     send(msg)          publica un comando y espera la respuesta de la impresora
//     report()           el estado (el último si es reciente; si no, lo pide)
//     waitFor(test, ms)  espera un estado que cumpla test (o null)

const mqtt = require('mqtt');

const CONNECT_MS = 5000;
const IDLE_MS = 5 * 60 * 1000;
const FRESH_MS = 15_000;      // estado más nuevo que esto: no hace falta pedirlo
const OP_MS = 40_000;         // tope de una operación (reimprimir: leer la tarjeta + esperar que arranque)
let seq = 0;
const nextSeq = () => String(++seq);
const pool = new Map();       // "ip|serie" → conexión

function _open({ ip, serie, codigo }) {
  const key = `${String(ip).trim()}|${String(serie).trim()}`;
  const have = pool.get(key);
  if (have && have.code === String(codigo).trim()) { have.touch(); return have.ready; }
  if (have) have.close();

  const client = mqtt.connect(`mqtts://${String(ip).trim()}:8883`, {
    username: 'bblp', password: String(codigo).trim(), rejectUnauthorized: false,
    connectTimeout: CONNECT_MS, reconnectPeriod: 0,
  });
  const reqTopic = `device/${String(serie).trim()}/request`;
  const conn = { code: String(codigo).trim(), state: {}, stateAt: 0, listeners: new Set(), replies: new Map() };
  let idle = null;
  conn.close = () => { clearTimeout(idle); pool.delete(key); client.end(true); };
  conn.touch = () => { clearTimeout(idle); idle = setTimeout(conn.close, IDLE_MS); if (idle.unref) idle.unref(); };
  conn.touch();
  pool.set(key, conn);

  client.on('message', (_t, buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (m.print) { conn.state = { ...conn.state, ...m.print }; conn.stateAt = Date.now(); }
    const p = m.print || m.system;
    const r = p && p.sequence_id && p.command !== 'push_status' && conn.replies.get(String(p.sequence_id));
    if (r) r(p);
    for (const l of conn.listeners) l(conn.state);
  });
  client.on('close', () => pool.get(key) === conn && pool.delete(key));

  // Comandos "print" y "system": la impresora contesta con el mismo
  // sequence_id; result "failed"/"fail" corta con el motivo. Con el firmware
  // nuevo, sin modo desarrollador: "mqtt message verify failed".
  conn.send = (msg) => new Promise((ok, fail) => {
    const id = nextSeq();
    const body = msg.print ? { print: { sequence_id: id, ...msg.print } }
      : msg.system ? { system: { sequence_id: id, ...msg.system } } : msg;
    if (!msg.print && !msg.system) return client.publish(reqTopic, JSON.stringify(body), {}, () => ok());
    const t = setTimeout(() => { conn.replies.delete(id); ok(); }, 4000);   // sin respuesta: se da por hecho
    conn.replies.set(id, (p) => {
      clearTimeout(t); conn.replies.delete(id);
      if (p.result !== 'failed' && p.result !== 'fail') return ok(p);
      fail(new Error(/verify/i.test(p.reason || '')
        ? 'la impresora no acepta ese comando: hay que prender el modo desarrollador en su pantalla'
        : `la impresora rechazó el comando${p.reason ? ` (${p.reason})` : ''}`));
    });
    client.publish(reqTopic, JSON.stringify(body));
  });

  conn.waitFor = (test, ms) => new Promise((ok) => {
    if (test(conn.state)) return ok(conn.state);
    const l = (s) => { if (test(s)) { conn.listeners.delete(l); clearTimeout(t); ok(s); } };
    const t = setTimeout(() => { conn.listeners.delete(l); ok(null); }, ms);
    conn.listeners.add(l);
  });

  conn.report = async () => {
    if (conn.state.gcode_state !== undefined && Date.now() - conn.stateAt < FRESH_MS) return conn.state;
    await conn.send({ pushing: { sequence_id: nextSeq(), command: 'pushall' } });
    return conn.waitFor((s) => s.gcode_state !== undefined && Date.now() - conn.stateAt < 2000, 6000);
  };

  conn.ready = new Promise((resolve, reject) => {
    client.once('connect', () => client.subscribe(`device/${String(serie).trim()}/report`, (e) => (e ? reject(e) : resolve(conn))));
    client.once('error', (e) => {
      conn.close();
      const auth = /not authorized|bad user|auth/i.test(e.message);
      reject(new Error(auth ? 'la impresora rechazó el código de acceso' : 'no se pudo conectar con la impresora'));
    });
    setTimeout(() => reject(new Error('no se pudo conectar con la impresora')), CONNECT_MS + 1000);
  });
  conn.ready.catch(() => conn.close());
  return conn.ready;
}

async function withPrinter(bambu, fn) {
  let conn;
  try { conn = await _open(bambu); } catch (e) { return { ok: false, error: e.message }; }
  let timer;
  const timeout = new Promise((ok) => { timer = setTimeout(() => ok({ ok: false, error: 'la impresora no respondió' }), OP_MS); });
  try {
    const r = await Promise.race([Promise.resolve(fn({ send: conn.send, report: conn.report, waitFor: conn.waitFor })), timeout]);
    return r || { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : 'falló el comando' };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { withPrinter };
