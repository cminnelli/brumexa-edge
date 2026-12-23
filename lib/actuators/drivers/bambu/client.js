'use strict';

// Conexión con una Bambu Lab por la red local: MQTT en el puerto 8883,
// usuario "bblp", contraseña = código de acceso. La impresora tiene que estar
// en modo LAN con el modo desarrollador prendido (si no, el firmware nuevo
// rechaza comandos de terceros).
//
//   withPrinter(bambu, fn) → abre, corre fn({ send, report, waitFor }), cierra
//     send(msg)          publica un comando en device/<serie>/request
//     report()           pide el estado completo (pushall) y lo devuelve
//     waitFor(test, ms)  espera un reporte que cumpla test (o null)

const mqtt = require('mqtt');

const CONNECT_MS = 5000;
let seq = 0;
const nextSeq = () => String(++seq);

function withPrinter({ ip, serie, codigo }, fn) {
  return new Promise((resolve) => {
    const client = mqtt.connect(`mqtts://${String(ip).trim()}:8883`, {
      username: 'bblp', password: String(codigo).trim(), rejectUnauthorized: false,
      connectTimeout: CONNECT_MS, reconnectPeriod: 0,
    });
    const reqTopic = `device/${String(serie).trim()}/request`;
    const listeners = new Set();
    let last = {};   // último estado "print" (los reportes llegan por partes)
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); client.end(true); resolve(r); };
    // Tope de toda la operación (reimprimir: leer la tarjeta + esperar que arranque).
    const timer = setTimeout(() => finish({ ok: false, error: 'la impresora no respondió' }), 40_000);

    client.on('message', (_t, buf) => {
      let msg; try { msg = JSON.parse(buf.toString()); } catch { return; }
      if (msg.print) last = { ...last, ...msg.print };
      for (const l of listeners) l(last);
    });

    // Los comandos "print" (gcode, imprimir) la impresora los contesta con el
    // mismo sequence_id: si dice result "failed" se corta con el motivo. Con
    // el firmware nuevo, sin modo desarrollador: "mqtt message verify failed".
    // Igual con "system" (luces): result "fail".
    const replies = new Map();
    client.on('message', (_t, buf) => {
      let m; try { m = JSON.parse(buf.toString()); } catch { return; }
      const p = m.print || m.system;
      const r = p && p.sequence_id && replies.get(String(p.sequence_id));
      if (r && p.command !== 'push_status') r(p);
    });
    const send = (msg) => new Promise((ok, fail) => {
      const id = nextSeq();
      const body = msg.print ? { print: { sequence_id: id, ...msg.print } }
        : msg.system ? { system: { sequence_id: id, ...msg.system } } : msg;
      if (!msg.print && !msg.system) return client.publish(reqTopic, JSON.stringify(body), {}, () => ok());
      const t = setTimeout(() => { replies.delete(id); ok(); }, 4000);   // sin respuesta: se da por hecho
      replies.set(id, (p) => {
        clearTimeout(t); replies.delete(id);
        if (p.result !== 'failed' && p.result !== 'fail') return ok();
        fail(new Error(/verify/i.test(p.reason || '')
          ? 'la impresora no acepta ese comando: hay que prender el modo desarrollador en su pantalla'
          : `la impresora rechazó el comando${p.reason ? ` (${p.reason})` : ''}`));
      });
      client.publish(reqTopic, JSON.stringify(body));
    });

    const waitFor = (test, ms) => new Promise((ok) => {
      if (test(last)) return ok(last);
      const l = (s) => { if (test(s)) { listeners.delete(l); clearTimeout(t); ok(s); } };
      const t = setTimeout(() => { listeners.delete(l); ok(null); }, ms);
      listeners.add(l);
    });

    const report = async () => {
      await send({ pushing: { sequence_id: nextSeq(), command: 'pushall' } });
      return waitFor((s) => s.gcode_state !== undefined, 6000);
    };

    client.on('connect', () => {
      client.subscribe(`device/${String(serie).trim()}/report`, () => {
        Promise.resolve(fn({ send, report, waitFor }))
          .then((r) => finish(r || { ok: true }))
          .catch((e) => finish({ ok: false, error: e && e.message ? e.message : 'falló el comando' }));
      });
    });
    client.on('error', (e) => {
      const auth = /not authorized|bad user|auth/i.test(e.message);
      finish({ ok: false, error: auth ? 'la impresora rechazó el código de acceso' : 'no se pudo conectar con la impresora' });
    });
  });
}

module.exports = { withPrinter };
