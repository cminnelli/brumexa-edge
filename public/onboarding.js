'use strict';
// Onboarding: esta página NO lleva su propia secuencia — muestra la etapa que
// dice la Pi (GET /onboarding/state). Solo elige red/contraseña localmente.

const $ = (id) => document.getElementById(id);
const screens = document.querySelectorAll('.screen');
const KEY = 'brumexa-onboarding';   // lo que hace falta para retomar tras el corte del AP

let state = null;          // último /onboarding/state
let local = 'intro';       // sub-pantalla mientras se configura
let selected = null;       // { ssid, open }
let fails = 0;             // polls fallidos seguidos
let lostSince = 0;
let started = false;       // ya tocó "Empezar" (o es reconexión)
let sawSession = false;    // esta página vio un onboarding en curso (para mostrar el final y no el selector)
let goingProd = false;     // tocó "Onboarding real": Brumexa va a cortar el Wi-Fi

const saved = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };
const save  = (o) => { try { localStorage.setItem(KEY, JSON.stringify({ ...saved(), ...o })); } catch {} };

function show(name, fx) {
  screens.forEach(s => s.classList.toggle('on', s.dataset.screen === name));
  $('orb').dataset.fx = fx || 'waiting';
}
function fill(cls, text) { document.querySelectorAll(cls).forEach(el => { el.textContent = text || ''; }); }

// ─── Render a partir de la etapa ─────────────────────────────────────────────
const CONFIG_STAGES = ['WELCOME', 'WAITING', 'CONFIGURING'];
function render() {
  if (!state) return;
  const s = state;
  fill('.v-ssid', s.ssid || selected?.ssid);
  fill('.v-ap', s.ap?.ssid || saved().ap);
  if (s.ap?.address) fill('.v-url', s.ap.address);

  const banner = $('banner');
  if (s.simulated) { banner.hidden = false; banner.textContent = `Simulación: ${s.stage}`; }
  else if (s.dev && s.active) { banner.hidden = false; banner.innerHTML = 'Modo dev: recorrido simulado, no toca el Wi-Fi <button id="btn-dev-stop">Terminar</button>'; $('btn-dev-stop').onclick = devStop; }
  else if (s.paused && s.active) { banner.hidden = false; banner.innerHTML = `Onboarding real <button id="btn-cancel">Cancelar y volver a ${esc(s.paused)}</button>`; $('btn-cancel').onclick = prodCancel; }
  else banner.hidden = true;
  if (s.active) sawSession = true;

  // Brumexa ya configurada y en su Wi-Fi: elegir modo (dev simulado / prod real).
  if (!s.active && s.completed && !s.ap?.active && !sawSession) {
    if (!['mode', 'prod-confirm', 'prod-go'].includes(local)) local = 'mode';
    fill('.v-ap', s.ap?.ssid);
    return show(local, 'waiting');
  }

  // Ya configurada pero sin red (AP de recuperación): reconectar, sin bienvenida.
  const reconnecting = s.stage === 'COMPLETED' && s.ap?.active && !s.simulated;
  if ((CONFIG_STAGES.includes(s.stage) && s.active) || reconnecting) {
    const fx = s.stage === 'WELCOME' ? 'welcome' : (local === 'intro' ? 'waiting' : 'configuring');
    if (local === 'intro' && (started || reconnecting || s.mode === 'reconnect')) { local = 'networks'; if (!scannedOnce) scan(); }
    show(local, fx);
    return;
  }
  switch (s.stage) {
    case 'CONNECTING':
    case 'VERIFYING':    return show('connecting', 'connecting');
    case 'SUCCESS':      return show('success', 'success');
    case 'INITIALIZING':
      $('init-detail').hidden = !s.detail;
      $('init-detail').textContent = DETAIL[s.detail] || s.detail || '';
      return show('initializing', 'initializing');
    case 'ERROR':
      if (!['password', 'networks', 'manual'].includes(local)) openPassword(s.ssid ? { ssid: s.ssid, open: false } : null);
      showError(s.error);
      return show(local, 'error');
    case 'COMPLETED':
    default:
      save({ pending: false });
      $('done-ready').hidden = !!s.missingData;
      $('done-missing').hidden = !s.missingData;
      $('done-example').hidden = !!s.missingData;
      return show('done', 'done');
  }
}
const DETAIL = {
  not_provisioned: 'A esta Brumexa le faltan sus credenciales de fábrica. Avisale a quien te la vendió.',
  api_down: 'Todavía no llego a mis servicios. Sigo intentando.',
  auth_failed: 'Mis servicios no me reconocen todavía. Sigo intentando.',
};
function showError(err) {
  const el = $('pw-error');
  el.hidden = !err;
  el.textContent = err ? err.message : '';
}

