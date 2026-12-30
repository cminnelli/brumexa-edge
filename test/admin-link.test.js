'use strict';

// Los accesos al admin siguen a la conexión en uso. Uso: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const ragAuth = require('../lib/rag-auth');
const heartbeat = require('../lib/device-heartbeat');

const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 100)); };

test('cambia con la conexión, y no muestra un localhost de un servidor de internet', async () => {
  const REMOTE = 'https://api.ejemplo.com', LOCAL = 'http://192.168.1.20:4000';
  let hosted = 'https://admin.ejemplo.com';
  const st = { ragApiUrl: REMOTE, deviceId: 'pi' };
  const orig = { getStatus: ragAuth.getStatus, isAuthenticated: ragAuth.isAuthenticated, getAuthHeader: ragAuth.getAuthHeader }, origFetch = global.fetch;
  Object.assign(ragAuth, { getStatus: () => ({ ...st }), isAuthenticated: () => true, getAuthHeader: () => 'x' });
  global.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    const admin = { url: url.startsWith(LOCAL) ? 'http://localhost:4200' : hosted, businessId: 'b' };
    signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' })));
    setTimeout(() => resolve({ ok: true, status: 200, json: async () => ({ admin, waited: true }) }), /wait=0/.test(url) ? 10 : 500);
  });
  try {
    heartbeat.start();
    await until(() => heartbeat.getAdmin());
    assert.deepEqual(heartbeat.getAdmin(), { url: hosted, businessId: 'b', deviceId: 'pi' });
    st.ragApiUrl = LOCAL;
    assert.equal(heartbeat.getAdmin(), null);   // el de antes ya no vale
    heartbeat.reconnect();
    await until(() => heartbeat.getAdmin());
    assert.equal(heartbeat.getAdmin().url, 'http://localhost:4200');
    hosted = 'http://localhost:4200'; st.ragApiUrl = REMOTE; heartbeat.reconnect();
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(heartbeat.getAdmin(), null);
  } finally { Object.assign(ragAuth, orig); global.fetch = origFetch; }
});
