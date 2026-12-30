'use strict';

/**
 * lib/internet-check.js
 *
 * ¿Hay internet de verdad? El Wi-Fi puede estar conectado y el router sin
 * salida. Prueba abrir una conexión con dos servicios que no se caen; alcanza
 * con que responda uno. Se usa antes de decir la frase de error, para no echarle
 * la culpa a internet cuando lo que falla es el servidor (y al revés).
 *
 *   hasInternet({ timeoutMs, hosts }) → Promise<boolean>
 */
const net = require('net');

const HOSTS = [['1.1.1.1', 443], ['8.8.8.8', 443]];

function _reach([host, port], timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port, timeout: timeoutMs });
    const end = (fn, v) => { s.destroy(); fn(v); };
    s.once('connect', () => end(resolve, true));
    s.once('timeout', () => end(reject, new Error('timeout')));
    s.once('error', (e) => end(reject, e));
  });
}

function hasInternet({ timeoutMs = 1200, hosts = HOSTS } = {}) {
  return Promise.any(hosts.map((h) => _reach(h, timeoutMs))).then(() => true, () => false);
}

module.exports = { hasInternet };
