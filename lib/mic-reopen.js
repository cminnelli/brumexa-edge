'use strict';

// ¿Ya se puede abrir el mic después de que habló Brumexa?
//
// Mientras suena el parlante el mic está muteado (si no, Brumexa se escucha y
// se contesta sola). El margen fijo (MUTE_TAIL_MS, 1,5 s) cubre el peor caso,
// pero el audio real termina de sonar antes: medido, llega al parlante entre
// 0,2 y 0,7 s después de entrar a la Pi. Acá se usa ese atraso MEDIDO en la
// misma respuesta (_watchAcoustic) y además se exige silencio de verdad en el
// mic. Si algo no cierra (no se pudo medir, hay ruido), queda el margen fijo.
const MARGIN_MS     = 60;    // después de que tendría que haber sonado lo último
const QUIET_MS      = 160;   // silencio seguido que se exige en el mic (puede empezar antes del margen)
const TALKING_MS    = 400;   // si pasado el margen se sigue oyendo algo todo este tiempo, ya no es el parlante: es la persona
const LAG_MIN_MS    = 150;   // el parlante nunca tarda menos: una medición menor es ruido
const QUIET_RATIO   = 2;     // "silencio" = hasta el doble del ambiente…
const QUIET_MIN_PEAK = 500;  // …o este pico crudo, lo que sea mayor

function createMicReopen() {
  let quietSince = 0;
  return {
    reset() { quietSince = 0; },
    // Un frame del mic (crudo, antes del mute). true = abrirlo ya.
    //   lastLoudAt  cuándo llegó a la Pi lo último audible de Brumexa
    //   lagMs       atraso medido hasta que suena (null = no se pudo medir)
    feed({ at, peak, ambient, lastLoudAt, lagMs }) {
      if (lagMs == null || !lastLoudAt) { quietSince = 0; return false; }
      const soundedAt = lastLoudAt + Math.max(lagMs, LAG_MIN_MS) + MARGIN_MS;
      if (at <= lastLoudAt || peak > Math.max(ambient * QUIET_RATIO, QUIET_MIN_PEAK)) { quietSince = 0; return at >= soundedAt + TALKING_MS; }
      if (!quietSince) quietSince = at;
      return at >= soundedAt && at - quietSince >= QUIET_MS;
    },
  };
}

module.exports = { createMicReopen, MARGIN_MS, QUIET_MS, TALKING_MS };
