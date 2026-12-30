'use strict';

(function () {

// Inicio: el orbe sigue la charla en vivo (GET /panel/live, 4 veces por
// segundo, solo memoria) y abajo el estado general (GET /panel/status).
UX.view('inicio', {
  title: 'Inicio',
  mount(el) {
    const { esc, get, post, save, toast, every, info, grp, card, sw, range, wireRange, wireSwitch } = UX;
    const STATES = {
      sleep:      { tag: 'Dormida',     title: 'Decí "Hey Brumexa"',     sub: 'Escucha solo su nombre hasta que la despertás.' },
      connecting: { tag: 'Conectando',  title: 'Despertando',           sub: 'Se está conectando con el servidor.' },
      listen:     { tag: 'Te escucha',  title: 'Hablá tranquilo',       sub: 'Cuando hagas una pausa, Brumexa responde.' },
      think:      { tag: 'Pensando',    title: 'Armando la respuesta',  sub: 'Un segundo…' },
      speak:      { tag: 'Hablando',    title: 'Brumexa te responde',   sub: 'Mientras habla no te escucha: esperá a que termine.' },
      'no-wifi':  { tag: 'Sin Wi‑Fi',   title: 'Sin Wi‑Fi',             sub: 'Revisá la red en Conexión.' },
      'no-server':{ tag: 'Sin servidor', title: 'Sin servidor',         sub: 'Hay Wi‑Fi, pero no llega a la nube de Brumexa. Se reconecta sola.' },
      'no-answer':{ tag: 'Sin respuesta', title: 'No pudo contestar',  sub: 'En la última charla no llegó la respuesta. Decí "Hey Brumexa" para probar de nuevo.' },
    };
    el.innerHTML = `
      <section class="hero">
        <div class="orb" aria-hidden="true"><canvas id="orb"></canvas></div>
        <p class="tag" id="h-tag">…</p>
        <h1 id="h-title">Brumexa</h1>
        <p class="sub" id="h-sub"></p>
        <div class="wave" aria-hidden="true"><canvas id="wave"></canvas></div>
        <div class="sending" role="status"><span class="dot" id="s-dot"></span><span id="s-txt"></span></div>
        <div class="btns" id="acts" style="justify-content:center;margin-top:8px"></div>
      </section>
      <section class="tiles" aria-label="Estado" id="tiles"></section>
      <section class="cols even">
        ${grp('A mano', card(`
          ${range({ id: 'm-vol', label: 'Volumen', min: 0, max: 100, step: 5, value: 90, fmt: (v) => `${v}%`, infoText: 'Qué tan fuerte suena la voz de Brumexa por el parlante. En 0% no se oye.' })}
          <div class="row"><span class="lbl">Micrófono${info('Apagado, Brumexa no escucha nada: ni su nombre ni lo que le digas. Vuelve a prenderse sola si se reinicia.', 'Micrófono')}</span>${sw('m-mic', true, 'Micrófono')}</div>
        `))}
        <div id="adm" hidden></div>
      </section>`;

    // Accesos al admin, ya parados en esta Brumexa. Sin datos (API vieja o
    // recién prendida) no se muestran.
    const LINKS = [
      ['Ver sus charlas', 'Qué le preguntaron y cómo terminó', (a) => ['/sessions', { equipo: a.deviceId }]],
      ['Configurar Brumexa', 'Quién atiende, su nombre, volumen y luces', (a) => [`/devices/${encodeURIComponent(a.deviceId)}`, {}]],
    ];
    let shown = null;
    every(5000, async () => {   // se relee: cambia con la conexión elegida
      const { admin: a } = await get('/panel/admin');
      if (JSON.stringify(a) === shown) return;
      shown = JSON.stringify(a);
      const box = el.querySelector('#adm');
      box.hidden = !a;
      box.innerHTML = !a ? '' : grp('En el admin', card(LINKS.map(([t, s, to]) => {
        const [path, q] = to(a);
        return `<a class="row link" target="_blank" rel="noopener" href="${esc(`${a.url}${path}?${new URLSearchParams({ negocio: a.businessId, ...q })}`)}"><span class="stack"><span>${t}</span><span>${s}</span></span>${UX.CHEV}</a>`;
      }).join('')));
    });

    const orb = window.BxOrb(el.querySelector('#orb'));
    UX.onLeave(() => orb.stop());
    // El orbe hace lo mismo que la tira de luces: sus colores y su movimiento
    // (Luz), y el estado que esté mostrando. Se relee al volver a la pestaña,
    // por si los cambiaron en otro lado.
    let strip = null;
    const loadLook = () => window.LedSim.load().then((look) => {
      if (strip) strip.look(look);
      else { strip = window.LedSim.mirror(look); orb.strip(strip.fill); }
    }).catch((e) => console.warn('[orb] sin los colores de la tira:', e.message));
    loadLook();
    const onShow = () => { if (!document.hidden) loadLook(); };
    document.addEventListener('visibilitychange', onShow);
    UX.onLeave(() => document.removeEventListener('visibilitychange', onShow));
    const wave = window.BxWave(el.querySelector('#wave'));
    UX.onLeave(() => wave.stop());
    let phase = null, since = Date.now();

    // Ajustes "a mano"
    get('/setup/config').then((c) => {
      el.querySelector('#m-vol').value = c.speakerVolumePct; el.querySelector('#m-vol-v').textContent = `${c.speakerVolumePct}%`;
    }).catch(() => {});
    get('/configuracion/status').then((s) => el.querySelector('#m-mic').setAttribute('aria-checked', String(s.micEnabled !== false))).catch(() => {});
    wireRange(el, 'm-vol', (v) => `${v}%`, (v) => save({ speakerVolumePct: +v }));
    wireSwitch(el, 'm-mic', async (on) => {
      const r = await post('/configuracion/mic-toggle', { enabled: on });
      if (!r.ok) throw new Error(r.error || 'No se pudo');
      toast(on ? 'Micrófono prendido' : 'Micrófono apagado');
    });

    function actions(p) {
      const acts = el.querySelector('#acts');
      const key = p === 'sleep' || p === 'no-answer' ? 'sleep' : ['no-wifi', 'no-server'].includes(p) ? 'off' : 'on';
      if (acts.dataset.k === key) return;
      acts.dataset.k = key;
      if (key === 'sleep') acts.innerHTML = '<button type="button" class="btn pri" data-a="wake">Despertar</button>';
      else if (key === 'on') acts.innerHTML = '<button type="button" class="btn" data-a="end">Terminar charla</button>';
      else acts.innerHTML = '<a class="btn" href="#/conexion">Ver conexión</a>';
    }
    el.querySelector('#acts').addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-a]'); if (!b) return;
      b.disabled = true;
      try {
        if (b.dataset.a === 'wake') {
          const r = await post('/session/start', {});
          if (!r.ok) throw new Error(r.error || 'No se pudo despertar');
        } else {
          await post('/session/stop');
        }
      } catch (err) { toast(err.message, true); }
      b.disabled = false;
    });

    every(250, async () => {
      const lv = await get('/panel/live');
      const p = lv.offline === 'wifi' ? 'no-wifi' : lv.offline === 'server' && lv.phase === 'sleep' ? 'no-server' : lv.answerFailed && lv.phase === 'sleep' ? 'no-answer' : lv.phase;
      if (p !== phase) { phase = p; since = Date.now(); }
      const s = STATES[p] || STATES.sleep;
      const active = !['sleep', 'no-wifi', 'no-server', 'no-answer'].includes(p);
      const secs = Math.floor((Date.now() - since) / 1000);
      el.querySelector('#h-tag').innerHTML = `${esc(s.tag)}${active ? ` <span class="mono" style="letter-spacing:0">· ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}</span>` : ''}`;
      const muted = lv.micEnabled === false;
      el.querySelector('#h-title').textContent = p === 'sleep' && muted ? 'Micrófono apagado' : s.title;
      el.querySelector('#h-sub').textContent = p === 'sleep' && muted ? 'No escucha su nombre hasta que lo vuelvas a prender.' : s.sub;

      const mic = Math.min(1, (lv.mic || 0) * 2.5), spk = Math.min(1, (lv.spk || 0) * 2.5);
      // Voz tuya: en charla se envía; dormida, te oye pero no envía nada.
      // Mientras Brumexa habla el mic manda silencio (half-duplex): solo su voz.
      const voice = p === 'listen' && lv.voice;
      const heard = p === 'sleep' && !muted && lv.voice;
      if (p === 'speak') wave.push({ v: Math.max(0.15, spk), kind: 'agent' });
      else if (voice) wave.push({ v: Math.max(0.35, mic), kind: 'voice' });
      else if (heard) wave.push({ v: Math.max(0.3, mic), kind: 'local' });
      else wave.push({ v: 0, kind: 'idle' });

      const led = { connecting: 'conecta', 'no-wifi': 'sin-wifi', 'no-server': 'sin-servidor', 'no-answer': 'sin-servidor' }[p] || lv.led?.state || 'dormida';
      const level = led === 'habla' ? spk : led === 'vos' ? mic : 0;
      orb.set({ mode: window.LedSim.orbMode(led), amp: level });
      strip?.to(led, led === lv.led?.state ? lv.led.t : 0, { waitMs: lv.led?.waitMs });
      strip?.level(level);

      const [dot, txt] = p === 'sleep' ? (muted ? ['bad', 'Mic apagado'] : heard ? ['', 'Te oye · no envía nada'] : ['', 'Esperando "Hey Brumexa"'])
        : p === 'speak' ? ['on', 'Brumexa habla · no te escucha']
        : p === 'think' || p === 'connecting' ? ['', 'Esperando respuesta']
        : p === 'listen' ? (voice ? ['on', 'Es voz · enviando'] : ['', 'Silencio · no envía'])
        : ['bad', 'Sin conexión'];
      el.querySelector('#s-dot').className = `dot ${dot}`;
      el.querySelector('#s-txt').textContent = txt;
      actions(p);
    });

    every(3000, async () => {
      const st = await UX.panelStatus();
      const w = st.wifi;
      const ch = st.branch === 'main' ? 'Estable' : st.branch === 'dev' ? 'Pruebas' : (st.branch || '');
      const T = [
        ['Wi‑Fi', w?.ssid || 'Sin red', w?.ssid ? (w.health === 'weak' ? 'Señal débil' : w.signal != null ? `Señal ${w.signal}%` : '') : ''],
        ['Servidor', st.serverUp ? 'Conectado' : 'Sin conexión', 'Nube de Brumexa'],
        ['Última charla', st.state === 'talking' ? 'Ahora' : (UX.ago(st.lastConversationAt) || 'Todavía no'), st.uptimeS != null ? `Encendida hace ${UX.dur(st.uptimeS)}` : ''],
        ['Versión', (st.version || '—').slice(0, 7), ch],
      ];
      el.querySelector('#tiles').innerHTML = T.map(([l, v, s]) => `<div class="tile"><div class="l">${esc(l)}</div><div class="v">${esc(v)}</div><div class="s">${esc(s)}</div></div>`).join('');
    });
  },
});
})();
