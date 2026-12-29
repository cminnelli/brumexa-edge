'use strict';

// Voz que Silero no confirma (0,2 a 0,47; pide 0,5) pero sostenida: en una charla
// entra igual. Datos de la charla del 2026-12-29, 12:40:48.
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.MIC_TALK_THRESHOLD_DBFS = '-38';
const vad = require('../lib/vad-gate');
let blocks = [];
let clock = 5e6;
vad.isReady = () => true;
const inWindow = (ms) => blocks.filter(b => b.t >= Date.now() - ms);
vad.countAboveThreshold = (ms, th) => inWindow(ms).filter(b => b.score >= th).length;
vad.getMaxScore = (ms) => Math.max(0, ...inWindow(ms).map(b => b.score));
const gate = require('../lib/mic-speech-gate');

function run(t, { score, level, ticks, on = true, muted = false }) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: (clock += 60000) });
  blocks = [];
  gate.setDoubtfulVoice(on);
  let opened = false, doubts = 0;
  gate.onDoubt(() => doubts++);
  for (let i = 0; i < ticks; i++) {
    t.mock.timers.tick(100);
    for (let k = 0; k < 3; k++) blocks.push({ t: Date.now() - k * 32, score: k === 1 ? score / 2 : score });
    opened = gate.feed(muted ? 0 : level) || opened;
  }
  const held = gate.isVoiceActive();
  for (let i = 0; i < 25; i++) { t.mock.timers.tick(100); gate.feed(0.001); }
  assert.equal(gate.isVoiceActive(), false, 'tiene que volver a cerrarse');
  gate.setDoubtfulVoice(false);
  return { opened, held, doubts };
}

test('voz dudosa sostenida: entra y se mantiene hasta que termina', (t) => {
  assert.deepEqual(run(t, { score: 0.3, level: 0.12, ticks: 22 }), { opened: true, held: true, doubts: 0 });
});
test('muy corta: no entra', (t) => assert.equal(run(t, { score: 0.3, level: 0.12, ticks: 4 }).opened, false));
test('corta y dudosa: no entra, pero avisa', (t) => assert.equal(run(t, { score: 0.3, level: 0.12, ticks: 4 }).doubts, 1));
test('ruido corto: ni entra ni avisa', (t) => assert.equal(run(t, { score: 0.02, level: 0.2, ticks: 4 }).doubts, 0));
test('ruido fuerte (Silero en cero): no entra', (t) => assert.equal(run(t, { score: 0.02, level: 0.2, ticks: 40 }).opened, false));
test('gente lejos, bajita: no entra', (t) => assert.equal(run(t, { score: 0.3, level: 0.005, ticks: 40 }).opened, false));
test('fuera de una charla queda como siempre', (t) => assert.equal(run(t, { score: 0.3, level: 0.12, ticks: 22, on: false }).opened, false));
test('mientras habla Brumexa no cuenta', (t) => assert.equal(run(t, { score: 0.4, level: 0.12, ticks: 22, muted: true }).opened, false));

test('el final de la voz de Brumexa al abrir el mic no cuenta como tuyo', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: (clock += 60000) });
  blocks = [];
  let doubts = 0;
  gate.setDoubtfulVoice(true); gate.onDoubt(() => doubts++);
  const tick = (level, score) => { t.mock.timers.tick(100); for (let k = 0; k < 3; k++) blocks.push({ t: Date.now() - k * 32, score }); gate.feed(level); };
  for (let i = 0; i < 10; i++) tick(0, 1);          // habla Brumexa, mic apagado
  for (let i = 0; i < 3; i++) tick(0.04, 0.45);     // mic abierto: scores atrasados + ruido de fondo
  for (let i = 0; i < 20; i++) tick(0.04, 0.03);
  tick(0.001, 0);
  assert.equal(doubts, 0);
  assert.equal(gate.isVoiceActive(), false);
  gate.setDoubtfulVoice(false);
});
