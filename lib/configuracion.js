'use strict';

/**
 * lib/configuracion.js
 *
 * Panel de configuración y acciones — todo lo EDITABLE (credenciales,
 * toggle de mic) y todo lo ACCIONABLE (forzar auth, forzar token, probar
 * parlante) vive acá. Distinto de lib/local-debug.js (/local), que es
 * solo lectura/diagnóstico — esa página no tiene ni un botón que cambie
 * estado, esta página no tiene ni un dato que no se pueda tocar.
 *
 * La edición de credenciales (.env) reusa GET/POST /setup/config, que ya
 * existe en server.js para la página /setup — no se duplica esa lógica acá.
 */

const path = require('path');
const fs   = require('fs');

function setupConfiguracion(app, { lkSession, ragAuth, requestRoomToken, runCalibration, getLastCalibration, getEnvVal, leds, startMicMonitor, stopMicMonitor } = {}) {
  // La página vieja ahora es la sección Voz de la web (public/index.html).
  app.get('/configuracion', (_req, res) => res.redirect(302, '/#/voz'));

  // GET /configuracion/status — estado actual para poblar la página al
  // cargar (auth, mic on/off, último resultado de calibración). Las
  // credenciales editables se leen aparte desde GET /setup/config (ya existente).
  app.get('/configuracion/status', (_req, res) => {
    let auth = null;
    try { auth = ragAuth ? ragAuth.getStatus() : null; } catch (e) { auth = { error: e.message }; }

    let micEnabled = null;
    try { micEnabled = lkSession ? lkSession.getMicEnabled() : null; } catch (e) { /* noop */ }

    let calibration = null;
    try { calibration = getLastCalibration ? getLastCalibration() : null; } catch (e) { /* noop */ }

    res.json({ ragAuth: auth, micEnabled, calibration });
  });

  // POST /configuracion/recalibrate — repite a mano la calibración de ruido
  // ambiente que corre sola al boot (mismo aviso de LEDs, misma medición de
  // 4s). Útil si el arranque agarró un mal momento (alguien hablando cerca,
  // TV prendida) o si el ambiente cambió después.
  app.post('/configuracion/recalibrate', async (_req, res) => {
    if (!runCalibration) return res.status(400).json({ ok: false, error: 'Calibración no disponible' });
    try {
      const result = await runCalibration('manual');
      res.json({ ok: true, calibration: result });
    } catch (e) {
      res.status(409).json({ ok: false, error: e.message });
    }
  });

  // POST /configuracion/mic-toggle { enabled: bool } — activa/desactiva la
  // captura de mic. Flag en memoria, no persiste en .env — vuelve a
  // "activado" si se reinicia el proceso.
  //
  // Antes esto SOLO tocaba el flag de lkSession (afecta la PRÓXIMA sesión
  // LiveKit), pero dejaba corriendo el monitor de mic idle (arecord,
  // startMicMonitor() en server.js) que ya estuviera activo — "desactivar
  // el mic" no apagaba el mic de verdad hasta la próxima sesión, y de paso
  // los LEDs seguían respirando/reaccionando a audio como si el mic
  // siguiera escuchando, contradiciendo lo que decía el toggle. Ahora
  // además para/arranca ese monitor y apaga/prende los LEDs en el momento.
  app.post('/configuracion/mic-toggle', require('express').json(), async (req, res) => {
    if (!lkSession) return res.status(400).json({ ok: false, error: 'lkSession no disponible' });
    const { enabled } = req.body || {};
    const before = lkSession.getMicEnabled();
    const result = lkSession.setMicEnabled(enabled);
    if (result !== before) { try { require('./sound-effects').playSound(result ? 'micro_prendido.wav' : 'micro_apagado.wav'); } catch { /* sin parlante */ } }
    if (result) {
      startMicMonitor?.();
    } else {
      await stopMicMonitor?.();
      // Solo forzar el LED a apagado si no hay una sesión LiveKit activa en
      // curso — si la hay, el tracker del agente sigue necesitando animar
      // (este toggle no corta una llamada ya conectada, ver comentario de
      // arriba), no queremos pisarle la animación.
      if (!lkSession.isActive()) leds?.off();
    }
    res.json({ ok: true, micEnabled: result });
  });

  // POST /configuracion/force-auth — dispara ragAuth.login() a mano, mismo
  // llamado que hace initAuth() al boot. Sirve para ver el resultado (o el
  // error exacto) del paso de autenticación sin arrancar una sesión.
  app.post('/configuracion/force-auth', async (_req, res) => {
    if (!ragAuth) return res.status(400).json({ ok: false, error: 'rag-auth no disponible' });
    try {
      await ragAuth.login();
      res.json({ ok: true, status: ragAuth.getStatus() });
    } catch (e) {
      res.json({ ok: false, error: e.message, status: ragAuth.getStatus() });
    }
  });

  // POST /configuracion/force-token — dispara requestRoomToken() a mano (el
  // mismo llamado que hace /session/start). No devuelve el token completo
  // por seguridad, solo confirmación + metadata de la sala asignada.
  app.post('/configuracion/force-token', async (_req, res) => {
    if (!requestRoomToken) return res.status(400).json({ ok: false, error: 'rag-token no disponible' });
    try {
      const data = await requestRoomToken();
      res.json({
        ok: true,
        roomName:     data.roomName,
        serverUrl:    data.serverUrl,
        tokenPreview: data.token ? `${data.token.slice(0, 16)}…` : null,
      });
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  });

  // POST /configuracion/speaker-test — dispara un tono de prueba por el
  // parlante. No requiere liberar el mic (captura y reproducción son
  // sub-devices distintos del mismo HAT) — corre con la app funcionando normal.
  //
  // Toggle: si ya hay un tono sonando, este mismo endpoint lo corta en vez
  // de arrancar uno nuevo — así el botón "Probar parlante" hace play/stop
  // sin necesitar una ruta aparte. _speakerProc guarda el proceso activo
  // (module-level: un solo tono a la vez, no hay concurrencia real posible
  // desde una sola persona tocando el botón).
  let _speakerProc = null;
  app.post('/configuracion/speaker-test', (_req, res) => {
    if (process.platform !== 'linux') {
      return res.status(400).json({ ok: false, error: 'Solo disponible en Linux' });
    }
    if (_speakerProc) {
      _speakerProc.kill('SIGTERM');
      _speakerProc = null;
      return res.json({ ok: true, stopped: true, note: 'Tono detenido' });
    }
    const device = (getEnvVal && getEnvVal('SPEAKER_ALSA_DEVICE')) || 'brumexa_speaker';
    const { execFile } = require('child_process');
    const proc = execFile(
      'speaker-test',
      ['-D', device, '-c', '2', '-t', 'sine', '-f', '1000', '-l', '1'],
      { timeout: 6000 },
      (err, stdout, stderr) => {
        _speakerProc = null;
        // speaker-test a veces no corta solo al terminar el loop — el
        // timeout de exec lo mata igual; eso no es una falla real. Lo mismo
        // si lo matamos nosotros arriba (SIGTERM del toggle) — err.killed
        // también queda true en ese caso, y ya respondimos, así que no
        // volvemos a mandar respuesta.
        if (res.headersSent) return;
        if (err && err.killed) {
          return res.json({ ok: true, note: 'Tono reproducido (cortado por timeout de seguridad)' });
        }
        res.json({ ok: !err, output: (stdout + stderr).trim().slice(-500) || null });
      }
    );
    _speakerProc = proc;
  });

  // ─── Candado de git ──────────────────────────────────────────────────────
  // /configuracion/version dispara un "git fetch" de fondo cada vez que se
  // carga la página (para el chequeo "¿hay actualizaciones?"), y el botón
  // de Actualizar dispara un "git pull"/"git stash" — los dos tocan el
  // mismo .git. Si llegan a correr pisándose (ej. entrás a Configuración
  // justo cuando el pull todavía está terminando), en una SD card lenta
  // puede quedar un objeto de git a medio escribir — esto pasó de verdad
  // una vez y corrompió el repo (server.js no arrancaba más). Con este
  // flag, nunca corre más de una operación de git a la vez.
  let _gitBusy = false;

  // Progreso de la actualización en curso (lo lee GET /configuracion/update/status).
  // step: prepare → download → verify → install → switch → restart.
  let _progress = { active: false };
  // Cambia en cada arranque: la pantalla de actualización lo usa para saber que
  // el server ya se reinició aunque la versión sea la misma (cambio de canal).
  const BOOT_ID = `${process.pid}-${Date.now()}`;
  const LED_STEP_FRACTION = { prepare: 0.06, download: 0.2, verify: 0.32, install: 0.45, switch: 0.88, restart: 1 };
  function _ledProgress(step) {
    try { if (leds && leds.updating) leds.updating(step ? LED_STEP_FRACTION[step] : null); } catch {}
  }
  function _step(step, extra = {}) {
    _progress = { ..._progress, active: true, step, stepAt: Date.now(), ...extra };
    _ledProgress(step);
  }

  // GET /configuracion/version — fecha del último commit local + si hay algo
  // nuevo en el remoto sin traer todavía. Usa "git ls-remote" para el
  // chequeo, NO "git fetch" — ls-remote solo consulta al servidor remoto
  // qué commit tiene, no escribe absolutamente nada en el .git local (a
  // diferencia de fetch, que si se corta a mitad de camino puede dejar un
  // objeto a medio escribir y corromper el repo — esto pasó de verdad en
  // producción, más de una vez, justo con este chequeo corriendo cada vez
  // que se abría la página). Como contrapartida ya no se puede mostrar
  // CUÁNTOS commits hay ni el mensaje del último sin traer los objetos —
  // ese detalle se resigna a propósito por seguridad.
  // Si no hay red o no hay upstream configurado, igual devuelve la fecha
  // local — "behind" queda en null (no sabemos, en vez de mentir "0").
  // Owner/repo de GitHub a partir de la URL del remoto — soporta tanto
  // https://github.com/owner/repo.git como git@github.com:owner/repo.git.
  // null si no es un remoto de GitHub (no rompe nada, solo no hay nombre).
  function _githubOwnerRepo(remoteUrl) {
    const m = remoteUrl.match(/github\.com[:/]([^/]+)\/([^/]+?)(\.git)?$/);
    return m ? { owner: m[1], repo: m[2] } : null;
  }

  app.get('/configuracion/version', async (_req, res) => {
    if (process.platform !== 'linux') {
      return res.status(400).json({ ok: false, error: 'Solo disponible en la Raspberry (Linux) — este server está corriendo en Windows/dev' });
    }
    const opts = { cwd: path.join(__dirname, '..'), timeout: 20000, encoding: 'utf8' };
    try {
      // Async (_shAsync, no execSync) — "git ls-remote" de más abajo pega
      // contra la red de verdad (GitHub), y esto se dispara CADA VEZ que se
      // abre Configuración. Con execSync, una red lenta bloqueaba el hilo
      // principal entero (audio, LEDs) por el tiempo que tardara esa
      // consulta — visto en logs reales: 1.1s de atraso justo en este
      // momento. Los otros comandos (git log/rev-parse/config, todos
      // locales) también pasan a async por consistencia, aunque su aporte
      // al bloqueo sea mínimo comparado con el de red.
      //
      // El formato va entre comillas -- sin ellas, la shell interpreta los
      // "|" como pipes de verdad (correr git log -1 --format=%h y mandar
      // la salida a comandos literalmente llamados "%cI" y "%s", que no
      // existen -- eso es lo que tiraba "not found").
      const local = await _shAsync('git log -1 --format="%h|%cI|%s"', opts);
      const [hash, date, ...rest] = local.split('|');
      const subject = rest.join('|');

      // Branch actual — se muestra en el panel ("Branch corriendo: dev/main")
      // y sirve de default para el selector de "Buscar actualizaciones" la
      // primera vez que se abre la página en un dispositivo.
      let branch = null;
      try {
        branch = await _shAsync('git rev-parse --abbrev-ref HEAD', opts);
      } catch (e) { /* sin red no debería fallar (es local), pero por las dudas no rompe la respuesta */ }

      let behind = null;
      let remoteHash = null;
      let remoteSubject = null;
      try {
        const line = await _shAsync(`git ls-remote --quiet origin refs/heads/${branch}`, { ...opts, timeout: 15000 });
        const fullRemoteHash = line.split(/\s+/)[0];
        if (fullRemoteHash) {
          behind = fullRemoteHash.startsWith(hash) || hash.startsWith(fullRemoteHash) ? 0 : 1;
          // Corto (7 chars, como el local) — para mostrar "versión disponible"
          // en el panel sin necesitar "git fetch" (ver comentario de arriba
          // sobre por qué "ls-remote" y no "fetch": ls-remote no trae el
          // mensaje del commit, así que esto es solo el hash).
          if (behind === 1) {
            remoteHash = fullRemoteHash.slice(0, 7);
            // El NOMBRE del commit (mensaje) sí importa mostrarlo — "cambiá
            // el hash por el nombre" fue un pedido explícito. ls-remote no
            // lo trae, y "git fetch" para conseguirlo escribiría objetos en
            // el .git local (el mismo riesgo de corrupción que ya pasó en
            // producción, ver comentario grande de arriba) — así que se pide
            // por la API pública de GitHub en vez de tocar git para nada.
            // Mejor esfuerzo: sin red, repo no en GitHub, o rate-limit de la
            // API, se degrada mostrando el hash solo (remoteSubject null).
            try {
              const remoteUrl = await _shAsync('git config --get remote.origin.url', opts);
              const gh = _githubOwnerRepo(remoteUrl);
              if (gh) {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 4000);
                const ghRes = await fetch(
                  `https://api.github.com/repos/${gh.owner}/${gh.repo}/commits/${fullRemoteHash}`,
                  { signal: controller.signal, headers: { Accept: 'application/vnd.github+json' } }
                );
                clearTimeout(timer);
                if (ghRes.ok) {
                  const ghData = await ghRes.json();
                  remoteSubject = (ghData.commit?.message || '').split('\n')[0] || null;
                }
              }
            } catch (e) {
              // sin red / rate-limit / no es GitHub — se sigue mostrando el hash
            }
          }
        }
      } catch (e) {
        // sin red / sin upstream configurado — no rompe la respuesta principal
      }

      res.json({ ok: true, hash, date, subject, branch, behind, remoteHash, remoteSubject });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // POST /configuracion/update — actualizar el código desde git (equivalente
  // a lo que antes había que hacer a mano por SSH: `git pull`). Si trajo
  // cambios reales, reinicia el proceso igual que /setup/config — pm2 lo
  // vuelve a levantar solo con el código nuevo.
  //
  // "Blue-green", no "git pull" in-place — historial real: "git pull" sobre
  // ESTA carpeta (la que está corriendo) se corrompió 3 de 3 veces en
  // producción (siempre el mismo patrón: un objeto de .git/objects vacío,
  // "bad object HEAD"), mientras que un "git clone" fresco funcionó 3 de 3
  // veces. La diferencia no es casualidad de mala suerte — son patrones de
  // escritura en disco distintos, y algo puntual de la Pi (SD, filesystem)
  // no tolera bien el de "pull". En vez de perseguir la causa exacta, se
  // esquiva el problema entero: la actualización SIEMPRE clona fresco a una
  // carpeta aparte (nunca toca el .git de la que está corriendo), se
  // verifica que quedó sana, se le copia el .env, se instalan las
  // dependencias — y RECIÉN AHÍ se reemplaza la carpeta vieja por la nueva
  // con un rename (no una escritura de git, no puede quedar a medio
  // escribir). Si cualquier paso falla, se corta en la copia descartable;
  // la carpeta que sirve el sitio no se toca hasta el último paso.
  const REPO_DIR = path.join(__dirname, '..');

  function _sh(cmd, opts) {
    return require('child_process').execSync(cmd, { encoding: 'utf8', ...opts }).trim();
  }

  // Versión NO bloqueante, solo para los 2 pasos largos (clonar, instalar)
  // — execSync congela TODO el proceso de Node mientras corre (nada más
  // puede correr en el mismo hilo: ni el WS de logs, ni los timers de
  // audio/LEDs), y eso duró 1-2 minutos reales. Encontrado recién, en
  // producción: los logs en vivo no llegaban (el server estaba congelado,
  // no podía mandar nada por el WebSocket) y el audio se cortaba/hacía
  // estática durante el update (los timers de audio/LEDs dejaban de
  // correr del todo, no solo un tema de ruido eléctrico como se pensó al
  // principio). exec (async) deja correr el resto del proceso mientras
  // git/npm trabajan en un proceso hijo aparte.
  function _shAsync(cmd, opts) {
    return new Promise((resolve, reject) => {
      require('child_process').exec(cmd, { encoding: 'utf8', ...opts }, (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout.trim());
      });
    });
  }

  // Igual que _shAsync, para los pasos largos del update (clonar, copiar,
  // instalar): se puede cortar con cancelar. detached = grupo de procesos
  // propio, así matar el grupo corta también git/npm y no solo la shell.
  // spawn y no exec: exec no acepta "detached", y sin grupo propio matar la
  // shell dejaba a cp/npm corriendo hasta terminar (cancelar tardaba ~1 min).
  let _updChild = null;
  let _cancelRequested = false;
  function _updSh(cmd, { cwd, timeout = 120000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = require('child_process').spawn('sh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      _updChild = child;
      let out = '', err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      const t = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, timeout);
      child.on('error', (e) => { clearTimeout(t); _updChild = null; reject(e); });
      child.on('close', (code, signal) => {
        clearTimeout(t);
        _updChild = null;
        if (code === 0) return resolve(out.trim());
        reject(new Error(signal ? `cortado (${signal})` : `salió con código ${code}: ${err.trim().slice(-400)}`));
      });
    });
  }
  // Se puede cancelar hasta "install" incluido: hasta ahí todo pasa en una
  // carpeta aparte y la versión que corre no se tocó. "switch" (el cambio de
  // carpetas) dura un instante y cortarlo a la mitad sí podría romperla.
  const CANCELLABLE = new Set(['prepare', 'download', 'verify', 'install']);
  function cancelUpdate() {
    if (!_progress.active || !CANCELLABLE.has(_progress.step)) return false;
    _cancelRequested = true;
    _progress = { ..._progress, cancelling: true };
    if (_updChild) { try { process.kill(-_updChild.pid, 'SIGTERM'); } catch { try { _updChild.kill('SIGTERM'); } catch {} } }   // todo el grupo: sh + cp/git/npm
    console.log('[configuracion] update: cancelado — se descarta la copia nueva, sigue la versión actual');
    return true;
  }

  // Cambios hechos a mano en la Pi (alguien editó un archivo por SSH/
  // terminal) que el swap final pisaría — mismo chequeo/mismo propósito
  // que antes tenía "git pull": avisar y ofrecer guardarlos aparte, nunca
  // pisarlos en silencio.
  function _hasLocalChanges() {
    return _sh('git status --porcelain', { cwd: REPO_DIR, timeout: 10000 }).length > 0;
  }

  function _rmDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* mejor esfuerzo */ }
  }

  // Deja solo el backup MÁS RECIENTE junto a REPO_DIR — cada actualización
  // exitosa deja la carpeta vieja como "<repo>-backup-<timestamp>" (por si
  // hace falta mirar algo ahí después); sin esto se acumularían para
  // siempre.
  function _pruneOldBackups() {
    try {
      const parentDir = path.dirname(REPO_DIR);
      const prefix = path.basename(REPO_DIR) + '-backup-';
      const backups = fs.readdirSync(parentDir).filter(n => n.startsWith(prefix)).sort();
      for (const old of backups.slice(0, -1)) _rmDir(path.join(parentDir, old));
    } catch (e) {
      console.warn('[configuracion] no se pudieron limpiar backups viejos de actualizaciones anteriores:', e.message);
    }
  }

  // Pedido explícito: poder elegir "dev" (para probar cosas) o "main"
  // (estable) al actualizar, en vez de quedar pegado al branch por defecto
  // del remoto (main en GitHub). Whitelist chica en vez de aceptar
  // cualquier string — esto se interpola en un comando de shell más abajo
  // (git clone --branch "<branch>"), y aunque /terminal/run ya permite
  // correr shell arbitrario desde este mismo panel, no hay motivo para
  // aceptar acá algo que no sea un nombre de branch real.
  const ALLOWED_BRANCHES = ['dev', 'main'];
  function _sanitizeBranch(branch) {
    return ALLOWED_BRANCHES.includes(branch) ? branch : null;
  }

  // onDone SIEMPRE se llama al final (éxito o error) para soltar el candado
  // — inclusive si el proceso está por reiniciarse, así el próximo arranque
  // no hereda el flag prendido.
  // commit (opcional): instalar ESA versión del branch en vez de la última —
  // así el admin puede volver atrás a una versión anterior. Solo un hash de
  // git (se interpola en un comando de shell).
  async function runGitUpdate(res, onDone, branch, commit, source = 'panel') {
    const safeCommit = typeof commit === 'string' && /^[0-9a-f]{7,40}$/i.test(commit) ? commit : null;
    // Si se canceló, cualquier corte (el comando matado o un chequeo entre
    // pasos) termina acá como "cancelada", no como error.
    const fail = (error, extra = {}) => {
      if (_cancelRequested) { error = 'Actualización cancelada'; extra = { ...extra, cancelled: true }; }
      _progress = { active: false, failed: !_cancelRequested, cancelled: _cancelRequested, error, failedAt: Date.now(), target: safeCommit, source };
      _cancelRequested = false;
      _ledProgress(null);
      res.json({ ok: false, error, ...extra }); onDone();
    };
    _cancelRequested = false;
    _progress = { active: true, step: 'prepare', startedAt: Date.now(), target: safeCommit, branch: _sanitizeBranch(branch) || 'main', source };
    // Al empezar suena el chime de "me voy" (el mismo de fin de charla); al
    // volver con la versión nueva, server.js festeja (ver _JUST_UPDATED).
    try { require('./sound-effects').playSound('livekit_desconectado.wav'); } catch { /* sin speaker: solo luces */ }
    _ledProgress('prepare');

    // Cada paso loguea con console.log — ya sale en vivo por /ws/logs (ver
    // lib/log-stream.js, patchea console.* desde el arranque), así que el
    // front puede mostrar estas mismas líneas como progreso sin agregar
    // ningún mecanismo nuevo del lado del server.
    console.log('[configuracion] update: arrancando — chequeando cambios locales…');
    let hadLocalChanges;
    try {
      hadLocalChanges = _hasLocalChanges();
    } catch (e) {
      return fail(`No se pudo revisar el estado del repo actual: ${e.message}`);
    }
    if (hadLocalChanges) {
      return fail(
        'Hay cambios hechos a mano en este equipo (archivos editados por SSH/terminal) que la actualización pisaría.',
        { reason: 'local-changes' }
      );
    }

    let remoteUrl;
    try {
      remoteUrl = _sh('git config --get remote.origin.url', { cwd: REPO_DIR, timeout: 5000 });
    } catch (e) {
      return fail(`No se pudo determinar el remoto de git: ${e.message}`);
    }

    // AL LADO de REPO_DIR, no en os.tmpdir() — en la Pi /tmp suele ser un
    // filesystem distinto (tmpfs) al de ~/proyectos, y el rename final
    // (fs.renameSync) solo es atómico DENTRO del mismo filesystem; cruzando
    // filesystems tira "EXDEV: cross-device link not permitted" (visto en
    // producción). Mismo directorio padre que REPO_DIR y que los backups
    // ("<repo>-backup-<ts>") garantiza que los 2 renames de más abajo
    // siempre queden del lado correcto.
    const tmpDir = path.join(path.dirname(REPO_DIR), `${path.basename(REPO_DIR)}-update-${Date.now()}`);
    const safeBranch  = _sanitizeBranch(branch);
    const branchFlag  = safeBranch ? `--branch "${safeBranch}"` : ''; // sin branch pedido → el default del remoto (main en GitHub), mismo comportamiento de siempre
    _step('download');
    console.log(`[configuracion] update: clonando fresco en ${tmpDir}${safeBranch ? ` (branch "${safeBranch}")` : ''}…`);
    try {
      // "nice -n 19" — clonar/instalar son ráfagas de CPU/disco a fondo;
      // bajarle la prioridad ayuda a que compitan menos con lo demás
      // (LEDs, audio, LiveKit) mientras corren — pero lo que de verdad
      // evita que TODO se congele es que esto ahora es async (_shAsync),
      // no execSync (ver comentario ahí arriba).
      await _updSh(`nice -n 19 git clone --quiet ${branchFlag} "${remoteUrl}" "${tmpDir}"`, { timeout: 120000 });
    } catch (e) {
      _rmDir(tmpDir);
      return fail(`No se pudo traer el código nuevo (sin tocar la versión actual): ${e.message}`);
    }
    // Versión puntual: se deja el branch local apuntando a ese commit (-B),
    // no un HEAD suelto — así el panel sigue mostrando "main" y avisa que hay
    // una versión más nueva.
    if (safeCommit) {
      try {
        _sh(`git checkout --quiet -B "${safeBranch || 'main'}" "${safeCommit}"`, { cwd: tmpDir, timeout: 20000 });
      } catch (e) {
        _rmDir(tmpDir);
        return fail(`La versión ${safeCommit.slice(0, 7)} no existe en el branch ${safeBranch || 'main'}: ${e.message}`);
      }
    }
    if (_cancelRequested) { _rmDir(tmpDir); return fail(''); }
    _step('verify');
    console.log('[configuracion] update: clon OK — verificando integridad…');

    // Mismos dos chequeos que antes hacía sobre la carpeta en vivo, ahora
    // sobre la copia descartable — rev-parse valida la cadena de commits
    // hasta HEAD (el caso ya visto: objeto de commit vacío/corrupto),
    // status --porcelain detecta un working tree mal escrito en el
    // checkout. Si algo de esto falla acá, no pasa nada — se tira la
    // carpeta temporal y listo, la que corre el sitio nunca se tocó.
    try {
      _sh('git rev-parse HEAD', { cwd: tmpDir, timeout: 10000 });
      const dirty = _sh('git status --porcelain', { cwd: tmpDir, timeout: 10000 });
      if (dirty) throw new Error(`working tree inconsistente en el clone nuevo:\n${dirty}`);
    } catch (checkErr) {
      console.error(`[configuracion] el clone nuevo salió corrupto (se descarta, no se tocó nada en producción): ${checkErr.message}`);
      _rmDir(tmpDir);
      return fail('La descarga del código nuevo salió corrupta — no se tocó nada, seguís en la versión anterior. Probá de nuevo en un rato.');
    }

    let oldHash, newHash;
    try {
      oldHash = _sh('git rev-parse HEAD', { cwd: REPO_DIR, timeout: 10000 });
      newHash = _sh('git rev-parse HEAD', { cwd: tmpDir, timeout: 10000 });
    } catch (e) {
      _rmDir(tmpDir);
      return fail(`No se pudieron comparar versiones: ${e.message}`);
    }

    // Mismo código pero otro branch (ej. pasar de "dev" a "main" cuando ya
    // están igualados): igual se hace el cambio, así la Pi queda siguiendo
    // el branch pedido y "¿hay actualización?" mira el correcto.
    let oldBranch = null, newBranch = null;
    try {
      oldBranch = _sh('git rev-parse --abbrev-ref HEAD', { cwd: REPO_DIR, timeout: 10000 });
      newBranch = _sh('git rev-parse --abbrev-ref HEAD', { cwd: tmpDir, timeout: 10000 });
    } catch {}
    // Mismo commit pero de otro canal (ej. de5e2bb de dev → de main): se instala
    // igual, así la Brumexa queda en el canal elegido.
    if (oldHash === newHash && oldBranch === newBranch) {
      console.log('[configuracion] update: ya estás al día — nada para traer.');
      _progress = { active: false };
      _ledProgress(null);
      _rmDir(tmpDir);
      res.json({ ok: true, upToDate: true, restarting: false, branch: safeBranch });
      onDone();
      return;
    }
    console.log('[configuracion] update: integridad OK, hay cambios — copiando .env…');

    // .env no está versionado (ver .gitignore) — el clone nuevo no lo trae,
    // se copia tal cual del que está corriendo.
    try {
      fs.copyFileSync(path.join(REPO_DIR, '.env'), path.join(tmpDir, '.env'));
    } catch (e) {
      _rmDir(tmpDir);
      return fail(`No se pudo copiar .env al código nuevo (sin ese archivo el server no arranca): ${e.message}`);
    }

    // logs/, recordings/ y data/ tampoco están versionados — son datos que
    // genera el propio dispositivo (historial de calibración, grabaciones de
    // prueba de /diagnostico, caché del token de dispositivo — ver
    // lib/rag-auth.js), no código. Sin esto, cada actualización los dejaba
    // atrás en la carpeta vieja (que termina en "-backup-<ts>" y se borra en
    // la SIGUIENTE actualización) — se perdían solos, en silencio, cada vez
    // que se actualizaba. Mejor esfuerzo: si no existen todavía (dispositivo
    // nuevo, primera actualización) no hay nada que copiar.
    for (const dataDir of ['logs', 'recordings', 'data']) {
      try {
        const src = path.join(REPO_DIR, dataDir);
        if (fs.existsSync(src)) fs.cpSync(src, path.join(tmpDir, dataDir), { recursive: true });
      } catch (e) {
        console.warn(`[configuracion] no se pudo copiar ${dataDir}/ a la carpeta nueva (se sigue igual, no es fatal): ${e.message}`);
      }
    }

    // Primera luz del boot (scripts/boot-led, binario C ignorado por git):
    // el clone nuevo no lo trae y sin él el servicio brumexa-boot cae al
    // boot.js de Node (~4 s más lento). Se compila del .c nuevo; si no hay
    // gcc o falla, se copia el binario anterior. Mejor esfuerzo, no fatal.
    try {
      const src = path.join(tmpDir, 'scripts', 'boot-led.c');
      const bin = path.join(tmpDir, 'scripts', 'boot-led');
      const oldBin = path.join(REPO_DIR, 'scripts', 'boot-led');
      if (fs.existsSync(src)) {
        try {
          await _updSh(`gcc -O2 -o "${bin}" "${src}" -lm`, { timeout: 60000 });
        } catch (e) {
          if (!fs.existsSync(oldBin)) throw e;
          fs.copyFileSync(oldBin, bin);
          fs.chmodSync(bin, 0o755);
        }
      }
    } catch (e) {
      console.warn(`[configuracion] no se pudo preparar scripts/boot-led (la primera luz usa boot.js, más lenta): ${e.message}`);
    }

    // Copiar el node_modules/ que YA está instalado en la carpeta vieja,
    // antes de "npm install" — sin esto, cada actualización bajaba y
    // compilaba TODAS las dependencias de cero (el clone nuevo no trae
    // node_modules, está en .gitignore), aunque el cambio real fuera una
    // sola línea de JS. Eso es lento en la Pi, sobre todo rpi-ws281x (tiene
    // que compilar código nativo con node-gyp). Con node_modules ya
    // presente, "npm install" de más abajo solo reconcilia lo que cambió
    // de verdad — el caso normal (no tocaste dependencias) queda casi
    // instantáneo en vez de tardar minutos.
    // cp -a (vía _shAsync, no fs.cpSync) a propósito: node_modules puede
    // pesar cientos de MB en miles de archivos chicos — copiarlo síncrono
    // bloquearía el event loop entero un rato largo, el mismo problema que
    // ya se solucionó en otros lados de este archivo. Mejor esfuerzo: si
    // falla (dispositivo nuevo, primera actualización, sin node_modules
    // todavía) no es fatal, "npm install" de cero abajo lo resuelve igual.
    try {
      const oldModules = path.join(REPO_DIR, 'node_modules');
      if (fs.existsSync(oldModules)) {
        console.log('[configuracion] update: copiando node_modules/ existente (acelera la instalación)…');
        await _updSh(`cp -a "${oldModules}" "${path.join(tmpDir, 'node_modules')}"`, { timeout: 120000 });
      }
    } catch (e) {
      console.warn(`[configuracion] no se pudo copiar node_modules/ existente — se instala todo de cero, más lento pero funciona igual: ${e.message}`);
    }

    // "npm install", no "npm ci" — se probó "npm ci" primero (no toca el
    // lock file, más prolijo) pero el package-lock.json commiteado hoy no
    // está en sync con package.json (le faltan rpi-ws281x y sus
    // dependencias nativas — probablemente se instaló a mano en la Pi
    // alguna vez sin commitear el lock actualizado), así que "npm ci" tira
    // EUSAGE y falla siempre. "npm install" sí reconcilia eso solo.
    //
    // Efecto secundario de "npm install": puede reescribir package-lock.json
    // al reconciliar — si no se revierte eso, la carpeta nueva queda
    // "sucia" (git status con package-lock.json modificado) apenas termina
    // de instalar, y la PRÓXIMA actualización dispara el chequeo de
    // "cambios locales" de más arriba con nada editado a mano de por medio.
    // Se descarta ese cambio puntual antes del swap — node_modules en disco
    // ya quedó bien instalado igual, lo único que se revierte es el TEXTO
    // del lock file commiteado. Ambos hallazgos son de probar el flujo
    // entero antes de subirlo, no teóricos.
    if (_cancelRequested) { _rmDir(tmpDir); return fail(''); }
    _step('install');
    console.log('[configuracion] update: instalando dependencias en la copia nueva (npm install, puede tardar un par de minutos)…');
    try {
      await _updSh('nice -n 19 npm install', { cwd: tmpDir, timeout: 240000 }); // ver comentario de "nice"/_shAsync más arriba
      _sh('git checkout -- package-lock.json', { cwd: tmpDir, timeout: 10000 });
    } catch (e) {
      _rmDir(tmpDir);
      return fail(`Falló "npm install" en el código nuevo — no se tocó la versión que está corriendo: ${e.message}`);
    }
    if (_cancelRequested) { _rmDir(tmpDir); return fail(''); }
    _step('switch');
    console.log('[configuracion] update: dependencias instaladas — haciendo el cambio de carpetas…');

    // Swap atómico — el ÚNICO punto que toca la carpeta que sirve el sitio,
    // y es un rename de sistema de archivos (no una escritura de git), así
    // que no puede dejar nada a medio escribir.
    const backupDir = `${REPO_DIR}-backup-${Date.now()}`;
    try {
      fs.renameSync(REPO_DIR, backupDir);
      fs.renameSync(tmpDir, REPO_DIR);
    } catch (e) {
      // Si el primer rename salió pero el segundo no, tratar de devolver la
      // carpeta original a su lugar en vez de dejar el sitio sin ninguna.
      try {
        if (fs.existsSync(backupDir) && !fs.existsSync(REPO_DIR)) fs.renameSync(backupDir, REPO_DIR);
      } catch (e2) { /* ya no hay mucho más que intentar acá */ }
      return fail(`Falló el cambio de carpetas: ${e.message}`);
    }

    _pruneOldBackups();
    _step('restart', { newVersion: newHash });
    // Marca para que la versión nueva, al arrancar, avise que volvió (REPO_DIR
    // ya es la carpeta nueva después del swap).
    try {
      fs.mkdirSync(path.join(REPO_DIR, 'data'), { recursive: true });
      fs.writeFileSync(path.join(REPO_DIR, 'data', 'just-updated.json'), JSON.stringify({ to: newHash, at: Date.now() }));
    } catch { /* sin marca: arranca igual, sin festejo */ }
    console.log(`[configuracion] update: listo (${newHash.slice(0, 7)}) — reiniciando en breve…`);

    res.json({ ok: true, upToDate: false, restarting: true, hash: newHash, branch: safeBranch });
    onDone();
    setTimeout(() => process.exit(0), 800);
  }

  app.post('/configuracion/update', require('express').json(), (req, res) => {
    if (process.platform !== 'linux') {
      return res.status(400).json({ ok: false, output: 'Solo disponible en la Raspberry (Linux) — este server está corriendo en Windows/dev, no tocá el git de acá.' });
    }
    if (_gitBusy) {
      return res.status(409).json({ ok: false, error: 'Hay otra operación de git en curso — esperá unos segundos y probá de nuevo.' });
    }
    _gitBusy = true;
    runGitUpdate(res, () => { _gitBusy = false; }, req.body?.branch);
  });

  // POST /configuracion/update/stash-and-retry — guarda los cambios locales
  // aparte (git stash) y reintenta. Solo se llama desde el botón que
  // aparece cuando /configuracion/update devuelve reason:'local-changes' —
  // nunca automático.
  //
  // OJO con el blue-green: el stash queda guardado en el .git de la carpeta
  // VIEJA — el swap la deja de lado como "<repo>-backup-<timestamp>" (no la
  // borra), así que sigue siendo recuperable con `git stash pop` entrando a
  // esa carpeta de backup por SSH, pero YA NO aparece solo en la carpeta
  // nueva que queda corriendo. Caso raro (implica haber editado archivos a
  // mano en la Pi), documentado acá por si hace falta.
  app.post('/configuracion/update/stash-and-retry', require('express').json(), (req, res) => {
    if (process.platform !== 'linux') {
      return res.status(400).json({ ok: false, output: 'Solo disponible en la Raspberry (Linux)' });
    }
    if (_gitBusy) {
      return res.status(409).json({ ok: false, error: 'Hay otra operación de git en curso — esperá unos segundos y probá de nuevo.' });
    }
    _gitBusy = true;
    const { exec } = require('child_process');
    // -u (--include-untracked): sin esto, "git stash" a secas SOLO guarda
    // cambios en archivos que YA estaban versionados — un archivo nuevo sin
    // trackear (el disparador más común en la práctica: algo quedó suelto
    // en recordings/ o logs/ de antes de que existiera el .gitignore de
    // esas carpetas) queda IGUAL en el working tree, _hasLocalChanges()
    // lo sigue viendo, y este botón fallaba con el mismo error de nuevo.
    exec('git stash -u', { cwd: REPO_DIR, timeout: 15000 }, (err, stdout, stderr) => {
      const output = (stdout + stderr).trim();
      console.log(`[configuracion] git stash → ${err ? 'FALLÓ' : 'OK'}\n${output}`);
      if (err) {
        _gitBusy = false;
        return res.json({ ok: false, output, error: 'No se pudieron guardar los cambios locales aparte.' });
      }
      runGitUpdate(res, () => { _gitBusy = false; }, req.body?.branch);
    });
  });

  // POST /configuracion/restart — reinicia el proceso SIN tocar código ni
  // .env (a diferencia de /configuracion/update, que solo reinicia si el
  // git pull trajo algo nuevo). Útil cuando algo se traba y "apagar y
  // prender" es más simple que ir a buscar la causa — mismo mecanismo que
  // ya usa /configuracion/update (process.exit(0), pm2 lo levanta solo),
  // no un pm2 restart/kill directo, para no depender de tener pm2 en el
  // PATH del proceso Node ni de permisos para hablarle a otro proceso.
  app.post('/configuracion/restart', (_req, res) => {
    if (process.platform !== 'linux') {
      return res.status(400).json({ ok: false, error: 'Solo disponible en la Raspberry (Linux)' });
    }
    res.json({ ok: true });
    setTimeout(() => process.exit(0), 500);
  });

  console.log('[configuracion] Endpoints OK — /configuracion  /configuracion/status  /configuracion/mic-toggle  /configuracion/force-auth  /configuracion/force-token  /configuracion/speaker-test  /configuracion/recalibrate  /configuracion/version  /configuracion/update  /configuracion/update/stash-and-retry  /configuracion/restart');

  // Mismo update que el botón, sin HTTP — lo usa la actualización a distancia
  // desde el admin (lib/remote-update.js). Resuelve con el mismo JSON que
  // devolvería POST /configuracion/update; si salió bien y hay cambios, el
  // proceso se reinicia solo al ratito.
  function requestUpdate({ branch, commit } = {}) {
    return new Promise((resolve) => {
      if (process.platform !== 'linux') return resolve({ ok: false, error: 'Solo disponible en la Raspberry (Linux)' });
      if (_gitBusy) return resolve({ ok: false, error: 'Hay otra operación de git en curso' });
      _gitBusy = true;
      runGitUpdate({ json: resolve }, () => { _gitBusy = false; }, branch, commit, 'admin');
    });
  }

  // GET /configuracion/update/status — en qué paso va una actualización, para
  // la pantalla "Actualizando Brumexa" de todas las páginas (public/update-overlay.js).
  // version = la que corre ahora; pending = una orden del admin esperando que
  // termine la charla.
  app.get('/configuracion/update/status', (_req, res) => {
    let pending = null;
    try { pending = require('./remote-update').report(); } catch {}
    let version = null;
    try { version = require('./device-health').version(); } catch {}
    res.json({ ..._progress, cancellable: _progress.active && CANCELLABLE.has(_progress.step) && !_progress.cancelling, version, bootId: BOOT_ID, pending: pending && pending.state === 'waiting' ? pending : null });
  });

  // POST /configuracion/update/cancel — corta la actualización en curso si
  // todavía no llegó al cambio de carpetas (la versión actual queda intacta).
  app.post('/configuracion/update/cancel', (_req, res) => {
    if (cancelUpdate()) return res.json({ ok: true });
    res.status(409).json({ ok: false, error: _progress.active ? 'Ya está terminando: no se puede cancelar en este paso' : 'No hay ninguna actualización en curso' });
  });

  return { requestUpdate, cancelUpdate };
}

module.exports = { setupConfiguracion };
