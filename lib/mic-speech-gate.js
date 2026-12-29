'use strict';

// Detector de "¿esto es tu voz real o piso de ruido?" — fuente única para
// dos consumidores que antes tenían cada uno su propia copia del umbral:
// el LED de "hablando" (lib/leds.js) y, ahora, el gate que decide qué audio
// se publica de verdad a LiveKit (lib/livekit-session.js, _publishMic). Antes
// esta lógica vivía SOLO en leds.js y nunca tocaba el audio publicado — ver
// el comentario de _publishMic para el porqué de por qué eso era un problema.
//
// feed(level) tiene que llamarse desde UN SOLO productor a la vez, cada
// ~100ms, con el nivel lineal (peak/32767) del MIC real (nunca del agente).
// La orquestación ya lo garantiza: server.js alimenta durante el monitor
// idle (sin sesión) y livekit-session.js durante _publishMic (sesión
// activa) — nunca los dos a la vez. Cualquier otro consumidor (LED) solo
// LEE el estado con isVoiceActive()/getLastLevel(), nunca vuelve a alimentar.

const vadGate = require('./vad-gate');

const ONSET_MIN_STREAK = 3; // ~300ms sostenidos por encima del umbral antes de declarar "empezó a hablar" — filtra un click/golpe aislado

// Umbral de probabilidad de Silero VAD (0-1) para confirmar "esto es voz
// humana" — 0.5 es el default típico del modelo. Solo se exige si
// vadGate.isReady() (ver más abajo) — si el VAD no está disponible por
// cualquier motivo, no se bloquea nada, se sigue solo con volumen.
// Configurable (ver /setup/config) — subirlo pide "más seguro de que es voz"
// (menos falsos positivos con ruido, más riesgo de perderse voz real
// bajita); bajarlo al revés.
let _vadThreshold = process.env.VAD_SPEECH_THRESHOLD
  ? parseFloat(process.env.VAD_SPEECH_THRESHOLD)
  : 0.5;

function setVadThreshold(v) {
  if (typeof v !== 'number' || isNaN(v) || v < 0 || v > 1) return false;
  _vadThreshold = v;
  console.log(`[mic-speech-gate] umbral de VAD → ${v}`);
  return true;
}
function getVadThreshold() { return _vadThreshold; }

// Cuántos bloques de 32ms (de los ~9 que entran en ONSET_MIN_STREAK*100ms =
// 300ms) tienen que superar el umbral para confirmar "es voz" — más de 1
// filtra un pico aislado (golpe) que solo dura un bloque; ver el comentario
// grande en feed() más abajo.
const VAD_MIN_FRAMES_ABOVE = 2;

// Palabras cortas ("sí", "no", "dale"): duran ~200 ms, así que dichas bajito
// no llegan a los 3 ticks seguidos de volumen (~375 ms reales) y se perdían
// aunque Silero estuviera seguro de que eran voz. Segundo camino para abrir:
// hubo volumen hace un instante y Silero marcó voz en MÁS bloques que los que
// pide el camino normal (un golpe no llega).
const SHORT_WORD_WINDOW_MS  = 500;
const SHORT_WORD_MIN_FRAMES = 4; // 4 × 32 ms ≈ 130 ms de voz

// Voz dudosa: Silero no llega al umbral (0,2 a 0,47 en dos frases reales que se
// perdieron el 2026-12-29) pero la sostiene durante un segundo; el ruido da ~0.
// Solo en una charla (setDoubtfulVoice): en reposo no hace falta arriesgar.
// Medido sobre 5 min reales: agarra esas dos frases y ningún ruido.
const DOUBTFUL_THRESHOLD  = 0.2;
const DOUBTFUL_WINDOW_MS  = 1000;
const DOUBTFUL_MIN_FRAMES = 10; // de ~31 bloques de 32 ms
// Los scores llegan atrasados: recién abierto el mic todavía entran los del final
// de la voz de Brumexa, y se pedía a sí misma que repitiera (2026-12-29, 12:53).
const DOUBTFUL_ECHO_MS    = 400;
const _sinceEcho = (now) => Math.max(0, now - _lastMutedAt - DOUBTFUL_ECHO_MS);
let _doubtfulOn = false;
let _openedDoubtful = false;
function setDoubtfulVoice(on) { _doubtfulOn = !!on; }

