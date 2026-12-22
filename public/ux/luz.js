'use strict';

(function () {

// Luz: estilo, carcasa, respiración y color de cada estado, con una vista
// previa que corre la MISMA animación que la tira (window.LedStyles, servido
// desde lib/led-styles.js). Con "Mostrarlo también en Brumexa" prendido, el
// momento elegido se ve además en la tira real (POST /diag/leds/demo).
// Todo se guarda solo al tocarlo.
//
// Hues: color-schemes.json guarda el tono en el espacio "permutado" de
// lib/leds.js; toStd() lo pasa al HSV estándar (es su propia inversa).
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
      breatheMs: 1900, intensity: 1, state: 'dormida', stateT0: performance.now(), prev: null, blendMs: 500, fromV: 0.3, lastV: 0.3,
      seqTimer: null, openRole: null, device: false, usedDevice: false, raf: 0, saveT: null, flatT: null,
    };

    const toStd = (h) => { const i = Math.floor(h / 60) % 6; return ((i * 120 + 60 - h) % 360 + 360) % 360; };
    function hsv(h, s, v) {
      h = ((h % 360) + 360) % 360; s = Math.max(0, Math.min(1, s)); v = Math.max(0, Math.min(1, v));
      const i = Math.floor(h / 60) % 6, f = h / 60 - Math.floor(h / 60);
      const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
      const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i];
      return { r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255) };
    }
    const css = (c) => `rgb(${c.r},${c.g},${c.b})`;
    const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0')).join('');
    const roleStd = (k) => { const c = A.leds[k] || {}; return typeof c.hue === 'number' ? { h: toStd(c.hue), s: c.sat ?? 1 } : { h: 0, s: 0 }; };
    const roleRgb = (k) => { const c = roleStd(k); return hsv(c.h, c.s, 1); };
    function colors() {
      const R = roleStd;
      return {
        base:   (v, dh = 0) => { const c = R('respiracion'); return hsv(c.h + dh, c.s, v); },
        listen: (v, w = 0)  => { const c = R('escucha');     return hsv(c.h, c.s * (1 - 0.8 * Math.max(0, Math.min(1, w))), v); },
        think:  (v, dh = 0) => { const c = R('piensa');      return hsv(c.h + dh, c.s, v); },
        voice:  (v)         => { const c = R('agente');      return hsv(c.h, c.s, v); },
        user:   (v)         => { const c = R('voz');         return hsv(c.h, c.s, v); },
        tint:   (v, dh = 0, s = 1) => { const c = R('respiracion'); return hsv(c.h + dh, c.s * s, v); },
      };
    }
    function loadLeds(key) {
      const preset = A.schemes.colors[key] || A.schemes.colors[A.schemes.defaultColor];
      A.leds = {};
      for (const r of A.schemes.roles) { const c = preset?.leds?.[r.key]; A.leds[r.key] = c ? { hue: c.hue, sat: c.sat ?? 1 } : { hue: null, sat: 0 }; }
    }
    const voiceLevel = (t, endMs) => (t > endMs ? Math.max(0, 1 - (t - endMs) / 400) * 0.2 : Math.pow(Math.abs(Math.sin(t / 165)), 0.9) * (0.55 + 0.45 * Math.sin(t / 900)));
    function pixel(state, t, i) {
      const st = A.styles[A.styleKey] || {}, c = colors();
      const d = Math.abs(i - 3.5) / 3.5, x = i / 7;
      const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
      const idle = () => {
        if (st.idle) return st.idle(t, i, d, x, c);
        const ph = (t % A.breatheMs) / A.breatheMs;
        const b = ph < 0.42 ? Math.pow(ph / 0.42, 1.1) : Math.pow(1 - (ph - 0.42) / 0.58, 1.9);
        return c.base((0.35 + 0.65 * b) * 0.22);
      };
      switch (state) {
        case 'dormida': return idle();
        case 'despierta':
          if (st.wake && t < (st.wakeMs || 1000)) return st.wake(t / (st.wakeMs || 1000), i, d, x, c);
          return st.listen ? st.listen(t - (st.wakeMs || 1000), i, d, x, c) : c.listen(0.8);
        case 'escucha': return st.listen ? st.listen(t, i, d, x, c) : c.listen(0.8);
        case 'piensa': return st.think ? st.think(t, i, d, x, c) : c.think(0.6);
        case 'vos': { const lv = voiceLevel(t, 2500); return st.user ? st.user(t, i, d, x, c, lv) : c.user(0.2 + 0.8 * lv); }
        case 'habla': { const lv = voiceLevel(t, 3300); return st.speak ? st.speak(t, i, d, x, c, lv) : c.voice(0.2 + 0.8 * lv); }
        case 'espera': return st.wait ? st.wait(t, i, d, x, c, Math.exp(-t / (12000 * 0.52))) : c.listen(0.5);
        case 'duerme': {
          const ms = st.sleepMs || 1500, p = Math.min(1, t / ms);
          if (st.sleep) return st.sleep(p, i, d, x, c, A.fromV);
          const k = ease(Math.max(0, Math.min(1, (p - (1 - d) * 0.4) / 0.6)));
          const a = c.base(A.fromV), b = c.base(0.077);
          return { r: a.r + (b.r - a.r) * k | 0, g: a.g + (b.g - a.g) * k | 0, b: a.b + (b.b - a.b) * k | 0 };
        }
      }
      return idle();
    }
    let ledEls = [], lastPaint = 0;
    function frame(now) {
      if (now - lastPaint < 32 || document.hidden) return; lastPaint = now;
      const t = now - A.stateT0;
      const k = A.prev ? Math.min(1, t / A.blendMs) : 1;
      const kk = k * k * k * (k * (k * 6 - 15) + 10);
      if (k >= 1) A.prev = null;
      let maxV = 0;
      // Intensidad: igual que la tira (dormida baja más suave).
      const gain = (s) => (s === 'dormida' || s === 'duerme' ? Math.sqrt(A.intensity) : A.intensity);
      const G = A.prev ? gain(A.prev.state) + (gain(A.state) - gain(A.prev.state)) * kk : gain(A.state);
      ledEls.forEach((e, i) => {
        let p = pixel(A.state, t, i);
        if (A.prev) { const a = pixel(A.prev.state, now - A.prev.t0, i); p = { r: Math.round(a.r + (p.r - a.r) * kk), g: Math.round(a.g + (p.g - a.g) * kk), b: Math.round(a.b + (p.b - a.b) * kk) }; }
        const raw = Math.max(p.r, p.g, p.b) / 255; maxV = Math.max(maxV, raw);
        p = { r: Math.round(p.r * G), g: Math.round(p.g * G), b: Math.round(p.b * G) };
        const v = raw * G;
        e.style.background = css(p);
        e.style.boxShadow = `0 0 ${4 + 18 * v}px ${1 + 4 * v}px rgba(${p.r},${p.g},${p.b},${0.25 + 0.55 * v})`;
      });
      A.lastV = maxV;
    }

    function setState(key, { device = true } = {}) {
      A.fromV = A.lastV ?? 0.3;
      const st = A.styles[A.styleKey] || {};
      if (A.state !== key) { A.prev = { state: A.state, t0: A.stateT0 }; A.blendMs = key === 'duerme' && st.sleep ? 350 : (BLEND[key] || 500); }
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
        <div class="stage" aria-hidden="true"><div class="device"><div class="shell" id="l-shell"><div class="strip" id="l-strip">${'<span></span>'.repeat(8)}</div></div></div></div>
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
    
    const loop = (ts) => { frame(ts); A.raf = requestAnimationFrame(loop); };
    A.raf = requestAnimationFrame(loop);
    UX.onLeave(() => {
      cancelAnimationFrame(A.raf); stopSeq(); clearTimeout(A.saveT); clearTimeout(A.flatT);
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
          A.styleKey = k; paintShell();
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
      A.colorKey = b.dataset.k; loadLeds(A.colorKey); paintShell(); renderRoles();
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
