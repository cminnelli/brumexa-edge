'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createRepeatFilter } = require('../lib/log-repeat');

test('una línea repetida sale 3 veces y después se resume', () => {
  const f = createRepeatFilter();
  let shown = 0;
  for (let i = 0; i < 1000; i++) if (f.pass('error', 'spawn aplay ENOENT', i * 10)) shown++;
  assert.equal(shown, 3);
  assert.deepEqual(f.tick(10_000), [{ level: 'error', text: '↻ 997 veces más en 10 s: spawn aplay ENOENT' }]);
});

test('si sigue repitiéndose, un aviso por minuto', () => {
  const f = createRepeatFilter();
  let notes = 0;
  for (let t = 0; t <= 130_000; t += 100) { f.pass('warn', `trabado ${t} ms`, t); if (t % 5000 === 0) notes += f.tick(t).length; }
  assert.equal(notes, 3);   // a los 10 s, 70 s y 130 s
});

test('errores con distinto número no se mezclan', () => {
  const f = createRepeatFilter({ limit: 1 });
  assert.ok(f.pass('error', 'la API respondió 401', 0));
  assert.ok(f.pass('error', 'la API respondió 500', 0));
  assert.ok(!f.pass('error', 'la API respondió 500', 1));
});

test('cuando para, la próxima vez vuelve a salir', () => {
  const f = createRepeatFilter({ limit: 1 });
  f.pass('log', 'hola', 0); f.pass('log', 'hola', 1);
  assert.equal(f.tick(10_001).length, 1);
  assert.ok(f.pass('log', 'hola', 20_000));
});
