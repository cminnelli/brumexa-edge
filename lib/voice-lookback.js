'use strict';

// Recuperar el comienzo de una frase cuando la voz se confirma tarde.
//
// El audio sale con un margen fijo (micPrerollMs, 400 ms). Si Silero tarda más
// que eso en confirmar, la primera palabra ya salió silenciada: "¿Mañana
// también sirve?" llegó como "¿Bien sirve?" (2026-12-28). Acá se guarda lo que
// salió silenciado y, al confirmar, se devuelve lo que falta desde donde
// empezó la voz, para mandarlo antes de seguir. Si confirma a tiempo no
// devuelve nada: no agrega demora. El atraso que deja se recupera solo en el
// próximo silencio (MIC_MAX_LAG_MS en livekit-session.js).
const MAX_MS    = 1200;  // hasta cuánto antes de confirmar se busca el comienzo
const MARGIN_MS = 200;   // un poco antes: los scores llegan de a pedazos de ~125 ms

function createLookback(frameMs) {
  const max = Math.ceil(MAX_MS / frameMs);
  let past = [];
  return {
    // Frame que salió silenciado. null = salió con voz: lo anterior ya no sirve.
    push(frame) {
      if (!frame) { past = []; return; }
      past.push(frame);
      if (past.length > max) past.shift();
    },
    // sinceMs: hace cuánto empezó la voz. waiting: frames que todavía no salieron.
    take(sinceMs, waiting) {
      const n = sinceMs == null ? 0 : Math.ceil((sinceMs + MARGIN_MS) / frameMs) - waiting;
      const out = n > 0 ? past.slice(-n) : [];
      past = [];
      return out;
    },
  };
}

module.exports = { createLookback, MAX_MS, MARGIN_MS };
