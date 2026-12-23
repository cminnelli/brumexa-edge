'use strict';

// Driver Bambu Lab: qué se le puede pedir a una impresora por voz.
//   bambu: { ip, serie, codigo }
//
// Cada acción dice si pide el PIN (aunque el equipo no lo pida) y si hay que
// confirmarla antes ("¿la cama está libre?"). El candado y la confirmación los
// hace lib/device-commands.js; acá solo se ejecuta.
//
//   prender luz · apagar luz      luz de la cámara
//   estado                        temperaturas, si imprime, cuánto falta
//   precalentar cama · precalentar boquilla   ("a 70": la temperatura pedida)
//   enfriar                       cama y boquilla a 0
//   reimprimir ultimo             vuelve a imprimir el último archivo (PIN + confirmar)

const { withPrinter } = require('./client');
const { lastFile } = require('./storage');

const LIGHTS = ['chamber_light', 'chamber_light2'];   // la 2ª: H2D, X2D…; a las de una no les molesta
const BUSY = new Set(['RUNNING', 'PAUSE', 'PREPARE', 'SLICING']);
const HEAT = { cama: { gcode: 'M140', def: 60, max: 100 }, boquilla: { gcode: 'M104', def: 220, max: 280 } };
const STATE_TEXT = { IDLE: 'parada', FINISH: 'terminó la impresión', FAILED: 'la última impresión falló', RUNNING: 'imprimiendo', PAUSE: 'en pausa', PREPARE: 'preparándose para imprimir', SLICING: 'preparándose para imprimir' };

const gcode = (send, line) => send({ print: { command: 'gcode_line', param: `${line}\n` } });
const temp = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : undefined);
const numberIn = (text) => { const m = String(text || '').match(/\d{2,3}/); return m ? Number(m[0]) : null; };

function summary(s) {
  if (!s) return { ok: false, error: 'la impresora no mandó su estado' };
  const printing = BUSY.has(s.gcode_state);
  return {
    ok: true,
    estado: STATE_TEXT[s.gcode_state] || String(s.gcode_state || 'desconocido').toLowerCase(),
    cama: temp(s.bed_temper), boquilla: temp(s.nozzle_temper),
    ...(printing ? { archivo: s.subtask_name, progreso: s.mc_percent, minutosRestantes: s.mc_remaining_time } : {}),
  };
}

// Las luces de cámara que la impresora dice tener (lights_report); si no
// informa, las dos conocidas. Al final confirma con el reporte que cambió.
const light = (mode) => ({
  run: (b) => withPrinter(b, async ({ send, report, waitFor }) => {
    const s = await report();
    const has = ((s && s.lights_report) || []).map((l) => l.node).filter((n) => /^chamber_light/.test(n));
    const nodes = has.length ? has : LIGHTS;
    for (const n of nodes) await send({ system: { command: 'ledctrl', led_node: n, led_mode: mode, led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 } });
    if (!has.length) return { ok: true };
    const done = await waitFor((x) => (x.lights_report || []).filter((l) => nodes.includes(l.node)).every((l) => l.mode === mode), 5000);
    return done ? { ok: true, luz: mode === 'on' ? 'prendida' : 'apagada' } : { ok: false, error: 'mandé el pedido pero la luz no cambió' };
  }),
});

const heat = (part) => ({
  pin: true,
  run: (b, { texto }) => withPrinter(b, async ({ send, report }) => {
    const s = await report();
    if (s && BUSY.has(s.gcode_state)) return { ok: false, error: 'está imprimiendo: no la toco' };
    const h = HEAT[part];
    const want = numberIn(texto) ?? h.def;
    if (want > h.max) return { ok: false, error: `la ${part} se puede precalentar hasta ${h.max} grados`, maximo: h.max };
    await gcode(send, `${h.gcode} S${want}`);
    return { ok: true, [part]: want };
  }),
});

const ACTIONS = {
  'prender luz': light('on'),
  'apagar luz': light('off'),
  estado: { run: (b) => withPrinter(b, async ({ report }) => summary(await report())) },
  'precalentar cama': heat('cama'),
  'precalentar boquilla': heat('boquilla'),
  enfriar: {
    run: (b) => withPrinter(b, async ({ send, report }) => {
      const s = await report();
      if (s && BUSY.has(s.gcode_state)) return { ok: false, error: 'está imprimiendo: no la toco' };
      await gcode(send, 'M140 S0\nM104 S0');
      return { ok: true };
    }),
  },
  // Lo más delicado: si la cama no está libre, choca. Pide PIN y confirmación;
  // sin confirmar solo devuelve qué archivo imprimiría.
  'reimprimir ultimo': {
    pin: true, confirm: true,
    run: (b, { confirmado }) => withPrinter(b, async ({ send, report, waitFor }) => {
      const s = await report();
      if (!s) return { ok: false, error: 'la impresora no mandó su estado' };
      if (BUSY.has(s.gcode_state)) return { ok: false, error: `está ${STATE_TEXT[s.gcode_state] || 'ocupada'}: no arranco otra` };
      const f = await lastFile(b, s.subtask_name);
      if (!f) return { ok: false, error: 'no encontré archivos en la tarjeta de la impresora' };
      if (!confirmado) return { ok: false, necesitaConfirmar: true, archivo: f.nombre, pregunta: '¿la cama está libre y tiene el filamento?' };
      await send({ print: {
        command: 'project_file', param: `Metadata/plate_${f.plato}.gcode`, url: `ftp:///${f.ruta}`, subtask_name: f.nombre,
        project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0', md5: '',
        use_ams: true, timelapse: false, bed_leveling: true, flow_cali: false, vibration_cali: false, layer_inspect: false,
      } });
      const started = await waitFor((x) => BUSY.has(x.gcode_state) || (x.print_error && x.print_error !== 0), 15_000);
      if (started && BUSY.has(started.gcode_state)) return { ok: true, archivo: f.nombre, estado: 'arrancó' };
      return { ok: false, archivo: f.nombre, error: 'la impresora no arrancó: revisala en su pantalla' };
    }),
  },
};

function validate(a) {
  const b = a.bambu || {};
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(b.ip || '').trim())) return 'Falta la IP de la impresora (ej. 192.168.0.40)';
  if (!String(b.serie || '').trim()) return 'Falta el número de serie';
  if (!String(b.codigo || '').trim()) return 'Falta el código de acceso (pantalla de la impresora › Red)';
  return null;
}

const actions = () => Object.keys(ACTIONS);
const rules = (_a, accion) => ({ pin: !!ACTIONS[accion]?.pin, confirm: !!ACTIONS[accion]?.confirm });
const run = (a, accion, ctx = {}) => ACTIONS[accion].run(a.bambu, ctx);

module.exports = { validate, actions, rules, run };