// Histéresis para MANTENER el gate abierto en modo 'vad' — mismo criterio
// que el VADIterator de Silero y el plugin Silero de LiveKit: se abre con
// el umbral (0.5) pero se considera que la voz sigue mientras el score no
// baje de umbral − 0.15. La voz real tiene bajones de score en pausas
// cortas y consonantes sordas; sin esta franja el gate se cortaría a
// mitad de frase. Se mira el máximo de una ventana corta (no el score del
// instante) porque los scores llegan en ráfagas de ~100ms.
const VAD_HYSTERESIS        = 0.15;
const VAD_SUSTAIN_WINDOW_MS = 300;

// Con el umbral calibrado (más bajo) en modo 'vad', un ruido sostenido
// (impresora) mantiene el volumen arriba sin cortar la racha — un arranque
// "pendiente" que lleva más que esto sin que Silero confirme se da por
// descartado (era ruido) y se empieza a medir uno nuevo desde ahora, así
// la próxima vez que hables encima del ruido la medición no arrastra los
// segundos de impresora de antes.
const ONSET_STALE_MS = 1500;

// Decide Silero (volumen + VAD). El criterio "solo volumen" se sacó: queda
// únicamente como red de seguridad mientras el VAD no está listo (cargando,
// reiniciándose), para no quedar sordo — ver _vadDeciding() más abajo.
// Un solo valor cubre LOS DOS consumidores (LED y _publishMic) porque los dos
// leen isVoiceActive(). MIC_DETECTION_MODE del .env ya no se lee.
const _detectionMode = 'vad';
function getDetectionMode() { return _detectionMode; }

let SPEAKING_HANGOVER_MS = process.env.LED_HANGOVER_MS
  ? parseFloat(process.env.LED_HANGOVER_MS)
  : 600;

function setHangoverMs(ms) {
  if (typeof ms !== 'number' || isNaN(ms) || ms < 300 || ms > 8000) return false;
  SPEAKING_HANGOVER_MS = ms;
  return true;
}
function getHangoverMs() { return SPEAKING_HANGOVER_MS; }

// Umbral CALIBRADO — fijo hasta la próxima calibración manual o hasta que
// alguien lo cambie a mano en /configuracion. Comparte la misma env var
// (MIC_TALK_THRESHOLD_DBFS) que antes leía directo livekit-session.js.
let SPEAK_THRESHOLD = process.env.LED_SPEAK_THRESHOLD
  ? parseFloat(process.env.LED_SPEAK_THRESHOLD)
  : Math.pow(10, parseFloat(process.env.MIC_TALK_THRESHOLD_DBFS || '-25') / 20);

function setSpeakThresholdDbfs(dbfs) {
  if (typeof dbfs !== 'number' || isNaN(dbfs) || dbfs < -80 || dbfs > 0) return false;
  SPEAK_THRESHOLD = Math.pow(10, dbfs / 20);
  console.log(`[mic-speech-gate] speak threshold → ${dbfs} dBFS (ratio ${SPEAK_THRESHOLD.toFixed(4)})`);
  return true;
}
function getSpeakThresholdDbfs() { return 20 * Math.log10(SPEAK_THRESHOLD); }
function getSpeakThreshold() { return SPEAK_THRESHOLD; } // ratio lineal — para "agente", que no usa el piso ambiente

// Piso de ruido ambiente EN VIVO — sigue el nivel real del mic con una
// constante de tiempo lenta (~25s, asentado del todo a los 60-75s) para que
// un ruido sostenido nuevo (ej. una impresora 3D arrancando a mitad de
// sesión) termine subiendo el umbral efectivo solo, sin esperar a la
// próxima calibración manual. Se alimenta con TODAS las muestras, hablando
// o no — si solo se alimentara "cuando no está activo", un ambiente ya tan
// ruidoso que dispara falsos positivos todo el tiempo nunca podría
// corregirse solo (justo el caso que hay que resolver).
const AMBIENT_TRACK_RATE = 0.004; // por muestra (~100ms)
const AMBIENT_MARGIN_DB  = 6;     // colchón sobre el piso ambiente — se suma arriba de SPEAK_THRESHOLD, no lo reemplaza
let _micAmbientFloor = 0;

