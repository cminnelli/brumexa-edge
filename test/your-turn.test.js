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

test('parlante rápido: abre ~0,2 s después de callar', () => {
  const at = openAt((t) => (t < 1200 ? 8000 : 150));
  assert.ok(at >= 1340 && at <= 1400, String(at));
});
test('parlante lento: espera a que termine de sonar', () => {
  const at = openAt((t) => (t < 1740 ? 8000 : 150), { lagMs: 740 });
  assert.ok(at >= 1880 && at <= 1940, String(at));
});
test('una pausa entre palabras no lo abre antes de tiempo', () => {
  // Silencio de 1100 a 1700 y todavía queda voz hasta 1740, con atraso de 740.
  const at = openAt((t) => (t < 1100 || (t > 1700 && t < 1740) ? 8000 : 150), { lagMs: 740 });
  assert.ok(at > 1840, String(at));
});
test('si le hablan encima del final, abre igual: ya no puede ser el parlante', () => {
  const at = openAt(() => 3000);
  assert.ok(at >= 1660 && at <= 1700, String(at));
});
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
