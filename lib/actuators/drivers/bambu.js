'use strict';

// Impresoras Bambu Lab por la red local (MQTT en el puerto 8883, usuario
// "bblp", contraseña = código de acceso de la impresora). La impresora tiene
// que estar en modo LAN con el modo desarrollador prendido: con el firmware
// nuevo, si no, rechaza comandos de terceros.
//   bambu: { ip, serie, codigo }

const mqtt = require('mqtt');

const TIMEOUT_MS = 5000;
// Las de dos luces de cámara (H2D, X2D…) usan chamber_light2 para la segunda;
// a las de una sola no les molesta.
const LIGHTS = ['chamber_light', 'chamber_light2'];
const ACTIONS = { 'prender luz': 'on', 'apagar luz': 'off' };

function validate(a) {
  const b = a.bambu || {};
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(b.ip || '').trim())) return 'Falta la IP de la impresora (ej. 192.168.0.40)';
  if (!String(b.serie || '').trim()) return 'Falta el número de serie';
  if (!String(b.codigo || '').trim()) return 'Falta el código de acceso (pantalla de la impresora › Red)';
  return null;
}

const actions = () => Object.keys(ACTIONS);

let seq = 0;
const ledctrl = (node, mode) => JSON.stringify({ system: {
  sequence_id: String(++seq), command: 'ledctrl', led_node: node, led_mode: mode,
  led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0,
} });

function run(a, accion) {
  const { ip, serie, codigo } = a.bambu;
  const mode = ACTIONS[accion];
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (done) return; done = true; client.end(true); resolve(r); };
    const client = mqtt.connect(`mqtts://${ip.trim()}:8883`, {
      username: 'bblp', password: codigo.trim(), rejectUnauthorized: false,
      connectTimeout: TIMEOUT_MS, reconnectPeriod: 0,
    });
    const timer = setTimeout(() => finish({ ok: false, error: 'la impresora no respondió' }), TIMEOUT_MS + 500);
    client.on('connect', () => {
      const topic = `device/${serie.trim()}/request`;
      Promise.all(LIGHTS.map((n) => new Promise((ok) => client.publish(topic, ledctrl(n, mode), {}, ok))))
        .then(() => { clearTimeout(timer); finish({ ok: true }); });
    });
    client.on('error', (e) => {
      clearTimeout(timer);
      const auth = /not authorized|bad user|auth/i.test(e.message);
      finish({ ok: false, error: auth ? 'la impresora rechazó el código de acceso' : 'no se pudo conectar con la impresora' });
    });
  });
}

module.exports = { validate, actions, run };
