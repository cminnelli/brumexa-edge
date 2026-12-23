'use strict';

// Completa "{ip}", "{archivo.ruta}", "{valor}"… en textos y en objetos JSON
// (recorre todo: claves no, valores sí). Lo que no existe queda vacío.
//   fill('mqtts://{ip}:8883', { ip: '1.2.3.4' }) → 'mqtts://1.2.3.4:8883'

const RE = /\{([a-zA-Z_][\w.]*)\}/g;

const get = (vars, dotted) => dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), vars);

function fill(value, vars) {
  if (typeof value === 'string') return value.replace(RE, (_, k) => { const v = get(vars, k); return v == null ? '' : String(v); });
  if (Array.isArray(value)) return value.map((v) => fill(v, vars));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fill(v, vars);
    return out;
  }
  return value;
}

// Nombres de {campo} que usa un valor (para saber si falta alguno).
const refs = (value) => [...JSON.stringify(value ?? null).matchAll(RE)].map((m) => m[1]);

module.exports = { fill, refs };
