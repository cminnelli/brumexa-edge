'use strict';

(function () {

// Sistema › Laboratorio: herramientas para el que desarrolla.
//   BxLab(el, tab)  tab: logs | terminal | procesos | grabaciones | avanzado
window.BxLab = function BxLab(el, tab) {
  const { esc, head } = UX;
  const TABS = [['logs', 'Registros'], ['terminal', 'Terminal'], ['procesos', 'Procesos'], ['grabaciones', 'Grabaciones'], ['avanzado', 'Avanzado']];
  if (!TABS.some((t) => t[0] === tab)) tab = 'logs';
  el.innerHTML = `
    ${head('Laboratorio', 'Herramientas para el que desarrolla: registros, terminal, procesos, grabaciones y actualizar a mano.', ['sistema', 'Sistema'])}
    <div class="pills" role="tablist" aria-label="Herramientas" style="align-self:flex-start">
      ${TABS.map(([k, l]) => `<a role="tab" href="#/sistema/laboratorio/${k}" aria-selected="${k === tab}">${l}</a>`).join('')}
    </div>
    <div id="lab" style="display:flex;flex-direction:column;gap:clamp(24px,3.5vw,40px)"></div>`;
  const box = el.querySelector('#lab');
  ({ logs, terminal, procesos, grabaciones, avanzado })[tab](box);
};

function logs(el) {
  const { esc, toast } = UX;
  const F = { todo: () => true, voz: (x) => /\[voz\]|vad|silero|wake|mic|🗣/i.test(x.text), red: (x) => x.source === 'wifi' || /wifi|wi-fi|red|rag|livekit|token|heartbeat|servidor/i.test(x.text), errores: (x) => x.level === 'error' || x.level === 'warn' };
  let filter = 'todo', paused = false;
  const all = [];
  el.innerHTML = `<div class="card pad">
    <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px">
      <div class="chips sm" role="group" aria-label="Filtrar" id="g-f">${[['todo', 'Todo'], ['voz', 'Voz'], ['red', 'Red'], ['errores', 'Errores']].map(([k, l]) => `<button type="button" data-k="${k}" aria-pressed="${k === filter}">${l}</button>`).join('')}</div>
      <span class="btns"><button type="button" class="btn sm" id="g-pause">Pausar</button><button type="button" class="btn sm" id="g-dl">Descargar</button></span>
    </div>
    <div class="console mono" id="g-out" style="max-height:60vh">Conectando…</div>
  </div>`;
  const out = el.querySelector('#g-out');
  const fmt = (x) => { const d = new Date(x.ts); return `${d.toLocaleTimeString('es-AR', { hour12: false })}`; };
  const line = (x) => `<div class="${x.level === 'error' ? 'err' : x.level === 'warn' ? 'wrn' : ''}"><span class="t">${fmt(x)}</span>  ${esc(x.text)}</div>`;
  const render = () => { out.innerHTML = all.filter(F[filter]).slice(-600).map(line).join('') || '<span class="t">Nada todavía.</span>'; out.scrollTop = out.scrollHeight; };
  let ws, t = null;
  try {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/logs`);
    ws.onmessage = (e) => {
      let x; try { x = JSON.parse(e.data); } catch { return; }
      all.push(x); if (all.length > 3000) all.shift();
      if (paused) return;
      clearTimeout(t); t = setTimeout(render, 120);
    };
    ws.onclose = () => { out.insertAdjacentHTML('beforeend', '<div class="wrn">— Se cortó la conexión con el registro. Recargá para volver. —</div>'); };
  } catch { out.textContent = 'No se pudo abrir el registro en vivo.'; }
  UX.onLeave(() => { clearTimeout(t); try { ws?.close(); } catch { /* nada */ } });
  el.querySelector('#g-f').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-k]'); if (!b) return;
    filter = b.dataset.k; el.querySelectorAll('#g-f button').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); render();
  });
  el.querySelector('#g-pause').addEventListener('click', (e) => { paused = !paused; e.currentTarget.textContent = paused ? 'Seguir' : 'Pausar'; if (!paused) render(); });
  el.querySelector('#g-dl').addEventListener('click', () => {
    const txt = all.map((x) => `${new Date(x.ts).toISOString()} ${x.level || ''} ${x.text}`).join('\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
    a.download = `brumexa-registro-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000); toast('Registro descargado');
  });
}

