'use strict';

// Actuadores: equipos del local que Brumexa puede manejar por voz ("prendé la
// luz de la X2D"). El agente manda texto libre (qué equipo, qué hacer) y acá
// se resuelve contra lo cargado en Sistema › Actuadores.
//
//   resolve(equipo, accion) → { actuador, accion } | { error, disponibles }
//   run(actuador, accion)   → { ok, ... }  (lo hace el driver del tipo)
//   list()                  → lo que puede ver el agente (sin secretos)
//
// Partes: store.js (guardar), match.js (entender el pedido), drivers/ (hacerlo).

const store = require('./store');
const drivers = require('./drivers');
const { pickActuator, pickAction } = require('./match');

function resolve(equipo, accion) {
  const list = store.all();
  if (!list.length) return { error: 'no hay equipos cargados para manejar' };
  const a = pickActuator(list, equipo);
  if (!a) return { error: `no encontré ese equipo`, disponibles: list.map((x) => x.nombre) };
  const names = drivers.actions(a);
  const act = pickAction(names, accion);
  if (!act) return { error: `ese equipo no tiene esa acción`, equipo: a.nombre, acciones: names };
  return { actuador: a, accion: act };
}

async function run(a, accion) {
  const r = await drivers.run(a, accion);
  console.log(`[actuador] ${a.nombre} · ${accion} → ${r.ok ? 'ok' : r.error}`);
  return { ...r, equipo: a.nombre, accion };
}

module.exports = { resolve, run, list: store.publicList, store, TYPES: drivers.TYPES, actions: drivers.actions };
