'use strict';

(function () {

// Luz: estilo, carcasa, respiración y color de cada estado, con una vista
// previa que corre la MISMA animación que la tira (ver led-sim.js). Con "Mostrarlo también en Brumexa" prendido, el
// momento elegido se ve además en la tira real (POST /diag/leds/demo).
// Todo se guarda solo al tocarlo.
//
// Los tonos están en el espacio de lib/leds.js: ver toStd en led-sim.js.
UX.view('luz', {
  title: 'Luz',
  mount(el) {
    const { esc, get, post, save, toast, info, grp, card, seg, wireSeg, range, wireRange, sw, wireSwitch, head } = UX;
    const STATES = [
      { key: 'dormida',   label: 'Dormida',      desc: 'Respira tenue mientras espera que la llames', ms: 2600 },
      { key: 'despierta', label: 'Se despierta', desc: 'Escuchó "Hey Brumexa"', ms: 1000 },
      { key: 'escucha',   label: 'Te escucha',   desc: 'Atenta a lo que decís', ms: 2600 },
      { key: 'vos',       label: 'Vos hablás',   desc: 'La luz sigue tu voz', ms: 2800 },
      { key: 'piensa',    label: 'Piensa',       desc: 'Terminaste de hablar: arma la respuesta', ms: 2800 },
      { key: 'habla',     label: 'Habla',        desc: 'La luz acompaña su voz', ms: 3600 },
      { key: 'espera',    label: 'Te espera',    desc: 'Sigue escuchando; se apaga de a poco antes de dormirse', ms: 4500 },
      { key: 'duerme',    label: 'Se duerme',    desc: 'Termina la charla', ms: 1700 },
    ];
    const ROLE_STATE = { respiracion: 'dormida', escucha: 'escucha', voz: 'vos', piensa: 'piensa', agente: 'habla' };
    const BLEND = { dormida: 1200, despierta: 300, escucha: 550, vos: 350, piensa: 650, habla: 500, espera: 800, duerme: 1800 };

    const A = {
      schemes: null, colorKey: 'negro', leds: {}, styleKey: 'clasico', styleList: [], styles: (window.LedStyles && window.LedStyles.STYLES) || {},
      breatheMs: 1900, intensity: 1, state: 'dormida', stateT0: performance.now(), lastV: 0.3, gain: 1,
      seqTimer: null, openRole: null, device: false, usedDevice: false, raf: 0, saveT: null, flatT: null,
    };

    const { toStd, hsv } = window.LedSim;
    const css = (c) => `rgb(${c.r},${c.g},${c.b})`;
    const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0')).join('');
    const roleStd = (k) => window.LedSim.roleStd(A.leds, k);
    const roleRgb = (k) => { const c = roleStd(k); return hsv(c.h, c.s, 1); };
    function loadLeds(key) {
      const preset = A.schemes.colors[key] || A.schemes.colors[A.schemes.defaultColor];
      A.leds = {};
      for (const r of A.schemes.roles) { const c = preset?.leds?.[r.key]; A.leds[r.key] = c ? { hue: c.hue, sat: c.sat ?? 1 } : { hue: null, sat: 0 }; }
    }
    const voiceLevel = (t, endMs) => (t > endMs ? Math.max(0, 1 - (t - endMs) / 400) * 0.2 : Math.pow(Math.abs(Math.sin(t / 165)), 0.9) * (0.55 + 0.45 * Math.sin(t / 900)));
    // Los puntos y el orbe salen del mismo cálculo (LedSim.mirror): 15 colores a
    // lo largo de la tira, los pares son los 8 LEDs. "look" lee lo elegido en vivo.
    const N = 15, light = new Float32Array(N * 3);
    const look = { get leds() { return A.leds; }, get style() { return A.styleKey; }, get breatheMs() { return A.breatheMs; } };
    const strip = window.LedSim.mirror(look);
    let ledEls = [], orb = null, lastPaint = 0;
    function frame(now) {
      if (now - lastPaint < 15 || document.hidden || !A.schemes) return;
      const dt = Math.min(100, now - lastPaint); lastPaint = now;
      const t = now - A.stateT0, talks = A.state === 'vos' || A.state === 'habla';
      const level = talks ? voiceLevel(t, A.state === 'vos' ? 2500 : 3300) : 0;
      strip.level(level);
      strip.fill(light, N, performance.now());
      orb?.set({ mode: window.LedSim.orbMode(A.state), amp: level });
      // Intensidad: igual que la tira (dormida baja más suave).
      const g = A.state === 'dormida' || A.state === 'duerme' ? Math.sqrt(A.intensity) : A.intensity;
      A.gain += (g - A.gain) * (1 - Math.exp(-dt / 120));
      A.lastV = 0;
      ledEls.forEach((e, i) => {
        const rgb = [0, 1, 2].map((j) => light[i * 6 + j]), raw = Math.max(...rgb), v = raw * A.gain;
        A.lastV = Math.max(A.lastV, raw);
        const c = rgb.map((x) => Math.round(x * A.gain * 255)).join(',');
        e.style.background = `rgb(${c})`;
        e.style.boxShadow = `0 0 ${4 + 18 * v}px ${1 + 4 * v}px rgba(${c},${0.25 + 0.55 * v})`;
      });
    }

    function setState(key, { device = true } = {}) {
      const styled = (A.styles[A.styleKey] || {}).sleep;
      strip.to(key, 0, { ms: key === 'duerme' && styled ? 350 : BLEND[key], fromV: A.lastV, restart: true });
      A.state = key; A.stateT0 = performance.now();
      const s = STATES.find((x) => x.key === key);
      el.querySelector('#l-now').textContent = s?.label || '';
      el.querySelector('#l-desc').textContent = s?.desc || '';
      el.querySelectorAll('#l-states button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.k === key)));
      if (device && A.device) deviceState(key);
    }
    async function deviceState(key) {
      A.usedDevice = true;
      try {
        const r = await post('/diag/leds/demo', { state: key });
        if (r && r.ok === false && /charla/.test(r.error || '')) toast('Hay una charla en curso: la tira muestra la charla', true);
      } catch { /* sin tira */ }
    }
    function playSeq() {
      stopSeq(); let i = -1;
      el.querySelector('#l-play').innerHTML = `${PAUSE}Pausar`;
      const next = () => {
        i++;
        if (i >= STATES.length) { stopSeq(); setState('dormida'); return; }
        A.seqTimer = setTimeout(next, STATES[i].ms);
        setState(STATES[i].key);
      };
      A.seqTimer = 1; next();
    }
    function stopSeq() {
      if (A.seqTimer && A.seqTimer !== 1) clearTimeout(A.seqTimer);
      A.seqTimer = null;
      const b = el.querySelector('#l-play'); if (b) b.innerHTML = `${PLAY}Ver todos`;
    }

    function shellBg(key) { return key === 'custom' ? 'conic-gradient(#ff5f6d,#ffc371,#47e891,#3fa9f5,#a66bff,#ff5f6d)' : (A.schemes.colors[key]?.swatch || '#1c1c1e'); }
    function paintShell() {
      // La vista previa muestra una carcasa real: 'Personalizado' son colores de luz, no una carcasa, así que va neutra.
      el.querySelector('#l-shell').style.background = A.colorKey === 'custom' ? '#1c1c1e' : shellBg(A.colorKey);
      const name = A.colorKey === 'custom' ? 'Personalizada' : (A.schemes.colors[A.colorKey]?.label || A.colorKey);
      const sty = (A.styleList.find((s) => s.key === A.styleKey) || {}).label || A.styleKey;
      el.querySelector('#l-cap').textContent = `Brumexa ${name.toLowerCase()} · luz ${sty.toLowerCase()} · tira de 8 luces`;
      el.querySelector('#l-shell-name').textContent = `· ${name}`;
      el.querySelector('#l-swatches').innerHTML = Object.entries(A.schemes.colors).map(([k, d]) =>
        `<button type="button" data-k="${esc(k)}" aria-pressed="${k === A.colorKey}" aria-label="${esc(k === 'custom' ? 'Personalizada' : d.label)}" title="${esc(k === 'custom' ? 'Personalizada' : d.label)}" style="background:${shellBg(k)}"></button>`).join('');
    }
    function renderRoles() {
      el.querySelector('#l-roles').innerHTML = A.schemes.roles.map((r) => {
        const c = roleStd(r.key), rgb = roleRgb(r.key), open = A.openRole === r.key;
        return `<div class="role" data-role="${esc(r.key)}"${open ? ' data-open' : ''}>
          <button type="button" aria-expanded="${open}"><span class="rdot" style="background:${css(rgb)};box-shadow:0 0 12px ${css(rgb)}"></span>
            <span class="rtxt"><span>${esc(r.label)}</span><span>${esc(r.desc || '')}</span></span>${UX.CHEV}</button>
          ${open ? `<div class="rbody"><div class="hue-bar" aria-hidden="true"></div>
            <label class="mut" style="font-size:13px" for="h-${esc(r.key)}">Tono <span class="mono" data-hv>${Math.round(c.h)}°</span></label>
            <input id="h-${esc(r.key)}" type="range" min="0" max="359" step="1" value="${Math.round(c.h)}" data-hue>
            <label class="mut" style="font-size:13px" for="s-${esc(r.key)}">Intensidad del color <span class="mono" data-sv>${Math.round(c.s * 100)}%</span></label>
            <input id="s-${esc(r.key)}" type="range" min="0" max="100" step="1" value="${Math.round(c.s * 100)}" data-sat style="background:linear-gradient(90deg,${css(hsv(c.h, 0, 1))},${css(hsv(c.h, 1, 1))});border-radius:5px">
          </div>` : ''}</div>`;
      }).join('');
    }
    function scheduleSave(role) {
      clearTimeout(A.saveT);
      A.saveT = setTimeout(async () => {
        const payload = {};
        for (const r of A.schemes.roles) {
          const c = A.leds[r.key] || { hue: null, sat: 0 };
          const hue = typeof c.hue === 'number' ? c.hue : 0, sat = typeof c.hue === 'number' ? c.sat : 0;
          const hx = hex(hsv(toStd(hue), sat, 1));
          payload[r.key] = { hue: Math.round(hue) % 360, sat, swatch: hx, name: hx.toUpperCase() };
        }
        try {
          const res = await post('/setup/custom-colors', { colors: payload });
          if (!res.ok) throw new Error(res.error);
          A.schemes = await get('/setup/color-schemes');
          A.colorKey = 'custom'; paintShell();
          toast('Color guardado');
          if (A.device) deviceState(ROLE_STATE[role] || A.state);
        } catch { toast('No se pudo guardar el color', true); }
      }, 450);
    }

    const PLAY = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
    const PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
    el.innerHTML = `
      ${head('Luz')}
      <div class="card">
        <div style="display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 18px 0">
          <div style="display:flex;flex-direction:column;gap:2px;min-width:0">
            <span class="mut" style="font-size:13px;font-weight:600;letter-spacing:.06em;text-transform:uppercase">Así se ve cuando</span>
            <span id="l-now" style="font:800 26px Manrope,Inter,sans-serif;letter-spacing:-.01em">Dormida</span>
            <span id="l-desc" class="mut" style="font-size:14px"></span>
          </div>
          <button type="button" class="btn" id="l-play">${PLAY}Ver todos</button>
        </div>
        <div class="stage" aria-hidden="true"><div class="orb sm"><canvas id="l-orb"></canvas></div><div class="device"><div class="shell" id="l-shell"><div class="strip" id="l-strip">${'<span></span>'.repeat(8)}</div></div></div></div>
        <p class="mut" id="l-cap" style="margin:10px 18px 0;text-align:center;font-size:13px"></p>
        <div style="padding:16px 18px 18px;display:flex;flex-direction:column;gap:8px">
          <span class="mut" style="font-size:13px">Tocá un momento para verlo</span>
          <div class="chips" role="group" aria-label="Momento a mostrar" id="l-states">${STATES.map((s) => `<button type="button" data-k="${s.key}" aria-pressed="${s.key === 'dormida'}">${esc(s.label)}</button>`).join('')}</div>
        </div>
        <div class="row"><span class="lbl">Mostrarlo también en Brumexa${info('Además de la vista previa, muestra el momento elegido en la tira de luces de Brumexa. Si hay una charla en curso, la tira sigue la charla.', 'Mostrarlo en Brumexa')}</span>${sw('l-dev', false, 'Mostrarlo también en Brumexa')}</div>
      </div>
      ${grp('Estilo y carcasa', card(`
        <div class="row"><span class="lbl">Estilo${info('Cómo se mueve la luz: Respira (suave, toda la tira), Aurora (los colores fluyen como una aurora), Escáner (una línea que va y viene).', 'Estilo')}</span><div id="l-styles"></div></div>
        <div class="row"><span class="lbl">Carcasa&nbsp;<span class="mut" id="l-shell-name"></span>${info('El color de la carcasa de Brumexa. Elige colores de luz que combinen con ella.', 'Carcasa')}</span><div class="swatches" role="group" aria-label="Color de la carcasa" id="l-swatches"></div></div>
        ${range({ id: 'l-in', label: 'Intensidad', min: 20, max: 100, step: 5, value: 100, fmt: (v) => `${v}%`, infoText: 'Qué tan fuerte se prenden las luces cuando Brumexa está despierta. Dormida baja más suave, para que no desaparezca.' })}
        ${range({ id: 'l-br', label: 'Respiración', min: 600, max: 8000, step: 50, value: 1900, fmt: (v) => `${(v / 1000).toFixed(1)} s`, infoText: 'Qué tan rápido respira la luz cuando Brumexa está dormida. A la izquierda respira más rápido.' })}
      `))}
      ${grp('Color de cada estado', '<div class="card" id="l-roles"></div>')}
      ${grp('Avisos fijos', `<div class="fixed-chips"><span><i style="background:#e8193a"></i>Sin Wi‑Fi</span><span><i style="background:#e8702a"></i>Wi‑Fi débil</span><span><i style="background:#c41a80"></i>Sin servidor (va y viene)</span></div><div class="note">Valen para todos los estilos y no se cambian.</div>`)}`;

    ledEls = [...el.querySelectorAll('#l-strip span')];
    orb = window.BxOrb(el.querySelector('#l-orb'));
    orb.strip((out) => out.set(light));
    const loop = (ts) => { frame(ts); A.raf = requestAnimationFrame(loop); };
    A.raf = requestAnimationFrame(loop);
    UX.onLeave(() => {
      cancelAnimationFrame(A.raf); orb.stop(); stopSeq(); clearTimeout(A.saveT); clearTimeout(A.flatT);
      if (A.usedDevice) post('/diag/leds/set/exit').catch(() => {});
    });

    (async () => {
      try {
        const [cfg, schemes, est] = await Promise.all([get('/setup/config'), get('/setup/color-schemes'), get('/diag/leds/estilos').catch(() => ({ styles: [] }))]);
        A.schemes = schemes; A.colorKey = cfg.brumexaColor || schemes.defaultColor || 'negro';
        A.breatheMs = parseFloat(cfg.ledBreathePeriodMs) || 1900;
        A.intensity = Math.max(0.2, Math.min(1, parseFloat(cfg.ledIntensity) || 1));
        el.querySelector('#l-in').value = Math.round(A.intensity * 100); el.querySelector('#l-in-v').textContent = `${Math.round(A.intensity * 100)}%`;
        A.styleKey = est.active || 'clasico';
        A.styleList = (est.styles && est.styles.length) ? est.styles : Object.entries(A.styles).map(([key, s]) => ({ key, label: s.label, desc: s.desc }));
        loadLeds(A.colorKey);
        el.querySelector('#l-br').value = A.breatheMs; el.querySelector('#l-br-v').textContent = `${(A.breatheMs / 1000).toFixed(1)} s`;
        el.querySelector('#l-styles').innerHTML = seg('l-seg', A.styleList.map((s) => [s.key, s.label]), A.styleKey, 'Estilo');
        wireSeg(el, 'l-seg', async (k) => {
          A.styleKey = k; strip.look(look); paintShell();
          try { const r = await post('/diag/leds/estilo', { style: k }); if (!r.ok) throw new Error(); toast('Estilo guardado'); }
          catch { toast('No se pudo guardar el estilo', true); }
          playSeq();
        });
        paintShell(); renderRoles(); setState('dormida', { device: false });
      } catch (e) { toast(`No se pudo cargar la luz: ${e.message}`, true); }
    })();

    el.querySelector('#l-play').addEventListener('click', () => (A.seqTimer ? stopSeq() : playSeq()));
    el.querySelector('#l-states').addEventListener('click', (e) => { const b = e.target.closest('button[data-k]'); if (b) { stopSeq(); setState(b.dataset.k); } });
    wireSwitch(el, 'l-dev', (on) => { A.device = on; if (on) deviceState(A.state); else if (A.usedDevice) post('/diag/leds/set/exit').catch(() => {}); });
    wireRange(el, 'l-in', (v) => `${v}%`, (v) => { A.intensity = v / 100; return save({ ledIntensity: String(v / 100) }); });
    el.querySelector('#l-in').addEventListener('input', (e) => { A.intensity = e.target.value / 100; });   // la vista previa, al toque
    wireRange(el, 'l-br', (v) => `${(v / 1000).toFixed(1)} s`, (v) => { A.breatheMs = parseFloat(v); return save({ ledBreathePeriodMs: v }); });
    el.querySelector('#l-swatches').addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-k]'); if (!b || b.dataset.k === A.colorKey) return;
      A.colorKey = b.dataset.k; loadLeds(A.colorKey); strip.look(look); paintShell(); renderRoles();
      try { await save({ brumexaColor: A.colorKey }); toast('Carcasa guardada'); if (A.device) deviceState(A.state); }
      catch { toast('No se pudo guardar la carcasa', true); }
    });
    const roles = el.querySelector('#l-roles');
    roles.addEventListener('click', (e) => {
      const head = e.target.closest('.role > button'); if (!head) return;
      const key = head.parentElement.dataset.role;
      A.openRole = A.openRole === key ? null : key;
      renderRoles();
      if (A.openRole && ROLE_STATE[key]) { stopSeq(); setState(ROLE_STATE[key]); }
    });
    roles.addEventListener('input', (e) => {
      const row = e.target.closest('.role'); if (!row) return;
      const key = row.dataset.role;
      const h = Number(row.querySelector('[data-hue]').value), s = Number(row.querySelector('[data-sat]').value) / 100;
      A.leds[key] = { hue: toStd(h), sat: s };
      const rgb = hsv(h, s, 1), dot = row.querySelector('.rdot');
      dot.style.background = css(rgb); dot.style.boxShadow = `0 0 12px ${css(rgb)}`;
      row.querySelector('[data-hv]').textContent = `${h}°`; row.querySelector('[data-sv]').textContent = `${Math.round(s * 100)}%`;
      row.querySelector('[data-sat]').style.background = `linear-gradient(90deg,${css(hsv(h, 0, 1))},${css(hsv(h, 1, 1))})`;
      if (ROLE_STATE[key] && A.state !== ROLE_STATE[key]) { stopSeq(); setState(ROLE_STATE[key], { device: false }); }
      // Mientras arrastrás: el color plano en la tira, para verlo bien.
      if (A.device) { clearTimeout(A.flatT); A.usedDevice = true; A.flatT = setTimeout(() => post('/diag/leds/set', { h, s, v: 1 }).catch(() => {}), 40); }
      scheduleSave(key);
    });
  },
});
})();