function _updateMicAmbientFloor(level) {
  _micAmbientFloor += (level - _micAmbientFloor) * AMBIENT_TRACK_RATE;
}

function getAmbientFloorDbfs() {
  return _micAmbientFloor > 0 ? 20 * Math.log10(_micAmbientFloor) : null;
}

// ¿Está decidiendo Silero? — modo 'vad' Y el modelo listo. Si el VAD no
// está disponible (cargando, crasheado), todo vuelve a las reglas de modo
// 'volume', nunca queda "sordo" esperando una confirmación que no llega.
function _vadDeciding() { return _detectionMode === 'vad' && vadGate.isReady(); }

// Umbral EFECTIVO (el que se usa AHORA):
//  - modo 'volume': nunca por debajo del calibrado, pero sube si el
//    ambiente en vivo está más ruidoso que cuando se calibró — es el único
//    filtro contra ruido sostenido (ej. una impresora 3D).
//  - modo 'vad': el CALIBRADO fijo, sin subir con el ambiente. Ahí el
//    volumen solo separa "silencio" de "algo"; si ese algo es voz lo
//    decide Silero. Con el umbral subiendo también, el ruido de fondo se
//    filtraba DOS veces y frenaba la voz real: visto en uso real con la
//    impresora andando — piso −27.9dBFS, umbral −21.9 (10dB arriba del
//    calibrado), la mitad de los arranques terminaban descartados.
function getEffectiveThreshold() {
  if (_vadDeciding()) return SPEAK_THRESHOLD;
  const ambientThreshold = _micAmbientFloor * Math.pow(10, AMBIENT_MARGIN_DB / 20);
  return Math.max(SPEAK_THRESHOLD, ambientThreshold);
}
function getEffectiveThresholdDbfs() {
  const t = getEffectiveThreshold();
  return t > 0 ? 20 * Math.log10(t) : -120;
}

let _active        = false;
let _aboveStreak    = 0;
let _hangoverTimer  = null;
let _loudStartAt    = 0; // primer y último tick sobre el umbral del último sonido
let _lastLoudAt     = 0;
let _lastMutedAt    = 0; // último tick en cero: mic silenciado porque habla el agente
let _lastLevel      = 0;

// "Sensing" — aviso visual CASI instantáneo (2 muestras seguidas por
// encima del umbral, ~200ms — no las 3/~300ms del streak de
// ONSET_MIN_STREAK) para que el LED reaccione rápido, sin tener que bajar
// el umbral de confirmación real (eso reabriría la puerta a que un ruido
// corto dispare el gate de audio, que es justo lo que ONSET_MIN_STREAK
// evita — ver su comentario arriba). Nunca gatea audio ni cuenta como
// "está hablando" confirmado — es SOLO una señal de "algo se está
// escuchando" para que el LED no se sienta con delay, mientras la
// confirmación real (isVoiceActive(), lo único que abre el gate y dispara
// la animación completa) sigue exigiendo el streak entero. Antes exigía
// UNA sola muestra — en un ambiente con picos cortos (ver _updateMicAmbientFloor)
// eso hacía que el eco visual titilara con cada pico aislado en vez de
// reaccionar solo a algo que empieza a sostenerse; 2 muestras ya filtra el
// caso de "un solo sample subió por ruido eléctrico/RF" sin perder la
// sensación de instantáneo. Hangover propio y corto: si no llega a
// confirmarse, se apaga solo enseguida.
const SENSING_MIN_STREAK  = 2;
// Se probó subir esto a 600 (de 250) para suavizar el parpadeo cuando el
// nivel anda bordeando el umbral — funcionó para eso, PERO como efecto
// secundario la ola de entrada (_onsetAnim en leds.js) arranca su brillo
// desde _lastRGB, que con un hangover largo queda pisado en el brillo
// plano y bajo de sensing (SENSING_BRIGHTNESS) durante mucho más tiempo
// antes de que la confirmación real llegue — la ola se sentía "menos
// automática/inmediata" al arrancar a hablar, algo que SÍ se notaba y no
// gustó. Vuelto a 250 — el parpadeo en el borde queda como estaba, pero
// no se sacrifica la sensación de inmediatez al empezar a hablar, que es
// más importante. Si hay que volver a atacar el parpadeo, mejor un
// cooldown de re-armado específico en vez de estirar cuánto dura
// sostenido cada vez (eso es lo que rompió la ola).
const SENSING_HANGOVER_MS = 250;
let _sensing       = false;
let _sensingTimer  = null;

