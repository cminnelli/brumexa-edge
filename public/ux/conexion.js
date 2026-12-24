'use strict';

(function () {

// Conexión: cuenta (servidor y entornos), Wi‑Fi, red de emergencia y aviso al admin.
// La clave del equipo nunca se muestra: solo se reemplaza.
UX.view('conexion', {
  title: 'Conexión',
  mount(el, [sub]) {
    const SUBS = { cuenta, wifi, emergencia, aviso };
    if (SUBS[sub]) return SUBS[sub](el);
    return main(el);
  },
});

const WIFI_ICO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1" fill="currentColor"/></svg>';
const sigBars = (s) => { const b = s == null ? 0 : s >= 67 ? 3 : s >= 34 ? 2 : 1; return `<svg class="sig" viewBox="0 0 18 14" aria-hidden="true"><rect x="1" y="9" width="4" height="5" rx="1" fill="${b >= 1 ? 'var(--ink)' : 'var(--idle)'}"/><rect x="7" y="5" width="4" height="9" rx="1" fill="${b >= 2 ? 'var(--ink)' : 'var(--idle)'}"/><rect x="13" y="1" width="4" height="13" rx="1" fill="${b >= 3 ? 'var(--ink)' : 'var(--idle)'}"/></svg>`; };
const sigWord = (s) => (s == null ? '' : s >= 67 ? 'Buena' : s >= 34 ? 'Media' : 'Débil');

function main(el) {
  const { esc, get, linkRow, head } = UX;
  el.innerHTML = `${head('Conexión')}<div id="c-env"></div><div class="card" id="c-list"></div>`;
  const list = el.querySelector('#c-list');
  const paint = (v = {}) => {
    list.innerHTML = `
      ${linkRow('#/conexion/cuenta', 'Cuenta', v.cuentaSub || 'A qué servidor se conecta', esc(v.cuenta ?? '…'))}
      ${linkRow('#/conexion/wifi', 'Wi‑Fi', v.wifiSub || 'La red de tu casa o negocio', esc(v.wifi ?? '…'))}
      ${linkRow('#/conexion/emergencia', 'Red de emergencia', v.apSub || 'Se prende sola si se queda sin Wi‑Fi', esc(v.ap ?? '…'))}
      ${linkRow('#/conexion/aviso', 'Aviso al admin', 'Para que el panel sepa que está en línea', esc(v.hb ?? '…'))}`;
  };
  paint();
  const load = () => Promise.all([get('/setup/config'), get('/setup/creds-presets').catch(() => ({ presets: [] })), get('/wifi/status').catch(() => null)]).then(([c, pr, w]) => {
    const env = (pr.presets || []).find((p) => p.name && p.ragApiUrl === c.ragApiUrl && p.deviceId === c.deviceId && p.apiKey === c.apiKey);
    paint({
      cuenta: env ? env.name : 'Sin entorno', cuentaSub: c.deviceId || 'Sin equipo configurado',
      wifi: w?.connectedSSID || '—', wifiSub: w?.connectedSSID ? `Señal ${sigWord(w.signal).toLowerCase() || '—'}` : w?.apActive ? 'Red de emergencia prendida' : 'Sin red',
      ap: c.apSsid || w?.apSsid || '', apSub: w?.apActive ? 'Prendida ahora' : null,
      hb: `Cada ${Math.round((parseInt(c.heartbeatIntervalMs, 10) || 30000) / 1000)} s`,
    });
  }).catch((e) => UX.toast(e.message, true));
  load();
  envSwitch(el.querySelector('#c-env'), load);
}

// Switch grande Local / Hosteado. El server prueba antes de cambiar: si falla,
// Brumexa sigue conectada donde estaba (ver lib/environments.js).
function envSwitch(box, onChange) {
  const { esc, get, post } = UX;
  const CLOUD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 0 1-.6-9A6 6 0 0 1 18 9.5a4.3 4.3 0 0 1-.5 8.5Z"/></svg>';
  const PC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2 20h20"/></svg>';
  const OPTS = [['local', 'Local', 'Esta compu, para probar', PC], ['hosted', 'Hosteado', 'Internet, el de todos los días', CLOUD]];
  let st = null, going = null, text = '', bad = false;
  const short = (u) => String(u || '').replace(/^https?:\/\//, '');

  function paint() {
    const on = st?.active;
    box.innerHTML = `<div class="env" role="group" aria-label="A qué servidor se conecta Brumexa">${OPTS.map(([k, name, sub, ico]) => `
        <button type="button" data-env="${k}" aria-pressed="${on === k}"${going || !st ? ' disabled' : ''}${going === k ? ' data-going' : ''}>
          <span class="env-ico">${ico}</span><span class="env-n">${name}</span><span class="env-s">${going === k ? 'Conectando…' : sub}</span>
        </button>`).join('')}</div>
      <p class="env-now">${!st ? '' : `Conectada a <span class="mono">${esc(short(st.current) || '—')}</span>${on === 'other' ? ' (otro servidor)' : ` · <a href="${esc(st[on].adminUrl)}" target="_blank" rel="noopener">Abrir el admin</a>`}`}</p>
      <p class="msg ${bad ? 'bad' : 'ok'}" role="status">${esc(text)}</p>`;
  }
  box.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-env]'); if (!b || going) return;
    going = b.dataset.env; bad = false;
    text = going === 'hosted' ? 'Si el servidor estaba dormido, puede tardar hasta un minuto.' : '';
    paint();
    let r; try { r = await post('/setup/environment', { target: going }); } catch { r = { ok: false, error: 'Brumexa no responde. Probá de nuevo.' }; }
    if (r.ok) { st = r; text = `Listo: Brumexa usa el servidor ${going === 'hosted' ? 'hosteado' : 'local'}.`; onChange(); }
    else { bad = true; text = r.error || 'No se pudo cambiar'; }
    going = null; paint();
  });
  paint();
  get('/setup/environment').then((s) => { st = s; paint(); }).catch(() => { bad = true; text = 'No se pudo leer a qué servidor está conectada.'; paint(); });
}

