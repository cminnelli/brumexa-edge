'use strict';

// Pruebas de las conexiones del panel, con servidores falsos. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createConnections, thisComputerUrl, MAX_CONNECTIONS } = require('../lib/connections');

const HOSTED = 'https://brumexa-rag-api.onrender.com', LOCAL = 'http://192.168.0.20:4000';
const PC = '::ffff:192.168.0.20';
const K = (n) => 'brx_' + String(n).repeat(64);

/** servers: { url: { 'equipo|clave': true, status? } } — los que no están, no responden. */
function setup(servers = {}, env = {}) {
  env = { RAG_API_URL: HOSTED, BRUMEXA_DEVICE_ID: 'pi', BRUMEXA_API_KEY: K(1), ...env };
  const connected = [];
  const fetchImpl = async (u, opts) => {
    const base = Object.keys(servers).find((s) => u.startsWith(s + '/'));
    if (!base) throw new Error('fetch failed');
    const s = servers[base];
    if (u.endsWith('/health')) return { ok: true, json: async () => (s.other ? {} : { status: 'ok' }) };
    const b = JSON.parse(opts.body), status = s.status || (s[`${b.device_id}|${b.api_key}`] ? 200 : 401);
    return { ok: status === 200, status };
  };
  const c = createConnections({ getVal: (k) => env[k] || '', write: (v) => Object.assign(env, v), connect: (x) => connected.push(x.url), fetchImpl });
  return { c, env, connected, names: () => c.list(PC).connections.map((x) => x.name + (x.active ? '*' : '')) };
}
const both = { [HOSTED]: { [`pi|${K(1)}`]: true }, [LOCAL]: { [`pi|${K(2)}`]: true } };
const local = { name: 'Local', url: LOCAL + '/', deviceId: 'pi', apiKey: K(2) };

test('dirección de la compu que abrió el panel', () => {
  assert.equal(thisComputerUrl(PC), LOCAL);
  assert.equal(thisComputerUrl('::1'), 'http://localhost:4000');
  assert.equal(thisComputerUrl('2800:810::5'), 'http://[2800:810::5]:4000');
  assert.equal(thisComputerUrl('fe80::1%wlan0'), null);
});

test('crear una conexión nueva no pisa la que está en uso', async () => {
  const s = setup(both);
  await s.c.save({ name: 'Hosteado', url: HOSTED, deviceId: 'pi', fromCurrent: true });
  await s.c.save(local);
  assert.deepEqual(s.names(), ['Hosteado*', 'Local']);
  assert.deepEqual(s.connected, [], 'guardar no cambia de servidor');
});

test('va y vuelve entre conexiones, cada una con su clave', async () => {
  const s = setup(both);
  await s.c.save({ name: 'Hosteado', url: HOSTED, deviceId: 'pi', fromCurrent: true });
  const { slot } = await s.c.save(local);
  await s.c.use(slot, PC);
  assert.deepEqual([s.env.RAG_API_URL, s.env.BRUMEXA_API_KEY], [LOCAL, K(2)]);
  await s.c.use(1, PC);
  assert.deepEqual([s.env.RAG_API_URL, s.env.BRUMEXA_API_KEY], [HOSTED, K(1)]);
  assert.deepEqual(s.connected, [LOCAL, HOSTED]);
});

test('al cambiar, la conexión en uso sin guardar queda en la lista', async () => {
  const s = setup(both);
  const { slot } = await s.c.save(local);
  await s.c.use(slot, PC);
  assert.deepEqual(s.names(), ['Local*', 'Hosteado']);
});

test('si no puede conectar, no cambia nada y dice por qué', async () => {
  for (const [servers, over, re] of [
    [{}, {}, /No encontré Brumexa prendido/],
    [{ [LOCAL]: { other: true } }, {}, /No encontré Brumexa prendido/],
    [{}, { url: 'https://otro.com' }, /no responde/],
    [{}, { url: 'http://localhost:4000' }, /propio dispositivo.*192\.168\.0\.20:4000/],
    [{ [LOCAL]: {} }, {}, /rechazó la clave/],
    [{ [LOCAL]: { status: 403 } }, {}, /inactivo/],
    [{ [LOCAL]: { status: 429 } }, {}, /frenó los intentos/],
    [{ [LOCAL]: { status: 500 } }, {}, /error \(500\)/],
  ]) {
    const s = setup(servers); const { slot } = await s.c.save({ ...local, ...over });
    const before = { ...s.env };
    await assert.rejects(s.c.use(slot, PC), re);
    assert.deepEqual(s.env, before); assert.deepEqual(s.connected, []);
  }
});

