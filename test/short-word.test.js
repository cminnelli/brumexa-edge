'use strict';

// Palabras cortas dichas bajito ("sí"): el volumen cae antes de los 3 ticks,
// pero Silero oyó voz. Silero va simulado: cada bloque es la hora en que dio alto.
const test = require('node:test');
const assert = require('node:assert');

process.env.MIC_TALK_THRESHOLD_DBFS = '-38';
const vad = require('../lib/vad-gate');
let voiceBlocks = [];
let clock = 1e6; // cada caso arranca más tarde que el anterior: el reloj nunca vuelve atrás
vad.isReady = () => true;
vad.countAboveThreshold = (ms) => voiceBlocks.filter(t => t >= Date.now() - ms).length;
vad.getMaxScore = (ms) => (vad.countAboveThreshold(ms) ? 1 : 0);
const gate = require('../lib/mic-speech-gate');

const LOUD = 0.1, QUIET = 0.001;

function run(t, ticks) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: (clock += 60000) });
  voiceBlocks = [];
  let opened = false;
  for (const [level, blocks] of ticks) {
    t.mock.timers.tick(125);
    for (let i = 0; i < blocks; i++) voiceBlocks.push(Date.now() - i * 32);
    opened = gate.feed(level) || opened;
  }
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(125); gate.feed(QUIET); }
  assert.strictEqual(gate.isVoiceActive(), false, 'tiene que volver a cerrarse');
  return opened;
}

test('un "sí" bajito abre aunque el volumen dure un solo tick', (t) => {
  assert.strictEqual(run(t, [[QUIET, 0], [LOUD, 2], [QUIET, 3]]), true);
});

test('un golpe no abre', (t) => {
  assert.strictEqual(run(t, [[QUIET, 0], [LOUD, 1], [QUIET, 0], [QUIET, 0]]), false);
});

test('voz sin volumen (alguien lejos) no abre', (t) => {
  assert.strictEqual(run(t, [[QUIET, 3], [QUIET, 3], [QUIET, 3]]), false);
});

test('el eco de Brumexa mientras el mic está silenciado no cuenta', (t) => {
  assert.strictEqual(run(t, [[0, 4], [0, 4], [LOUD, 0], [QUIET, 0]]), false);
});
