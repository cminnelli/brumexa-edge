'use strict';

// Un driver por tipo de actuador. Cada uno exporta:
//   validate(actuador) → texto del error, o null
//   actions(actuador)  → nombres de las acciones ("prender luz", …)
//   run(actuador, accion, { texto, confirmado }) → { ok, ... }   (accion = uno de actions())
//   rules(actuador, accion) → { pin, confirm }   (opcional: acciones delicadas)
// Tipo nuevo = un archivo nuevo acá y una línea en DRIVERS.

const DRIVERS = {
  http: require('./http'),
  bambu: require('./bambu'),
};

const TYPES = Object.keys(DRIVERS);
const of = (a) => DRIVERS[a && a.tipo];

function validate(a) {
  if (!a || !String(a.nombre || '').trim()) return 'Falta el nombre';
  if (!of(a)) return `Tipo desconocido (${TYPES.join(' | ')})`;
  return of(a).validate(a);
}

const actions = (a) => (of(a) ? of(a).actions(a) : []);
const rules = (a, accion) => (of(a) && of(a).rules ? of(a).rules(a, accion) : { pin: false, confirm: false });
const run = (a, accion, ctx) => of(a).run(a, accion, ctx);

module.exports = { TYPES, validate, actions, rules, run };
