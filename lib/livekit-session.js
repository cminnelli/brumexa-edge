'use strict';

/**
 * lib/livekit-session.js
 *
 * Cliente LiveKit puro server-side usando @livekit/rtc-node.
 * Reemplaza al pipeline browser → WebSocket → ALSA por un flujo directo:
 *
 *   arecord (ALSA) ─► Int16 PCM ─► AudioSource.captureFrame ─► LiveKit
 *   LiveKit ─► AudioStream<AudioFrame> ─► Int16 PCM ─► aplay (ALSA)
 *
 * Sin Chrome, sin worklets, sin transferencias entre AudioContexts.
 *
 * Uso:
 *   const session = new LiveKitSession();
 *   await session.start({ token, url, micDevice: 'plughw:0,0', speakerDevice: 'plughw:0,0' });
 *   session.on('mic-stats',     ({ peak, dbfs }) => …);
 *   session.on('speaker-stats', ({ peak, dbfs }) => …);
 *   await session.stop();
 */

const { EventEmitter } = require('events');
const { spawn }        = require('child_process');
const { Writable } = require('stream');
const { requestRoomToken, requestDispatch } = require('./rag-token');
const { POP_SETTLE_MS: MIC_OPEN_WARMUP_MS } = require('./mic-calibration');
const micGate = require('./mic-speech-gate');
const vadGate = require('./vad-gate');
const { createLookback, MAX_MS: LOOKBACK_MAX_MS } = require('./voice-lookback');
const { createMicReopen } = require('./mic-reopen');
const latencyMarks = require('./latency-marks');
const deviceCommands = require('./device-commands');
const agentLevel = require('./agent-level');

// Lazy-load del SDK: en Windows de desarrollo el binario nativo no está
// disponible y haría crashear todo el server al import. Solo lo cargamos
// cuando realmente se llama a start() (en la Pi sí está disponible).
let _lkRtc = null;
function loadLk() {
  if (_lkRtc) return _lkRtc;
  _lkRtc = require('@livekit/rtc-node');
  return _lkRtc;
}

// ─── Configuración del audio ─────────────────────────────────────────────────
const MIC_SAMPLE_RATE     = 16000;                      // 16 kHz mono — bueno para voz, eficiente para Opus
const MIC_CHANNELS        = 1;
const MIC_FRAME_MS        = 20;                         // tamaño de frame estándar para Opus
// Atraso máximo tolerado en el envío del mic antes de descartar silencio para ponerse al día.
const MIC_MAX_LAG_MS      = 250;
const MIC_FRAME_SAMPLES   = MIC_SAMPLE_RATE * MIC_FRAME_MS / 1000;   // 320
const MIC_FRAME_BYTES     = MIC_FRAME_SAMPLES * 2;      // S16 = 2 B/sample

const SPEAKER_SAMPLE_RATE = 48000;                      // pedimos al SDK que resamplee — aplay nativo a 48k
const SPEAKER_CHANNELS    = 1;

// La voz del agente llega de LiveKit sin ningún boost (a diferencia de las
// grabaciones locales, que ya se normalizan al 85% del máximo en recorder.js)
// — en el HAT de audio de la Pi el volumen de ALSA al 100% se queda corto,
// así que este es el único lugar donde ganamos volumen real: multiplicando
// las muestras PCM antes de mandarlas a aplay. Default 1.0 = sin cambios.
// Solo el valor inicial sale de .env — en vivo se ajusta con setSpeakerGain()
// (this._speakerGain, mismo patrón que _micGain) para no requerir reinicio.
const SPEAKER_GAIN_DEFAULT = require('./volume').envGain(process.env.SPEAKER_GAIN, 1.0);

// El browser siempre manda micDevice/speakerDevice explícito en POST
// /session/start (ver public/app.js) — esto es solo el fallback si alguien
// pega directo a la API sin especificar. Nunca se seteó por .env en la
// práctica, así que va hardcodeado en vez de leer una env var que no existe.
const MIC_DEVICE_DEFAULT     = 'plughw:0,0';
const SPEAKER_DEVICE_DEFAULT = 'brumexa_speaker';

// Umbral que decide "está hablando" vs "silencio" — a la vez gatea el log
// legible de consola ("empezó/dejó de hablar") Y, vía lib/leds.js (que lee la
// misma env var MIC_TALK_THRESHOLD_DBFS), cuándo el LED corta el breathing y
// pasa a "hablando". Un solo umbral conectado a las dos cosas.
// Compartido entre mic y parlante. Ajustable en vivo (setTalkThreshold, sin
// reiniciar) y persistible en .env. Default -25dBFS: es el valor ya probado
// en el LED que no falsea con ruido ambiente (ver historia en leds.js — -40
// disparaba con una impresora 3D cerca).
// Más alto/menos negativo = necesita hablar más fuerte para contar como "hablando".
let TALKING_THRESHOLD_DBFS = parseFloat(process.env.MIC_TALK_THRESHOLD_DBFS) || -25;

// Cada cuánto se recalculan/emiten peak+dbfs (mic-stats/speaker-stats). El log
// de transición ("empezó/dejó de hablar") ya está gateado por cambio de estado,
// así que esto NO controla el ritmo de logueo — controla el ritmo con el que
// leds.speaking() se entera del nivel de audio. Antes eran 2000ms (pensados
// solo para no saturar la consola), pero eso hacía que el LED de "hablando"
// se apagara y prendiera en cada tick durante una sesión real (el hangover de
// leds.js es de 300-400ms, mucho más corto que 2s). 100ms iguala el ritmo del
// monitor de mic standalone (server.js) para que el LED se sienta igual con o
// sin sesión activa.
const STATS_TICK_MS = 100;

// Buffer de aplay. Historia: subido de 0,5 s a 1 s porque en la Pi Zero 2W se
// vieron underruns bajo carga (CPU compartida entre Node/LiveKit/WiFi). Pero
// ese buffer se suma entero a la latencia de cada respuesta del agente (medido
// el 2026-10-21: ~3 s entre que la persona termina de hablar y escucha la
// respuesta, de los cuales hasta 1 s era este buffer). Bajado a 0,6 s como
// punto medio. Más buffer = más latencia pero menos cortes audibles: si
// vuelven los cortes, subir SPEAKER_BUFFER_MS en .env (ej. 800 o 1000).
const SPEAKER_BUFFER_MS = parseInt(process.env.SPEAKER_BUFFER_MS, 10) || 600;
const APLAY_BUFFER_SIZE = Math.round(SPEAKER_SAMPLE_RATE * SPEAKER_BUFFER_MS / 1000);