function _markSensing(now) {
  if (_curOnset && !_curOnset.sensingAt) _curOnset.sensingAt = now;
  _sensing = true;
  if (_sensingTimer) clearTimeout(_sensingTimer);
  _sensingTimer = setTimeout(() => { _sensing = false; }, SENSING_HANGOVER_MS);
  if (_sensingTimer.unref) _sensingTimer.unref();
}

// Aviso para la luz apenas Silero oye voz. feed() corre ANTES de que lleguen
// los scores de ese mismo pedazo de audio, así que mirarlos recién en el
// próximo feed() atrasaba la luz ~125 ms. Nunca abre el audio: eso sigue
// siendo isVoiceActive().
let _onHeard = null;
function onHeard(cb) { _onHeard = cb; }

vadGate.onScore(() => {
  if (_active || !_vadDeciding()) return;
  const now = Date.now();
  const windowMs = Math.min(SENSING_MIN_STREAK * 100, now - _lastMutedAt); // sin el eco del agente
  if (now - _lastLoudAt >= windowMs) return;
  if (vadGate.countAboveThreshold(windowMs, _vadThreshold) < VAD_MIN_FRAMES_ABOVE) return;
  const first = !_sensing;
  _markSensing(now);
  if (first && _onHeard) _onHeard(_lastLevel);
});

// Medición de cada arranque de voz (ver getOnsetDump / /diag/vad-history)
// — para saber cuántos ms agrega de verdad esperar a Silero en modo 'vad',
// en vez de adivinarlo. Por arranque: cuándo el volumen ya alcanzaba para
// el destello / para confirmar, y cuándo pasó de verdad cada cosa. La
// diferencia entre los dos es lo que se quedó esperando al VAD.
const MAX_ONSETS = 20;
let _onsets    = []; // los últimos MAX_ONSETS, más viejo primero
let _curOnset  = null;

// Hito en el log (ver /logs, "Solo hitos") — empezaste / dejaste de hablar
// / sonido descartado. Antes, fuera de una sesión, esto no dejaba ningún
// rastro: solo existía "Gate ABIERTO/CERRADO" dentro de livekit-session.js.
let _activeSince = 0;
let _rejectLogged = false; // un solo "descartado" por episodio de ruido sostenido, no uno cada ONSET_STALE_MS

// Sonido descartado que igual se parecía a una voz: no entró, pero sirve para
// pedir que repitan (lib/missed-speech.js). El ruido da ~0.
let _onDoubt = null;
function onDoubt(cb) { _onDoubt = cb; }

function _finishOnset(rejected) {
  if (rejected && _doubtfulOn && _onDoubt && _curOnset.volConfirmReadyAt) {
    const now = Date.now();
    const windowMs = Math.min(now - _curOnset.startAt + 200, _sinceEcho(now));
    if (vadGate.countAboveThreshold(windowMs, DOUBTFUL_THRESHOLD) >= SHORT_WORD_MIN_FRAMES) _onDoubt();
  }
  if (rejected && _curOnset.volConfirmReadyAt && _detectionMode === 'vad' && !_rejectLogged) {
    const best = vadGate.getMaxScore(Date.now() - _curOnset.startAt + 200);
    console.log(`🚫 [voz] sonido descartado — el volumen alcanzaba pero Silero dijo que no era voz (llegó a ${best.toFixed(2)}, necesita ${_vadThreshold})`);
    _rejectLogged = true;
  }
  if (_curOnset.volConfirmReadyAt) _onsets.push({ ..._curOnset, rejected });
  if (_onsets.length > MAX_ONSETS) _onsets.shift();
  _curOnset = null;
}

