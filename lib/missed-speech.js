'use strict';

/**
 * lib/missed-speech.js
 *
 * Hablaste, la Pi oyó voz, y Brumexa no reaccionó: no se entendió. En vez de
 * quedarse callada hasta el corte por silencio (2026-12-29), se le pide al
 * agente que diga "no te escuché bien, ¿me repetís?".
 *
 *   feed({ at, voice, thinking, sounding }) → true cuando hay que pedirlo.
 *     voice:    el detector dice que estás hablando
 *     thinking: el agente está armando la respuesta (se espera)
 *     sounding: suena algo de Brumexa
 */
const WAIT_MS      = 3000;  // sin reacción después de que terminaste
const MIN_VOICE_MS = 900;   // incluye los 600 ms que tarda en cerrar: una tos no cuenta
const MAX_ASKS     = 2;     // seguidos: si sigue sin entender, no insiste

function createMissedSpeech() {
  let voiceSince = null, pendingSince = null, asks = 0;
  return {
    // Algo que parecía voz y no entró: vale como que hablaste.
    doubt(at) { if (voiceSince === null) pendingSince = at; },
    reset() { voiceSince = pendingSince = null; asks = 0; },
    feed({ at, voice, thinking, sounding }) {
      if (sounding) {
        if (pendingSince !== null) asks = 0;   // contestó lo que dijiste
        voiceSince = pendingSince = null;
        return false;
      }
      if (voice) { if (voiceSince === null) voiceSince = at; pendingSince = null; return false; }
      if (voiceSince !== null) {
        if (at - voiceSince >= MIN_VOICE_MS) pendingSince = at;
        voiceSince = null;
      }
      if (pendingSince === null) return false;
      if (thinking) { pendingSince = at; return false; }
      if (at - pendingSince < WAIT_MS) return false;
      pendingSince = null;
      if (asks >= MAX_ASKS) return false;
      asks++;
      return true;
    },
  };
}

module.exports = { createMissedSpeech, WAIT_MS, MAX_ASKS };
