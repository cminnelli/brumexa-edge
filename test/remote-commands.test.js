'use strict';

// Órdenes del admin por el latido. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const commands = require('../lib/device-commands');
const remote = require('../lib/remote-commands');

const state = { vol: 80, luz: 100, rings: 0, restarts: 0, busy: false };
commands.configure({ getVolume: () => state.vol, setVolume: (v) => { state.vol = v; }, getLight: () => state.luz, setLight: (v) => { state.luz = v; }, pinHash: () => 'x' });
remote.configure({
  run: commands.remote, isBusy: () => state.busy,
  ring: () => { state.rings++; return { ok: true, sonido: true }; },
  restart: () => { state.restarts++; return { ok: true }; },
});
const take = () => { const r = remote.results(); remote.delivered(r); return r; };

test('cambia volumen y luces sin PIN, y contesta con el valor', async () => {
  await remote.handle([{ id: 'a', code: 'VOL', value: 0 }, { id: 'b', code: 'LUZ', value: 40 }]);
  assert.equal(state.vol, 0); assert.equal(state.luz, 40);
  const r = take(); assert.deepEqual(r.map((x) => [x.id, x.ok]), [['a', true], ['b', true]]); assert.equal(r[0].volumen, 0);
});

test('la misma orden reenviada se hace una sola vez', async () => {
  await remote.handle([{ id: 'c', code: 'SONAR' }]); await remote.handle([{ id: 'c', code: 'SONAR' }]);
  assert.equal(state.rings, 1); assert.equal(take().length, 1);
});

test('la respuesta se guarda hasta que la API la recibe', async () => {
  await remote.handle([{ id: 'd', code: 'VOL', value: 50 }]);
  assert.equal(remote.results().length, 1); assert.equal(remote.results().length, 1); take(); assert.equal(remote.results().length, 0);
});

test('modo tranquilo y vuelta a como estaba', async () => {
  state.vol = 70; state.luz = 90;
  await remote.handle([{ id: 'e', code: 'MODO', value: 'tranquilo' }]);
  assert.ok(commands.isQuiet()); assert.equal(state.vol, 35);
  await remote.handle([{ id: 'f', code: 'MODO', value: 'normal' }]);
  assert.ok(!commands.isQuiet()); assert.equal(state.vol, 70); assert.equal(state.luz, 90); take();
});

test('en una charla no suena ni se reinicia', async () => {
  state.busy = true; const before = state.rings;
  await remote.handle([{ id: 'g', code: 'REINICIAR' }, { id: 'h', code: 'SONAR' }]);
  assert.equal(state.restarts, 0); assert.equal(state.rings, before);
  assert.ok(take().every((r) => !r.ok && /charla/.test(r.error))); state.busy = false;
});

test('lo que no está en la lista se rechaza', async () => {
  await remote.handle([{ id: 'i', code: 'UNLOCK', value: '1234' }, { id: 'j', code: 'constructor' }, { id: 'k', code: 'VOL', value: 'x' }, null, {}]);
  assert.deepEqual(take().map((r) => r.ok), [false, false, false]);
});
