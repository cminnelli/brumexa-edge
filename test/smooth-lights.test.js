'use strict';

// Cambios de luz encimados: siempre fundidos, sin saltos. Uso: npm test
const Module = require('node:module');
const frames = [];
const load = Module._load;
Module._load = function (name, ...rest) {
  return name === 'rpi-ws281x' ? { configure() {}, render: (px) => frames.push([performance.now(), Array.from(px)]), reset() {} } : load.call(this, name, ...rest);
};
const test = require('node:test');
const assert = require('node:assert/strict');
const leds = require('../lib/leds');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('cada luz entra desde lo que se ve, aunque la anterior no haya terminado', async () => {
  leds.init(); leds.breathe(); await wait(300);
  for (const go of [leds.listening, leds.thinking, leds.answerFailed, leds.listening, () => leds.brumexaError(200), leds.connecting, leds.thinking, leds.sleep]) { go(); await wait(130); }
  await wait(500);
  let worst = 0;
  for (let f = 1; f < frames.length; f++) {
    const steps = Math.max(1, (frames[f][0] - frames[f - 1][0]) / 16);
    for (let i = 0; i < 8; i++) for (const sh of [16, 8, 0]) {
      worst = Math.max(worst, Math.abs((frames[f][1][i] >> sh & 255) - (frames[f - 1][1][i] >> sh & 255)) / steps);
    }
  }
  assert.ok(frames.length > 60, `pocos cuadros: ${frames.length}`);
  assert.ok(worst < 60, `salto de ${Math.round(worst)} en un cuadro`);   // con el bug: ~220
});
test.after(() => { leds.off(); setTimeout(() => process.exit(), 50); });
