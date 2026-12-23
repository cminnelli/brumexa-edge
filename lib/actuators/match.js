'use strict';

// Entender "la luz de la impresora 2" o "la x2d" contra lo cargado, y
// "prendé" contra "prender luz". Por palabras en común, sin acentos ni
// mayúsculas; los números cuentan aunque vengan en letras ("dos" = "2").

const NUM = { uno: '1', una: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9', diez: '10' };
const STOP = new Set(['el', 'la', 'los', 'las', 'de', 'del', 'a', 'al', 'y', 'que', 'me', 'mi', 'por', 'favor', 'un', 'una', 'grados', 'archivo']);
// Palabras que significan lo mismo, llevadas a una sola forma.
const VERB = [
  [/^(prend|encend|on$|activ)/, 'prender'],
  [/^(apag|off$|desactiv)/, 'apagar'],
  [/^(abr)/, 'abrir'],
  [/^(cerr)/, 'cerrar'],
  [/^(precalent|calent)/, 'precalentar'],
  [/^(enfri)/, 'enfriar'],
  [/^(reimprim|imprim|repet|mand)/, 'reimprimir'],
  [/^(estado|como$|esta$|anda$|falta$)/, 'estado'],
  [/^(ultim|anterior)/, 'ultimo'],
  [/^(boquill|nozzle|pico|extrusor|hotend)/, 'boquilla'],
  [/^(cama|base|plato|plataforma)/, 'cama'],
];

function words(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean)
    .map((w) => NUM[w] || w).filter((w) => !STOP.has(w))
    .map((w) => (VERB.find(([re]) => re.test(w)) || [null, w])[1]);
}

// Cuántas palabras del pedido aparecen en el texto (los números pesan doble:
// "impresora 2" no puede caer en la impresora 1).
function score(want, text) {
  const have = new Set(words(text));
  let s = 0;
  for (const w of want) if (have.has(w)) s += /\d/.test(w) ? 2 : 1;
  const nums = [...have].filter((w) => /\d/.test(w));
  if (nums.length && want.some((w) => /\d/.test(w)) && !want.some((w) => have.has(w) && /\d/.test(w))) return 0;
  return s;
}

// Los de mejor puntaje (más de uno = empate: "la A1" con dos A1 cargadas).
function bestAll(items, want, textOf) {
  let top = [], topScore = 0;
  for (const it of items) {
    const s = Math.max(...textOf(it).map((t) => score(want, t)));
    if (s > topScore) { top = [it]; topScore = s; } else if (s && s === topScore) top.push(it);
  }
  return top;
}

// → [] ninguno · [a] ese · [a, b…] empate (hay que preguntar cuál)
const pickActuators = (list, text) => bestAll(list, words(text), (a) => [a.nombre, ...(a.alias || [])]);
// Acción: también puede empatar ("precalentar a 120": ¿cama o boquilla?).
const pickActions = (names, text) => (names.length === 1 && !text ? [names[0]] : bestAll(names, words(text), (n) => [n]));

module.exports = { pickActuators, pickActions, words };
