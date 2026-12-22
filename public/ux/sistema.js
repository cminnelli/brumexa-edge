'use strict';

// Sistema: pruebas en vivo (Silero, wake word, parlante, micrófono, luces,
// conexión), chequeo, actualizar, y las pantallas Estado del equipo,
// Laboratorio (ver laboratorio.js) y Zona de riesgo.
UX.view('sistema', {
  title: 'Sistema',
  mount(el, [sub, tab]) {
    if (sub === 'equipo') return equipo(el);
    if (sub === 'laboratorio') return window.BxLab(el, tab);
    if (sub === 'riesgo') return riesgo(el);
    return main(el);
  },
});

function bars(n) { return '<span></span>'.repeat(n); }

function main(el) {
  const { esc, get, post, save, toast, info, grp, card, seg, wireSeg, every, linkRow, head } = UX;
  const NB = 48;
  el.innerHTML = `
    ${head('Sistema')}
    ${grp('Pruebas · en vivo', `
      <section class="cols tight">
        <div class="card pad">
          <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap"><span style="font-size:15px;font-weight:600">¿Es voz? · Silero</span><span class="mono mut" style="font-size:13px" id="p-sil-n">—</span></div>
          <div class="bars" id="p-sil" aria-hidden="true"><div class="thr" id="p-sil-thr" style="bottom:50%"></div>${bars(NB)}</div>
          <div class="mut" style="font-size:13px" id="p-sil-hint">Arriba de la línea es voz y se manda.</div>
          <div class="row" style="padding:10px 0 0;min-height:0"><span class="lbl" style="font-size:14px">Umbral de prueba${info('Qué tan segura tiene que estar Silero de que es voz para mandarla. 0.50 es lo recomendado y casi nunca hace falta tocarlo. Queda guardado hasta que lo vuelvas a cambiar.', 'el umbral')}</span><div id="p-thr-w"></div></div>
        </div>
        <div class="card pad">
          <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap"><span style="font-size:15px;font-weight:600">Wake word · "ei Brúmexa"</span><span class="mono mut" style="font-size:13px" id="p-ww-n">—</span></div>
          <div class="bars" id="p-ww" aria-hidden="true"><div class="thr" id="p-ww-thr" style="bottom:50%"></div>${bars(NB)}</div>
          <div class="mut" style="font-size:13px" id="p-ww-hint">Decí la frase y mirá si la barra pasa la línea.</div>
        </div>
      </section>
      <div class="btns">
        <button type="button" class="btn ghost" id="t-spk">Probar parlante</button>
        <button type="button" class="btn ghost" id="t-rec">Grabar 5 s y escuchar</button>
        <button type="button" class="btn ghost" id="t-led">Probar luces</button>
        <button type="button" class="btn ghost" id="t-conn">Probar conexión</button>
      </div>
      <p class="msg" id="t-msg" role="status"></p>`)}
    <section class="cols">
      ${grp('Chequeo', '<div class="card" id="chk"></div>')}
      ${grp('Actualizar', `<div class="card pad">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px">
          <span style="display:flex;flex-direction:column;gap:2px"><span style="font-size:15px">Actualizar Brumexa</span><span class="mono mut" style="font-size:13px" id="u-ver">…</span></span>
          <span class="btns"><select class="inp" id="u-br" style="width:auto" aria-label="Versión"><option value="main">Estable</option><option value="dev">Pruebas</option></select><button type="button" class="btn pri" id="u-go">Buscar actualizaciones</button></span>
        </div>
        <p class="msg" id="u-msg" role="status"></p>
        <div class="console mono" id="u-log" hidden style="min-height:0;max-height:200px"></div>
      </div>`)}
    </section>
    ${grp('Más', card(`
      ${linkRow('#/sistema/equipo', 'Estado del equipo', 'Temperatura, memoria, disco, versión, arreglos')}
      ${linkRow('#/sistema/laboratorio', 'Laboratorio', 'Registros, terminal, procesos, grabaciones, avanzado')}
      ${linkRow('#/sistema/riesgo', 'Zona de riesgo', 'Reiniciar, volver a la bienvenida', '', 'danger')}
    `))}`;
  const $ = (s) => el.querySelector(s);
  const msg = (id, t, bad) => { $(id).textContent = t; $(id).className = `msg ${bad ? 'bad' : 'ok'}`; };

  // ── Silero en vivo (mismo dato que usa la Pi para decidir) ──
  const silEls = [...$('#p-sil').querySelectorAll('span')], sil = Array(NB).fill(0);
  let thr = 0.5, thrBuilt = false;
  every(250, async () => {
    const m = await get('/diag/mic-level');
    thr = Number(m.vadThreshold) || 0.5;
    if (!thrBuilt) {
      thrBuilt = true;
      const opts = [['0.35', '0.35'], ['0.5', '0.50'], ['0.65', '0.65']];
      const cur = opts.find((o) => Math.abs(+o[0] - thr) < 0.01)?.[0] || '';
      $('#p-thr-w').innerHTML = seg('p-thr', opts, cur, 'Umbral de Silero');
      wireSeg(el, 'p-thr', (k) => save({ vadThreshold: k }).then(() => toast(`Umbral ${(+k).toFixed(2)}`)).catch((e) => toast(e.message, true)));
    }
    const fresh = Date.now() - (m.updatedAt || 0) < 3000;
    const score = m.vadReady && fresh ? Number(m.vadScore) || 0 : 0;
    sil.shift(); sil.push(score);
    silEls.forEach((s, i) => { s.style.height = `${Math.max(3, sil[i] * 100).toFixed(0)}%`; s.classList.toggle('hit', sil[i] >= thr); });
    $('#p-sil-thr').style.bottom = `${thr * 100}%`;
    $('#p-sil-n').textContent = `${score.toFixed(2)} / umbral ${thr.toFixed(2)}`;
    $('#p-sil-hint').textContent = !m.vadReady ? 'Silero todavía no está listo (cargando o reiniciándose).' : !fresh ? 'El micrófono no está mandando audio ahora.' : 'Arriba de la línea es voz y se manda.';
  });

  // ── Wake word: puntaje de cada evaluación del último medio minuto ──
  const wwEls = [...$('#p-ww').querySelectorAll('span')];
  every(1000, async () => {
    const { history = [], debug = {} } = await get('/diag/wakeword-history');
    const t = debug.threshold || 0.5, span = 24000, bin = span / NB, v = Array(NB).fill(0);
    history.forEach((h) => { if (h.msAgo < span) { const i = NB - 1 - Math.floor(h.msAgo / bin); if (i >= 0) v[i] = Math.max(v[i], h.score); } });
    wwEls.forEach((s, i) => { s.style.height = `${Math.max(3, v[i] * 100).toFixed(0)}%`; s.classList.toggle('hit', v[i] >= t); });
    $('#p-ww-thr').style.bottom = `${t * 100}%`;
    const last = (debug.detections || []).slice(-1)[0];
    $('#p-ww-n').textContent = `umbral ${t.toFixed(2)}`;
    $('#p-ww-hint').textContent = !debug.workerReady ? 'El detector todavía no está listo.'
      : last && last.msAgo < 60000 ? `La escuchó hace ${Math.round(last.msAgo / 1000)} s (${last.score.toFixed(2)}).`
      : 'Decí la frase y mirá si la barra pasa la línea.';
  });

  // ── Botones de prueba ──
  $('#t-spk').addEventListener('click', async (e) => {
    const b = e.currentTarget; const stop = b.dataset.on === '1';
    b.dataset.on = stop ? '' : '1'; b.textContent = stop ? 'Probar parlante' : 'Detener tono';
    try {
      const r = await post('/configuracion/speaker-test');
      if (!r.ok) throw new Error(r.error || r.output || 'No se pudo');
      if (!r.stopped) msg('#t-msg', r.note || 'Tono reproducido');
    } catch (err) { msg('#t-msg', err.message, true); }
    if (!stop) { b.dataset.on = ''; b.textContent = 'Probar parlante'; }
  });
  $('#t-rec').addEventListener('click', async (e) => {
    const b = e.currentTarget; b.disabled = true;
    try {
      const s = await post('/record/start', {}); if (!s.ok) throw new Error(s.error || 'No se pudo grabar');
      for (let i = 5; i > 0; i--) { b.textContent = `Grabando… ${i}`; await new Promise((r) => setTimeout(r, 1000)); }
      const r = await post('/record/stop'); if (!r.ok) throw new Error(r.error || 'No se pudo guardar');
      b.textContent = 'Escuchando…';
      const p = await post('/recordings/play', { filename: r.filename }); if (!p.ok) throw new Error(p.error || 'No se pudo reproducir');
      msg('#t-msg', `Grabado y sonando por el parlante (${r.filename}). Está en Laboratorio › Grabaciones.`);
    } catch (err) { msg('#t-msg', err.message, true); post('/record/stop').catch(() => {}); }
    b.disabled = false; b.textContent = 'Grabar 5 s y escuchar';
  });
  $('#t-led').addEventListener('click', async () => {
    try { const r = await post('/diag/leds/test'); if (!r.ok) throw new Error(r.error || 'Las luces no responden'); msg('#t-msg', 'La tira tiene que verse verde unos segundos.'); }
    catch (err) { msg('#t-msg', err.message, true); }
  });
  $('#t-conn').addEventListener('click', async (e) => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Probando…';
    try {
      const a = await post('/configuracion/force-auth'); if (!a.ok) throw new Error(a.error || 'Falló la autenticación');
      const t = await post('/configuracion/force-token'); if (!t.ok) throw new Error(t.error || 'Falló el permiso para la sala de voz');
      msg('#t-msg', `Conexión bien${a.status?.businessId ? ` · negocio ${a.status.businessId}` : ''}${t.roomName ? ` · sala ${t.roomName}` : ''}`);
    } catch (err) { msg('#t-msg', err.message, true); }
    b.disabled = false; b.textContent = 'Probar conexión';
  });

  // ── Chequeo ──
  every(5000, async () => {
    const [st, m, l] = await Promise.all([UX.panelStatus(), get('/diag/mic-level').catch(() => null), get('/diag/leds').catch(() => null)]);
    const rows = [
      ['Wi‑Fi', st.wifi?.ssid ? (st.wifi.health === 'weak' ? ['warn', 'Débil'] : ['ok', 'Bien']) : ['bad', 'Sin red']],
      ['Servidor', st.serverUp ? ['ok', 'Bien'] : ['bad', 'Sin conexión']],
      ['Micrófono', !m ? ['bad', 'Sin datos'] : Date.now() - (m.updatedAt || 0) < 3000 ? ['ok', 'Captando'] : ['warn', 'Sin audio ahora']],
      ['Detector de voz', m?.vadReady ? ['ok', 'Listo'] : ['warn', 'Cargando']],
      ['Luces', l?.configured ? ['ok', 'Bien'] : ['bad', l?.lastError ? 'Con error' : 'No configuradas']],
    ];
    $('#chk').innerHTML = rows.map(([k, [c, t]]) => `<div class="row" style="min-height:52px"><span style="font-size:15px">${esc(k)}</span><span class="val"><span class="dot ${c}"></span>${esc(t)}</span></div>`).join('');
  });

  // ── Actualizar ──
  get('/configuracion/version').then((d) => {
    if (!d.ok) { $('#u-ver').textContent = d.error || '—'; $('#u-go').disabled = true; return; }
    const ch = d.branch === 'main' ? 'Estable' : d.branch === 'dev' ? 'Pruebas' : d.branch;
    $('#u-ver').textContent = `${d.hash} · ${ch}${d.behind === 0 ? ' · al día' : d.behind ? ' · hay una versión nueva' : ''}`;
    if (d.branch && !['main', 'dev'].includes(d.branch)) $('#u-br').insertAdjacentHTML('beforeend', `<option value="${esc(d.branch)}">${esc(d.branch)}</option>`);
    if (d.branch) $('#u-br').value = d.branch === 'main' || d.branch === 'dev' ? d.branch : d.branch;
  }).catch(() => { $('#u-ver').textContent = 'No disponible en este equipo'; $('#u-go').disabled = true; });

  let ws = null;
  UX.onLeave(() => { try { ws?.close(); } catch { /* nada */ } });
  function startLog() {
    const log = $('#u-log'); log.hidden = false; log.textContent = '';
    try {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/logs`);
      ws.onmessage = (e) => { let x; try { x = JSON.parse(e.data); } catch { return; } if (x.text?.startsWith('[configuracion] update:')) { log.textContent += `${x.text.replace('[configuracion] update: ', '')}\n`; log.scrollTop = log.scrollHeight; } };
    } catch { /* sin log en vivo */ }
  }
  async function update(stash) {
    const b = $('#u-go'); b.disabled = true; b.textContent = 'Buscando…'; msg('#u-msg', '');
    startLog();
    let d;
    try { d = await post(stash ? '/configuracion/update/stash-and-retry' : '/configuracion/update', { branch: $('#u-br').value }); }
    catch (e) { d = { ok: false, error: e.message }; }
    if (d.ok && d.upToDate) { msg('#u-msg', 'Ya tenés la última versión.'); $('#u-log').hidden = true; }
    else if (d.ok) { msg('#u-msg', 'Actualizada. Reiniciando…'); UX.waitBack(() => msg('#u-msg', 'El servidor no volvió solo. Revisá pm2 en Laboratorio › Terminal.', true)); return; }
    else if (d.reason === 'local-changes') {
      msg('#u-msg', 'Hay archivos sin guardar en el código del equipo (casi siempre algo que generó la Pi). Se pueden guardar aparte sin borrar nada.', true);
      $('#u-msg').insertAdjacentHTML('beforeend', ' <button type="button" class="textlink" id="u-stash">Guardar aparte y actualizar</button>');
      $('#u-stash').addEventListener('click', () => update(true));
    } else msg('#u-msg', d.error || d.output || 'No se pudo actualizar', true);
    b.disabled = false; b.textContent = 'Buscar actualizaciones';
  }
  $('#u-go').addEventListener('click', () => update(false));
}

function equipo(el) {
  const { esc, get, post, toast, grp, card, every, head } = UX;
  el.innerHTML = `
    ${head('Estado del equipo', 'Cómo está la Raspberry por dentro.', ['sistema', 'Sistema'])}
    <section class="tiles" id="q-tiles"><div class="tile"><div class="l">Cargando…</div></div></section>
    <section class="cols">
      ${grp('Software', '<div class="card" id="q-sw"></div>')}
      ${grp('Conexión', '<div class="card" id="q-net"></div>')}
    </section>
    ${grp('Arreglos de instalación', '<div class="card" id="q-fix"><div class="row"><span class="mut">Consultando…</span></div></div>')}
    <p class="note">Cada arreglo se puede volver a aplicar sin riesgo. Algunos reinician Brumexa.</p>`;
  const $ = (s) => el.querySelector(s);
  const rows = (list) => list.map(([k, v]) => `<div class="row" style="min-height:52px"><span style="font-size:15px">${esc(k)}</span><span class="mono mut" style="font-size:14px;text-align:right;word-break:break-all">${esc(v ?? '—')}</span></div>`).join('');
  every(6000, async () => {
    const [s, st] = await Promise.all([get('/local/status'), UX.panelStatus().catch(() => ({}))]);
    const sys = s.system || {}, disk = s.disk, w = s.wifi || {};
    const memUsed = sys.totalMemMB ? sys.totalMemMB - sys.freeMemMB : null;
    const pct = (a, b) => (a != null && b ? `${Math.round((a / b) * 100)}%` : '0%');
    const T = [
      ['Temperatura', sys.cpuTempC != null ? `${sys.cpuTempC.toFixed(0)} °C` : '—', sys.cpuTempC == null ? '' : sys.cpuTempC > 75 ? 'Caliente' : 'Normal', sys.cpuTempC != null ? `${Math.min(100, sys.cpuTempC)}%` : '0%'],
      ['Procesador', sys.cpuUsagePct != null ? `${sys.cpuUsagePct} %` : '—', sys.loadavg ? `Carga ${sys.loadavg[0].toFixed(2)}` : '', `${sys.cpuUsagePct || 0}%`],
      ['Memoria', memUsed != null ? `${memUsed} MB` : '—', sys.totalMemMB ? `de ${sys.totalMemMB} MB` : '', pct(memUsed, sys.totalMemMB)],
      ['Disco', disk ? `${(disk.usedMB / 1024).toFixed(1)} GB` : '—', disk ? `de ${(disk.totalMB / 1024).toFixed(1)} GB` : '', disk ? `${disk.usePct}%` : '0%'],
      ['Encendida', UX.dur(sys.uptimeSec), sys.throttled?.flags?.length ? `Avisos: ${sys.throttled.flags.join(', ')}` : 'Sin cortes de energía', '100%'],
      ['Señal Wi‑Fi', w.signal != null ? `${w.signal}%` : '—', w.connectedSSID || (w.apActive ? 'Red de emergencia' : 'Sin red'), `${w.signal || 0}%`],
    ];
    $('#q-tiles').innerHTML = T.map(([l, v, sub, p]) => `<div class="tile"><div class="l">${esc(l)}</div><div class="v">${esc(v)}</div><div class="meter"><i style="width:${p}"></i></div><div class="s">${esc(sub)}</div></div>`).join('');
    $('#q-sw').innerHTML = rows([
      ['Versión', (st.version || '').slice(0, 7) || '—'], ['Rama', st.branch], ['Equipo', sys.hostname],
      ['Plataforma', `${sys.platform || ''} ${sys.arch || ''}`.trim()], ['Núcleos', sys.cpuCores],
    ]);
    $('#q-net').innerHTML = rows([
      ['IP', w.ipAddress || (w.apActive ? w.apIp : null)],
      ['Servidor de la API', s.ragApi ? (s.ragApi.reachable ? 'Responde' : `No responde${s.ragApi.error ? ` (${s.ragApi.error})` : ''}`) : '—'],
      ['Autenticación', s.ragAuth ? (s.ragAuth.authenticated ? `Bien${s.ragAuth.businessId ? ` · ${s.ragAuth.businessId}` : ''}` : String(s.ragAuth.lastError?.message || s.ragAuth.lastError || 'Pendiente')) : '—'],
      ['Charla', s.session?.status || '—'],
    ]);
  });
  async function fixes() {
    try {
      const { fixes: list = [] } = await get('/instalacion/fixes');
      $('#q-fix').innerHTML = list.length ? list.map((f) => `<div class="row"><span class="stack" style="max-width:620px"><span>${esc(f.title)}</span><span>${esc(f.description)}</span></span>
        <span style="display:flex;align-items:center;gap:10px"><span class="val"><span class="dot ${f.applied ? 'ok' : ''}"></span>${f.applied ? 'Aplicado' : 'Sin aplicar'}</span><button type="button" class="btn sm" data-fix="${esc(f.id)}">${f.applied ? 'Volver a aplicar' : 'Aplicar'}</button></span></div>`).join('')
        : '<div class="row"><span class="mut">No hay arreglos disponibles.</span></div>';
    } catch (e) { $('#q-fix').innerHTML = `<div class="row"><span class="mut">No se pudo consultar: ${esc(e.message)}</span></div>`; }
  }
  $('#q-fix').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-fix]'); if (!b) return;
    b.disabled = true; b.textContent = 'Aplicando…';
    try {
      const r = await post(`/instalacion/fixes/${encodeURIComponent(b.dataset.fix)}/apply`);
      if (!r.ok) throw new Error(r.error || 'No se pudo aplicar');
      if (r.needsRestart) { toast('Aplicado. Reiniciando Brumexa…'); await post('/configuracion/restart').catch(() => {}); UX.waitBack(() => toast('El servidor no volvió solo', true)); return; }
      toast('Aplicado'); fixes();
    } catch (err) { toast(err.message, true); b.disabled = false; b.textContent = 'Aplicar'; }
  });
  fixes();
}

function riesgo(el) {
  const { esc, post, toast, head } = UX;
  const RISKS = [
    { k: 'reiniciar', title: 'Reiniciar Brumexa', sub: 'Se apaga y vuelve en un minuto. Corta la charla si hay una. No borra nada.', cta: 'Reiniciar', yes: 'Sí, reiniciar' },
    { k: 'bienvenida', title: 'Volver a la bienvenida', sub: 'Borra las redes Wi‑Fi guardadas y la bienvenida empieza de cero. Vas a tener que conectarla de nuevo escaneando su QR con el celu.', cta: 'Volver a empezar', yes: 'Sí, volver a empezar' },
  ];
  let asking = null;
  // Contenedor propio: el listener muere con la pantalla (el #view sigue).
  const box = document.createElement('div');
  box.style.cssText = 'display:flex;flex-direction:column;gap:inherit';
  el.style.gap = ''; el.appendChild(box);
  const render = () => {
    box.innerHTML = `${head('Zona de riesgo', 'Cosas que cortan lo que Brumexa está haciendo. Cada una pide confirmación.', ['sistema', 'Sistema'])}
      <div class="card">${RISKS.map((r) => `<div class="row" style="min-height:72px;padding:14px 18px"><span class="stack" style="max-width:520px"><span style="font-weight:600">${esc(r.title)}</span><span style="font-size:14px;line-height:1.45">${esc(r.sub)}</span></span>
        ${asking === r.k ? `<span class="btns" style="align-items:center"><span style="font-size:14px;font-weight:600">¿Seguro?</span><button type="button" class="btn red" data-go="${r.k}">${esc(r.yes)}</button><button type="button" class="btn" data-cancel>Cancelar</button></span>`
          : `<button type="button" class="btn out-red" data-ask="${r.k}">${esc(r.cta)}</button>`}</div>`).join('')}</div>
      <p class="msg" id="r-msg" role="status"></p>`;
  };
  render();
  box.addEventListener('click', async (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.ask) { asking = t.dataset.ask; render(); return; }
    if (t.hasAttribute('data-cancel')) { asking = null; render(); return; }
    if (!t.dataset.go) return;
    t.disabled = true;
    const m = box.querySelector('#r-msg');
    if (t.dataset.go === 'reiniciar') {
      const r = await post('/configuracion/restart').catch((err) => ({ ok: false, error: err.message }));
      if (!r.ok) { m.className = 'msg bad'; m.textContent = r.error || 'No se pudo reiniciar'; t.disabled = false; return; }
      m.className = 'msg ok'; m.textContent = 'Reiniciando… la página vuelve sola.';
      UX.waitBack(() => { m.className = 'msg bad'; m.textContent = 'No volvió sola. Probá recargar en un rato.'; });
    } else {
      const r = await post('/onboarding/factory-reset').catch((err) => ({ ok: false, error: err.message }));
      if (!r.ok) { m.className = 'msg bad'; m.textContent = r.error || 'No se pudo'; t.disabled = false; return; }
      m.className = 'msg ok'; m.textContent = `Volviendo a la bienvenida. En unos 30 segundos aparece su red ${r.ap || ''}: escaneá el QR con el celu o decí "ei Brúmexa".`;
    }
  });
}