// ─── Redes ───────────────────────────────────────────────────────────────────
function bars(signal) {
  const n = signal >= 75 ? 4 : signal >= 50 ? 3 : signal >= 25 ? 2 : 1;
  return `<span class="bars">${[1, 2, 3, 4].map(i => `<i class="${i <= n ? 'on' : ''}"></i>`).join('')}</span>`;
}
const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Lista al instante (/wifi/scan/quick devuelve lo que ya sabe) y, mientras
// la Pi termina un escaneo de fondo, la animación de "buscando" y una nueva
// consulta cada 1,5 s hasta que llega la lista fresca.
let scannedOnce = false, scanTimer = null, lastListKey = '';
function renderNets(networks) {
  const key = networks.map(n => `${n.ssid}|${Math.round(n.signal / 25)}`).join(',');
  if (key === lastListKey) return;                     // sin cambios: no redibujar (no parpadea)
  lastListKey = key;
  const list = $('net-list');
  list.innerHTML = '';
  for (const n of networks) {
    const open = !n.security || n.security === 'open' || n.security === '--';
    const li = document.createElement('li');
    li.innerHTML = `${bars(n.signal)}<span class="net-name">${esc(n.ssid)}</span><span class="net-lock">${open ? 'abierta' : ''}</span>`;
    li.onclick = () => openPassword({ ssid: n.ssid, open });
    list.appendChild(li);
  }
}
function setScanning(on, count) {
  $('net-scan').hidden = !on;
  $('net-scan-txt').textContent = count ? 'Buscando más redes…' : 'Buscando redes cerca…';
  $('btn-rescan').disabled = on;
  $('net-status').hidden = on || count > 0;
  $('net-status').textContent = 'No encontré redes. Probá actualizar, o escribila a mano.';
}
async function scan(force = false) {
  scannedOnce = true;
  clearTimeout(scanTimer);
  if (force) setScanning(true, $('net-list').children.length);
  try {
    const r = await fetch(`/wifi/scan/quick${force ? '?force=1' : ''}`, { cache: 'no-store' }).then(x => x.json());
    const nets = r.networks || [];
    renderNets(nets);
    setScanning(!!r.scanning, nets.length);
    if (r.scanning) scanTimer = setTimeout(() => scan(false), 1500);
  } catch {
    setScanning(false, $('net-list').children.length);
    if (!$('net-list').children.length) { $('net-status').hidden = false; $('net-status').textContent = 'No pude buscar redes. Probá de nuevo.'; }
  }
}

function openPassword(net) {
  if (!net) { go('networks'); return; }
  selected = net;
  $('pw-ssid').textContent = net.ssid;
  $('pw-title').textContent = net.ssid;
  $('pw-hint').hidden = false;
  showError(null);
  go('password');
  if (!net.open) setTimeout(() => $('inp-pass').focus(), 300);
}

function go(name) {
  local = name;
  started = true;
  if (name === 'networks' && !$('net-list').children.length) scan();
  render();
}

// ─── Conectar ────────────────────────────────────────────────────────────────
async function connect() {
  if (!selected) return go('networks');
  const password = $('inp-pass').value;
  if (!selected.open && password.length < 8) { showError({ message: 'La contraseña de un Wi-Fi tiene al menos 8 caracteres.' }); return; }
  $('btn-connect').disabled = true;
  save({ pending: true, hostname: state?.hostname, ap: state?.ap?.ssid, port: location.port || '3000', ssid: selected.ssid });
  // "Intentando conectarme…" YA: la Pi baja su red enseguida y la respuesta
  // muchas veces no llega (antes la pantalla no cambiaba nunca).
  const before = state;
  state = { ...state, stage: 'CONNECTING', ssid: selected.ssid, error: null }; render();
  try {
    const r = await fetch('/wifi/connect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ssid: selected.ssid, password }),
    }).then(x => x.json());
    if (!r.ok) { state = before; render(); showError({ message: r.error || 'No pude empezar a conectarme.' }); }
  } catch {
    // La Pi pudo bajar el AP antes de responder: el polling sigue.
  }
  $('btn-connect').disabled = false;
}