function cuenta(el) {
  const { esc, get, post, save, toast, info, grp, card, seg, wireSeg, head } = UX;
  el.innerHTML = `
    ${head('Cuenta', 'A qué servidor se conecta Brumexa y con qué nombre se presenta.', ['conexion', 'Conexión'])}
    ${grp('Entorno', card(`
      <div class="row"><span class="lbl">Se conecta a${info('Cada entorno guarda servidor, nombre y clave. Tocá uno para conectarte con ese. Producción es el de todos los días; Local es uno en tu red, para pruebas.', 'el entorno')}</span><div id="a-envs" class="mut" style="font-size:14px">…</div></div>
    `))}
    ${grp('Datos de conexión', card(`
      <div class="row"><label for="a-url" style="font-size:15px">Servidor</label><input id="a-url" class="inp mono" type="text" spellcheck="false" autocomplete="off" placeholder="http://servidor:4000"></div>
      <div class="row"><label for="a-id" style="font-size:15px">Nombre del equipo</label><input id="a-id" class="inp" type="text" spellcheck="false" autocomplete="off"></div>
      <div class="row"><span class="lbl">Clave del equipo${info('Con esta clave Brumexa se presenta ante el servidor. Nunca se muestra; si la cambiás, cambiala también en el panel de admin. Empieza con "brx_" y tiene 68 caracteres.', 'la clave del equipo')}</span>
        <span style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:flex-end"><span class="mut" id="a-key-st" style="font-size:14px">…</span><button type="button" class="btn sm" id="a-key-btn">Cambiar</button></span>
        <input id="a-key" class="inp mono" type="password" spellcheck="false" autocomplete="off" placeholder="brx_…" hidden style="flex-basis:100%;width:100%"></div>
    `))}
    <div class="btns"><button type="button" class="btn pri" id="a-save">Guardar y conectar</button><button type="button" class="btn" id="a-test">Probar conexión</button></div>
    <p class="msg" id="a-msg" role="status"></p>
    ${grp('Entornos guardados', card(`
      <div class="row"><label for="a-name" style="font-size:15px">Guardar estos datos como</label><span style="display:flex;gap:8px;flex-wrap:wrap"><input id="a-name" class="inp" type="text" placeholder="Ej. Local" maxlength="24" style="width:min(180px,100%)"><button type="button" class="btn sm" id="a-env-save">Guardar entorno</button></span></div>
      <div class="row" id="a-del-row" hidden><span class="lbl" id="a-del-lbl"></span><button type="button" class="btn sm out-red" id="a-del">Borrar</button></div>
    `))}`;

  let cfg = null, presets = [], selected = null, keyEdit = false, delAsk = false;
  const $ = (s) => el.querySelector(s);
  const same = (a, b) => a.ragApiUrl === b.ragApiUrl && a.deviceId === b.deviceId && a.apiKey === b.apiKey;
  const filled = () => presets.filter((p) => p.name || p.ragApiUrl || p.deviceId || p.apiKey);
  const inUse = () => ({ ragApiUrl: cfg.ragApiUrl || '', deviceId: cfg.deviceId || '', apiKey: cfg.apiKey || '' });
  const msg = (t, bad) => { const m = $('#a-msg'); m.textContent = t; m.className = `msg ${bad ? 'bad' : 'ok'}`; };
  function checkKey(k) { if (k && !/^brx_[0-9a-f]{64}$/i.test(k)) throw new Error(`La clave parece incompleta: tiene ${k.length} caracteres y deberían ser 68 (empieza con "brx_")`); }
  function fields() {
    const key = keyEdit && $('#a-key').value.trim() ? $('#a-key').value.trim() : (selected?.apiKey ?? cfg.apiKey ?? '');
    return { ragApiUrl: $('#a-url').value.trim(), deviceId: $('#a-id').value.trim(), apiKey: key };
  }
  function show(v) {
    $('#a-url').value = v.ragApiUrl || ''; $('#a-id').value = v.deviceId || '';
    keyEdit = false; $('#a-key').hidden = true; $('#a-key').value = ''; $('#a-key-btn').textContent = 'Cambiar';
    $('#a-key-st').textContent = v.apiKey ? 'Guardada' : 'Sin clave';
  }
  function renderEnvs() {
    const list = filled(), active = list.find((p) => same(p, inUse()));
    selected = active || null;
    $('#a-envs').innerHTML = list.length
      ? seg('a-seg', list.map((p) => [p.slot, p.name || '(sin nombre)']), active ? active.slot : '', 'Entorno')
      : 'Todavía no hay entornos guardados';
    if (list.length) wireSeg(el, 'a-seg', (slot) => use(presets.find((p) => String(p.slot) === slot)));
    $('#a-del-row').hidden = !active;
    if (active) { $('#a-del-lbl').textContent = `Entorno "${active.name}"`; $('#a-name').value = active.name; }
  }
  async function use(p) {
    try {
      if (!p.ragApiUrl || !p.deviceId || !p.apiKey) throw new Error('A ese entorno le faltan datos');
      const r = await post('/setup/config', { ragApiUrl: p.ragApiUrl, deviceId: p.deviceId, apiKey: p.apiKey });
      if (!r.ok) throw new Error(r.error);
      Object.assign(cfg, { ragApiUrl: p.ragApiUrl, deviceId: p.deviceId, apiKey: p.apiKey });
      show(p); renderEnvs(); msg(`Conectada con "${p.name}". Tocá "Probar conexión" para confirmar.`);
    } catch (e) { msg(e.message, true); renderEnvs(); }
  }

  (async () => {
    try {
      [cfg, { presets }] = await Promise.all([get('/setup/config'), get('/setup/creds-presets')]);
      show(inUse()); renderEnvs();
    } catch (e) { msg(`No se pudo cargar: ${e.message}`, true); }
  })();

  $('#a-key-btn').addEventListener('click', () => {
    keyEdit = !keyEdit; $('#a-key').hidden = !keyEdit; $('#a-key-btn').textContent = keyEdit ? 'Dejar la de antes' : 'Cambiar';
    if (keyEdit) $('#a-key').focus(); else $('#a-key').value = '';
  });
  $('#a-save').addEventListener('click', async (e) => {
    const b = e.currentTarget; b.disabled = true;
    try {
      const v = fields();
      if (!v.ragApiUrl || !v.deviceId || !v.apiKey) throw new Error('Faltan datos: servidor, nombre del equipo y clave');
      checkKey(v.apiKey);
      const r = await post('/setup/config', v); if (!r.ok) throw new Error(r.error);
      // Si estaba en un entorno, ese entorno queda con los datos nuevos.
      if (selected) { const res = await post('/setup/creds-presets', { slot: selected.slot, name: selected.name, ...v }); if (res.ok) Object.assign(selected, v); }
      Object.assign(cfg, v); show(v); renderEnvs(); msg('Guardado. Tocá "Probar conexión" para confirmar.');
    } catch (err) { msg(err.message, true); }
    b.disabled = false;
  });
  $('#a-test').addEventListener('click', async (e) => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Probando…';
    try {
      const auth = await post('/configuracion/force-auth'); if (!auth.ok) throw new Error(auth.error || 'Falló la autenticación');
      const tok = await post('/configuracion/force-token'); if (!tok.ok) throw new Error(tok.error || 'Falló el permiso para la sala de voz');
      msg(`Conectada${auth.status?.businessId ? ` · negocio ${auth.status.businessId}` : ''}`);
    } catch (err) { msg(err.message, true); }
    b.disabled = false; b.textContent = 'Probar conexión';
  });
  $('#a-env-save').addEventListener('click', async () => {
    try {
      const name = $('#a-name').value.trim(); if (!name) throw new Error('Ponele un nombre (ej. "Local")');
      const v = fields(); checkKey(v.apiKey);
      const slot = (presets.find((p) => p.name === name) || selected || presets.find((p) => !(p.name || p.ragApiUrl || p.deviceId || p.apiKey)))?.slot;
      if (!slot) throw new Error('Ya hay 3 entornos guardados: borrá uno primero');
      const r = await post('/setup/creds-presets', { slot, name, ...v }); if (!r.ok) throw new Error(r.error);
      Object.assign(presets.find((p) => p.slot === slot), { name, ...v });
      renderEnvs(); msg(`Entorno "${name}" guardado`);
    } catch (e) { msg(e.message, true); }
  });
  $('#a-del').addEventListener('click', async () => {
    if (!selected) return;
    if (!delAsk) { delAsk = true; $('#a-del').textContent = '¿Seguro? Tocá de nuevo'; setTimeout(() => { delAsk = false; $('#a-del').textContent = 'Borrar'; }, 4000); return; }
    delAsk = false;
    const name = selected.name;
    const r = await post('/setup/creds-presets', { slot: selected.slot, name: '', ragApiUrl: '', deviceId: '', apiKey: '' });
    if (!r.ok) return msg(r.error || 'No se pudo borrar', true);
    Object.assign(selected, { name: '', ragApiUrl: '', deviceId: '', apiKey: '' });
    $('#a-name').value = ''; $('#a-del').textContent = 'Borrar'; renderEnvs(); msg(`"${name}" borrado (la conexión en uso no cambia)`);
  });
}

