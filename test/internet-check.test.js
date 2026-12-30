'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { hasInternet } = require('../lib/internet-check');

const server = () => new Promise((r) => { const s = net.createServer((c) => c.destroy()).listen(0, '127.0.0.1', () => r(s)); });

test('alcanza con que responda uno', async () => {
  const s = await server();
  assert.equal(await hasInternet({ hosts: [['127.0.0.1', 1], ['127.0.0.1', s.address().port]], timeoutMs: 1000 }), true);
  s.close();
});

test('no responde ninguno: sin internet', async () => {
  assert.equal(await hasInternet({ hosts: [['127.0.0.1', 1]], timeoutMs: 1000 }), false);
});

test('no se queda esperando más del límite', async () => {
  const t0 = Date.now();
  assert.equal(await hasInternet({ hosts: [['10.255.255.1', 443]], timeoutMs: 300 }), false);
  assert.ok(Date.now() - t0 < 1500);
});
