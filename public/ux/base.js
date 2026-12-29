'use strict';

// Núcleo de la web de Brumexa: helpers chicos + router por hash.
//   UX.view(name, { title?, mount(el, args) → cleanup? })   registra una pantalla
//   UX.get(url) / UX.post(url, body)                         fetch JSON
//   UX.save(body)                                            POST /setup/config
//   UX.toast(text, bad?)                                     aviso abajo
//   UX.every(ms, fn)                                         intervalo que la pantalla corta al salir
// Rutas: #/inicio, #/voz, #/luz, #/conexion[/sub], #/sistema[/sub[/tab]].
(function () {
  const views = {};
  const NAV = [['inicio', 'Inicio'], ['voz', 'Voz'], ['luz', 'Luz'], ['conexion', 'Conexión'], ['sistema', 'Sistema']];
  let cleanups = [];

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const json = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { ok: r.ok, raw: t }; } };
  const get = (url) => fetch(url, { cache: 'no-store' }).then((r) => { if (!r.ok && r.status !== 409) throw new Error(`HTTP ${r.status}`); return json(r); });
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then(json);
  const save = (body) => post('/setup/config', body).then((r) => { if (!r.ok) throw new Error(r.error || 'No se pudo guardar'); return r; });
  // /panel/status compartido entre el chip del header y la pantalla abierta.
  let stCache = null, stAt = 0, stP = null;
  function panelStatus() {
    if (stCache && Date.now() - stAt < 2500) return Promise.resolve(stCache);
    if (!stP) stP = get('/panel/status').then((s) => { stCache = s; stAt = Date.now(); stP = null; return s; }, (e) => { stP = null; throw e; });
    return stP;
  }

  let toastT = null;
  function toast(text, bad) {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
    el.textContent = text; el.className = `toast show${bad ? ' bad' : ''}`;
    clearTimeout(toastT); toastT = setTimeout(() => { el.className = 'toast'; }, 2200);
  }

  function every(ms, fn) {
    let busy = false;
    const run = async () => { if (busy || document.hidden) return; busy = true; try { await fn(); } catch (e) { console.warn("[ux] every:", e); } busy = false; };
    run();
    const id = setInterval(run, ms);
    cleanups.push(() => clearInterval(id));
    return id;
  }
  const onLeave = (fn) => cleanups.push(fn);

  // ── Piezas de HTML ────────────────────────────────────────────────────────
  const CHEV = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
  const info = (text, what) => text ? `<button type="button" class="ib" data-info="${esc(text)}" aria-expanded="false" aria-label="Qué es ${esc(what || '')}"><span>i</span></button>` : '';
  const grp = (title, inner, extra = '') => `<div class="grp">${title ? `<h2 class="grp-t"><span>${title}</span>${extra}</h2>` : ''}${inner}</div>`;
  const card = (rows) => `<div class="card">${rows}</div>`;
  const sw = (id, on, label) => `<button type="button" class="sw" id="${id}" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${esc(label)}"></button>`;
  const seg = (id, opts, cur, label) => `<div class="seg" role="group" aria-label="${esc(label)}" id="${id}">${opts.map(([k, l]) => `<button type="button" data-k="${esc(k)}" aria-pressed="${String(k) === String(cur)}">${esc(l)}</button>`).join('')}</div>`;
  const head = (title, lead, back) => `<div class="head">${back ? `<a class="back" href="#/${back[0]}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>${esc(back[1])}</a>` : ''}<h1 class="pg">${esc(title)}</h1>${lead ? `<p class="lead">${esc(lead)}</p>` : ''}</div>`;
  const linkRow = (href, title, sub, val = '', cls = '') => `<a class="row link ${cls}" href="${href}"><span class="stack"><span>${esc(title)}</span>${sub ? `<span>${esc(sub)}</span>` : ''}</span><span class="val">${val ? `<span class="vt">${val}</span>` : ''}${CHEV}</span></a>`;

  // Fila con slider que guarda solo, con un pequeño respiro al arrastrar.
  function range({ id, label, min, max, step, value, fmt, infoText }) {
    return `<div class="row"><span class="lbl"><label for="${id}">${esc(label)} <span class="mono mut" id="${id}-v">${esc(fmt(value))}</span></label>${info(infoText, label)}</span>` +
      `<input id="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${esc(value)}"></div>`;
  }
  function wireRange(root, id, fmt, onSave) {
    const el = root.querySelector(`#${id}`); if (!el) return;
    let t = null;
    el.addEventListener('input', () => {
      root.querySelector(`#${id}-v`).textContent = fmt(el.value);
      clearTimeout(t);
      t = setTimeout(() => Promise.resolve(onSave(el.value)).catch((e) => toast(e.message, true)), 400);
    });
  }
  function wireSeg(root, id, onPick) {
    const el = root.querySelector(`#${id}`); if (!el) return;
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-k]'); if (!b) return;
      el.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      onPick(b.dataset.k, b);
    });
  }
  function wireSwitch(root, id, onToggle) {
    const el = root.querySelector(`#${id}`); if (!el) return;
    el.addEventListener('click', async () => {
      const on = el.getAttribute('aria-checked') !== 'true';
      el.setAttribute('aria-checked', String(on));
      try { await onToggle(on); } catch (e) { el.setAttribute('aria-checked', String(!on)); toast(e.message, true); }
    });
  }

  // Botón "i": abre su texto abajo de la fila; uno solo abierto a la vez.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('.ib'); if (!b) return;
    e.preventDefault();
    const row = b.closest('.row, .grp-t, .card.pad') || b.parentElement;
    const open = b.getAttribute('aria-expanded') === 'true';
    document.querySelectorAll('.ib[aria-expanded="true"]').forEach((x) => { x.setAttribute('aria-expanded', 'false'); x._it?.remove(); });
    if (open) return;
    const p = document.createElement('p'); p.className = 'it'; p.textContent = b.dataset.info;
    row.appendChild(p); b._it = p; b.setAttribute('aria-expanded', 'true');
  });

  // Espera a que el server vuelva (tras reiniciar o actualizar) y recarga.
  async function waitBack(onFail) {
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try { const r = await fetch('/configuracion/status', { cache: 'no-store' }); if (r.ok) { location.reload(); return; } } catch { /* sigue volviendo */ }
    }
    onFail?.();
  }

  // Tiempo relativo corto.
  function ago(t) {
    if (!t) return null;
    const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
    if (s < 60) return 'recién';
    if (s < 3600) return `hace ${Math.round(s / 60)} min`;
    if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
    return `hace ${Math.round(s / 86400)} d`;
  }
  function dur(s) {
    if (s == null) return '—';
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
    return `${Math.floor(s / 86400)} d ${Math.round((s % 86400) / 3600)} h`;
  }

  // ── Router ────────────────────────────────────────────────────────────────
  function route() {
    const parts = (location.hash.replace(/^#\/?/, '') || 'inicio').split('/').filter(Boolean);
    let name = parts[0];
    if (!views[name]) name = 'inicio';
    cleanups.forEach((f) => { try { f(); } catch { /* nada */ } });
    cleanups = [];
    document.querySelectorAll('.nav a').forEach((a) => a.toggleAttribute('aria-current', a.dataset.p === name));
    document.querySelectorAll('.nav a[aria-current]').forEach((a) => a.setAttribute('aria-current', 'page'));
    // Cada pantalla pinta en su propia caja: si un pedido viejo vuelve tarde,
    // escribe en una caja ya descolgada y no pisa la pantalla nueva.
    const view = document.getElementById('view');
    const el = document.createElement('div');
    view.replaceChildren(el);
    window.scrollTo(0, 0);
    const v = views[name];
    try {
      const out = v.mount(el, parts.slice(1));
      if (typeof out === 'function') cleanups.push(out);
    } catch (e) {
      el.innerHTML = `<p class="msg bad">No se pudo abrir esta pantalla: ${esc(e.message)}</p>`;
    }
    document.title = `Brumexa · ${v.title || NAV.find((n) => n[0] === name)?.[1] || ''}`;
  }

  // ── Header: nav, tema y estado ────────────────────────────────────────────
  function initHeader() {
    document.querySelector('.nav .pills').innerHTML = NAV.map(([k, l]) => `<a href="#/${k}" data-p="${k}">${l}</a>`).join('');
    const btn = document.getElementById('theme-btn');
    const SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
    const MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/></svg>';
    const paint = () => {
      const dark = document.documentElement.dataset.theme === 'dark';
      btn.innerHTML = dark ? SUN : MOON;
      btn.title = btn.ariaLabel = dark ? 'Pasar a modo claro' : 'Pasar a modo oscuro';
    };
    paint();
    btn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      localStorage.setItem('brumexa-theme', next);
      document.documentElement.dataset.theme = next;
      paint();
    });
    // Chip de estado: lo mismo que /panel/status, cada 5 s, en todas las pantallas.
    const LBL = { ready: ['ok', 'En línea'], talking: ['on', 'Charlando'], 'weak-wifi': ['warn', 'Wi‑Fi débil'], 'no-server': ['bad', 'Sin servidor'], 'no-answer': ['bad', 'Sin respuesta'], 'no-wifi': ['bad', 'Sin Wi‑Fi'] };
    // Aviso emergente cuando cambia algo importante (no en la primera lectura).
    const NOTE = { 'no-wifi': ['Brumexa se quedó sin Wi‑Fi', true], 'no-server': ['Brumexa perdió la conexión con el servidor', true], 'no-answer': ['Brumexa no pudo contestar', true], 'weak-wifi': ['El Wi‑Fi de Brumexa está débil', true] };
    const chip = document.getElementById('status-chip');
    let lastState = null, lastOffline = false;
    const tick = async () => {
      if (document.hidden) return;
      try {
        const st = await panelStatus();
        const [cls, txt] = LBL[st.state] || LBL.ready;
        chip.innerHTML = `<span class="dot ${cls}"></span>${txt}`;
        const s = st.state === 'talking' ? 'ready' : st.state;
        if (lastOffline) toast('Brumexa volvió a responder');
        else if (lastState && s !== lastState) {
          if (NOTE[s]) toast(...NOTE[s]);
          else if (s === 'ready' && NOTE[lastState]) toast('Brumexa está en línea de nuevo');
        }
        lastState = s; lastOffline = false;
      } catch {
        chip.innerHTML = '<span class="dot bad"></span>Sin respuesta';
        if (!lastOffline && lastState) toast('Brumexa no responde (puede estar reiniciando)', true);
        lastOffline = true;
      }
    };
    tick(); setInterval(tick, 5000);
  }

  window.UX = {
    view: (name, def) => { views[name] = def; },
    esc, get, post, save, toast, every, onLeave, waitBack, ago, dur, panelStatus,
    info, grp, card, sw, seg, head, linkRow, range, wireRange, wireSeg, wireSwitch, CHEV,
  };

  document.addEventListener('DOMContentLoaded', () => {
    initHeader();
    window.addEventListener('hashchange', route);
    route();
  });
})();
