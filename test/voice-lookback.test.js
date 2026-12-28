'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createLookback, MAX_MS } = require('../lib/voice-lookback');

const filled = (n) => { const l = createLookback(20); for (let i = 1; i <= n; i++) l.push(i); return l; };

test('voz confirmada a tiempo: no reenvía nada', () => {
  assert.deepStrictEqual(filled(60).take(150, 20), []);          // 150 + 200 de margen < 400 que esperan
});
test('voz confirmada tarde: devuelve justo lo que falta, en orden', () => {
  assert.deepStrictEqual(filled(60).take(300, 20), [56, 57, 58, 59, 60]);   // 500 ms − 400 ms = 5 frames
});
test('no guarda más que el máximo', () => {
  assert.strictEqual(filled(500).take(5000, 20).length, MAX_MS / 20);
});
test('no repite lo que ya salió con voz ni lo ya recuperado', () => {
  const l = filled(30); l.push(null); l.push(99);
  assert.deepStrictEqual(l.take(1000, 0), [99]);
  assert.deepStrictEqual(l.take(1000, 0), []);
});
test('sin saber cuándo empezó, no reenvía', () => {
  assert.deepStrictEqual(filled(60).take(null, 0), []);
});
