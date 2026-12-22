'use strict';

// Actualizar a mano. Lo normal es actualizar desde el panel de admin; esto
// queda en Laboratorio › Avanzado para cuando el admin no llega a la Pi.
//   BxUpdate.html()   la tarjeta
//   BxUpdate.wire(el) la conecta (el = contenedor que la tiene)
(function () {
  const html = () => UX.grp('Actualizar a mano', `<div class="card pad">
    <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px">
      <span style="display:flex;flex-direction:column;gap:2px"><span style="font-size:15px">Versión instalada</span><span class="mono mut" style="font-size:13px" id="u-ver">…</span></span>
      <span class="btns"><select class="inp" id="u-br" style="width:auto" aria-label="Versión"><option value="main">Estable</option><option value="dev">Pruebas</option></select><button type="button" class="btn" id="u-go">Buscar actualizaciones</button></span>
    </div>
    <p class="note" style="margin:8px 0 0;padding:0">Lo normal es actualizar desde el panel de admin. Usá esto solo si el admin no llega a Brumexa.</p>
    <p class="msg" id="u-msg" role="status"></p>
    <div class="console mono" id="u-log" hidden style="min-height:0;max-height:200px"></div>
  </div>`);

  function wire(el) {
    const { esc, get, post } = UX;
    const $ = (s) => el.querySelector(s);
    const msg = (t, bad) => { $('#u-msg').textContent = t; $('#u-msg').className = `msg ${bad ? 'bad' : 'ok'}`; };

    get('/configuracion/version').then((d) => {
      if (!d.ok) { $('#u-ver').textContent = d.error || '—'; $('#u-go').disabled = true; return; }
      const ch = d.branch === 'main' ? 'Estable' : d.branch === 'dev' ? 'Pruebas' : d.branch;
      $('#u-ver').textContent = `${d.hash} · ${ch}${d.behind === 0 ? ' · al día' : d.behind ? ' · hay una versión nueva' : ''}`;
      if (d.branch && !['main', 'dev'].includes(d.branch)) $('#u-br').insertAdjacentHTML('beforeend', `<option value="${esc(d.branch)}">${esc(d.branch)}</option>`);
      if (d.branch) $('#u-br').value = d.branch;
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
      const b = $('#u-go'); b.disabled = true; b.textContent = 'Buscando…'; msg('');
      startLog();
      let d;
      try { d = await post(stash ? '/configuracion/update/stash-and-retry' : '/configuracion/update', { branch: $('#u-br').value }); }
      catch (e) { d = { ok: false, error: e.message }; }
      if (d.ok && d.upToDate) { msg('Ya tenés la última versión.'); $('#u-log').hidden = true; }
      else if (d.ok) { msg('Actualizada. Reiniciando…'); UX.waitBack(() => msg('El servidor no volvió solo. Revisá pm2 en Laboratorio › Terminal.', true)); return; }
      else if (d.reason === 'local-changes') {
        msg('Hay archivos sin guardar en el código del equipo (casi siempre algo que generó la Pi). Se pueden guardar aparte sin borrar nada.', true);
        $('#u-msg').insertAdjacentHTML('beforeend', ' <button type="button" class="textlink" id="u-stash">Guardar aparte y actualizar</button>');
        $('#u-stash').addEventListener('click', () => update(true));
      } else msg(d.error || d.output || 'No se pudo actualizar', true);
      b.disabled = false; b.textContent = 'Buscar actualizaciones';
    }
    $('#u-go').addEventListener('click', () => update(false));
  }

  window.BxUpdate = { html, wire };
})();
