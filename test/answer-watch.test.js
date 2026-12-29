'use strict';

// Preguntaste y no contesta: avisar. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAnswerWatch, answerLimitMs } = require('../lib/answer-watch');

// Avanza de a 50 ms y devuelve los momentos en que avisa.
function run(state, until = 40000) {
  const w = createAnswerWatch(), out = [];
  for (let at = 0; at <= until; at += 50) if (w.feed({ at, limitMs: 12000, waiting: false, sounding: false, ...state(at) })) out.push(at);
  return out;
}

test('sin respuesta: avisa una sola vez, a los 12 s', () => {
  assert.deepEqual(run(() => ({ waiting: true })), [12000]);
});
test('contesta a tiempo: no avisa', () => {
  assert.deepEqual(run((t) => ({ waiting: t < 8000 })), []);
});
test('una muletilla reinicia la espera', () => {
  assert.deepEqual(run((t) => ({ waiting: true, sounding: t >= 5000 && t <= 6000 })), [18000]);
});
test('otra pregunta sin respuesta vuelve a avisar', () => {
  assert.deepEqual(run((t) => ({ waiting: t < 15000 || t >= 20000 })), [12000, 32000]);
});
test('avisa antes del corte por silencio', () => {
  assert.equal(answerLimitMs(12000, 20000), 12000);
  assert.equal(answerLimitMs(12000, 10000), 8000);
  assert.equal(answerLimitMs(12000, 0), 12000);
});
