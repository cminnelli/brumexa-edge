'use strict';

// Falló la charla: luz de "sin servidor" hasta que vuelva a contestar. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const leds = require('../lib/leds');
const state = () => leds.getMoment().state;

test('sin respuesta: queda en "sin servidor", no vuelve a "piensa"', () => {
  leds.thinking(); leds.answerFailed();
  assert.equal(state(), 'sin-servidor');
});
test('la llaman: luces de siempre; si falla, vuelve; si contesta, se va', () => {
  leds.listening(); assert.equal(state(), 'escucha');
  leds.thinking();  assert.equal(state(), 'piensa');
  leds.answerFailed(); assert.equal(state(), 'sin-servidor');
  leds.listening(); leds.answerOk(); leds.sleep();
  assert.equal(state(), 'dormida');
});
test('API caída: al volver se va sola', () => {
  leds.setServerHealth(false); leds.answerFailed(); assert.equal(state(), 'sin-servidor');
  leds.setServerHealth(true); assert.equal(state(), 'dormida');
});
test('sin Wi-Fi: el rojo tampoco vuelve a "piensa"', () => {
  leds.setNetworkHealth('disconnected'); leds.thinking(); leds.brumexaError(4000);
  assert.equal(state(), 'sin-wifi');
  leds.setNetworkHealth('ok');
});
test.after(() => { leds.off(); setTimeout(() => process.exit(), 50); });