function wifi(el) {
  const { esc, get, post, toast, grp, head } = UX;
  el.innerHTML = `
    ${head('Wi‑Fi', 'La red de tu casa o negocio. Desde acá la podés cambiar sin volver a la bienvenida.', ['conexion', 'Conexión'])}
    <div class="card wifi-card"><span class="wifi-ico">${WIFI_ICO}</span><span class="stack" style="display:flex;flex-direction:column;gap:2px;min-width:0"><span id="w-name" style="font-size:17px;font-weight:600">…</span><span id="w-sub" class="mut" style="font-size:14px"></span></span></div>
    ${grp('Cambiar de red', '<div class="card" id="w-list"><div class="row"><span class="mut">Buscando redes…</span></div></div>', '<button type="button" class="textlink" id="w-rescan">Buscar de nuevo</button>')}
    <p class="note">Al cambiar de red, Brumexa se reconecta y esta página se puede cortar unos segundos. Si no puede con la red nueva, vuelve sola a la anterior.</p>
    <p class="msg" id="w-msg" role="status"></p>
    <div class="btns"><button type="button" class="btn out-red" id="w-forget" hidden>Olvidar esta red</button></div>`;
  const $ = (s) => el.querySelector(s);
  let nets = [], open = null, poll = null;
  UX.onLeave(() => clearInterval(poll));
  const msg = (t, bad) => { $('#w-msg').textContent = t; $('#w-msg').className = `msg ${bad ? 'bad' : 'ok'}`; };

  async function status() {
    const s = await get('/wifi/status');
    if (!s.available) { $('#w-name').textContent = 'No disponible en este equipo'; $('#w-sub').textContent = ''; return; }
    if (s.connectedSSID) { $('#w-name').textContent = s.connectedSSID; $('#w-sub').textContent = `Conectada · señal ${sigWord(s.signal).toLowerCase()}${s.ipAddress ? ` · IP ${s.ipAddress}` : ''}`; }
    else if (s.apActive) { $('#w-name').textContent = 'Sin Wi‑Fi'; $('#w-sub').textContent = `Red de emergencia prendida: ${s.apSsid || ''}`; }
    else { $('#w-name').textContent = 'Sin Wi‑Fi'; $('#w-sub').textContent = 'Todavía no hay una red'; }
    $('#w-forget').hidden = !(s.connectedSSID || (s.apActive && s.lastKnownSSID));
  }
  function render() {
    const list = [...nets, { ssid: '', other: true }];
    $('#w-list').innerHTML = list.map((n, i) => {
      const id = n.other ? '__otra' : n.ssid, isOpen = open === id;
      const lock = n.security && n.security !== 'open' && n.security !== '--';
      return `<div style="${i ? 'border-top:1px solid var(--line)' : ''}" data-ssid="${esc(id)}">
        <button type="button" class="row link" data-pick style="border:0" aria-expanded="${isOpen}"><span>${n.other ? 'Otra red…' : esc(n.ssid)}</span>
          <span class="val">${n.other ? '' : `${lock ? '' : 'Abierta · '}${sigWord(n.signal)}${sigBars(n.signal)}`}</span></button>
        ${isOpen ? `<div class="row" style="border-top:0;padding-top:0">
          ${n.other ? `<label class="sr" for="w-ssid">Nombre de la red</label><input id="w-ssid" class="inp" type="text" placeholder="Nombre exacto de la red" autocomplete="off" spellcheck="false">` : ''}
          <label class="sr" for="w-pass">Clave</label><input id="w-pass" class="inp" type="password" placeholder="Clave del Wi‑Fi" autocomplete="off">
          <span class="btns"><button type="button" class="btn pri" data-connect>Conectar</button><button type="button" class="btn" data-pick>Cancelar</button></span></div>` : ''}
      </div>`;
    }).join('');
    const f = $('#w-ssid') || $('#w-pass'); f?.focus();
  }
  async function scan() {
    $('#w-rescan').disabled = true;
    try { const r = await get('/wifi/scan'); nets = r.networks || []; render(); }
    catch { $('#w-list').innerHTML = '<div class="row"><span class="mut">No se pudieron buscar redes.</span></div>'; }
    $('#w-rescan').disabled = false;
  }
  $('#w-list').addEventListener('click', async (e) => {
    const box = e.target.closest('[data-ssid]'); if (!box) return;
    if (e.target.closest('[data-pick]')) { open = open === box.dataset.ssid ? null : box.dataset.ssid; render(); return; }
    if (!e.target.closest('[data-connect]')) return;
    const ssid = box.dataset.ssid === '__otra' ? ($('#w-ssid')?.value || '').trim() : box.dataset.ssid;
    const password = $('#w-pass')?.value || '';
    if (!ssid) return $('#w-ssid')?.focus();
    const b = e.target.closest('[data-connect]'); b.disabled = true; b.textContent = 'Conectando…';
    msg(`Conectando a "${ssid}"…`);
    let r; try { r = await post('/wifi/connect', { ssid, password }); } catch (err) { r = { ok: false, error: err.message }; }
    if (!r.ok) { msg(r.error || 'No se pudo iniciar la conexión', true); b.disabled = false; b.textContent = 'Conectar'; return; }
    const t0 = Date.now();
    clearInterval(poll);
    // Mientras cambia de red, un pedido que falla no es un error: se sigue esperando.
    poll = setInterval(async () => {
      try {
        const s = await get('/wifi/connect/status');
        if (s.status === 'connected') { clearInterval(poll); msg(`Conectada a "${s.ssid}"${s.ip ? ` · IP ${s.ip}` : ''}`); open = null; render(); status(); }
        else if (s.status === 'error') { clearInterval(poll); msg(s.error || 'No se pudo conectar', true); render(); }
        else if (Date.now() - t0 > 35000) { clearInterval(poll); msg('No se pudo conectar. Revisá la clave y probá de nuevo.', true); render(); }
      } catch { /* cambiando de red */ }
    }, 2000);
  });
  $('#w-rescan').addEventListener('click', scan);
  let forgetAsk = false;
  $('#w-forget').addEventListener('click', async () => {
    const b = $('#w-forget');
    if (!forgetAsk) { forgetAsk = true; b.textContent = '¿Seguro? Brumexa prende su red de emergencia'; setTimeout(() => { forgetAsk = false; b.textContent = 'Olvidar esta red'; }, 5000); return; }
    let ap = { apSsid: '', apIp: '10.42.0.1' };
    try { const s = await get('/wifi/status'); ap = { apSsid: s.apSsid || '', apIp: s.apIp || ap.apIp }; } catch { /* nada */ }
    post('/wifi/forget').catch(() => {});
    msg(`Red olvidada. Conectate a "${ap.apSsid}" y entrá a http://${ap.apIp}:3000 para elegir otra.`);
    b.hidden = true;
  });
  status().catch(() => {}); scan();
}

