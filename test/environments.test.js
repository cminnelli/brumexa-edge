'use strict';

// Pruebas del switch Local / Hosteado, con servidores falsos. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEnvironments, localUrlFrom } = require('../lib/environments');

const HOSTED = 'https://brumexa-rag-api.onrender.com';
const PC = '::ffff:192.168.0.20', PC_URL = 'http://192.168.0.20:4000';

/** servers: { url: { 'equipo|clave': true } } — los que no están, no responden. */
function setup(env, servers) {
  const logins = [];
  const fetchImpl = async (u, opts) => {
    const base = Object.keys(servers).find((s) => u.startsWith(s + '/'));
    if (!base) throw new Error('fetch failed');
    const s = servers[base];
    if (u.endsWith('/health')) return { ok: true, json: async () => (s.notBrumexa ? { hola: 1 } : { status: 'ok' }) };
    const b = JSON.parse(opts.body); logins.push(`${base} ${b.device_id}`);
    const status = s.status || (s[`${b.device_id}|${b.api_key}`] ? 200 : 401);
    return { ok: status === 200, status };
  };
  let applied = 0;
  const e = createEnvironments({ getVal: (k) => env[k] || '', apply: async (v) => { applied++; Object.assign(env, v); }, fetchImpl });
  return { e, env, logins, applied: () => applied };
}
const base = (o = {}) => ({ RAG_API_URL: HOSTED, BRUMEXA_DEVICE_ID: 'pi-1', BRUMEXA_API_KEY: 'k1', ...o });

test('la IP del navegador arma la URL local', () => {
  assert.equal(localUrlFrom(PC), PC_URL);
  assert.equal(localUrlFrom('::1'), 'http://localhost:4000');
  assert.equal(localUrlFrom('2800:810::5'), 'http://[2800:810::5]:4000');
  assert.equal(localUrlFrom('fe80::1%wlan0'), null);
  assert.equal(localUrlFrom(undefined), null);
});

test('reconoce en qué entorno está', () => {
  const at = (url) => setup(base({ RAG_API_URL: url }), {}).e.status(PC).active;
  assert.equal(at(HOSTED + '/'), 'hosted');
  assert.equal(at('http://192.168.1.9:4000'), 'local');
  assert.equal(at('http://localhost:4000'), 'local');
  assert.equal(at('https://otro.com'), 'other');
  assert.equal(at('https://10.ejemplo.com'), 'other');
});

test('pasa a local con la IP de la compu y vuelve a hosteado', async () => {
  const s = setup(base(), { [PC_URL]: { 'pi-1|k1': true }, [HOSTED]: { 'pi-1|k1': true } });
  assert.equal((await s.e.switchTo('local', PC)).active, 'local');
  assert.equal(s.env.RAG_API_URL, PC_URL);
  assert.equal((await s.e.switchTo('hosted', PC)).active, 'hosted');
  assert.equal(s.env.RAG_API_URL, HOSTED);
});

test('si cambió la IP de la compu, usa la nueva', async () => {
  const s = setup(base({ LOCAL_API_URL: 'http://192.168.0.7:4000' }), { [PC_URL]: { 'pi-1|k1': true } });
  await s.e.switchTo('local', PC);
  assert.equal(s.env.RAG_API_URL, PC_URL);
  assert.equal(s.env.LOCAL_API_URL, PC_URL);
});

test('desde el celular usa la última compu que anduvo', async () => {
  const s = setup(base({ LOCAL_API_URL: PC_URL }), { [PC_URL]: { 'pi-1|k1': true } });
  await s.e.switchTo('local', '192.168.0.99');
  assert.equal(s.env.RAG_API_URL, PC_URL);
});

test('recuerda la clave de cada lado', async () => {
  const s = setup(base({ CREDS_PRESET_2_URL: 'http://192.168.0.3:4000', CREDS_PRESET_2_DEVICE: 'pi-local', CREDS_PRESET_2_KEY: 'k2' }),
    { [PC_URL]: { 'pi-local|k2': true }, [HOSTED]: { 'pi-1|k1': true } });
  await s.e.switchTo('local', PC);
  assert.equal(s.env.BRUMEXA_DEVICE_ID, 'pi-local');
  await s.e.switchTo('hosted', PC);
  assert.deepEqual([s.env.BRUMEXA_DEVICE_ID, s.env.BRUMEXA_API_KEY], ['pi-1', 'k1']);
  s.logins.length = 0;
  await s.e.switchTo('local', PC);
  assert.deepEqual(s.logins, [`${PC_URL} pi-local`], 'la segunda vez entra directo');
});

test('si algo falla no cambia nada', async () => {
  for (const [servers, target, re] of [
    [{}, 'local', /No encontré Brumexa/],
    [{}, 'hosted', /no responde/],
    [{ [PC_URL]: { notBrumexa: true } }, 'local', /No encontré Brumexa/],
    [{ [PC_URL]: {} }, 'local', /no conoce a este equipo/],
    [{ [PC_URL]: { status: 500 } }, 'local', /error \(500\)/],
    [{ [PC_URL]: { status: 429 } }, 'local', /Demasiados intentos/],
    [{}, 'otro', /inválido/],
  ]) {
    const s = setup(base(), servers), before = { ...s.env };
    await assert.rejects(s.e.switchTo(target, PC), re);
    assert.deepEqual(s.env, before);
    assert.equal(s.applied(), 0);
  }
});

test('dos toques seguidos: el segundo se rechaza y después se puede volver a usar', async () => {
  const s = setup(base(), { [PC_URL]: { 'pi-1|k1': true } });
  const first = s.e.switchTo('local', PC);
  await assert.rejects(s.e.switchTo('local', PC), /Ya se está cambiando/);
  await first;
  await s.e.switchTo('local', PC);
});
