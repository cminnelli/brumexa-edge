'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Copia del módulo en una carpeta temporal, con sus dependencias simuladas.
function load(kinds) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frases-'));
  fs.mkdirSync(path.join(dir, 'lib')); fs.mkdirSync(path.join(dir, 'data'));
  fs.copyFileSync(path.join(__dirname, '..', 'lib', 'local-greeting.js'), path.join(dir, 'lib', 'local-greeting.js'));
  fs.writeFileSync(path.join(dir, 'lib', 'rag-auth.js'), "exports.getBusinessId = () => 'n';");
  fs.writeFileSync(path.join(dir, 'lib', 'rag-token.js'), "exports.getApiInfo = () => ({ deviceId: 'd' });");
  for (const k of kinds) {
    fs.writeFileSync(path.join(dir, 'data', `${k}.json`), JSON.stringify({ etag: k, text: k, owner: 'n|d' }));
    fs.writeFileSync(path.join(dir, 'data', `${k}.pcm`), Buffer.alloc(4));
  }
  const g = require(path.join(dir, 'lib', 'local-greeting.js'));
  g.load();
  return g;
}
const say = (g, family, n) => Array.from({ length: n }, () => g.next(family)?.text);

test('rota las tres en orden y vuelve a empezar', () => {
  const g = load(['error', 'error2', 'error3', 'offline', 'offline2']);
  assert.deepEqual(say(g, 'error', 4), ['error', 'error2', 'error3', 'error']);
  assert.deepEqual(say(g, 'offline', 3), ['offline', 'offline2', 'offline']);
});

test('con una sola (la del dueño) repite esa; sin ninguna, null', () => {
  const g = load(['error']);
  assert.deepEqual(say(g, 'error', 2), ['error', 'error']);
  assert.equal(g.next('offline'), null);
});