// Onset (streak) + hangover (setTimeout real, no polling) — mismo
// comportamiento que tenía leds.js antes de este módulo. El hangover es un
// timer de verdad (no "se cierra en el próximo feed()") para que, si el
// productor dejara de llamar feed() (ej. arecord se cae), el gate igual
// termine cerrándose solo en vez de quedar pegado "abierto" para siempre.
// Último instante con evidencia de voz (cada refresh del hangover) y
// arranque del último onset confirmado — los lee la medición de latencia
// (lib/livekit-session.js) para saber cuándo empezaste y terminaste de
// hablar de verdad, sin el debounce de onset ni el hangover.
let _lastVoiceAt = 0;
let _lastOnsetStartAt = 0;
function getLastVoiceAt() { return _lastVoiceAt; }
function getLastOnsetStartAt() { return _lastOnsetStartAt; }

function _refreshHangover() {
  _lastVoiceAt = Date.now();
  if (_hangoverTimer) clearTimeout(_hangoverTimer);
  _hangoverTimer = setTimeout(() => {
    _active = false;
    console.log(`🤫 [voz] dejaste de hablar (${((Date.now() - _activeSince) / 1000).toFixed(1)}s)`);
  }, getHangoverMs());
  if (_hangoverTimer.unref) _hangoverTimer.unref();
}

// Lo que Silero oyó mientras el mic estaba silenciado es el eco del agente:
// no cuenta.
function _isShortWord(now) {
  const windowMs = Math.min(SHORT_WORD_WINDOW_MS, now - _lastMutedAt);
  return now - _lastLoudAt < windowMs
    && vadGate.countAboveThreshold(windowMs, _vadThreshold) >= SHORT_WORD_MIN_FRAMES;
}

// Hace cuánto empezó la voz que se acaba de confirmar (null = no se sabe). Con
// un umbral bajo: el ambiente da menos de 0,05 y el arranque de una palabra
// dicha bajito pasa por 0,1–0,4 antes de llegar al 0,5 que confirma.
const VOICE_START_THRESHOLD = 0.08;
function getVoiceStartAgoMs(maxMs) {
  if (!_vadDeciding()) return null;
  const now = Date.now();
  const at = vadGate.firstAboveAt(Math.min(maxMs, now - _lastMutedAt), VOICE_START_THRESHOLD); // sin el eco del agente
  return at === null ? null : now - at;
}

function _isDoubtfulVoice(now) {
  if (!_doubtfulOn) return false;
  const windowMs = Math.min(DOUBTFUL_WINDOW_MS, _sinceEcho(now));
  return now - _lastLoudAt < 300
    && vadGate.countAboveThreshold(windowMs, DOUBTFUL_THRESHOLD) >= DOUBTFUL_MIN_FRAMES;
}

function _openEarly(now, why) {
  _active = true;
  _activeSince = now;
  _lastOnsetStartAt = _loudStartAt;
  console.log(`🗣️ [voz] empezaste a hablar — ${why}, confirmada en ${now - _loudStartAt}ms`);
  if (_curOnset) {
    _curOnset.volConfirmReadyAt = _curOnset.volConfirmReadyAt || now;
    _curOnset.confirmedAt = now;
    _finishOnset(false);
  }
  _refreshHangover();
}