function terminal(el) {
  const { esc, post } = UX;
  const QUICK = [['Estado', 'pm2 status'], ['Últimos registros', 'pm2 logs --lines 30 --nostream'], ['Versión', 'git log -5 --oneline'], ['Disco', 'df -h /'], ['Temperatura', 'vcgencmd measure_temp']];
  el.innerHTML = `<div class="card pad">
    <div class="console mono" id="k-out"><span class="t">Los comandos corren en la Pi. Ojo: no hay "deshacer".</span></div>
    <form id="k-form" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
      <label for="k-cmd" class="sr">Comando</label>
      <input id="k-cmd" class="inp wide mono" type="text" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="pm2 status">
      <button type="submit" class="btn pri" id="k-run">Ejecutar</button>
    </form>
    <div class="chips sm">${QUICK.map(([l, c]) => `<button type="button" data-cmd="${esc(c)}">${esc(l)}</button>`).join('')}</div>
  </div>`;
  const out = el.querySelector('#k-out'), inp = el.querySelector('#k-cmd'), run = el.querySelector('#k-run');
  const hist = []; let hi = 0;
  async function exec(cmd) {
    if (!cmd.trim() || run.disabled) return;
    hist.push(cmd); hi = hist.length; run.disabled = true;
    out.insertAdjacentHTML('beforeend', `\n<div class="cmd">$ ${esc(cmd)}</div><div class="t" data-p>…</div>`);
    out.scrollTop = out.scrollHeight;
    let d; try { d = await post('/terminal/run', { command: cmd }); } catch (e) { d = { output: `Error de red: ${e.message}`, exitCode: -1 }; }
    const p = out.querySelector('[data-p]');
    p.outerHTML = `<div class="${d.exitCode ? 'err' : ''}">${esc(d.output || d.error || '(sin salida)')}</div><div class="t">salida ${d.exitCode ?? '—'}${d.ms != null ? ` · ${d.ms} ms` : ''}</div>`;
    out.scrollTop = out.scrollHeight; run.disabled = false; inp.focus();
  }
  el.querySelector('#k-form').addEventListener('submit', (e) => { e.preventDefault(); const c = inp.value; inp.value = ''; exec(c); });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && hi > 0) { hi--; inp.value = hist[hi]; e.preventDefault(); }
    else if (e.key === 'ArrowDown') { hi = Math.min(hist.length, hi + 1); inp.value = hist[hi] || ''; e.preventDefault(); }
  });
  el.querySelector('.chips').addEventListener('click', (e) => { const b = e.target.closest('button[data-cmd]'); if (b) exec(b.dataset.cmd); });
}

function procesos(el) {
  const { esc, get, every } = UX;
  el.innerHTML = '<div class="card" id="p-list"><div class="row"><span class="mut">Cargando…</span></div></div><p class="note">Los 10 que más procesador usan ahora. Se actualiza cada 3 s.</p>';
  every(3000, async () => {
    const d = await get('/diag/processes');
    const list = el.querySelector('#p-list');
    if (!d.processes?.length) { list.innerHTML = `<div class="row"><span class="mut">${esc(d.error || 'Sin datos')}</span></div>`; return; }
    list.innerHTML = d.processes.map((p) => `<div class="row" style="min-height:52px"><span class="stack"><span class="mono" style="font-size:14px">${esc(p.comm)}</span><span>pid ${p.pid} · hace ${esc(p.etime)}</span></span><span class="val mono">${p.cpu.toFixed(1)}% cpu · ${p.mem.toFixed(1)}% mem</span></div>`).join('');
  });
}

