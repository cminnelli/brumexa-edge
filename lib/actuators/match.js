'use strict';

// Entender "la luz de la impresora 2" o "la x2d" contra lo cargado, y
// "prendé" contra "prender luz". Por palabras en común, sin acentos ni
// mayúsculas; los números cuentan aunque vengan en letras ("dos" = "2").

const NUM = { uno: '1', una: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9', diez: '10' };
const STOP = new Set(['el', 'la', 'los', 'las', 'de', 'del', 'a', 'al', 'y', 'que', 'me', 'mi', 'por', 'favor', 'un', 'una']);
// Verbos que significan lo mismo, llevados a una sola forma.
const VERB = [
  [/^(prend|encend|on$|activ)/, 'prender'],
  [/^(apag|off$|desactiv)/, 'apagar'],
  [/^(abr)/, 'abrir'],
  [/^(cerr)/, 'cerrar'],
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

function best(items, want, textOf) {
  let top = null, topScore = 0;
  for (const it of items) {
    const s = Math.max(...textOf(it).map((t) => score(want, t)));
    if (s > topScore) { top = it; topScore = s; }
  }
  return top;
}

const pickActuator = (list, text) => best(list, words(text), (a) => [a.nombre, ...(a.alias || [])]);
const pickAction = (names, text) => (names.length === 1 && !text ? names[0] : best(names, words(text), (n) => [n]));

module.exports = { pickActuator, pickAction, words };