// ─── Modos ───────────────────────────────────────────────────────────────────
async function devStart() {
  const r = await fetch('/onboarding/dev/start', { method: 'POST' }).then(x => x.json()).catch(() => null);
  if (r && r.ok) { local = 'intro'; started = false; poll.now(); }
}
async function devStop() {
  await fetch('/onboarding/dev/stop', { method: 'POST' }).catch(() => {});
  sawSession = false; local = 'mode';
}
async function prodStart() {
  goingProd = true;
  save({ pending: false, hostname: state?.hostname, ap: state?.ap?.ssid, port: location.port || '3000' });
  await fetch('/onboarding/prod/start', { method: 'POST' }).catch(() => {});
  local = 'prod-go';
  show('prod-go', 'waiting');
}
async function prodCancel() {
  if (!confirm('Brumexa va a volver a su Wi-Fi de siempre y este celular se va a desconectar de ella. ¿Seguimos?')) return;
  await fetch('/onboarding/prod/cancel', { method: 'POST' }).catch(() => {});
}

// ─── Polling + corte del AP ──────────────────────────────────────────────────
// Al conectar, la Pi apaga el AP (un solo radio): el celular pierde esta
// página. Si falla, el AP vuelve y esta misma URL responde de nuevo. Si sale
// bien, el celular vuelve a su Wi-Fi y la Pi se encuentra por <hostname>.local.
async function fetchState() {
  const sv = saved();
  const urls = ['/onboarding/state'];
  if (fails > 1 && sv.pending && sv.hostname) urls.push(`http://${sv.hostname}.local:${sv.port || 3000}/onboarding/state`);
  for (const url of urls) {
    try {
      const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined });
      if (r.ok) return { data: await r.json(), remote: url !== urls[0] };
    } catch {}
  }
  return null;
}

async function poll() {
  const got = await fetchState();
  if (got) {
    fails = 0; lostSince = 0;
    state = got.data;
    if (goingProd && state.active && !state.dev) goingProd = false;   // ya en el AP: sigue el onboarding
    if (got.remote) { const sv = saved(); setLinks(`http://${sv.hostname}.local:${sv.port || 3000}`); }
    render();
  } else {
    fails++;
    if (!lostSince) lostSince = Date.now();
    const sv = saved();
    if (goingProd) { show('prod-go', 'waiting'); setTimeout(poll, 1000); return; }
    if (sv.pending && fails > 1) {
      show('handoff', 'connecting');
      const late = Date.now() - lostSince > 45000;
      $('handoff-wait').hidden = late;
      $('handoff-late').hidden = !late;
      if (sv.hostname) setLinks(`http://${sv.hostname}.local:${sv.port || 3000}`);
    }
  }
  setTimeout(poll, 1000);
}
poll.now = () => fetchState().then(g => { if (g) { state = g.data; render(); } });

function setLinks(base) {
  $('handoff-config').href = `${base}/`;
  $('done-config').href = `${base}/configuracion`;
}

setInterval(() => {
  if (document.visibilityState === 'visible') fetch('/onboarding/presence', { method: 'POST' }).catch(() => {});
}, 5000);
fetch('/onboarding/presence', { method: 'POST' }).catch(() => {});

// ─── Eventos ─────────────────────────────────────────────────────────────────
document.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => go(b.dataset.go)));
$('btn-mode-dev').onclick = devStart;
$('btn-mode-prod').onclick = () => { local = 'prod-confirm'; render(); };
$('btn-prod-go').onclick = prodStart;
$('btn-prod-back').onclick = () => { local = 'mode'; render(); };
$('btn-rescan').onclick = () => scan(true);
$('btn-connect').onclick = connect;
$('inp-pass').addEventListener('keydown', e => { if (e.key === 'Enter') connect(); });
$('btn-eye').onclick = () => {
  const p = $('inp-pass');
  p.type = p.type === 'password' ? 'text' : 'password';
  $('btn-eye').textContent = p.type === 'password' ? 'Ver' : 'Ocultar';
};
$('btn-manual-next').onclick = () => {
  const ssid = $('inp-ssid').value.trim();
  if (ssid) openPassword({ ssid, open: false });
};
setLinks(`${location.protocol}//${location.host}`);
poll();