function feed(level) {
  _lastLevel = level;
  _updateMicAmbientFloor(level);

  const vadDeciding = _vadDeciding();
  const threshold = getEffectiveThreshold();
  const now = Date.now();

  // Mantener abierto en modo 'vad': lo decide Silero (con histéresis), NO
  // el volumen — así el gate se sostiene en una frase dicha bajito y, al
  // revés, se cierra aunque un ruido de fondo siga arriba del umbral de
  // volumen (antes, con la impresora sonando, una vez abierto no se
  // cerraba nunca). Va ANTES del corte por volumen de abajo a propósito.
  if (_active && vadDeciding && vadGate.getMaxScore(VAD_SUSTAIN_WINDOW_MS) >= (_openedDoubtful ? DOUBTFUL_THRESHOLD : _vadThreshold - VAD_HYSTERESIS)) {
    _refreshHangover();
  }

  if (level === 0) _lastMutedAt = now;
  if (level > threshold) {
    if (_aboveStreak === 0) _loudStartAt = now;
    _lastLoudAt = now;
  }
  if (!_active) {
    _openedDoubtful = false;
    if (vadDeciding && _isShortWord(now)) _openEarly(now, 'palabra corta');
    else if (vadDeciding && _isDoubtfulVoice(now)) { _openedDoubtful = true; _openEarly(now, 'voz dudosa pero sostenida'); }
  }

  if (level <= threshold) {
    _aboveStreak = 0;
    // Se cortó el volumen sin llegar a confirmar — si el volumen solo ya
    // alcanzaba, quedó registrado como "descartado por el VAD".
    if (_curOnset) _finishOnset(true);
    _rejectLogged = false;
    return _active;
  }
  _aboveStreak++;

  if (!_active && _aboveStreak === 1) {
    _curOnset = { startAt: now, mode: _detectionMode, volSensingReadyAt: null, sensingAt: null, volConfirmReadyAt: null, confirmedAt: null };
  }
  if (_curOnset) {
    if (_aboveStreak === SENSING_MIN_STREAK) _curOnset.volSensingReadyAt = now;
    if (_aboveStreak === ONSET_MIN_STREAK)   _curOnset.volConfirmReadyAt = now;
  }

  if (_aboveStreak >= SENSING_MIN_STREAK) {
    // Mismo filtro que la confirmación real de abajo (countAboveThreshold,
    // no un solo score) — pedido explícito: ni siquiera el destello rápido
    // del "sensing" debe reaccionar a un golpe de un solo bloque. Antes
    // esto era SIEMPRE solo-volumen (a propósito, para que el LED se
    // sintiera instantáneo) — en modo 'vad' ahora exige la misma
    // confirmación mínima, solo que sobre una ventana más corta
    // (SENSING_MIN_STREAK*100ms, no ONSET_MIN_STREAK*100ms) para no perder
    // tanta inmediatez como la confirmación completa.
    const sensingVadOk = _detectionMode !== 'vad' || !vadGate.isReady()
      || vadGate.countAboveThreshold(SENSING_MIN_STREAK * 100, _vadThreshold) >= VAD_MIN_FRAMES_ABOVE;
    if (sensingVadOk) {
      _markSensing(now);
    }
  }

  if (!_active) {
    if (_aboveStreak < ONSET_MIN_STREAK) return _active;
    // Confirmación extra: además de volumen sostenido, si Silero VAD está
    // disponible le pedimos que confirme "esto es voz humana" antes de
    // abrir el gate de verdad — un ruido fuerte y sostenido (ej. una
    // impresora 3D de fondo) puede cruzar el umbral de volumen igual que
    // una palabra, pero no debería sonar a voz. Si el VAD no está
    // disponible por cualquier motivo (worker cargando, crasheado, etc. —
    // ver vadGate.isReady()), no se bloquea nada: se sigue solo con
    // volumen, exactamente como antes de este cambio. Y si el modo elegido
    // es 'volume' (ver setDetectionMode arriba), tampoco se consulta —
    // vadGate sigue corriendo y alimentando el gráfico de /diagnostico,
    // pero no decide nada mientras no estemos en modo 'vad'.
    //
    // countAboveThreshold, no getScore ni getMaxScore:
    //  - getScore (el score EXACTO del instante) hacía que una voz real
    //    sostenida se cayera del gate si justo esa ventana puntual daba
    //    bajo (el score fluctúa frame a frame, 32ms, incluso en voz
    //    genuina) — confirmado en uso real: "cruza rápido y se va", el
    //    ámbar parpadeando en vez de sostenerse.
    //  - getMaxScore (alcanza con UN solo bloque alto en toda la ventana)
    //    arregló eso, pero abrió la puerta a que un golpe seco — que
    //    puede hacer pico en un único bloque de 32ms aunque el volumen se
    //    sostenga varios ticks por resonancia — confirme "es voz" con ese
    //    pico aislado. Confirmado en uso real: golpe en silencio, el
    //    gráfico ya mostraba "no es voz" (el score YA había caído) pero
    //    el gate había abierto con el pico de un instante antes.
    // Exigir VARIOS bloques (VAD_MIN_FRAMES_ABOVE) por encima del umbral
    // dentro de la ventana distingue "pico aislado" de "sostenido de
    // verdad": la voz real mantiene el score alto en más de un bloque de
    // los ~9 que entran en 300ms: un golpe, no.
    if (vadDeciding && vadGate.countAboveThreshold(ONSET_MIN_STREAK * 100, _vadThreshold) < VAD_MIN_FRAMES_ABOVE) {
      // Ruido sostenido que Silero no confirma — ver ONSET_STALE_MS.
      if (_curOnset && now - _curOnset.startAt > ONSET_STALE_MS) {
        _finishOnset(true);
        _curOnset = { startAt: now, mode: _detectionMode, volSensingReadyAt: now, sensingAt: null, volConfirmReadyAt: now, confirmedAt: null, overNoise: true };
      }
      if (_curOnset) _curOnset.lastVadNoAt = now;
      return _active;
    }
    _active = true;
    _activeSince = now;
    _lastOnsetStartAt = _curOnset ? _curOnset.startAt : now;
    if (_curOnset) {
      // Sobre ruido sostenido el volumen ya venía arriba desde antes de que
      // hablaras: la reacción real se mide desde el último tick en que
      // Silero dijo "no es voz", no desde que arrancó el ruido.
      if (_curOnset.overNoise && _curOnset.lastVadNoAt) {
        _curOnset.startAt = _curOnset.volSensingReadyAt = _curOnset.volConfirmReadyAt = _curOnset.lastVadNoAt;
      }
      const vadWait = _curOnset.volConfirmReadyAt ? now - _curOnset.volConfirmReadyAt : 0;
      console.log(`🗣️ [voz] empezaste a hablar — confirmado en ${now - _curOnset.startAt}ms${_detectionMode === 'vad' ? ` (esperando a Silero: ${vadWait}ms)` : ''}${_curOnset.overNoise ? ' — sobre ruido de fondo' : ''}`);
      _curOnset.confirmedAt = now;
      _lastOnsetStartAt = _curOnset.startAt; // ya corregido si fue sobre ruido de fondo
      _finishOnset(false);
    }
    _refreshHangover(); // arranque — en modo 'vad', de acá en más lo sostiene Silero (ver arriba de todo)
    return _active;
  }

  // Ya abierto: en modo 'volume' (o si el VAD no está listo) lo sostiene el
  // volumen, como siempre. En modo 'vad' NO — que el volumen siga arriba
  // puede ser solo ruido de fondo; ahí manda la histéresis de Silero.
  if (!vadDeciding) _refreshHangover();

  return _active;
}

