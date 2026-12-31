'use strict';

// La sala de voz no deja entrar: avisar al toque. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLinkHealth } = require('../lib/link-health');

const make = () => { const c = { t: 0 }; c.link = createLinkHealth({ holdMs: 60000, now: () => c.t }); return c; };

test('sin minutos (429): caída desde el primer fallo', () => {
  const { link } = make();
  link.fail('engine: signal failure: client error: 429 Too Many Requests - connection minutes limit exceeded');
  assert.equal(link.isDown(), true);
});
test('un hipo suelto no cuenta; dos seguidos sí', () => {
  const { link } = make();
  link.fail('Timeout conectando a LiveKit (30s)');
  assert.equal(link.isDown(), false);
  link.fail('Timeout conectando a LiveKit (30s)');
  assert.equal(link.isDown(), true);
});
test('cuando conecta, deja de estar caída', () => {
  const { link } = make();
  link.fail('429'); link.ok();
  assert.equal(link.isDown(), false);
  link.fail('timeout');
  assert.equal(link.isDown(), false);
});
test('si pasa un minuto sin saber nada, se vuelve a probar de verdad', () => {
  const c = make();
  c.link.fail('429'); c.t = 59000;
  assert.equal(c.link.isDown(), true);
  c.t = 61000;
  assert.equal(c.link.isDown(), false);
});
