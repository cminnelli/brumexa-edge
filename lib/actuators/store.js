'use strict';

// Dónde viven los actuadores: data/actuators.json (fuera de git, queda en la
// Pi). Tiene secretos (código de la Bambu, URLs con token): nunca sale entero
// de la Pi. Lo que ve el agente es publicList().
//
//   actuador = { id, nombre, alias: [], tipo: 'http' | 'bambu', pin: bool,
//                http:  { acciones: [{ nombre, metodo, url, cuerpo }] },
//                bambu: { ip, serie, codigo } }
//
//   all() · get(id) · save(actuador) · remove(id) · publicList()

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const drivers = require('./drivers');

const FILE = path.join(__dirname, '..', '..', 'data', 'actuators.json');

function all() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; }
}

function _write(list) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 2), 'utf8');
}

function get(id) { return all().find((a) => a.id === id) || null; }

function save(a) {
  const err = drivers.validate(a);
  if (err) throw new Error(err);
  const list = all();
  const item = {
    id: a.id || crypto.randomBytes(4).toString('hex'),
    nombre: String(a.nombre).trim(),
    alias: (a.alias || []).map((s) => String(s).trim()).filter(Boolean),
    tipo: a.tipo,
    pin: !!a.pin,
    [a.tipo]: a[a.tipo],
  };
  const i = list.findIndex((x) => x.id === item.id);
  if (i >= 0) list[i] = item; else list.push(item);
  _write(list);
  return item;
}

function remove(id) { _write(all().filter((a) => a.id !== id)); }

// Sin secretos: nombre, alias y qué acciones tiene cada uno.
function publicList() {
  return all().map((a) => ({ nombre: a.nombre, alias: a.alias, acciones: drivers.actions(a), pidePin: a.pin }));
}

module.exports = { all, get, save, remove, publicList };