function grabaciones(el) {
  const { esc, get, post, toast } = UX;
  const PLAY = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  const STOP = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
  el.innerHTML = '<div class="card" id="r-list"><div class="row"><span class="mut">Cargando…</span></div></div><p class="note">Las graba "Grabar 5 s y escuchar" de Sistema › Pruebas. Suenan por el parlante de Brumexa.</p>';
  const list = el.querySelector('#r-list');
  let playing = null, poll = null;
  UX.onLeave(() => clearInterval(poll));
  async function load() {
    try {
      const { files = [] } = await get('/recordings');
      list.innerHTML = files.length ? files.map((f) => `<div class="row" style="flex-wrap:nowrap" data-f="${esc(f.filename)}">
        <button type="button" class="icon-btn" data-play aria-label="Escuchar ${esc(f.filename)}" style="background:var(--chip)">${playing === f.filename ? STOP : PLAY}</button>
        <span class="stack" style="flex:1"><span style="overflow:hidden;text-overflow:ellipsis">${esc(new Date(f.created).toLocaleString('es-AR'))}</span><span class="mono">${(f.size / 1024).toFixed(0)} KB · ${esc(f.filename)}</span></span>
        <a class="btn sm" href="/recordings/${encodeURIComponent(f.filename)}" download="${esc(f.filename)}">Bajar</a>
        <button type="button" class="btn sm" data-del>Borrar</button></div>`).join('')
        : '<div class="row"><span class="mut">Todavía no hay grabaciones.</span></div>';
    } catch (e) { list.innerHTML = `<div class="row"><span class="mut">No se pudieron cargar: ${esc(e.message)}</span></div>`; }
  }
  list.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-f]'); if (!row) return;
    const f = row.dataset.f;
    if (e.target.closest('[data-play]')) {
      clearInterval(poll);
      if (playing === f) { await post('/recordings/stop-play').catch(() => {}); playing = null; load(); return; }
      const r = await post('/recordings/play', { filename: f });
      if (!r.ok) return toast(r.error || 'No se pudo reproducir', true);
      playing = f; load();
      poll = setInterval(async () => { try { const s = await get('/recordings/play-status'); if (!s.playing) { clearInterval(poll); playing = null; load(); } } catch { /* sigue */ } }, 800);
    } else if (e.target.closest('[data-del]')) {
      const b = e.target.closest('[data-del]');
      if (b.dataset.ask !== '1') { b.dataset.ask = '1'; b.textContent = '¿Seguro?'; b.classList.add('out-red'); return; }
      const r = await fetch(`/recordings/${encodeURIComponent(f)}`, { method: 'DELETE' }).then((x) => x.json()).catch((err) => ({ ok: false, error: err.message }));
      if (!r.ok) toast(r.error || 'No se pudo borrar', true);
      load();
    }
  });
  load();
}

