'use strict';

/**
 * lib/answer-watch.js
 *
 * Le preguntaste, el agente está, pero la respuesta no llega (OpenAI sin
 * saldo o caído, el agente colgado). Avisa una vez cuando la espera pasa el
 * límite, para decir la frase de error en vez de quedarse muda.
 *
 *   feed({ at, waiting, sounding, limitMs }) → true una sola vez por espera.
 *     waiting:  la pregunta ya se mandó y falta la respuesta
 *     sounding: suena algo de Brumexa (respuesta o muletilla): empieza de cero
 */
function createAnswerWatch() {
  let since = null, fired = false;
  return {
    feed({ at, waiting, sounding, limitMs }) {
      if (!waiting) { since = null; fired = false; return false; }
      if (sounding || since === null) { since = at; return false; }
      if (fired || at - since < limitMs) return false;
      fired = true;
      return true;
    },
  };
}

// Nunca después del corte por silencio (se dormiría sin avisar).
function answerLimitMs(configuredMs, silenceMs) {
  return silenceMs > 0 ? Math.min(configuredMs, Math.max(3000, silenceMs - 2000)) : configuredMs;
}

module.exports = { createAnswerWatch, answerLimitMs };
