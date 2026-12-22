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
      speak:      { tag: 'Hablando',    title: 'Brumexa te responde',   sub: 'Si le hablás, te escucha.' },
      'no-wifi':  { tag: 'Sin Wi‑Fi',   title: 'Sin Wi‑Fi',             sub: 'Revisá la red en Conexión.' },
      'no-server':{ tag: 'Sin servidor', title: 'Sin servidor',         sub: 'Hay Wi‑Fi, pero no llega a la nube de Brumexa. Se reconecta sola.' },
    };
    const NB = 40;
    el.innerHTML = `
      <section class="hero">
        <div class="orb" aria-hidden="true"><canvas id="orb"></canvas></div>
        <p class="tag" id="h-tag">…</p>
        <h1 id="h-title">Brumexa</h1>
        <p class="sub" id="h-sub"></p>
        <div class="wave" id="wave" aria-hidden="true">${'<span></span>'.repeat(NB)}</div>
        <div class="sending" role="status"><span class="dot" id="s-dot"></span><span id="s-txt"></span></div>
        <div class="btns" id="acts" style="justify-content:center;margin-top:8px"></div>
      </section>
      <section class="tiles" aria-label="Estado" id="tiles"></section>
      <section class="cols">
        ${grp('A mano', card(`
          ${range({ id: 'm-vol', label: 'Volumen', min: 0.5, max: 4, step: 0.1, value: 3, fmt: (v) => `${(+v).toFixed(1)}×`, infoText: 'Qué tan fuerte suena la voz de Brumexa por el parlante.' })}
          <div class="row"><span class="lbl">Micrófono${info('Apagado, Brumexa no escucha nada: ni su nombre ni lo que le digas. Vuelve a prenderse sola si se reinicia.', 'Micrófono')}</span>${sw('m-mic', true, 'Micrófono')}</div>
        `))}
      </section>`;

    const orb = window.BxOrb(el.querySelector('#orb'));
    UX.onLeave(() => orb.stop());
    const bars = [...el.querySelectorAll('#wave span')];
    const wave = Array.from({ length: NB }, () => ({ v: 0.08, kind: 'idle' }));
    let n = 0, phase = null, since = Date.now();

    // Ajustes "a mano"
    get('/setup/config').then((c) => {
      const v = parseFloat(c.speakerGain) || 3;
      el.querySelector('#m-vol').value = v; el.querySelector('#m-vol-v').textContent = `${v.toFixed(1)}×`;
    }).catch(() => {});
    get('/configuracion/status').then((s) => el.querySelector('#m-mic').setAttribute('aria-checked', String(s.micEnabled !== false))).catch(() => {});
    wireRange(el, 'm-vol', (v) => `${(+v).toFixed(1)}×`, (v) => save({ speakerGain: v }));
    wireSwitch(el, 'm-mic', async (on) => {
      const r = await post('/configuracion/mic-toggle', { enabled: on });
      if (!r.ok) throw new Error(r.error || 'No se pudo');
      toast(on ? 'Micrófono prendido' : 'Micrófono apagado');
    });

    function actions(p) {
      const acts = el.querySelector('#acts');
      const key = p === 'sleep' ? 'sleep' : ['no-wifi', 'no-server'].includes(p) ? 'off' : 'on';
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

    function paintWave(dark) {
      bars.forEach((b, i) => {
        const w = wave[i], h = 248 + Math.sin(i / 4 + n / 6) * 9;
        let col = 'var(--idle)', glow = 'none';
        if (w.kind === 'agent') col = dark ? `hsl(${h.toFixed(0)} 70% 80%)` : `hsl(${h.toFixed(0)} 38% 70%)`;
        else if (w.kind === 'voice') {
          col = dark ? `hsl(${h.toFixed(0)} 88% 74%)` : `hsl(${h.toFixed(0)} 52% 64%)`;
          glow = `0 0 ${dark ? 10 : 8}px hsl(${h.toFixed(0)} ${dark ? 85 : 50}% 65% / .3)`;
        }
        b.style.height = `${Math.max(8, w.v * 100).toFixed(0)}%`;
        b.style.background = col; b.style.boxShadow = glow;
      });
    }

    every(250, async () => {
      const lv = await get('/panel/live');
      const p = lv.offline === 'wifi' ? 'no-wifi' : lv.offline === 'server' && lv.phase === 'sleep' ? 'no-server' : lv.phase;
      if (p !== phase) { phase = p; since = Date.now(); }
      const s = STATES[p] || STATES.sleep;
      const active = !['sleep', 'no-wifi', 'no-server'].includes(p);
      const secs = Math.floor((Date.now() - since) / 1000);
      el.querySelector('#h-tag').innerHTML = `${esc(s.tag)}${active ? ` <span class="mono" style="letter-spacing:0">· ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}</span>` : ''}`;
      const muted = lv.micEnabled === false;
      el.querySelector('#h-title').textContent = p === 'sleep' && muted ? 'Micrófono apagado' : s.title;
      el.querySelector('#h-sub').textContent = p === 'sleep' && muted ? 'No escucha su nombre hasta que lo vuelvas a prender.' : s.sub;

      const mic = Math.min(1, (lv.mic || 0) * 2.5), spk = Math.min(1, (lv.spk || 0) * 2.5);
      const voice = p === 'listen' && lv.voice;
      let next = { v: 0.08, kind: 'idle' };
      if (p === 'speak') next = { v: Math.max(0.12, spk), kind: 'agent' };
      else if (voice) next = { v: Math.max(0.5, mic), kind: 'voice' };
      else if (p === 'listen') next = { v: Math.min(0.3, Math.max(0.08, mic)), kind: 'idle' };
      wave.shift(); wave.push(next); n++;
      paintWave(document.documentElement.dataset.theme === 'dark');

      const orbMode = { sleep: 'sleep', connecting: 'think', listen: 'listen', think: 'think', speak: 'speak', 'no-wifi': 'err', 'no-server': 'err' }[p] || 'sleep';
      orb.set({ mode: orbMode, amp: p === 'speak' ? spk : voice ? mic : 0 });

      const [dot, txt] = p === 'sleep' ? (muted ? ['bad', 'Mic apagado'] : ['', 'Esperando "Hey Brumexa"'])
        : p === 'speak' ? ['on', 'Brumexa habla']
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