function avanzado(el) {
  const { esc, get, post, save, toast, info, grp, card, sw, wireSwitch } = UX;
  const ADMIN_KEY = 'brumexa-admin-urls';
  const ADMIN_DEF = [{ label: 'Local (desarrollo)', url: 'http://localhost:4200' }, { label: 'Hosteado (Vercel)', url: 'https://brumexaadmin.vercel.app/dashboard' }];
  let admin = ADMIN_DEF;
  try { const s = JSON.parse(localStorage.getItem(ADMIN_KEY) || 'null'); if (Array.isArray(s) && s.length === ADMIN_DEF.length) admin = s; } catch { /* defaults */ }
  const STEPS = [['1', 'Pedir permiso', 'Se presenta ante el servidor y pide el pase a la sala de voz', 'Pedir', 'auth'], ['2', 'Entrar a la sala', 'Arranca una charla con el micrófono de Brumexa', 'Entrar', 'start'], ['3', 'Salir de la sala', 'Termina la charla', 'Salir', 'stop']];
  el.innerHTML = `
    <section class="cols">
      ${grp('Conexión a mano', card(STEPS.map(([n, t, s, cta, k]) => `<div class="row" style="min-height:60px"><span style="display:flex;align-items:center;gap:12px"><span style="flex:none;width:28px;height:28px;border-radius:14px;background:var(--chip);display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:600">${n}</span><span class="stack"><span>${t}</span><span>${s}</span></span></span><button type="button" class="btn sm" data-step="${k}">${cta}</button></div>`).join('')) + '<p class="msg" id="v-msg" role="status" style="margin-left:18px"></p>')}
      ${grp('Audio del equipo', card(`
        <div class="row"><label for="v-mic" style="font-size:15px">Micrófono</label><select id="v-mic" class="inp"><option>…</option></select></div>
        <div class="row"><label for="v-spk" style="font-size:15px">Parlante</label><select id="v-spk" class="inp"><option>…</option></select></div>
        <div class="row"><span class="lbl">Filtrar ruido de fondo${info('Recomendado: prendido. Solo manda tu voz cuando Silero está segura de que es voz. Apagado responde un poco antes, pero un ruido fuerte puede hacer que conteste sola.', 'Filtrar ruido')}</span>${sw('v-gate', true, 'Filtrar ruido de fondo')}</div>
      `))}
    </section>
    <section class="cols">
      ${grp('Atajos', card(`
        <div class="row"><span class="stack"><span>Simular "Hey Brumexa"</span><span>Despierta a Brumexa como si hubiera escuchado su nombre</span></span><button type="button" class="btn sm" id="v-wake">Simular</button></div>
        <a class="row link" href="/onboarding/dev"><span class="stack"><span>Probar la bienvenida</span><span>Recorrido simulado, voces y etapas</span></span>${UX.CHEV}</a>
        ${admin.map((a, i) => `<div class="row"><span class="lbl">Admin · ${esc(a.label)}</span><span style="display:flex;gap:8px;flex-wrap:wrap"><input class="inp mono" data-admin="${i}" value="${esc(a.url)}" spellcheck="false" style="width:min(240px,100%)"><button type="button" class="btn sm" data-go="${i}">Abrir</button></span></div>`).join('')}
      `))}
      ${grp('Endpoints', '<div class="card pad"><input id="v-ef" class="inp" type="search" placeholder="Filtrar rutas" style="width:100%"><div id="v-eps" style="max-height:360px;overflow:auto"></div></div>')}
    </section>
    ${window.BxUpdate.html()}`;
  const $ = (s) => el.querySelector(s);
  window.BxUpdate.wire(el);
  const msg = (t, bad) => { $('#v-msg').textContent = t; $('#v-msg').className = `msg ${bad ? 'bad' : 'ok'}`; };

  el.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      if (b.dataset.step === 'auth') {
        const a = await post('/configuracion/force-auth'); if (!a.ok) throw new Error(a.error || 'Falló la autenticación');
        const t = await post('/configuracion/force-token'); if (!t.ok) throw new Error(t.error || 'Falló el pase a la sala');
        msg(`Permiso OK${t.roomName ? ` · sala ${t.roomName}` : ''}`);
      } else if (b.dataset.step === 'start') {
        const r = await post('/session/start', {}); if (!r.ok) throw new Error(r.error || 'No se pudo entrar'); msg('En la sala. Hablale a Brumexa.');
      } else { await post('/session/stop'); msg('Fuera de la sala.'); }
    } catch (e) { msg(e.message, true); }
    b.disabled = false;
  }));

  (async () => {
    try {
      const [c, mics, spks] = await Promise.all([get('/setup/config'), get('/audio-devices').catch(() => ({ devices: [] })), get('/audio-playback-devices').catch(() => ({ devices: [] }))]);
      const opts = (list, cur, def) => { const l = list.length ? list : [{ id: def, name: def }]; if (!l.some((d) => d.id === cur)) l.unshift({ id: cur, name: cur }); return l.map((d) => `<option value="${esc(d.id)}"${d.id === cur ? ' selected' : ''}>${esc(d.name)}${d.name !== d.id ? ` (${esc(d.id)})` : ''}</option>`).join(''); };
      $('#v-mic').innerHTML = opts(mics.devices || [], c.alsaMicDevice || 'default', 'default');
      $('#v-spk').innerHTML = opts(spks.devices || [], c.alsaSpeakerDevice || 'brumexa_speaker', 'plughw:0,0');
      $('#v-gate').setAttribute('aria-checked', String(c.micGateEnabled !== 'false'));
    } catch (e) { toast(e.message, true); }
  })();
  $('#v-mic').addEventListener('change', (e) => save({ alsaMicDevice: e.target.value }).then(() => toast('Listo. Se usa desde la próxima charla')).catch((err) => toast(err.message, true)));
  $('#v-spk').addEventListener('change', (e) => save({ alsaSpeakerDevice: e.target.value }).then(() => toast('Listo. Se usa desde la próxima charla')).catch((err) => toast(err.message, true)));
  wireSwitch(el, 'v-gate', (on) => save({ micGateEnabled: on }));
  $('#v-wake').addEventListener('click', async () => { await post('/diag/wake').catch(() => {}); toast('Despertando…'); });
  el.addEventListener('change', (e) => {
    const i = e.target.dataset?.admin; if (i === undefined) return;
    admin[+i] = { ...admin[+i], url: e.target.value.trim() };
    try { localStorage.setItem(ADMIN_KEY, JSON.stringify(admin)); } catch { /* nada */ }
  });
  el.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => {
    const url = el.querySelector(`[data-admin="${b.dataset.go}"]`).value.trim();
    if (url) window.open(url, '_blank', 'noopener');
  }));

  let routes = [];
  const paint = () => {
    const q = $('#v-ef').value.trim().toLowerCase();
    $('#v-eps').innerHTML = routes.filter((r) => !q || r.path.toLowerCase().includes(q)).map((r) => {
      const open = r.method === 'GET' && !r.path.includes(':');
      return `<div class="row" style="min-height:44px;padding:6px 0"><span style="display:flex;gap:12px;align-items:center;min-width:0"><span class="mono mut" style="flex:none;width:52px;font-size:12px">${esc(r.method)}</span>${open ? `<a class="mono" href="${esc(r.path)}" target="_blank" rel="noopener" style="font-size:14px">${esc(r.path)}</a>` : `<span class="mono" style="font-size:14px">${esc(r.path)}</span>`}</span></div>`;
    }).join('');
  };
  get('/diag/endpoints').then((d) => { routes = d.routes || []; paint(); }).catch(() => { $('#v-eps').textContent = 'No se pudieron cargar.'; });
  $('#v-ef').addEventListener('input', paint);
}
})();