test('editar la que está en uso: prueba los datos nuevos antes de aplicarlos', async () => {
  const s = setup({ [HOSTED]: { [`pi|${K(1)}`]: true, [`pi|${K(3)}`]: true } });
  const { slot } = await s.c.save({ name: 'Hosteado', url: HOSTED, deviceId: 'pi', fromCurrent: true });
  await assert.rejects(s.c.save({ slot, name: 'Hosteado', url: HOSTED, deviceId: 'pi', apiKey: K(4) }, PC), /rechazó la clave/);
  assert.equal(s.env.BRUMEXA_API_KEY, K(1));
  await s.c.save({ slot, name: 'Nube', url: HOSTED, deviceId: 'pi', apiKey: K(3) }, PC);
  assert.equal(s.env.BRUMEXA_API_KEY, K(3));
  assert.deepEqual(s.names(), ['Nube*']);
  await s.c.save({ slot, name: 'Producción', url: HOSTED, deviceId: 'pi' }, PC);
  assert.equal(s.connected.length, 1, 'cambiar solo el nombre no reconecta');
});

test('valida los datos', async () => {
  const s = setup(both); await s.c.save(local);
  for (const [over, re] of [[{ name: ' ' }, /nombre a la conexión/], [{ name: 'local' }, /Ya hay una conexión/], [{ name: 'B', url: 'httoa://x' }, /http:\/\//], [{ name: 'B', url: 'localhost:4000' }, /http:\/\//],
    [{ name: 'B', deviceId: '' }, /nombre del equipo/], [{ name: 'B', apiKey: '' }, /Falta la clave/], [{ name: 'B', apiKey: 'brx_12' }, /incompleta/]]) {
    await assert.rejects(s.c.save({ ...local, ...over }), re);
  }
  await s.c.save({ ...local, name: 'x\nBRUMEXA_API_KEY=y' });
  assert.equal(s.env.CREDS_PRESET_2_NAME, 'x BRUMEXA_API_KEY=y', 'no se pueden colar líneas en el .env');
});

test('borrar: la que está en uso no; el lugar se reutiliza', async () => {
  const s = setup(both);
  await s.c.save({ name: 'Hosteado', url: HOSTED, deviceId: 'pi', fromCurrent: true });
  for (let i = 2; i <= MAX_CONNECTIONS; i++) await s.c.save({ ...local, name: `L${i}` });
  await assert.rejects(s.c.save({ ...local, name: 'otra' }), /borrá una/);
  await assert.rejects(s.c.remove(1), /en uso/);
  await s.c.remove(3);
  assert.equal((await s.c.save({ ...local, name: 'otra' })).slot, 3);
});

test('la lista no incluye las claves', async () => {
  const s = setup(both); await s.c.save(local);
  assert.ok(!JSON.stringify(s.c.list(PC)).includes('brx_'));
});

test('dos cambios a la vez: el segundo se rechaza', async () => {
  const s = setup(both); const { slot } = await s.c.save(local);
  const first = s.c.use(slot, PC);
  await assert.rejects(s.c.use(slot, PC), /Ya se está cambiando/);
  await first;
});

test('probar usa lo que está escrito, no lo guardado, y no cambia nada', async () => {
  const s = setup({ [LOCAL]: { [`pi|${K(3)}`]: true } }, { RAG_API_URL: LOCAL, BRUMEXA_API_KEY: K(2) });   // la guardada (2) ya no sirve
  const { slot } = await s.c.save({ name: 'Local', url: LOCAL, deviceId: 'pi', fromCurrent: true });
  const before = { ...s.env }, form = { slot, name: 'Local', url: LOCAL, deviceId: 'pi' };
  assert.deepEqual(await s.c.test({ ...form, apiKey: K(3) }, PC), { inUse: false });
  await assert.rejects(s.c.test({ ...form, apiKey: '' }, PC), /rechazó la clave/);   // vacía = la guardada
  await assert.rejects(s.c.test({ ...form, apiKey: K(4) }, PC), /rechazó la clave/);
  await assert.rejects(s.c.test({ ...form, apiKey: 'brx_corta' }, PC), /incompleta/);
  assert.deepEqual(s.env, before);
  assert.deepEqual(s.connected, []);
});

test('probar los datos en uso avisa que son los mismos; una nueva no se guarda', async () => {
  const s = setup(both);
  const { slot } = await s.c.save({ name: 'Hosteado', url: HOSTED, deviceId: 'pi', fromCurrent: true });
  assert.deepEqual(await s.c.test({ slot, url: HOSTED, deviceId: 'pi', apiKey: '' }, PC), { inUse: true });
  assert.deepEqual(await s.c.test({ ...local, name: '' }, PC), { inUse: false });
  assert.deepEqual(s.names(), ['Hosteado*']);
});
