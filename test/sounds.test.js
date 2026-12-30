'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const fx = require('../lib/sound-effects');

const root = path.join(__dirname, '..');

test('todo sonido que usa el código existe', () => {
  const files = ['server.js', ...fs.readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`)];
  const used = new Set(files.flatMap((f) => [...fs.readFileSync(path.join(root, f), 'utf8').matchAll(/'([a-z_]+\.wav)'/g)].map((m) => m[1])));
  assert.ok(used.size >= 6);
  for (const f of used) assert.ok(fs.existsSync(path.join(root, 'sounds', f)), `falta ${f}`);
});

test('el de "ya te escuché" entra en el parlante de la charla y es corto', () => {
  const pcm = fx.buildChimePcm('pregunta.wav', { sampleRate: 48000, channels: 1 }, 1);
  assert.ok(pcm && pcm.length / 96000 < 0.5);
  assert.equal(fx.buildChimePcm('pregunta.wav', { sampleRate: 44100, channels: 1 }, 1), null);
});
