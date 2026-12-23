'use strict';

// Actuadores: equipos del local que Brumexa puede manejar por voz ("prendé la
// luz de la X2D"), con la tool controlActuator. Se cargan en el admin (Tools ›
// Actuadores); el agente manda texto libre (qué equipo, qué hacer) y acá se
// resuelve y se ejecuta, porque la Pi es la que está en la red del local.
//
//   resolve(equipo, accion) → { actuador, accion } | { equipos } (sin equipo) | { error, disponibles | acciones }
//   run(actuador, accion)   → { ok, ... }  (lo hace el driver del tipo)
//
// Partes: store.js (bajarlos de la API), match.js (entender el pedido), drivers/ (hacerlo).

const store = require('./store');
const drivers = require('./drivers');
const { pickActuator, pickAction } = require('./match');

async function resolve(equipo, accion) {
  const list = await store.load();
  if (!list.length) return { error: 'no hay equipos cargados para manejar' };
  const disponibles = list.map((x) => ({ nombre: x.nombre, acciones: drivers.actions(x) }));
  if (!equipo || !String(equipo).trim()) return { equipos: disponibles };   // "¿qué podés manejar?"
  const a = pickActuator(list, equipo);
  if (!a) return { error: 'no encontré ese equipo', disponibles };
  const names = drivers.actions(a);
  const act = pickAction(names, accion);
  if (!act) return { error: 'ese equipo no tiene esa acción', equipo: a.nombre, acciones: names };
  return { actuador: a, accion: act };
}

async function run(a, accion) {
  const r = await drivers.run(a, accion);
  console.log(`[actuador] ${a.nombre} · ${accion} → ${r.ok ? 'ok' : r.error}`);
  return { ...r, equipo: a.nombre, accion };
}

module.exports = { resolve, run };
