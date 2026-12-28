'use strict';

// Volumen en porcentaje. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { toPct, toGain, envGain, NOTICE_MAX, MIC_MAX } = require('../lib/volume');

test('ida y vuelta: el % elegido es el que se vuelve a mostrar', () => {
  for (const max of [4, NOTICE_MAX, MIC_MAX]) for (let p = 0; p <= 100; p++) assert.equal(toPct(toGain(p, max), max), p, `${p} % con tope ${max}`);
});
test('0 % es sin sonido, 100 % el tope', () => {
  assert.equal(toGain(0), 0); assert.equal(toGain(100), 4); assert.equal(toGain(100, NOTICE_MAX), 3);
});
test('fuera de rango queda en los bordes', () => {
  assert.equal(toGain(150), 4); assert.equal(toGain(-5), 0); assert.equal(toPct(20), 100); assert.equal(toPct('x'), 0);
});
test('.env: 0 se respeta, vacío usa el valor de fábrica', () => {
  assert.equal(envGain('0', 1), 0); assert.equal(envGain('', 1), 1); assert.equal(envGain(undefined, 1), 1); assert.equal(envGain('1.42', 1), 1.42);
});