// Nombre elegido a propósito distinto de micGateEnabled (el interruptor
// FIJO de configuración, ver lib/livekit-session.js) — "Enabled" es el
// switch que prendés/apagás a mano; "isVoiceActive" es el estado que sube y
// baja solo, muestra a muestra, según tu voz cruce el umbral o no. Antes
// se llamaba isOpen(), fácil de confundir con micGateEnabled al leer el
// código de corrido.
function isVoiceActive() { return _active; }
function isSensing() { return _sensing; }
function getLastLevel() { return _lastLevel; }

// Volcado de los últimos arranques de voz, todo en ms relativos al primer
// tick por encima del umbral de volumen (startAt). vadWait* = cuánto se
// quedó esperando a Silero DESPUÉS de que el volumen solo ya alcanzaba
// (0 en modo 'volume'). rejected = el volumen alcanzaba pero se cortó sin
// que Silero confirmara.
function getOnsetDump() {
  const now = Date.now();
  const rel = (o, t) => (t ? t - o.startAt : null);
  return _onsets.map(o => ({
    msAgo:          now - o.startAt,
    mode:           o.mode,
    rejected:       o.rejected,
    sensingMs:      rel(o, o.sensingAt),
    confirmedMs:    rel(o, o.confirmedAt),
    vadWaitSensingMs: o.sensingAt && o.volSensingReadyAt ? o.sensingAt - o.volSensingReadyAt : null,
    vadWaitConfirmMs: o.confirmedAt ? o.confirmedAt - o.volConfirmReadyAt : null,
  }));
}

module.exports = {
  feed, isVoiceActive, isSensing, onHeard, getLastLevel, getOnsetDump,
  ONSET_MIN_STREAK,
  setSpeakThresholdDbfs, getSpeakThresholdDbfs, getSpeakThreshold,
  setHangoverMs, getHangoverMs,
  getLastVoiceAt, getLastOnsetStartAt, getVoiceStartAgoMs,
  getAmbientFloorDbfs, getEffectiveThreshold, getEffectiveThresholdDbfs,
  getDetectionMode,
  setVadThreshold, getVadThreshold, setDoubtfulVoice, onDoubt,
};
