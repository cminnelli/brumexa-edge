'use strict';

/**
 * lib/link-health.js
 *
 * ¿Se puede entrar a la sala de voz (LiveKit)? El servidor y el Wi-Fi pueden
 * andar bien y la sala rechazar igual la conexión (2026-12-31: se acabaron los
 * minutos del plan). Cada intento tarda ~15 s en fallar: si ya se sabe que no
 * anda, "hey Brumexa" avisa al toque en vez de volver a esperar.
 *
 *   ok()        la conexión anduvo
 *   fail(msg)   no se pudo conectar. Un rechazo claro (sin minutos) cuenta de
 *               una; otro error, recién a la segunda seguida (pudo ser un hipo)
 *   isDown()    true hasta el próximo ok(), o hasta que pasa holdMs sin fallar
 */
const REJECTED = /\b429\b|limit exceeded/i;

function createLinkHealth({ holdMs = 60000, now = Date.now } = {}) {
  let fails = 0, downAt = null;
  return {
    ok() { fails = 0; downAt = null; },
    fail(msg = '') {
      fails++;
      if (fails >= 2 || REJECTED.test(msg)) downAt = now();
    },
    isDown() { return downAt !== null && now() - downAt < holdMs; },
  };
}

module.exports = { createLinkHealth };
