'use strict';

(function () {

// Conexión: conexiones guardadas (servidor + equipo), Wi‑Fi, red de emergencia y aviso al admin.
// La clave del equipo nunca se muestra: solo se reemplaza.
UX.view('conexion', {
  title: 'Conexión',
  mount(el, [sub, arg]) {
    const SUBS = { cuenta, wifi, emergencia, aviso };
    if (SUBS[sub]) return SUBS[sub](el, arg);
    return main(el);
  },
});

const WIFI_ICO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1" fill="currentColor"/></svg>';
const sigBars = (s) => { const b = s == null ? 0 : s >= 67 ? 3 : s >= 34 ? 2 : 1; return `<svg class="sig" viewBox="0 0 18 14" aria-hidden="true"><rect x="1" y="9" width="4" height="5" rx="1" fill="${b >= 1 ? 'var(--ink)' : 'var(--idle)'}"/><rect x="7" y="5" width="4" height="9" rx="1" fill="${b >= 2 ? 'var(--ink)' : 'var(--idle)'}"/><rect x="13" y="1" width="4" height="13" rx="1" fill="${b >= 3 ? 'var(--ink)' : 'var(--idle)'}"/></svg>`; };
const sigWord = (s) => (s == null ? '' : s >= 67 ? 'Buena' : s >= 34 ? 'Media' : 'Débil');

function main(el) {
  const { esc, get, linkRow, head } = UX;
  el.innerHTML = `${head('Conexión')}<div id="c-conns"></div><div class="card" id="c-list"></div>`;
  const list = el.querySelector('#c-list');
  const paint = (v = {}) => {
    list.innerHTML = `
      ${linkRow('#/conexion/wifi', 'Wi‑Fi', v.wifiSub || 'La red de tu casa o negocio', esc(v.wifi ?? '…'))}
      ${linkRow('#/conexion/emergencia', 'Red de emergencia', v.apSub || 'Se prende sola si se queda sin Wi‑Fi', esc(v.ap ?? '…'))}
      ${linkRow('#/conexion/aviso', 'Aviso al admin', 'Para que el panel sepa que está en línea', esc(v.hb ?? '…'))}`;
  };
  paint();
  Promise.all([get('/setup/config'), get('/wifi/status').catch(() => null)]).then(([c, w]) => paint({
    wifi: w?.connectedSSID || '—', wifiSub: w?.connectedSSID ? `Señal ${sigWord(w.signal).toLowerCase() || '—'}` : w?.apActive ? 'Red de emergencia prendida' : 'Sin red',
    ap: c.apSsid || w?.apSsid || '', apSub: w?.apActive ? 'Prendida ahora' : null,
    hb: `Cada ${Math.round((parseInt(c.heartbeatIntervalMs, 10) || 30000) / 1000)} s`,
  })).catch((e) => UX.toast(e.message, true));
  connections(el.querySelector('#c-conns'));
}

const NO_ANSWER = 'Brumexa no responde. Probá de nuevo.';
const SLOW = 'Conectando… Si el servidor estaba dormido, puede tardar hasta un minuto.';
// Pedido a /setup/connections que siempre vuelve con { ok, error }.
const ask = (url, body) => UX.post(url, body).catch(() => ({ ok: false, error: NO_ANSWER }));

// Lista de conexiones guardadas: se toca una y Brumexa pasa a usar esa. El
// server prueba antes de cambiar (ver lib/connections.js).
function connections(box) {
  const { esc, get, grp } = UX;
  let data = null, going = null, text = '', bad = false;

  const row = (c) => `<div class="row conn">
      <button type="button" class="conn-pick" role="radio" aria-checked="${c.active ? 'true' : 'false'}" data-slot="${c.slot}"${going ? ' disabled' : ''}>
        <span class="conn-dot"></span><span class="stack"><span>${esc(c.name)}</span><span>${going === c.slot ? 'Conectando…' : esc(c.url.replace(/^https?:\/\//, '') || 'Sin servidor')}</span></span>
      </button>
      <a class="btn sm" href="#/conexion/cuenta/${c.slot || 'actual'}" aria-label="Editar ${esc(c.name)}">Editar</a></div>`;
  function paint() {
    const rows = !data ? [] : [...(data.current.saved || !data.current.url ? [] : [{ slot: 0, name: data.current.suggestedName, url: data.current.url, active: true }]), ...data.connections];
    box.innerHTML = grp('Se conecta a', `<div class="card"><div role="radiogroup" aria-label="Conexión en uso">${data ? rows.map(row).join('') : '<div class="row"><span class="mut">…</span></div>'}</div>
        <a class="row link" href="#/conexion/cuenta/nueva"><span class="stack"><span>+ Agregar conexión</span></span></a></div>
      <p class="msg conn-msg ${bad ? 'bad' : 'ok'}" role="status">${esc(text)}</p>`);
  }
  const load = () => get('/setup/connections').then((d) => { data = d; });

  box.addEventListener('click', async (e) => {
    const b = e.target.closest('.conn-pick'); if (!b || going || b.getAttribute('aria-checked') === 'true') return;
    going = Number(b.dataset.slot); bad = false; text = SLOW; paint();
    const name = data.connections.find((c) => c.slot === going)?.name;
    const r = await ask('/setup/connections/use', { slot: going });
    bad = !r.ok; text = r.ok ? `Listo: ahora usa "${name}".` : r.error || 'No se pudo cambiar';
    going = null;
    await load().catch(() => {});
    paint();
  });
  paint();
  load().then(paint).catch(() => { bad = true; text = 'No se pudieron leer las conexiones.'; paint(); });
}

// Alta y edición de una conexión: #/conexion/cuenta/nueva, /N (guardada) o
// /actual (la que está en uso; también #/conexion/cuenta a secas).
function cuenta(el, which = 'actual') {
  const { esc, get, post, toast, info, grp, card, head } = UX;
  const isNew = which === 'nueva';
  el.innerHTML = head(isNew ? 'Nueva conexión' : 'Editar conexión', 'A qué servidor se conecta Brumexa y con qué nombre se presenta.', ['conexion', 'Conexión']);
  const body = document.createElement('div'); body.className = 'grp'; body.style.gap = '24px'; el.appendChild(body);

  get('/setup/connections').then((data) => {
    const cur = data.current;
    let slot = isNew ? null : which === 'actual' ? data.connections.find((c) => c.active)?.slot ?? null : Number(which);
    const conn = slot ? data.connections.find((c) => c.slot === slot) : null;
    if (slot && !conn) { body.innerHTML = '<p class="msg bad">Esa conexión ya no existe.</p>'; return; }
    const v = conn || (isNew ? { name: '', url: '', deviceId: cur.deviceId, hasKey: false } : { name: cur.suggestedName, url: cur.url, deviceId: cur.deviceId, hasKey: cur.hasKey });
    const inUse = isNew ? false : conn ? conn.active : true;

    body.innerHTML = `${card(`
      <div class="row"><label for="a-name" style="font-size:15px">Nombre</label><input id="a-name" class="inp" type="text" maxlength="24" autocomplete="off" placeholder="Ej. Hosteado" value="${esc(v.name)}"></div>
      <div class="row"><label for="a-url" style="font-size:15px">Servidor</label><input id="a-url" class="inp mono conn-url" type="url" spellcheck="false" autocomplete="off" placeholder="https://servidor" value="${esc(v.url)}">
        ${data.thisComputer ? `<span class="conn-hint">¿Corre en esta compu? <button type="button" class="textlink" id="a-here">Usar ${esc(data.thisComputer.replace('http://', ''))}</button></span>` : ''}</div>
      <div class="row"><label for="a-id" style="font-size:15px">Nombre del equipo</label><input id="a-id" class="inp" type="text" spellcheck="false" autocomplete="off" value="${esc(v.deviceId)}"></div>
      <div class="row"><span class="lbl"><label for="a-key">Clave del equipo</label>${info('Se genera en el admin de ese servidor: Dispositivos → tu equipo → Credenciales y provisión. Cada servidor tiene la suya. Empieza con "brx_" y tiene 68 caracteres. Una vez guardada, no se muestra más.', 'la clave del equipo')}</span>
        <input id="a-key" class="inp mono" type="password" spellcheck="false" autocomplete="off" placeholder="${v.hasKey ? 'Guardada (sin cambios)' : 'brx_…'}"></div>`)}
      <div class="btns">${inUse
        ? '<button type="button" class="btn pri" id="a-save">Guardar</button>'
        : '<button type="button" class="btn pri" id="a-connect">Guardar y usar esta</button><button type="button" class="btn" id="a-save">Solo guardar</button>'}<button type="button" class="btn" id="a-test">Probar conexión</button>
        ${conn && !inUse ? '<button type="button" class="btn out-red" id="a-del">Borrar</button>' : ''}</div>
      <p class="msg" id="a-msg" role="status"></p>`;

    const $ = (s) => body.querySelector(s);
    const msg = (t, bad) => { const m = $('#a-msg'); m.textContent = t; m.className = `msg ${bad ? 'bad' : 'ok'}`; };
    const lock = (on) => body.querySelectorAll('button, input').forEach((x) => { x.disabled = on; });
    // Si mientras tanto te fuiste a otra pantalla, no te trae de vuelta.
    const done = (t) => { toast(t); if (el.isConnected) location.hash = '#/conexion'; };

    const form = () => ({ slot, fromCurrent: inUse && !slot, name: $('#a-name').value.trim(), url: $('#a-url').value.trim(), deviceId: $('#a-id').value.trim(), apiKey: $('#a-key').value.trim() });

    async function save(connect) {
      lock(true); msg(connect || inUse ? SLOW : '');
      try {
        const data = form(), name = data.name;
        const r = await ask('/setup/connections', data);
        if (!r.ok) throw new Error(r.error || 'No se pudo guardar');
        slot = r.slot;   // si después no conecta, reintentar no crea otra
        if (connect) {
          const u = await ask('/setup/connections/use', { slot });
          if (!u.ok) throw new Error(`Quedó guardada, pero no se pudo conectar. ${u.error || ''}`);
        }
        done(connect ? `Ahora usa "${name}"` : `"${name}" guardada`);
      } catch (e) { msg(e.message, true); }
      lock(false);
    }
    $('#a-save').addEventListener('click', () => save(false));
    $('#a-connect')?.addEventListener('click', () => save(true));
    $('#a-here')?.addEventListener('click', () => { $('#a-url').value = data.thisComputer; });
    // Prueba lo que está escrito, sin guardarlo. La sala de voz solo se puede
    // probar con los datos que Brumexa ya está usando.
    $('#a-test').addEventListener('click', async () => {
      lock(true); msg(SLOW);
      try {
        const r = await ask('/setup/connections/test', form()); if (!r.ok) throw new Error(r.error || 'No se pudo probar');
        if (!r.inUse) { msg(`Funciona: el servidor aceptó estos datos. Todavía no están guardados: tocá "${$('#a-connect') ? 'Guardar y usar esta' : 'Guardar'}".`); lock(false); return; }
        const tok = await post('/configuracion/force-token'); if (!tok.ok) throw new Error(tok.error || 'Falló el permiso para la sala de voz');
        msg('Conectada: el servidor y la sala de voz responden.');
      } catch (e) { msg(e instanceof TypeError ? NO_ANSWER : e.message, true); }
      lock(false);
    });
    let sure = false;
    $('#a-del')?.addEventListener('click', async (e) => {
      const b = e.currentTarget;
      if (!sure) { sure = true; b.textContent = '¿Seguro? Tocá de nuevo'; setTimeout(() => { sure = false; b.textContent = 'Borrar'; }, 4000); return; }
      const r = await ask('/setup/connections/remove', { slot });
      if (r.ok) done(`"${v.name}" borrada`); else msg(r.error || 'No se pudo borrar', true);
    });
  }).catch(() => { body.innerHTML = '<p class="msg bad">No se pudieron leer las conexiones.</p>'; });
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