function emergencia(el) {
  const { get, post, toast, info, card, head } = UX;
  el.innerHTML = `
    ${head('Red de emergencia', 'Si Brumexa se queda sin Wi‑Fi, prende esta red para que entres desde el celu y la arregles.', ['conexion', 'Conexión'])}
    ${card(`
      <div class="row"><label for="e-n" style="font-size:15px">Nombre de la red</label><input id="e-n" class="inp" type="text" maxlength="29" autocomplete="off" spellcheck="false"></div>
      <div class="row"><span class="lbl"><label for="e-p">Clave</label>${info('Entre 8 y 63 caracteres. Vacía vuelve a la clave de fábrica.', 'la clave')}</span><span style="display:flex;align-items:center;gap:8px"><input id="e-p" class="inp" type="password" maxlength="63" autocomplete="off" spellcheck="false"><button type="button" class="textlink" id="e-show" style="text-decoration:none">Ver</button></span></div>
      <div class="row"><span style="font-size:15px">Ahora</span><span class="val"><span class="dot" id="e-dot"></span><span id="e-now">…</span></span></div>
      <div class="row"><span class="lbl">QR para conectarse${info('Escanealo con el celu para unirte a la red de emergencia sin tipear la clave.', 'el QR')}</span><button type="button" class="btn sm" id="e-qr-btn">Ver QR</button><img id="e-qr" class="qr" alt="QR de la red de emergencia" hidden style="flex-basis:auto"></div>
    `)}
    <div class="btns"><button type="button" class="btn pri" id="e-save">Guardar</button></div>
    <p class="msg" id="e-msg" role="status"></p>`;
  const $ = (s) => el.querySelector(s);
  const msg = (t, bad) => { $('#e-msg').textContent = t; $('#e-msg').className = `msg ${bad ? 'bad' : 'ok'}`; };
  Promise.all([get('/setup/config'), get('/wifi/status').catch(() => null), get('/config').catch(() => null)]).then(([c, w, c2]) => {
    $('#e-n').value = c.apSsid || c2?.server?.hostname || '';
    $('#e-p').value = c.apPass || '';
    $('#e-dot').className = `dot ${w?.apActive ? 'on' : ''}`;
    $('#e-now').textContent = w?.apActive ? 'Prendida' : w?.connectedSSID ? 'Apagada · hay Wi‑Fi' : 'Apagada';
  }).catch((e) => msg(e.message, true));
  $('#e-show').addEventListener('click', () => { const p = $('#e-p'); const show = p.type === 'password'; p.type = show ? 'text' : 'password'; $('#e-show').textContent = show ? 'Ocultar' : 'Ver'; });
  $('#e-qr-btn').addEventListener('click', () => { const img = $('#e-qr'); img.hidden = !img.hidden; if (!img.hidden) img.src = `/wifi/ap-qr?t=${Date.now()}`; $('#e-qr-btn').textContent = img.hidden ? 'Ver QR' : 'Ocultar'; });
  $('#e-save').addEventListener('click', async (e) => {
    const b = e.currentTarget, name = $('#e-n').value.trim(), pass = $('#e-p').value.trim();
    if (pass && (pass.length < 8 || pass.length > 63)) return msg('La clave tiene que tener entre 8 y 63 caracteres.', true);
    b.disabled = true;
    try {
      const d = await post('/setup/config', { apSsid: name, apPass: pass });
      if (!d.ok || (d.apSsid && !d.apSsid.ok) || (d.apPass && !d.apPass.ok)) throw new Error(d.apPass?.error || d.apSsid?.error || d.error || 'No se pudo guardar');
      if (d.apSsid?.base) $('#e-n').value = d.apSsid.base;
      if (d.apPass?.pass) $('#e-p').value = d.apPass.pass;
      const deferred = d.apSsid?.deferredWhileApActive || d.apPass?.deferredWhileApActive;
      msg(deferred ? 'Guardado. La red sigue con los datos viejos para no cortarte; se aplica la próxima vez que se prenda.' : 'Guardado. Se usa la próxima vez que se prenda.');
    } catch (err) { msg(err.message, true); }
    b.disabled = false;
  });
}

function aviso(el) {
  const { get, save, toast, card, range, wireRange, head } = UX;
  el.innerHTML = `
    ${head('Aviso al admin', 'Brumexa le avisa al panel de admin, cada tanto, que sigue en línea.', ['conexion', 'Conexión'])}
    ${card(range({ id: 'h-b', label: 'Avisar cada', min: 10, max: 300, step: 10, value: 30, fmt: (v) => `${v} s`, infoText: 'Cada cuánto Brumexa le avisa al panel de admin que sigue en línea. Más seguido: el panel se entera antes si se apaga.' }))}
    <p class="note">Se aplica al instante.</p>`;
  get('/setup/config').then((c) => { const v = Math.round((parseInt(c.heartbeatIntervalMs, 10) || 30000) / 1000); el.querySelector('#h-b').value = v; el.querySelector('#h-b-v').textContent = `${v} s`; }).catch(() => {});
  wireRange(el, 'h-b', (v) => `${v} s`, (v) => save({ heartbeatIntervalMs: Math.round(parseFloat(v) * 1000) }));
}
})();
