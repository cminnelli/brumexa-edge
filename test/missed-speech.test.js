'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMissedSpeech } = require('../lib/missed-speech');

function run(state, until = 20000) {
  const w = createMissedSpeech(), out = [];
  for (let at = 0; at <= until; at += 250) if (w.feed({ at, voice: false, thinking: false, sounding: false, ...state(at) })) out.push(at);
  return out;
}
const between = (t, a, b) => t >= a && t < b;

test('hablaste y nadie reaccionó: pide que repitas, una vez', () => {
  assert.deepEqual(run((t) => ({ voice: between(t, 1000, 3000) })), [6000]);
});
test('contesta: no pide nada', () => {
  assert.deepEqual(run((t) => ({ voice: between(t, 1000, 3000), thinking: between(t, 3500, 9000), sounding: between(t, 9000, 12000) })), []);
});
test('empezó a pensar y lo descartó: pide que repitas', () => {
  assert.deepEqual(run((t) => ({ voice: between(t, 1000, 3000), thinking: between(t, 3500, 5000) })), [7750]);
});
test('algo que parecía voz y no entró: también pide que repitas', () => {
  const w = createMissedSpeech(), quiet = { voice: false, thinking: false, sounding: false };
  w.feed({ at: 0, ...quiet }); w.doubt(1000);
  assert.equal(w.feed({ at: 3900, ...quiet }), false);
  assert.equal(w.feed({ at: 4000, ...quiet }), true);
});
test('una tos no cuenta', () => {
  assert.deepEqual(run((t) => ({ voice: between(t, 1000, 1750) })), []);
});
test('no insiste más de dos veces seguidas', () => {
  const talk = (t) => between(t % 10000, 1000, 3000), ask = (t) => between(t % 10000, 6500, 8000);
  assert.equal(run((t) => ({ voice: talk(t), sounding: ask(t) }), 50000).length, 2);
});
