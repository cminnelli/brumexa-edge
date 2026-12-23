'use strict';

// Actuadores: equipos del local que Brumexa puede manejar por voz ("prendé la
// luz de la X2D"), con la tool controlActuator. Se cargan en el admin (Tools ›
// Actuadores); el agente manda texto libre (qué equipo, qué hacer) y acá se
// resuelve y se ejecuta, porque la Pi es la que está en la red del local.
//
//   resolve(equipo, accion) → { actuador, accion } | { equipos } (sin equipo) | { error, disponibles | acciones }
//   run(actuador, accion)   → { ok, ... }  (lo hace el motor, siguiendo la plantilla del equipo)
//
// Partes: store.js (bajarlos de la API), match.js (entender el pedido),
// engine/ (hacerlo: nada fijo por marca, todo sale de la plantilla).

const store = require('./store');
const engine = require('./engine');
const { pickActuators, pickActions } = require('./match');

async function resolve(equipo, accion) {
  const list = await store.load();
  if (!list.length) return { error: 'no hay equipos cargados para manejar' };
  const disponibles = list.map((x) => ({ nombre: x.nombre, acciones: engine.actions(x) }));
  if (!equipo || !String(equipo).trim()) return { equipos: disponibles };   // "¿qué podés manejar?"
  // El LLM a veces deja el equipo anterior y nombra el nuevo en la acción
  // ("X2D" · "estado del combo de abajo"): si la acción nombra uno solo, gana.
  const inAccion = pickActuators(list, accion);
  const found = inAccion.length === 1 ? inAccion : pickActuators(list, equipo);
  if (!found.length) return { error: 'no encontré ese equipo', disponibles };
  if (found.length > 1) return { error: 'hay más de uno con ese nombre: preguntá cuál', opciones: found.map((x) => x.nombre) };
  const a = found[0];
  const names = engine.actions(a);
  const acts = pickActions(names, accion);
  if (!acts.length) return { error: 'ese equipo no tiene esa acción', equipo: a.nombre, acciones: names };
  if (acts.length > 1) return { error: 'no queda claro cuál de estas: preguntá', equipo: a.nombre, opciones: acts };
  return { actuador: a, accion: acts[0] };
}

// ctx: { texto } lo que dijo la persona ("a 70"), { confirmado } para las que piden confirmar.
async function run(a, accion, ctx = {}) {
  const r = await engine.run(a, accion, ctx);
  console.log(`[actuador] ${a.nombre} · ${accion} → ${r.ok ? 'ok' : r.error}`);
  return { ...r, equipo: a.nombre, accion };
}

module.exports = { resolve, run, rules: engine.rules };