// Half-duplex: mientras el speaker está reproduciendo audio del agente, el mic
// envía silencio para evitar feedback acústico (speaker → mic → STT → interrupt).
// TIENE que cubrir el buffer de aplay ENTERO, no menos: cuando el agente
// termina de hablar, todavía suena el resto del buffer por el parlante, y si
// el mic se desmutea antes, ese resto se lee como "Usuario hablando" (falso
// positivo, solo durante sesión activa). Por eso va atado al buffer: buffer
// completo + 900 ms de margen. El audio real va más atrasado que el buffer
// solo (lo que espera en el pipe de aplay + la cola acústica): con +500 ms
// (1,1 s en total) la última frase del agente se colaba por el mic y el
// agente se contestaba a sí mismo (2026-10-21). El mute no suma latencia a
// la respuesta, así que el margen grande no cuesta nada.
const MUTE_TAIL_MS = SPEAKER_BUFFER_MS + 900;
// Pico crudo (0..32767) de un frame del mic.
function rawPeakOf(frameBuf) {
  let peak = 0;
  for (let i = 0; i < MIC_FRAME_SAMPLES; i++) {
    const v = frameBuf.readInt16LE(i * 2), a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  return peak;
}
// Medición de latencia: silencio del agente que separa un audio de otro (la
// muletilla "dejame ver…" de la respuesta real, por ejemplo). Las pausas
// entre frases de una misma respuesta son bastante más cortas.
const AGENT_AUDIO_GAP_MS = 1000;
// Medición acústica (_watchAcoustic): cuánto más fuerte que el ambiente tiene
// que oírse el parlante en el mic, un piso absoluto, y hasta cuándo esperarlo.
const ACOUSTIC_RATIO = 4;
const ACOUSTIC_MIN_PEAK = 1500;
const ACOUSTIC_WATCH_MS = 5000;

// Corte automático por silencio: si pasan SILENCE_DISCONNECT_MS sin que NI
// vos NI el agente crucen el umbral de voz (mismo TALKING_THRESHOLD_DBFS de
// arriba), la sesión se desconecta sola — para no dejar el mic publicando y
// el VAD del agente corriendo indefinidamente si alguien se olvida la
// sesión prendida. 0 = desactivado. Ajustable en vivo (setSilenceTimeout,
// sin reiniciar) y persistible en .env (ver /configuracion → Sonido).
let SILENCE_DISCONNECT_MS = parseInt(process.env.SILENCE_DISCONNECT_MS, 10) || 20000;
// Ventana caliente (2026-11-09): al cortarse la charla por silencio, la sala y
// el agente quedan abiertos este tiempo (la Pi suelta el mic y vuelve a
// escuchar "hey brumexa"). Si la llaman en ese rato, contesta sin armar sala
// nueva (~2,3 s menos). 0 = apagada (se cierra todo, como antes).
const WARM_WINDOW_MS = Number.isFinite(parseInt(process.env.WARM_WINDOW_MS, 10)) ? parseInt(process.env.WARM_WINDOW_MS, 10) : 5 * 60 * 1000;
const SILENCE_CHECK_TICK_MS = 1000;

// Auto-reconnect cuando el agente no está vivo:
// Si tras conectar al room no llega TrackSubscribed de audio en N ms, asumimos
// que el agent está muerto (p.ej. el worker se reinició mientras estábamos en
// el room → no recibió el job). Ciclamos stop()+start() para que el room se
// vacíe, se destruya por emptyTimeout=5s, y el nuevo start dispare auto-dispatch.
// Subido de 8000 a 13000: el arranque del agente (VAD + config del negocio)
// a veces se pasaba de los 8s y disparaba reintentos de más.
const AGENT_DETECT_TIMEOUT_MS = 13000;
const AGENT_MAX_RETRIES       = 3;
const AGENT_RETRY_DELAY_MS    = 6000;

// Mapeo manual del enum livekit.ConnectionQuality (@livekit/protocol) en vez
// de confiar en el reverse-mapping en runtime del objeto que exporta el SDK
// (generado por protobuf-es, no un enum de TS plano) — así queda explícito y
// no se rompe si el binding cambia de forma por dentro. Valores tal cual la
// definición del protocolo: POOR=0, GOOD=1, EXCELLENT=2, LOST=3.
const CONNECTION_QUALITY_LABELS = { 0: 'poor', 1: 'good', 2: 'excellent', 3: 'lost' };

// Una línea por segundo con el nivel del mic y del parlante. Sirve para
// diagnosticar cortes o falsos "vos hablando"; el resto del tiempo es ruido.
const LOG_AUDIO_LEVELS = process.env.LOG_AUDIO_LEVELS === 'true';

// Parlante de mentira para una compu sin aplay (Windows, Mac): recibe la voz y
// la descarta. Así las luces, el panel y los tiempos de la charla andan igual.
let _warnedNoSpeaker = false, _warnedNoMic = false;
function silentSpeaker() {
  if (!_warnedNoSpeaker) {
    _warnedNoSpeaker = true;
    console.warn('[lk-session] Esta compu no tiene aplay (es de la Raspberry): la charla sigue, pero sin sonido. Para escucharla, usá la Brumexa.');
  }
  return { silent: true, stdin: new Writable({ write(_c, _e, done) { done(); } }), kill() {} };
}
// Si aplay se cierra enseguida (parlante ocupado o desenchufado), esperar cada
// vez más antes de reabrirlo: la voz llega 100 veces por segundo.
const APLAY_HEALTHY_MS   = 5000;
const APLAY_RETRY_MS     = 250;
const APLAY_RETRY_MAX_MS = 10_000;

// ─── Clase principal ─────────────────────────────────────────────────────────
class LiveKitSession extends EventEmitter {
  constructor() {
    super();
    this.room          = null;
    this.audioSource   = null;
    this.localTrack    = null;
    this.arecordProc   = null;
    this.aplayProc     = null;
    this._aplayFails   = 0;
    this._aplayRetryAt = 0;
    this.status        = 'idle';     // 'idle' | 'connecting' | 'connected' | 'error'
    this._micGain      = parseFloat(process.env.MIC_GAIN || '1.0');
    this._speakerGain   = SPEAKER_GAIN_DEFAULT;
    // Flag en memoria (no persiste en .env) para cortar la captura de mic
    // sin tocar código — útil mientras el hardware físico está roto/en
    // reemplazo. Se controla desde /local. Default: activado.
    this._micEnabled    = true;
    // Gate de ruido sobre el audio publicado — ver _publishMic más abajo y
    // lib/mic-speech-gate.js. MIC_GATE_ENABLED=false vuelve al comportamiento
    // de antes (todo se publica sin atenuar), como válvula de escape.
    this._micGateEnabled     = (process.env.MIC_GATE_ENABLED ?? 'true') !== 'false';
    this._micGateAttenuationDb = parseFloat(process.env.MIC_GATE_ATTENUATION_DB);
    if (isNaN(this._micGateAttenuationDb)) this._micGateAttenuationDb = -90;
    this._micPrerollMs = parseFloat(process.env.MIC_PREROLL_MS);
    if (isNaN(this._micPrerollMs)) this._micPrerollMs = 300;
    this._voiceActive  = false; // estado DINÁMICO (isVoiceActive() del gate), no confundir con _micGateEnabled (interruptor fijo, arriba)
    this._micPublishing = false; // true mientras _publishMic tiene su 'data' listener activo — ver stop()
    this._speakerDevice = SPEAKER_DEVICE_DEFAULT;
    this._speakerActiveUntil = 0;
    this._speakerEnv = [];   // [[suenaEn, pico], …] de la voz del agente (ver speakerPeakAt)
    this._micRawAmbient = 300;      // nivel crudo del mic en silencio, para la medición acústica
    this._micReopen      = createMicReopen(); // abrir el mic apenas el parlante calla (ver _maybeReopenMic)
    this._speakerLagMs   = null;    // cuánto tardó en sonar esta respuesta desde que llegó (medido; null = sin medir)
    this._agentLastSoundAt = 0;     // último audio del agente, contando lo que esperaba delante en la cola
    this._turnPeaks      = [];      // pico crudo del mic, frame a frame, desde el último audio del agente
    this._turns          = [];      // últimos pases de turno medidos (GET /diag/turns)
    this._chimeUntil     = 0;       // sonido local en curso: ahí el mute no se acorta
    this._micMutedLogged     = false;
    this._lastMicPeak        = 0;
    this._lastSpeakerPeak    = 0;
    this._speakerTalking     = false;
    this._lastActivityAt     = 0;     // último cruce de umbral (vos o el agente) — corte por silencio
    this._waitingUntil       = 0;     // esperando respuesta del equipo (brumexa.wait): no cortar por silencio
    this._silenceCheckTimer  = null;

    // Auto-reconnect state
    this._startArgs          = null;  // args del último start() — para reintentar
    this._agentWatchdog      = null;  // timer que dispara si el agent no aparece
    this._agentSubscribed    = false; // flag: llegó TrackSubscribed de audio
    this._reconnectAttempts  = 0;     // contador de reintentos
    this._isReconnecting     = false; // evita reintentos concurrentes

    // Single-audio-stream guard: si el agente publica dos tracks de audio
    // (republish tras reconexión, etc.) tendríamos dos AudioStream concurrentes
    // escribiendo a aplay → frames intercalados → audio robótico/lento.
    // Este token identifica al consumidor vigente: cuando llega uno nuevo,
    // el viejo detecta la diferencia y sale del for-await.
    this._activeAudioConsumer = null;
    this._activeAudioTrackSid = null;

    // Indicador de "¿estoy perdiendo datos?" — lo calcula el SDK de LiveKit
    // en base a las stats reales del transporte WebRTC (RTT, packet loss,
    // etc.), no algo que midamos nosotros: simple y de bajo costo, ver
    // RoomEvent.ConnectionQualityChanged en _wireRoomEvents(). null = sin
    // sesión activa o sin ningún cambio reportado todavía.
    this._connectionQuality = null;
  }

  isActive() {
    return this.status === 'connecting' || this.status === 'connected';
  }

  // ─── start(): conectar al room + publicar mic + preparar speaker ───────────
  // listenFirst: "hey brumexa" → el agente no saluda (la primera pregunta la
  // manda server.js grabada, con sendQuestion). publishMic:false → conecta
  // sin abrir el mic (lo tiene el monitor grabando la pregunta); se publica
  // después con publishMic().
  // preconnect: entra a una sala SIN agente y queda en reposo (sin mic, sin
  // corte por silencio). Con "hey brumexa", summon() llama al agente: el join
  // a la sala ya no está en el camino de la primera respuesta.
  async start({ token, url, roomName, micDevice, speakerDevice, listenFirst = false, publishMic = true, preconnect = false }) {
    if (this.isActive()) throw new Error('Sesión ya activa — detenela antes con stop()');
    if (!token || !url) throw new Error('Faltan token o url');
    // Sala en reposo (ventana caliente) y piden una sala nueva: cerrar la vieja primero.
    if (this.isWarm()) await this.stop('restart');

    this._preconnected = false;
    this._setStatus('connecting');
    micDevice           = micDevice     || MIC_DEVICE_DEFAULT;
    speakerDevice       = speakerDevice || SPEAKER_DEVICE_DEFAULT;
    this._speakerDevice = speakerDevice;
    this._startArgs     = { token, url, roomName, micDevice, speakerDevice, listenFirst, publishMic };
    this._agentSubscribed = false;
    this._connectionQuality = null; // no arrastrar la calidad de la sesión/intento anterior
    // primer audio del agente en esta sesión = saludo (marca de arranque).
    // Con listenFirst el agente no saluda: su primer audio ya es la
    // respuesta a la pregunta y se mide como tal.
    this._sawAgentAudio = !!listenFirst;
    this._lastAgentLoudAt = 0;      // último frame audible del agente (detector de respuestas, ver _consumeRemoteAudio)
    this._acousticWatch = null;     // esperando oír por el mic el audio que acaba de llegar (ver _watchAcoustic)

    // Cada start() manual es "empezar de cero" en cuanto a reintentos. Si
    // _reconnectAttempts quedó sucio (p.ej. el usuario pegó Stop durante un
    // ciclo de reconexión → no se reseteó), heredaríamos N y el primer
    // watchdog dispararía "agotado (N/N)" sin haber reintentado nada.
    if (!this._isReconnecting) {
      this._reconnectAttempts = 0;
    }

    const { Room, TrackKind } = loadLk();

    try {
      // 1. Conectar al Room
      this.room = new Room();
      this._wireRoomEvents();
      // El agente avisa cuando ya puede recibir la pregunta (antes de que se
      // oiga su audio, ~0,5 s antes): ver 'agent-ready' en server.js.
      this._agentReady = false;
      // El agente avisa que la charla terminó porque te despediste ("chau").
      this.room.registerTextStreamHandler('brumexa.end', async (reader) => {
        try { await reader.readAll(); } catch {}
        this.emit('agent-end');
      });
      // El agente avisa que no va a poder contestar (OpenAI o la voz sin saldo o caídos).
      this.room.registerTextStreamHandler('brumexa.down', async (reader) => {
        try { await reader.readAll(); } catch {}
        this.emit('agent-down');
      });
      // El agente le pidió algo al equipo del negocio (app Brumexa) y el
      // cliente está esperando la respuesta: mientras tanto no se corta por
      // silencio. { waitMs: N } empieza la espera (con tope), { waitMs: 0 } la termina.
      this.room.registerTextStreamHandler('brumexa.wait', async (reader) => {
        try {
          const msg = JSON.parse(await reader.readAll());
          const ms = Math.min(Math.max(Number(msg.waitMs) || 0, 0), 10 * 60 * 1000);
          this._waitingUntil = ms > 0 ? Date.now() + ms : 0;
          this._lastActivityAt = Date.now();
          console.log(ms > 0 ? `⏳ Esperando al equipo del negocio (hasta ${Math.round(ms / 1000)} s): no corto por silencio` : '⏳ Terminó la espera al equipo');
          this.emit('team-wait', { waiting: ms > 0, ms });
        } catch {}
      });
      this.room.registerTextStreamHandler('brumexa.ready', async (reader) => {
        try { await reader.readAll(); } catch {}
        this._agentReady = true;
        latencyMarks.mark('startup.agentReady');
        this.emit('agent-ready');
      });
      console.log(`🔗 LiveKit → conectando a la sala "${roomName || '(auto)'}"…`);
      await this.room.connect(url, token, { autoSubscribe: true, dynacast: false });
      console.log(`✅ LiveKit → conectado (sala "${this.room.name}")`);
      latencyMarks.attach(this.room);
      deviceCommands.attach(this.room);   // "bajá el volumen" y otros comandos del agente
      if (preconnect) {
        this._preconnected = true;
        this._startAplay(speakerDevice);
        this._setStatus('warm');
        console.log('[lk-session] 🛋 pre-conectada: sala lista, el agente se llama con "hey brumexa"');
        return;
      }
      latencyMarks.mark('startup.roomConnected');
      console.log(`[lk-session-debug] connectionState inicial → ${this.room.connectionState}`);
      this._setStatus('connected');
      // El corte por silencio recién tiene sentido una vez que la sala está
      // realmente conectada -- arrancarlo antes (como estaba) hacía que un
      // room.connect() colgado se cortara solo, con la etiqueta equivocada
      // ("silence-timeout" en vez de "se colgó conectando"), pisando el
      // timeout/reintento propio de la conexión (CONNECT_TIMEOUT_MS, 30s,
      // en server.js) antes de que llegue a actuar.
      this._lastActivityAt = Date.now();
      this._startSilenceWatch();
      this.emit('connected', { room: this.room.name, identity: this.room.localParticipant?.identity });

      // 2. Publicar mic (salvo que esté desactivado a mano desde /local —
      // en ese caso ni siquiera abrimos arecord, para no pelear con un
      // dispositivo físicamente roto)
      if (!publishMic) {
        console.log('🎤 Mic → todavía no (lo tiene el monitor grabando la pregunta)');
      } else if (this._micEnabled) {
        await this._publishMic(micDevice);
      } else {
        console.log('🎤 Mic → desactivado a mano, esta sesión no manda audio tuyo');
      }

      // 3. Pre-spawn aplay para reducir latencia inicial al recibir audio del agente
      this._startAplay(speakerDevice);

      // 4. Si el agente ya estaba en la sala con tracks, suscribirse a ellos
      let foundExistingAgentAudio = false;
      for (const p of this.room.remoteParticipants.values()) {
        for (const pub of p.trackPublications.values()) {
          if (pub.track && pub.track.kind === TrackKind.KIND_AUDIO) {
            console.log(`🤖 Agente → ya estaba en la sala, escuchándolo`);
            latencyMarks.mark('startup.agentSubscribed');
        this._sendAgentConfig();
            foundExistingAgentAudio = true;
            this._agentSubscribed = true;
            // Mismo evento que emite el TrackSubscribed más abajo — sin esto,
            // quien escucha 'agent-audio' (LED) nunca se entera cuando el
            // agente YA estaba en la sala al conectar (solo cuando se une
            // después).
            this.emit('agent-audio', { identity: p.identity });
            this._consumeRemoteAudio(pub.track).catch(e => console.error('[lk-session] consume:', e.message));
          }
        }
      }

      // 5. Armar watchdog: si el agent no se suscribe en N ms, asumimos que está
      //    muerto y ciclamos la conexión. Si ya había track existente, skip.
      if (!foundExistingAgentAudio) {
        this._armAgentWatchdog();
      }

    } catch (err) {
      console.error('[lk-session] start() falló:', err.message);
      this._setStatus('error');
      this.emit('error', err);
      await this.stop('connect-failed').catch(() => {});
      throw err;
    }
  }

  // ─── Publicar mic via arecord → AudioSource ────────────────────────────────
  async _publishMic(device) {
    const { AudioSource, AudioFrame, LocalAudioTrack, TrackSource, TrackPublishOptions } = loadLk();
    this._micPublishing = true; // ver el guard dentro de proc.stdout.on('data', ...) más abajo
    console.log(`[lk-session] arecord -D ${device}  ${MIC_SAMPLE_RATE}Hz mono S16_LE  frame=${MIC_FRAME_MS}ms (${MIC_FRAME_SAMPLES} samples)`);

    const args = [
      '-D', device,
      '-f', 'S16_LE',
      '-r', String(MIC_SAMPLE_RATE),
      '-c', String(MIC_CHANNELS),
      '-t', 'raw',
    ];
    console.log(`[lk-session] spawn arecord ${args.join(' ')}`);
    const proc = spawn('arecord', args);
    this.arecordProc = proc;
    vadGate.reset(); // arecord nuevo = stream de audio nuevo, no arrastrar contexto viejo del modelo

    proc.stderr.on('data', d => {
      const msg = d.toString().trim();
      if (msg) console.warn('[arecord stderr]', msg);
    });
    proc.on('error', err => {
      if (err.code === 'ENOENT') {
        if (!_warnedNoMic) { _warnedNoMic = true; console.warn('[lk-session] Esta compu no tiene arecord (es de la Raspberry): Brumexa no te va a escuchar por acá.'); }
        return;
      }
      console.error('[lk-session] arecord SPAWN ERROR:', err.message);
      this.emit('error', err);
    });
    proc.stdout.on('error', err => {
      console.warn('[lk-session] arecord stdout error:', err.code || err.message);
    });
    proc.on('close', code => {
      if (code >= 0 || code === null) console.log(`[lk-session] arecord cerrado  code=${code}`);
      if (this.arecordProc === proc) this.arecordProc = null;
    });

    // Crear AudioSource y publicar como track
    this.audioSource = new AudioSource(MIC_SAMPLE_RATE, MIC_CHANNELS);
    this.localTrack  = LocalAudioTrack.createAudioTrack('mic', this.audioSource);

    const pubOpts = new TrackPublishOptions({
      source: TrackSource.SOURCE_MICROPHONE,
      dtx:    false,   // ⚠ DTX desactivado: no enviar comfort noise (perdíamos audio bajo)
      red:    true,    // redundancia para resistencia a packet loss
    });

    await this.room.localParticipant.publishTrack(this.localTrack, pubOpts);
    console.log('🎤 Mic → publicado, listo para escucharte');
    this.emit('mic-published');

    // ─── Bombeo del PCM: acumular hasta tener 20 ms y enviar AudioFrame ──────
    let buffer         = Buffer.alloc(0);
    let lastLog        = Date.now();
    let lastAmbientLog = Date.now();
    let peakAccum      = 0;
    let framesAccum    = 0;
    let firstChunk     = true;
    const arecordStartedAt = Date.now();

    // ─── Gate de ruido sobre lo publicado a LiveKit ──────────────────────────
    // Antes de esto, TODO el audio (piso de ruido incluido) se publicaba sin
    // filtrar — el umbral de arriba solo gateaba el log/LED/timer de
    // silencio, nunca el audio real (ver comentario más abajo, en el bloque
    // de stats). Acá se usa el MISMO detector que ya filtra el LED
    // (lib/mic-speech-gate.js: piso ambiente adaptativo + debounce de onset +
    // hangover, ya probado) para decidir también qué se publica.
    //
    // Lookahead del gate: cada frame espera MIC_PREROLL_MS ("Margen antes de
    // confirmar tu voz" en /configuracion) antes de salir, así el gate ya sabe
    // si es voz cuando lo manda — ver el bloque "mirar adelante" más abajo.
    const prerollMaxFrames = Math.max(1, Math.ceil(this._micPrerollMs / MIC_FRAME_MS));
    const delayFrames      = [];
    const lookback         = createLookback(MIC_FRAME_MS); // lo que salió silenciado, por si la voz se confirma tarde
    let voiceActive         = false;
    const gateScratch = new Int16Array(MIC_FRAME_SAMPLES);

    // Serializa el procesamiento de cada chunk — sin esto, Node dispara este
    // listener de nuevo por cada 'data' que llega SIN esperar a que el
    // anterior termine. Antes (cuando cada captureFrame() resolvía casi al
    // instante) nunca se notaba, pero ahora que un flush del colchón puede
    // tardar hasta ~500ms de verdad (ver el espaciado más abajo), llegaban
    // chunks nuevos DURANTE ese medio segundo y su propio procesamiento
    // (captureFrame de audio en vivo) corría en paralelo con el flush,
    // pisándose los dos contra el mismo audioSource — la causa real de que
    // el error siguiera apareciendo incluso con el espaciado y el guard de
    // flushes superpuestos ya puestos (los dos evitaban que EL FLUSH se
    // pisara consigo mismo, no que un chunk normal se cruzara por encima).
    // Con esto, cada chunk espera su turno: el siguiente no arranca hasta
    // que el anterior (flush incluido) terminó del todo.
    let _chunkQueue = Promise.resolve();
    // Medición de latencia: los chunks se procesan en fila (ver arriba), así
    // que con el flush del pre-roll el procesamiento puede ir atrasado
    // respecto de cuándo arecord capturó el audio. backlog = ese atraso;
    // con él los tiempos del gate (que se toman al procesar) se pasan a
    // "hora en que hablaste de verdad".
    let curArrivedAt = Date.now();
    let lastVoiceSeen = 0;      // último micGate.getLastVoiceAt() visto
    let lastVoiceCapturedAt = 0; // el mismo instante, en hora de captura
    const processChunk = async (chunk, arrivedAt = Date.now()) => {
      curArrivedAt = arrivedAt;
      // Guard contra la carrera de cierre: stop() mata arecord con SIGTERM y
      // recién DESPUÉS cierra localTrack/audioSource — en el medio (kill no
      // es instantáneo, y localTrack.close()/audioSource.close() son awaits
      // que le ceden el control al event loop) pueden seguir llegando chunks
      // ya bufferados de este mismo 'data' listener, cada uno intentando
      // captureFrame() contra un audioSource que ya está cerrándose o cerrado
      // → RtcError InvalidState. this._micPublishing se apaga como PRIMERA
      // línea de stop(), antes de cualquier await, así que este chequeo corta
      // el procesamiento ni bien arranca el cierre, en vez de descubrirlo
      // recién al fallar el captureFrame (y ahora con el flush de pre-roll,
      // que manda varios frames de un saque, sin este guard el error se
      // multiplicaba más que antes).
      if (!this._micPublishing) return;

      // VAD — "¿esto es voz humana?", con el volumen de mic configurado.
      // Alimenta la probabilidad que lee mic-speech-gate.js para confirmar
      // _active (ver su comentario ahí).
      vadGate.feed(chunk, this._micGain);

      if (firstChunk) {
        firstChunk = false;
        console.log(`[lk-session] ✔ arecord primer chunk recibido — ${chunk.length} bytes`);
      }
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;

      while (buffer.length >= MIC_FRAME_BYTES) {
        if (!this._micPublishing) return;
        const frameBuf = buffer.subarray(0, MIC_FRAME_BYTES);
        buffer         = buffer.subarray(MIC_FRAME_BYTES);
        // Hora de captura de este frame: el final del chunk llegó en
        // curArrivedAt; lo que queda en buffer va después de este frame.
        const frameEndAt = curArrivedAt - (buffer.length / MIC_FRAME_BYTES) * MIC_FRAME_MS;
        // (salvo en el arranque de arecord: el "pum" de abrir el device no es el parlante)
        if (Date.now() - arecordStartedAt >= MIC_OPEN_WARMUP_MS) { this._watchAcoustic(frameBuf, frameEndAt); this._maybeReopenMic(frameBuf, frameEndAt); }

        // Half-duplex: si el speaker está reproduciendo agente, enviar silencio
        const speakerActive = Date.now() < this._speakerActiveUntil;
        if (speakerActive !== this._micMutedLogged) {
          console.log(`[lk-session] mic ${speakerActive ? 'MUTED (agente hablando)' : 'UNMUTED'}`);
          this._micMutedLogged = speakerActive;
          if (!speakerActive) this._recordTurn();
        }

        // Aplicar gain con clipping (o silenciar si el speaker está activo)
        const int16 = new Int16Array(MIC_FRAME_SAMPLES);
        let peak    = 0;
        if (!speakerActive) {
          for (let i = 0; i < MIC_FRAME_SAMPLES; i++) {
            const raw = frameBuf.readInt16LE(i * 2);
            let s = raw * this._micGain;
            if (s > 32767)  s = 32767;
            if (s < -32768) s = -32768;
            int16[i] = s;
            const a = s < 0 ? -s : s;
            if (a > peak) peak = a;
          }
        }
        // si speakerActive: int16 queda en ceros (silencio)
        // El HAT mete un "pum" audible por el parlante cada vez que arecord
        // abre el device (no es solo un artefacto del monitor idle — pasa
        // en TODA apertura, sesiones incluidas) — durante MIC_OPEN_WARMUP_MS
        // no se cuenta ese pico para el detector de "está hablando" (mic-stats,
        // log de consola, LED), pero el audio real SÍ sigue yendo a
        // captureFrame() sin tocar — si el usuario habla justo al arrancar la
        // sesión, esa voz no se pierde, solo se retrasa hasta este punto la
        // detección de "empezó a hablar".
        if (Date.now() - arecordStartedAt >= MIC_OPEN_WARMUP_MS) {
          if (peak > peakAccum) peakAccum = peak;
        }
        framesAccum++;

        // Gate con "mirar adelante" (lookahead): con el gate prendido, cada
        // frame espera prerollMaxFrames (el margen de /configuracion, ~0,5 s)
        // antes de salir. Para cuando sale, el gate ya sabe si eso era voz: si
        // lo es, sale tal cual (incluido el arranque de la palabra, que el
        // detector tarda ~300 ms en confirmar); si no, sale atenuado. Así el
        // ruido no le llega a OpenAI y NO hay reenvío del pre-roll: el atraso
        // queda fijo en ese margen y no crece (antes el reenvío duplicaba
        // audio y armaba una cola de hasta 5 s).
        let toSend = int16;
        if (this._micGateEnabled) {
          delayFrames.push(int16);
          toSend = delayFrames.length > prerollMaxFrames ? delayFrames.shift() : null;
        } else if (delayFrames.length) {
          delayFrames.length = 0;
        }

        // El flush de arriba puede haber cortado a mitad (break del `if
        // (!this._micPublishing) break;`, línea ~479) porque stop() arrancó
        // durante uno de sus awaits -- eso solo saca del FOR, no de este
        // while: sin este chequeo, se seguía de largo hasta el captureFrame
        // de abajo con this.audioSource ya en null (stop() lo cierra y lo
        // pone en null antes de que este punto se ejecute), reventando con
        // "Cannot read properties of null (reading 'captureFrame')". Visto
        // en producción.
        if (!this._micPublishing) return;

        // Gate cerrado → se publica una copia atenuada en vez del audio
        // crudo (mismo lugar donde speakerActive ya deja el frame en ceros
        // arriba — atenuar ceros sigue dando cero, sin rama especial). Con
        // MIC_GATE_ENABLED=false se publica siempre el audio real, como antes.
        // Ponerse al día: si el envío va atrasado (cola del AudioSource + fila
        // de chunks sin procesar), los frames que NO son voz (gate cerrado o
        // mic muteado mientras habla el agente) se descartan hasta alcanzar
        // el tiempo real. Sin esto, un atraso que se arma una vez (ej. al
        // arrancar la sesión) queda fijo para toda la charla — visto: +1 s
        // en cada turno.
        if (toSend && ((this._micGateEnabled && !voiceActive) || speakerActive)) {
          const lagMs = (this.audioSource ? this.audioSource.queuedDuration : 0) + Math.max(0, Date.now() - curArrivedAt);
          if (lagMs > MIC_MAX_LAG_MS) {
            if (!this._micCatchingUp) { this._micCatchingUp = true; console.log(`[lk-session] mic atrasado ${Math.round(lagMs)} ms — descartando silencio hasta ponerse al día`); }
            toSend = null;
          } else if (this._micCatchingUp) {
            this._micCatchingUp = false;
            console.log('[lk-session] mic al día');
          }
        }

        if (toSend) {
          lookback.push(this._micGateEnabled && !voiceActive ? toSend : null);
          let outSamples = toSend;
          if (this._micGateEnabled && !voiceActive) {
            const attenLin = Math.pow(10, this._micGateAttenuationDb / 20);
            for (let i = 0; i < MIC_FRAME_SAMPLES; i++) gateScratch[i] = Math.round(toSend[i] * attenLin);
            outSamples = gateScratch;
          }
          try {
            const frame = new AudioFrame(outSamples, MIC_SAMPLE_RATE, MIC_CHANNELS, MIC_FRAME_SAMPLES);
            await this.audioSource.captureFrame(frame);
          } catch (e) {
            console.error('[lk-session] captureFrame:', e.message);
          }
        }

        // Stats cada STATS_TICK_MS (100ms). Antes acá también se logueaba
        // "📤 EMITIENDO a LiveKit / 🔇 Dejó de emitir" — se sacó: usaba un
        // umbral fijo propio (no el detector real de mic-speech-gate.js), así
        // que decía "EMITIENDO" aunque el gate estuviera cerrado, y duplicaba
        // el "🗣️ [voz]" del detector real.
        if (Date.now() - lastLog > STATS_TICK_MS) {
          const dbfs = peakAccum > 0 ? 20 * Math.log10(peakAccum / 32767) : -120;
          this._lastMicPeak = peakAccum;

          // Gate de ruido: mismo detector que usa el LED (lib/mic-speech-gate.js)
          // decide ahora también qué audio se publica de verdad (ver el bloque
          // de captura más arriba) — antes solo el log/LED/timer de silencio
          // leían el umbral, el audio crudo se publicaba siempre sin filtrar.
          const level = peakAccum > 0 ? peakAccum / 32767 : 0;
          micGate.feed(level);
          const nowVoiceActive = micGate.isVoiceActive();
          const backlog = Math.max(0, Date.now() - curArrivedAt);
          if (micGate.getLastVoiceAt() !== lastVoiceSeen) {
            lastVoiceSeen = micGate.getLastVoiceAt();
            lastVoiceCapturedAt = lastVoiceSeen - backlog;
          }
          if (nowVoiceActive && !voiceActive) {
            // Empezaste a hablar: el primer tick del onset (antes del debounce).
            latencyMarks.mark('piVoiceStart', micGate.getLastOnsetStartAt() - backlog);
          }
          if (nowVoiceActive && !voiceActive && this._micGateEnabled) {
            const missed = lookback.take(micGate.getVoiceStartAgoMs(LOOKBACK_MAX_MS), delayFrames.length);
            console.log(`[lk-session] 🔓 Gate ABIERTO${missed.length ? ` — recupero ${missed.length * MIC_FRAME_MS} ms del comienzo` : ''}`);
            for (const samples of missed) {
              if (!this._micPublishing) return;
              try { await this.audioSource.captureFrame(new AudioFrame(samples, MIC_SAMPLE_RATE, MIC_CHANNELS, MIC_FRAME_SAMPLES)); }
              catch (e) { console.error('[lk-session] captureFrame:', e.message); break; }
            }
          }
          if (!nowVoiceActive && voiceActive) {
            console.log('[lk-session] 🔒 Gate CERRADO — atenuando salida');
            // Terminaste de hablar: el último tick con voz (el gate cierra
            // recién después del hangover). Y cuándo salió de la Pi ese
            // último audio: lo que estaba en fila para procesar + lo que
            // quedaba en la cola de envío del AudioSource.
            const sendLag = backlog + delayFrames.length * MIC_FRAME_MS + (this.audioSource ? this.audioSource.queuedDuration : 0);
            latencyMarks.mark('piVoiceEnd', lastVoiceCapturedAt);
            latencyMarks.mark('piVoiceSent', lastVoiceCapturedAt + sendLag);
          }
          voiceActive = nowVoiceActive;
          this._voiceActive = voiceActive;
          // Corte por silencio: cuenta como actividad el gate abierto o, si
          // el gate está apagado (se manda siempre el audio real y OpenAI
          // decide quién habla), cualquier tick por encima del umbral de
          // volumen. Así Silero —que dentro de la sesión a veces rechaza voz
          // real— queda solo para las luces y no puede cortarte mientras hablás.
          const loudEnough = !this._micGateEnabled && level > micGate.getEffectiveThreshold();
          if (voiceActive || loudEnough) this._lastActivityAt = Date.now();

          // Traza continua de fondo (no solo en las transiciones) — máximo
          // 1 línea/segundo, para poder ver la curva completa de un evento
          // aunque nunca llegue a cruzar el threshold.
          if (LOG_AUDIO_LEVELS && Date.now() - lastAmbientLog > 1000) {
            const ambientFloor = micGate.getAmbientFloorDbfs();
            console.log(`[lk-session-debug] mic ambient: ${dbfs.toFixed(1)}dBFS  muted=${speakerActive}  gate=${voiceActive ? 'OPEN' : 'CLOSED'}  ambientFloor=${ambientFloor === null ? 'n/a' : ambientFloor.toFixed(1) + 'dBFS'}  effectiveThreshold=${micGate.getEffectiveThresholdDbfs().toFixed(1)}dBFS`);
            lastAmbientLog = Date.now();
          }
          this.emit('mic-stats', { frames: framesAccum, peak: peakAccum, dbfs, gain: this._micGain });
          lastLog       = Date.now();
          peakAccum     = 0;
          framesAccum = 0;
        }
      }
    };
    proc.stdout.on('data', (chunk) => {
      const arrivedAt = Date.now();
      _chunkQueue = _chunkQueue.then(() => processChunk(chunk, arrivedAt)).catch(e => console.error('[lk-session] processChunk error:', e.message));
    });
  }

  // ─── Medición acústica de "se escuchó" ─────────────────────────────────────
  // El micrófono oye el parlante. Cuando llega un audio nuevo del agente
  // (_acousticWatch), se busca en el audio CRUDO del mic —antes del mute
  // half-duplex, que solo afecta lo que se manda a OpenAI— el primer instante
  // en que el nivel salta claramente por encima del ambiente durante 2
  // frames seguidos (40 ms, así un click no cuenta): ese es el momento real
  // en que sonó. Se manda como "piHeard" con la hora de captura del frame.
  // El ambiente se aprende solo mientras no suena el agente.
  _watchAcoustic(frameBuf, frameEndAt) {
    const rawPeak = rawPeakOf(frameBuf);
    const w = this._acousticWatch;
    if (!w) {
      if (Date.now() >= this._speakerActiveUntil) this._micRawAmbient = this._micRawAmbient * 0.95 + rawPeak * 0.05;
      return;
    }
    if (frameEndAt > w.expires) { this._acousticWatch = null; return; }
    if (frameEndAt < w.onsetAt) return;                 // no puede sonar antes de llegar
    const threshold = Math.max(this._micRawAmbient * ACOUSTIC_RATIO, ACOUSTIC_MIN_PEAK);
    if (rawPeak > threshold) {
      if (w.run === 0) w.runStart = frameEndAt - MIC_FRAME_MS;
      w.run++;
      if (w.run >= 2) {
        this._speakerLagMs = w.runStart - w.onsetAt;
        latencyMarks.mark(w.prefix + 'piHeard', w.runStart, { onsetAt: w.onsetAt, method: 'mic', peak: rawPeak, ambient: Math.round(this._micRawAmbient) });
        this._acousticWatch = null;
      }
    } else {
      w.run = 0;
    }
  }

  // Brumexa terminó (lo dice el agente) y el parlante ya calló (lo dice el mic):
  // abrir sin esperar el margen fijo, así no se pierde una respuesta corta.
  // En las pausas de una respuesta el agente sigue en "speaking": no se abre.
  _maybeReopenMic(frameBuf, frameEndAt) {
    const now = Date.now();
    if (now < this._speakerActiveUntil && frameEndAt > this._agentLastSoundAt) this._turnPeaks.push([frameEndAt, rawPeakOf(frameBuf)]);
    if (now >= this._speakerActiveUntil || now < this._chimeUntil || this._agentState !== 'listening') { this._micReopen.reset(); return; }
    const open = this._micReopen.feed({
      at: frameEndAt, peak: rawPeakOf(frameBuf), ambient: this._micRawAmbient,
      lastLoudAt: this._agentLastSoundAt, lagMs: this._speakerLagMs,
    });
    if (!open) return;
    console.log(`[lk-session] mic abierto ${this._speakerActiveUntil - now} ms antes del margen fijo (el parlante tarda ${this._speakerLagMs} ms)`);
    this._micReopen.reset();
    this._speakerActiveUntil = now;
    this._speakerEnv.length = 0;    // las luces ya no siguen una voz que terminó
  }

  // Pase de turno medido, para afinar sin adivinar: todo en ms desde el último
  // audio del agente. calla = último frame en que el mic todavía oyó algo.
  _recordTurn() {
    const t0 = this._agentLastSoundAt, peaks = this._turnPeaks.filter(([at]) => at > t0);
    this._turnPeaks = [];
    if (!t0 || !peaks.length) return;
    const limit = Math.max(this._micRawAmbient * 2, 500), loud = peaks.filter(([, p]) => p > limit).pop();
    const turn = { at: Date.now(), abre: Date.now() - t0, calla: loud ? Math.round(loud[0] - t0) : 0, parlanteTarda: this._speakerLagMs, ambiente: Math.round(this._micRawAmbient), picos: peaks.map(([, p]) => p) };
    this._turns.push(turn);
    if (this._turns.length > 20) this._turns.shift();
    console.log(`[lk-session] turno: el parlante calló a los ${turn.calla} ms, mic abierto a los ${turn.abre} ms`);
  }
  getTurns() { return this._turns; }

  // ─── Eventos del Room ──────────────────────────────────────────────────────
  _wireRoomEvents() {
    const { RoomEvent, TrackKind, ParticipantKind } = loadLk();

    // Estado del agente, nativo de LiveKit: el SDK del agente publica
    // "lk.agent.state" (initializing | listening | thinking | speaking) como
    // atributo de su participante. Con esto la Pi sabe cuándo PIENSA también
    // en las repreguntas (antes solo lo sabía en la primera, que graba ella).
    this.room.on(RoomEvent.ParticipantAttributesChanged, (changed, participant) => {
      const state = changed && changed['lk.agent.state'];
      if (!state || participant === this.room?.localParticipant) return;
      if (state !== this._agentState) {
        this._agentState = state;
        this.emit('agent-state', state);
      }
    });

    // El "conectado" de room.connect() es solo señalización — esto muestra el
    // estado real del transporte de medios (ICE/PeerConnection). Se agregó
    // para diagnosticar un caso real: el agente nunca publicó menos de lo
    // esperado (el navegador escuchaba perfecto en la misma sala), pero el
    // cliente nativo de la Pi no recibía ni un frame de audio — causado por
    // un proceso pm2 viejo con entorno stale (ver README, sección Troubleshooting).
    // Se deja permanente por si el transporte de medios vuelve a quedarse a
    // medio conectar sin que la señalización lo refleje.
    this.room.on(RoomEvent.ConnectionStateChanged, state => {
      console.log(`[lk-session-debug] ConnectionStateChanged → ${state}`);
    });

    this.room.on(RoomEvent.ParticipantConnected, p => {
      console.log(`👤 Sala → se unió "${p.identity}"`);
      this.emit('participant-joined', { identity: p.identity, kind: p.kind });
    });

    this.room.on(RoomEvent.ParticipantDisconnected, p => {
      console.log(`👋 Sala → se fue "${p.identity}"`);
      this.emit('participant-left', { identity: p.identity });

      // Si el agent que estábamos esperando se va ANTES de suscribirse, no
      // tiene sentido bancar los AGENT_DETECT_TIMEOUT_MS del watchdog —
      // reaccionamos ya en vez de esperar hasta que venza el timer.
      // El agente ya estaba y se fue: terminó la conversación (corte por
      // silencio del agente, o "chau" con endConversation). Cerramos la sesión
      // en vez de quedarnos solos en la sala.
      if (this._agentSubscribed) {
        if (p.kind === ParticipantKind.AGENT && this.isActive()) {
          console.log(`[lk-session] el agente cerró la conversación → cierro la sesión`);
          this.stop('agent-ended').catch(e => console.error('[lk-session] stop:', e.message));
        }
        return;
      }
      if (!this._agentWatchdog) return;    // no estamos esperando ahora (watchdog ya limpio, p.ej. stop() manual)
      if (p.kind !== ParticipantKind.AGENT) return; // se fue otro participante, no el agent

      console.warn(`[lk-session] ⚠ Agent "${p.identity}" se fue antes de suscribirse → auto-reconnect`);
      this._clearAgentWatchdog();
      this._triggerReconnect('agent-left-before-subscribed').catch(e =>
        console.error('[lk-session] reconnect error:', e.message));
    });

    this.room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
      if (track.kind === TrackKind.KIND_AUDIO) {
        console.log(`🤖 Agente → conectado, ya podés escucharlo ("${participant.identity}")`);
        latencyMarks.mark('startup.agentSubscribed');
        this._sendAgentConfig();
        // Agent vivo → cancelar watchdog y resetear contador de reintentos
        this._agentSubscribed   = true;
        this._reconnectAttempts = 0;
        this._clearAgentWatchdog();
        this.emit('agent-audio', { identity: participant.identity });
        this._consumeRemoteAudio(track).catch(e => console.error('[lk-session] consume:', e.message));
      }
    });

    this.room.on(RoomEvent.TrackUnsubscribed, (track, _pub, participant) => {
      console.log(`[lk-session] − TrackUnsubscribed: ${participant.identity}  kind=${track.kind}`);
    });

    this.room.on(RoomEvent.TrackSubscriptionFailed, (sid, p, reason) => {
      console.error(`[lk-session] ✘ Subscription failed: ${p.identity}/${sid}  reason=${reason}`);
    });

    // Calidad de conexión reportada por el SDK (RTT/packet loss reales del
    // transporte WebRTC, no algo que calculemos nosotros) — solo nos importa
    // la de NUESTRA propia conexión: la del agente no dice nada sobre si la
    // Pi está perdiendo datos, así que se descarta por identity. Expuesta
    // en getStatus() → session.connectionQuality, consumida por /local.
    this.room.on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
      if (participant?.identity !== this.room?.localParticipant?.identity) return;
      const label = CONNECTION_QUALITY_LABELS[quality] ?? 'unknown';
      if (label !== this._connectionQuality) {
        const warn = (label === 'poor' || label === 'lost');
        console[warn ? 'warn' : 'log'](`[lk-session] 📶 Calidad de conexión → ${label}${warn ? ' ⚠ posible pérdida de datos' : ''}`);
      }
      this._connectionQuality = label;
    });

    this.room.on(RoomEvent.Disconnected, reason => {
      console.log(`🔌 LiveKit → desconectado (${reason})`);
      const preconnect = !!this._preconnected;
      this._setStatus('idle');
      this.emit('disconnected', { reason, preconnect });
    });
  }

  // ─── Consumir audio remoto via AudioStream → aplay ─────────────────────────
  async _consumeRemoteAudio(track) {
    const { AudioStream } = loadLk();

    // Reclamar la exclusividad: cualquier consumer anterior detectará este
    // cambio de token y saldrá del for-await en la siguiente iteración.
    const myToken = Symbol(`audio-consumer-${track.sid}`);
    const prevSid = this._activeAudioTrackSid;
    this._activeAudioConsumer = myToken;
    this._activeAudioTrackSid = track.sid;
    if (prevSid) {
      console.log(`[lk-session] ⚠ Nuevo track ${track.sid} reemplaza al anterior ${prevSid} (evita audio robótico por mezcla)`);
    }

    console.log(`[lk-session] Abriendo AudioStream sid=${track.sid}  ${SPEAKER_SAMPLE_RATE}Hz mono…`);
    // El SDK resampleará lo que llegue del peer al sampleRate que pedimos
    const stream = new AudioStream(track, SPEAKER_SAMPLE_RATE, SPEAKER_CHANNELS);

    let lastLog        = Date.now();
    let lastAmbientLog = Date.now();
    let bytesAccum = 0;
    let peakAccum  = 0;
    let framesAccum = 0;
    let firstFrame = true;

    try {
      for await (const frame of stream) {
        if (firstFrame) {
          firstFrame = false;
          console.log(`[lk-session] ✔ Primer frame del agente recibido — ${frame.data.byteLength} bytes`);
        }
        // Si llegó otro consumer, este quedó superseded → salir para no
        // intercalar frames en aplay.stdin (causa del "audio lento/robótico").
        if (this._activeAudioConsumer !== myToken) {
          console.log(`[lk-session] AudioStream sid=${track.sid} superseded → cerrando`);
          break;
        }

        // Asegurarnos que aplay sigue vivo
        if (!this.aplayProc || !this.aplayProc.stdin || !this.aplayProc.stdin.writable) {
          this._startAplay(this._speakerDevice);
        }

        if (this.aplayProc && this.aplayProc.stdin.writable) {
          // Nivel real de la voz del agente (antes del volumen): el saludo grabado se iguala a esto.
          agentLevel.note(frame.data);
          // Aplicar speakerGain con clipping (si es 1.0, buf queda igual al
          // ArrayBuffer original — se evita la copia en el caso default).
          let buf;
          let framePeak = 0;
          if (this._speakerGain !== 1.0) {
            const boosted = Buffer.allocUnsafe(frame.data.byteLength);
            for (let i = 0; i < frame.data.length; i++) {
              let s = frame.data[i] * this._speakerGain;
              if (s > 32767)  s = 32767;
              if (s < -32768) s = -32768;
              boosted.writeInt16LE(s, i * 2);
              const a = s < 0 ? -s : s;
              if (a > framePeak) framePeak = a;
            }
            buf = boosted;
          } else {
            buf = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
            for (let i = 0; i < frame.data.length; i++) {
              const a = frame.data[i] < 0 ? -frame.data[i] : frame.data[i];
              if (a > framePeak) framePeak = a;
            }
          }

          // El agente manda frames todo el tiempo, silencio incluido. Si hay
          // audio esperando en la cola (ej. el saludo local, 5 s escritos de
          // una), esos silencios se descartan para que la cola se vacíe; si
          // no, el atraso queda fijo toda la sesión (visto: 2,9 s) y el mic
          // se reabre antes de que termine de sonar la respuesta (eco).
          const queuedBefore = this.aplayProc.stdin.writableLength || 0;
          if (framePeak <= 500 && queuedBefore > 0) continue;

          try {
            this.aplayProc.stdin.write(buf);
          } catch (e) {
            // EPIPE si aplay murió entre el check writable y el write
            console.warn('[lk-session] aplay write:', e.code || e.message);
            break;
          }

          if (framePeak > peakAccum) peakAccum = framePeak;
          // Volumen de este frame en el momento en que va a SONAR (no cuando
          // llega): buffer de aplay + lo que espera delante en Node. Así las
          // luces acompañan la voz que se oye, no van adelantadas.
          this._speakerEnv.push([Date.now() + SPEAKER_BUFFER_MS + Math.round(queuedBefore / (SPEAKER_SAMPLE_RATE * 2 / 1000)), framePeak]);
          if (this._speakerEnv.length > 600) this._speakerEnv.splice(0, 200);

          // Half-duplex: solo mutear si el frame tiene audio real (ignora silencio)
          // Umbral ~-36 dBFS: filtra ruido de fondo / silence frames del SDK
          if (framePeak > 500) {
            // El agente vuelve a sonar después de AGENT_AUDIO_GAP_MS de silencio:
            // es un audio nuevo (saludo, muletilla o respuesta). Llegó a la Pi
            // ahora y suena cuando salga del buffer: SPEAKER_BUFFER_MS de aplay
            // + lo que todavía espera en Node delante de este frame (48 kHz
            // mono 16 bit). Detector propio, a propósito NO _speakerActiveUntil:
            // ese también lo estira el sonido de conexión (playChime) y tapaba el saludo.
            const now = Date.now();
            if (now - this._lastAgentLoudAt > AGENT_AUDIO_GAP_MS) {
              const queuedBytes = Math.max(0, ((this.aplayProc && this.aplayProc.stdin.writableLength) || 0) - buf.length);
              const pendingMs = Math.round(queuedBytes / (SPEAKER_SAMPLE_RATE * 2 / 1000));
              const prefix = this._sawAgentAudio ? '' : 'startup.';
              latencyMarks.mark(prefix + 'piAgentAudio', now, {
                played: now + SPEAKER_BUFFER_MS + pendingMs,
                backlogMs: pendingMs,
              });
              // Y a escuchar con el micrófono cuándo sale de verdad por el parlante (ver _watchAcoustic).
              this._speakerLagMs = null;
              this._acousticWatch = { onsetAt: now, prefix, expires: now + ACOUSTIC_WATCH_MS, run: 0, runStart: 0 };
              this._sawAgentAudio = true;
            }
            this._lastAgentLoudAt = now;
            // Mute hasta que este frame SUENE de verdad (lo que espera delante
            // en la cola) + la cola de siempre. max: no acortar el de algo más
            // largo que ya está sonando (saludo local).
            const aheadMs = Math.round(queuedBefore / (SPEAKER_SAMPLE_RATE * 2 / 1000));
            this._agentLastSoundAt = now + aheadMs;
            this._turnPeaks.length = 0;
            this._speakerActiveUntil = Math.max(this._speakerActiveUntil, now + aheadMs + MUTE_TAIL_MS);
          }

          bytesAccum += buf.length;
          framesAccum++;
        }

        if (Date.now() - lastLog > STATS_TICK_MS) {
          const dbfs = peakAccum > 0 ? 20 * Math.log10(peakAccum / 32767) : -120;
          this._lastSpeakerPeak = peakAccum;
          const talking = dbfs > TALKING_THRESHOLD_DBFS;
          // El agente hablando TAMBIÉN cuenta como actividad — si no, una
          // respuesta larga del agente en silencio de tu lado dispararía el
          // corte por silencio a mitad de que te está contestando.
          if (talking) this._lastActivityAt = Date.now();
          if (talking !== this._speakerTalking) {
            this._speakerTalking = talking;
            console.log(talking ? '🔊 Agente → empezó a hablar' : '🔊 Agente → dejó de hablar');
          }
          // Traza continua de fondo — para poder confirmar (no asumir) si el
          // agente estaba realmente en silencio digital cuando el mic
          // disparó un falso "Usuario hablando".
          if (LOG_AUDIO_LEVELS && Date.now() - lastAmbientLog > 1000) {
            console.log(`[lk-session-debug] speaker ambient: ${dbfs.toFixed(1)}dBFS  mutingMic=${Date.now() < this._speakerActiveUntil}`);
            lastAmbientLog = Date.now();
          }
          this.emit('speaker-stats', { frames: framesAccum, bytes: bytesAccum, peak: peakAccum, dbfs });
          lastLog     = Date.now();
          bytesAccum  = 0;
          peakAccum   = 0;
          framesAccum = 0;
        }
      }
    } catch (err) {
      console.error('[lk-session] AudioStream error:', err.message);
    }
    // Liberar la "silla" si seguíamos siendo el consumer vigente
    if (this._activeAudioConsumer === myToken) {
      this._activeAudioConsumer = null;
      this._activeAudioTrackSid = null;
    }
    // Intentar cerrar el stream (si el SDK lo soporta) para liberar el buffer
    try { stream.close?.(); } catch {}
    console.log(`[lk-session] AudioStream terminó sid=${track.sid}`);
  }

  // ─── Spawn aplay para reproducir lo que llega del agente ──────────────────
  _startAplay(device) {
    if (this.aplayProc || Date.now() < this._aplayRetryAt) return;
    if (process.platform !== 'linux') { this.aplayProc = silentSpeaker(); return; }

    const args = [
      '-D', device,
      '-f', 'S16_LE',
      '-r', String(SPEAKER_SAMPLE_RATE),
      '-c', String(SPEAKER_CHANNELS),
      '-t', 'raw',
      `--buffer-size=${APLAY_BUFFER_SIZE}`,
    ];
    console.log(`[lk-session] spawn aplay ${args.join(' ')}`);
    const proc = spawn('aplay', args), startedAt = Date.now();
    this.aplayProc = proc;

    proc.stderr.on('data', d => {
      const msg = d.toString().trim();
      // "Playing raw data" y "Aborted by signal" son avisos normales de abrir y cerrar.
      if (msg && !/^(Playing raw data|Aborted by signal)/.test(msg)) console.warn('[aplay]', msg);
    });
    proc.on('error', err => {
      if (err.code === 'ENOENT') { if (this.aplayProc === proc) this.aplayProc = silentSpeaker(); return; }
      console.error('[lk-session] aplay error:', err.message);
      this.emit('error', err);
    });
    // Evitar crash por EPIPE cuando aplay muere y nosotros seguimos escribiendo
    // frames al stdin (el error del stream es async, try/catch no lo atrapa).
    proc.stdin.on('error', err => {
      console.warn('[lk-session] aplay stdin error:', err.code || err.message);
    });
    proc.on('close', code => {
      if (this.aplayProc !== proc) return;   // lo cerramos nosotros, o ya hay otro
      this.aplayProc = null;
      this._aplayFails = Date.now() - startedAt < APLAY_HEALTHY_MS ? this._aplayFails + 1 : 0;
      const wait = this._aplayFails ? Math.min(APLAY_RETRY_MAX_MS, APLAY_RETRY_MS * 2 ** (this._aplayFails - 1)) : 0;
      this._aplayRetryAt = Date.now() + wait;
      console.warn(`[lk-session] aplay se cerró solo (código ${code})${wait ? ` → reintento en ${wait / 1000} s` : ''}`);
    });
  }

  // Formato exacto que espera el aplay de arriba — expuesto para que quien
  // quiera escribirle directo al mismo pipe (ver playChime()) sepa a qué
  // sampleRate/canales tiene que venir el PCM, sin duplicar los números acá
  // y allá.
  getSpeakerFormat() {
    return { sampleRate: SPEAKER_SAMPLE_RATE, channels: SPEAKER_CHANNELS };
  }

  // Escribe un PCM16 corto (mismo sampleRate/canales de getSpeakerFormat())
  // directo al aplay del agente en vez de abrir uno propio — un dispositivo
  // ALSA por hardware (plughw:0,0) solo admite UN aplay a la vez, así que un
  // segundo proceso separado para un chime de notificación competía por el
  // device con este (el que gana la carrera es el que se escucha, el otro
  // falla en silencio con "Device or resource busy"). Reusar este pipe
  // evita la contención de raíz: si todavía no existe, lo arranca (mismo
  // _startAplay de siempre); si ya está abierto reproduciendo al agente,
  // el chime se intercala en el mismo stream.
  playChime(pcmBuffer, device) {
    // device: para sonar ANTES de start() (saludo local al oír "ei brúmexa").
    if (device && !this.aplayProc) this._speakerDevice = device;
    if (!this.aplayProc || !this.aplayProc.stdin || !this.aplayProc.stdin.writable) {
      this._startAplay(this._speakerDevice);
    }
    if (this.aplayProc && this.aplayProc.stdin.writable) {
      // Mismo aviso de half-duplex que ya usa la voz REAL del agente
      // (_consumeRemoteAudio, _speakerActiveUntil) — sin esto, el mic sigue
      // escuchando de lleno mientras el chime suena por el parlante, lo
      // capta acústicamente (dispositivo con mic y parlante cerca) y, al
      // ser un sonido fuerte, puede cruzar el umbral de voz y mandarse como
      // si fueras vos hablando. Duración real del PCM (bytes / 2 por
      // sample / sampleRate) + el mismo margen de cola que ya usa la voz
      // del agente, no un número fijo a ojo.
      // El pipe es secuencial: si ya había algo sonando (el saludo local), esto
      // suena DESPUÉS, así que el mute se estira desde donde terminaba aquello.
      const chimeMs = (pcmBuffer.length / 2 / SPEAKER_SAMPLE_RATE) * 1000;
      const from = Math.max(Date.now(), this._speakerActiveUntil - MUTE_TAIL_MS);
      this._speakerActiveUntil = this._chimeUntil = from + chimeMs + MUTE_TAIL_MS;
      try { this.aplayProc.stdin.write(pcmBuffer); }
      catch (e) { console.warn('[lk-session] playChime write:', e.code || e.message); }
    }
  }

  // ─── Auto-reconnect ──────────────────────────────────────────────────────
  _armAgentWatchdog() {
    this._clearAgentWatchdog();
    console.log(`[lk-session] ⏲ Watchdog armado: esperando agent ${AGENT_DETECT_TIMEOUT_MS}ms`);
    this._agentWatchdog = setTimeout(() => {
      this._agentWatchdog = null;
      if (this._agentSubscribed) return;
      console.warn(`[lk-session] ⚠ Agent no se suscribió en ${AGENT_DETECT_TIMEOUT_MS}ms → auto-reconnect`);
      this._triggerReconnect('agent-not-subscribed').catch(e =>
        console.error('[lk-session] reconnect error:', e.message));
    }, AGENT_DETECT_TIMEOUT_MS);
  }

  _clearAgentWatchdog() {
    if (this._agentWatchdog) {
      clearTimeout(this._agentWatchdog);
      this._agentWatchdog = null;
    }
  }

  async _triggerReconnect(reason) {
    if (this._isReconnecting) return;
    this._isReconnecting = true;

    if (this._reconnectAttempts >= AGENT_MAX_RETRIES) {
      console.error(`[lk-session] ✘ Auto-reconnect agotado (${this._reconnectAttempts}/${AGENT_MAX_RETRIES}). Agent muerto.`);
      this.emit('agent-dead', { attempts: this._reconnectAttempts, reason });
      this._reconnectAttempts = 0;
      this._isReconnecting    = false;
      await this.stop().catch(() => {});
      return;
    }

    this._reconnectAttempts++;
    const attempt = this._reconnectAttempts;
    console.log(`🔁 LiveKit → reintentando conexión (${attempt}/${AGENT_MAX_RETRIES}) — ${reason}`);
    this.emit('reconnecting', { attempt, reason });

    // Guardar mic/speaker antes de que stop() limpie _startArgs — el token,
    // url y roomName viejos NO sirven: la sala es efímera (una por conversación)
    // y ya quedó marcada para destruirse, así que hay que pedir credenciales
    // nuevas al rag-api en vez de reconectar con las mismas.
    const prevArgs = this._startArgs;
    await this.stop().catch(() => {});

    // Esperar a que el room vacío se destruya (emptyTimeout=5s en el token)
    console.log(`[lk-session] ⏳ Esperando ${AGENT_RETRY_DELAY_MS}ms para que el room se destruya…`);
    await new Promise(r => setTimeout(r, AGENT_RETRY_DELAY_MS));

    if (!prevArgs) {
      console.warn('[lk-session] No hay args para reconectar — abort');
      this._isReconnecting = false;
      return;
    }
    try {
      console.log('[lk-session] Pidiendo token nuevo para el reintento…');
      const { token, roomName, serverUrl: url } = await requestRoomToken({ listenFirst: !!prevArgs.listenFirst });
      // Nota: mantenemos _isReconnecting=true durante el start() para que la
      // UI no muestre "sesión perdida" entre medio.
      await this.start({
        token, url, roomName, micDevice: prevArgs.micDevice, speakerDevice: prevArgs.speakerDevice,
        // Mismo modo que la sesión original (antes se perdía y el agente saludaba).
        listenFirst: !!prevArgs.listenFirst, publishMic: prevArgs.publishMic !== false,
      });
    } catch (err) {
      console.error(`[lk-session] Reintento ${attempt} falló:`, err.message);
    } finally {
      this._isReconnecting = false;
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  _setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.emit('status', s);
  }

  setMicGain(g) {
    if (typeof g !== 'number' || isNaN(g) || g < 0 || g > 32) return false;
    this._micGain = g;
    console.log(`[lk-session] mic gain → ${g}x`);
    return true;
  }

  getMicGain() { return this._micGain; }

  setSpeakerGain(g) {
    if (typeof g !== 'number' || isNaN(g) || g < 0 || g > 32) return false;
    this._speakerGain = g;
    console.log(`[lk-session] speaker gain → ${g}x`);
    return true;
  }

  getSpeakerGain() { return this._speakerGain; }

  setTalkThreshold(v) {
    if (typeof v !== 'number' || isNaN(v) || v < -80 || v > 0) return false;
    TALKING_THRESHOLD_DBFS = v;
    console.log(`[lk-session] talk threshold → ${v} dBFS`);
    return true;
  }

  getTalkThreshold() { return TALKING_THRESHOLD_DBFS; }

  // ─── Gate de ruido sobre el audio publicado (ver _publishMic) ───────────
  setMicGateEnabled(v) {
    this._micGateEnabled = !!v;
    console.log(`[lk-session] mic gate ${this._micGateEnabled ? 'ACTIVADO' : 'DESACTIVADO'}`);
    return this._micGateEnabled;
  }
  getMicGateEnabled() { return this._micGateEnabled; }

  setMicGateAttenuationDb(v) {
    if (typeof v !== 'number' || isNaN(v) || v < -90 || v > 0) return false;
    this._micGateAttenuationDb = v;
    console.log(`[lk-session] mic gate atenuación → ${v} dB`);
    return true;
  }
  getMicGateAttenuationDb() { return this._micGateAttenuationDb; }

  // ─── "hey brumexa": la pregunta grabada y el mic en vivo después ──────────
  // La pregunta va de golpe como byte stream (no al ritmo del tiempo real):
  // el agente la pasa directo a OpenAI (ver el agente, services/firstQuestion.ts).
  async sendQuestion(pcm, sampleRate = 16000) {
    const lp = this.room?.localParticipant;
    if (!lp) throw new Error('Sin sala para mandar la pregunta');
    const writer = await lp.streamBytes({
      name: 'question.pcm', topic: 'brumexa.question', mimeType: 'audio/L16',
      totalSize: pcm.length, attributes: { sampleRate: String(sampleRate) },
    });
    await writer.write(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length));
    await writer.close();
  }

  // La pregunta en vivo: abre el stream y devuelve { write(pcm), close() }.
  // Las escrituras van en orden aunque no se esperen (cada una espera a la anterior).
  async openQuestionStream(sampleRate = 16000) {
    const lp = this.room?.localParticipant;
    if (!lp) throw new Error('Sin sala para mandar la pregunta');
    const writer = await lp.streamBytes({
      name: 'question.pcm', topic: 'brumexa.question', mimeType: 'audio/L16',
      attributes: { sampleRate: String(sampleRate) },
    });
    let chain = Promise.resolve();
    return {
      write: (pcm) => { chain = chain.then(() => writer.write(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length))); return chain; },
      close: () => { chain = chain.then(() => writer.close()); return chain; },
    };
  }

  // Abre el mic de la sesión si arrancó sin él (start con publishMic:false).
  async publishMic() {
    if (!this.isActive() || this._micPublishing || !this._micEnabled) return;
    if (this._startArgs) this._startArgs.publishMic = true; // un reconnect lo vuelve a abrir
    await this._publishMic(this._startArgs?.micDevice || MIC_DEVICE_DEFAULT);
  }

  setMicPrerollMs(ms) {
    // Mismo rango que el slider de /configuracion (100–500; hasta 2000 por .env).
    if (typeof ms !== 'number' || isNaN(ms) || ms < 100 || ms > 2000) return false;
    this._micPrerollMs = ms;
    console.log(`[lk-session] mic preroll → ${ms}ms`);
    return true;
  }
  getMicPrerollMs() { return this._micPrerollMs; }

  // ─── Corte automático por silencio ──────────────────────────────────────
  setSilenceTimeout(ms) {
    if (typeof ms !== 'number' || isNaN(ms) || ms < 0 || ms > 30 * 60 * 1000) return false;
    SILENCE_DISCONNECT_MS = ms;
    console.log(`[lk-session] corte por silencio → ${ms === 0 ? 'desactivado' : ms + 'ms'}`);
    this._sendAgentConfig();   // si hay charla en curso, el agente toma el valor nuevo ya
    return true;
  }

  // El corte por silencio lo hace el AGENTE (decide con el detector de voz de
  // OpenAI, que no se confunde con el ruido), con el tiempo que se configura
  // acá, en /configuracion. Se lo pasamos apenas está en la sala y cada vez
  // que cambia. El de la Pi (_startSilenceWatch) queda de respaldo.
  _sendAgentConfig() {
    const lp = this.room && this.room.localParticipant;
    if (!lp) return;
    // Con ventana caliente, el corte del agente (respaldo) va después de la ventana.
    const agentCut = SILENCE_DISCONNECT_MS > 0 && WARM_WINDOW_MS > 0 ? SILENCE_DISCONNECT_MS + WARM_WINDOW_MS + 15000 : SILENCE_DISCONNECT_MS;
    lp.sendText(JSON.stringify({ silenceTimeoutMs: agentCut }), { topic: 'brumexa.config' }).catch(() => {});
  }

  getSilenceTimeout() { return SILENCE_DISCONNECT_MS; }

  _startSilenceWatch() {
    this._stopSilenceWatch();
    if (SILENCE_DISCONNECT_MS <= 0) return; // 0 = desactivado
    this._silenceCheckTimer = setInterval(() => {
      if (!this.isActive()) return;
      if (this._capturing) this._lastActivityAt = Date.now();   // la Pi está grabando tu pregunta: eso es actividad
      if (this._waitingUntil && Date.now() < this._waitingUntil) this._lastActivityAt = Date.now();   // esperando al equipo del negocio
      const silentForMs = Date.now() - this._lastActivityAt;
      // Con el gate apagado el corte lo hace el agente (ver _sendAgentConfig):
      // este queda de respaldo, con el doble de tiempo, por si el agente no lo hace.
      const limit = this._micGateEnabled ? SILENCE_DISCONNECT_MS : SILENCE_DISCONNECT_MS * 2;
      if (silentForMs >= limit) {
        console.warn(`[lk-session] ⏹ CORTE POR SILENCIO — nadie habló en ${silentForMs}ms (límite: ${limit}ms)`);
        if (WARM_WINDOW_MS > 0) this.rest('silence-timeout').catch(e => console.error('[lk-session] rest por silencio:', e.message));
        else this.stop('silence-timeout').catch(e => console.error('[lk-session] stop por silencio:', e.message));
      }
    }, SILENCE_CHECK_TICK_MS);
    if (this._silenceCheckTimer.unref) this._silenceCheckTimer.unref();
  }

  _stopSilenceWatch() {
    if (this._silenceCheckTimer) {
      clearInterval(this._silenceCheckTimer);
      this._silenceCheckTimer = null;
    }
  }

  // ─── Ventana caliente ─────────────────────────────────────────────────────
  //   rest(reason)  → la charla terminó: suelta el mic, deja sala y agente, y
  //                   si nadie la llama en WARM_WINDOW_MS cierra todo.
  //   resume()      → "hey brumexa" en caliente: vuelve a estar conectada.
  //   isWarm()
  async rest(reason = 'rest') {
    if (this.status !== 'connected') return this.stop(reason);
    this._stopSilenceWatch();
    deviceCommands.lock();   // el PIN vale por charla, no por sala
    await this._unpublishMic();
    this._setStatus('warm');
    if (this._warmTimer) clearTimeout(this._warmTimer);
    this._warmTimer = setTimeout(() => {
      this._warmTimer = null;
      console.log(`[lk-session] ventana caliente terminada (${WARM_WINDOW_MS / 1000} s) → cierro la sala`);
      this.stop('warm-timeout').catch(() => {});
    }, WARM_WINDOW_MS);
    if (this._warmTimer.unref) this._warmTimer.unref();
    console.log(`[lk-session] 💤 en reposo (${reason}): sala y agente abiertos ${WARM_WINDOW_MS / 1000} s por si la llaman`);
    this.emit('resting', { reason });
  }

  resume() {
    if (this.status !== 'warm') return false;
    if (this._warmTimer) { clearTimeout(this._warmTimer); this._warmTimer = null; }
    this._setStatus('connected');
    this._lastActivityAt = Date.now();
    this._startSilenceWatch();
    console.log('[lk-session] 🔥 "hey brumexa" en caliente: sala y agente ya estaban');
    return true;
  }

  isWarm() { return this.status === 'warm'; }

  // Esperando que conteste el equipo del negocio (brumexa.wait).
  isTeamWaiting() { return Date.now() < this._waitingUntil; }

  // Sala pre-conectada, todavía sin agente (ver start({ preconnect })).
  isPreconnected() { return this.status === 'warm' && !!this._preconnected; }

  // "hey brumexa" con la sala pre-conectada: llama al agente y sigue como un
  // arranque normal (watchdog, corte por silencio). Si el despacho falla,
  // reintenta con una sala nueva (ya con el agente adentro).
  summon() {
    if (!this.isPreconnected()) return false;
    this._preconnected = false;
    this._agentSubscribed = false;
    this._agentReady = false;
    this._sawAgentAudio = true;   // listenFirst: el primer audio ya es la respuesta
    this._setStatus('connected');
    latencyMarks.mark('startup.roomConnected');
    this._lastActivityAt = Date.now();
    this._startSilenceWatch();
    this.emit('connected', { room: this.room.name, identity: this.room.localParticipant?.identity });
    this._armAgentWatchdog();
    console.log('[lk-session] ⚡ "hey brumexa" con la sala pre-conectada: llamo al agente');
    requestDispatch(this.room.name).then(() => latencyMarks.mark('startup.tokenOk')).catch(e => {
      console.warn('[lk-session] no se pudo llamar al agente:', e.message);
      this._clearAgentWatchdog();
      this._triggerReconnect('dispatch-failed').catch(err => console.error('[lk-session] reconnect error:', err.message));
    });
    return true;
  }

  // Todavía está sonando (o por sonar) audio del agente en el parlante.
  isSpeakerBusy() { return Date.now() < this._speakerActiveUntil; }

  // Pico (0..1) de la voz del agente que SUENA en el parlante en los últimos
  // winMs antes de t. Para que las luces vayan al ritmo de lo que se oye.
  speakerPeakAt(t = Date.now(), winMs = 100) {
    const env = this._speakerEnv;
    while (env.length && env[0][0] < t - 2000) env.shift();
    let p = 0;
    for (const [at, pk] of env) {
      if (at > t) break;
      if (at >= t - winMs && pk > p) p = pk;
    }
    return p / 32767;
  }

  // El agente ya puede recibir la pregunta (avisó por brumexa.ready).
  isAgentReady() { return !!this._agentReady && this.isActive(); }

  // Mientras la Pi graba la pregunta (monitor del mic, no el de la sesión), no cortar por silencio.
  setCapturing(on) { this._capturing = !!on; if (on) this._lastActivityAt = Date.now(); }

  // Suelta el mic de la sesión (para que el monitor de "hey brumexa" lo tome).
  async _unpublishMic() {
    this._micPublishing = false;
    const proc = this.arecordProc;
    this.arecordProc = null;
    if (proc) {
      const gone = new Promise(r => proc.once('close', r));
      try { proc.kill('SIGTERM'); } catch {}
      await Promise.race([gone, new Promise(r => setTimeout(r, 800))]);
    }
    if (this.localTrack) {
      try { if (this.localTrack.sid) await this.room?.localParticipant?.unpublishTrack(this.localTrack.sid); } catch (e) { console.warn('[lk-session] unpublish mic:', e.message); }
      try { await this.localTrack.close(true); } catch {}
      this.localTrack = null;
    }
    if (this.audioSource) { try { await this.audioSource.close(); } catch {} this.audioSource = null; }
  }

  setMicEnabled(v) {
    this._micEnabled = !!v;
    console.log(`[lk-session] mic ${this._micEnabled ? 'ACTIVADO' : 'DESACTIVADO'} (toggle manual)`);
    return this._micEnabled;
  }

  getMicEnabled() { return this._micEnabled; }

  getStatus() {
    return {
      status:        this.status,
      roomName:      this.room?.name || null,
      identity:      this.room?.localParticipant?.identity || null,
      isConnected:   !!this.room?.isConnected,
      remoteParticipants: this.room
        ? Array.from(this.room.remoteParticipants.values()).map(p => p.identity)
        : [],
      micActive:        !!this.arecordProc,
      speakerActive:    !!this.aplayProc && !this.aplayProc.silent,
      lastMicPeak:      this._lastMicPeak,
      lastSpeakerPeak:  this._lastSpeakerPeak,
      micMuted:         Date.now() < this._speakerActiveUntil,
      micGain:       this._micGain,
      micEnabled:    this._micEnabled,
      talkThreshold: TALKING_THRESHOLD_DBFS,
      speakerGain:   this._speakerGain,
      micGateEnabled:       this._micGateEnabled,
      voiceActive:          this._voiceActive,
      micGateAttenuationDb: this._micGateAttenuationDb,
      micPrerollMs:         this._micPrerollMs,
      // 'poor'/'lost'/'good'/'excellent'/null — ver RoomEvent.ConnectionQualityChanged en _wireRoomEvents()
      connectionQuality:    this._connectionQuality,
      // Auto-reconnect: isReconnecting=true durante todo el ciclo stop+wait+start.
      // La UI debe mantener "sesión activa" mientras esto sea true en lugar de
      // mostrar "sesión perdida".
      isReconnecting:    this._isReconnecting,
      reconnectAttempt:  this._reconnectAttempts,
      reconnectMax:      AGENT_MAX_RETRIES,
    };
  }

  // ─── stop(): cerrar todo en orden ─────────────────────────────────────────
  async stop(reason = 'stopped') {
    console.log(`[lk-session] Cerrando sesión… (motivo: ${reason})`);
    const preconnect = !!this._preconnected;
    this._preconnected = false;
    this._micPublishing = false; // corta el guard de _publishMic ANTES de cualquier await de acá abajo
    if (this._warmTimer) { clearTimeout(this._warmTimer); this._warmTimer = null; }
    latencyMarks.detach();
    agentLevel.endSession();
    this._setStatus('idle');
    this._clearAgentWatchdog();
    this._stopSilenceWatch();

    // Invalidar cualquier consumer de audio que siga corriendo
    this._activeAudioConsumer = null;
    this._activeAudioTrackSid = null;

    // Si es un stop manual (no desde _triggerReconnect), limpiar args y counters
    if (!this._isReconnecting) {
      this._startArgs         = null;
      this._reconnectAttempts = 0;
    }

    // 1. Frenar arecord
    if (this.arecordProc) {
      try { this.arecordProc.kill('SIGTERM'); } catch {}
      this.arecordProc = null;
    }

    // 2. Cerrar local track + audio source
    if (this.localTrack) {
      try { await this.localTrack.close(true); } catch (e) { console.warn('[lk-session] close track:', e.message); }
      this.localTrack = null;
    }
    if (this.audioSource) {
      try { await this.audioSource.close(); } catch {}
      this.audioSource = null;
    }

    // 3. Cerrar aplay (si falló al conectar y suena la frase de error, que termine)
    if (this.aplayProc && !(reason === 'connect-failed' && this.isSpeakerBusy())) {
      try { this.aplayProc.stdin.end(); } catch {}
      try { this.aplayProc.kill('SIGTERM'); } catch {}
      this.aplayProc = null;
    }

    // 4. Disconnect del Room
    if (this.room) {
      try { await this.room.disconnect(); } catch (e) { console.warn('[lk-session] room.disconnect:', e.message); }
      this.room = null;
    }

    console.log('[lk-session] ✔ Sesión cerrada');
    this.emit('disconnected', { reason, preconnect });
  }
}

// ─── Singleton compartido por toda la app ────────────────────────────────────
const session = new LiveKitSession();

module.exports = { LiveKitSession, session };
