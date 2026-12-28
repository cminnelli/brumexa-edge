'use strict';

// "Te toca": el mic se abre apenas el parlante calla y la luz sale ahí. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMicReopen } = require('../lib/mic-reopen');

// Frames de 20 ms desde 0: pico según la hora. Devuelve cuándo abre (null = nunca).
function openAt(peakAt, { lagMs = 200, lastLoudAt = 1000, ambient = 200, until = 3000 } = {}) {
  const m = createMicReopen();
  for (let at = 20; at <= until; at += 20) if (m.feed({ at, peak: peakAt(at), ambient, lastLoudAt, lagMs })) return at;
  return null;
}

test('parlante rápido: abre ~0,6 s después, no 1,5', () => {
  const at = openAt((t) => (t < 1200 ? 8000 : 150));
  assert.ok(at >= 1500 && at <= 1600, String(at));
});
test('parlante lento: espera a que termine de sonar', () => {
  const at = openAt((t) => (t < 1740 ? 8000 : 150), { lagMs: 740 });
  assert.ok(at >= 2040 && at <= 2120, String(at));
});
test('una pausa entre palabras no lo abre antes de tiempo', () => {
  // Silencio de 1100 a 1700 y todavía queda voz hasta 1740, con atraso de 740.
  const at = openAt((t) => (t < 1100 || (t > 1700 && t < 1740) ? 8000 : 150), { lagMs: 740 });
  assert.ok(at > 2000, String(at));
});
test('si se sigue oyendo el parlante, no abre', () => assert.equal(openAt(() => 3000), null));
test('sin medición, no abre (queda el margen fijo)', () => assert.equal(openAt(() => 100, { lagMs: null }), null));
test('ambiente ruidoso: el ruido parejo cuenta como silencio', () => assert.ok(openAt((t) => (t < 1200 ? 9000 : 1100), { ambient: 700 })));

test('luces: contestando → te toca → tu voz → piensa', () => {
  const leds = require('../lib/leds');
  leds.answering();
  assert.equal(leds.getMoment().state, 'habla');
  for (let i = 0; i < 5; i++) leds.agentSpeaking(0.5);
  leds.yourTurn(20000);                       // sin esperar el hangover de la voz
  assert.equal(leds.getMoment().state, 'espera');
  leds.agentSpeaking(0);
  assert.equal(leds.getMoment().state, 'espera');
  leds.thinking();
  assert.equal(leds.getMoment().state, 'piensa');
});
