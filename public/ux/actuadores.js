'use strict';

(function () {

// Sistema › Actuadores: los equipos del local que Brumexa maneja por voz
// ("prendé la luz de la X2D"). Lista + formulario para agregar o editar.
//   BxActuators(el)   (los datos: /setup/actuators, ver lib/actuators)
window.BxActuators = function BxActuators(el) {
  const { esc, get, post, toast, head, grp, card, sw, seg, wireSeg, wireSwitch, info } = UX;
  const TYPE = { bambu: 'Impresora Bambu Lab', http: 'Pedido HTTP (Shelly, Home Assistant, webhook)' };
  const BAMBU_ACTIONS = ['prender luz', 'apagar luz'];
  let list = [];

  el.innerHTML = `
    ${head('Actuadores', 'Equipos del local que Brumexa puede manejar cuando se lo pedís: "prendé la luz de la X2D".', ['sistema', 'Sistema'])}
    <div id="a-list"></div>
    <div id="a-form"></div>`;
  const $ = (s) => el.querySelector(s);

  const actionsOf = (a) => (a.tipo === 'bambu' ? BAMBU_ACTIONS : (a.http?.acciones || []).map((x) => x.nombre));

  function renderList() {
    $('#a-list').innerHTML = grp('Equipos', list.length ? card(list.map((a) => `
      <div class="row" style="flex-wrap:wrap;gap:10px">
        <span class="stack"><span>${esc(a.nombre)}${a.pin ? ' · pide PIN' : ''}</span><span>${esc(TYPE[a.tipo] || a.tipo)}${a.alias?.length ? ` · también: ${esc(a.alias.join(', '))}` : ''}</span></span>
        <span class="btns" style="flex-wrap:wrap">
          ${actionsOf(a).map((n) => `<button type="button" class="btn sm" data-test="${esc(a.id)}" data-acc="${esc(n)}">${esc(n)}</button>`).join('')}
          <button type="button" class="btn sm" data-edit="${esc(a.id)}">Editar</button>
          <button type="button" class="btn sm danger" data-del="${esc(a.id)}">Borrar</button>
        </span>
      </div>`).join('')) : card('<div class="row"><span class="mut">Todavía no hay equipos. Agregá el primero abajo.</span></div>'),
    '<button type="button" class="btn sm" id="a-new">Agregar equipo</button>');
    $('#a-new').onclick = () => form({ tipo: 'bambu', pin: false, alias: [] });
  }

  $('#a-list').addEventListener('click', async (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.test) {
      t.disabled = true;
      try { const r = await post(`/setup/actuators/${t.dataset.test}/test`, { accion: t.dataset.acc }); toast(r.ok ? `Listo: ${t.dataset.acc}` : r.error, !r.ok); }
      catch (err) { toast(err.message, true); }
      t.disabled = false;
    } else if (t.dataset.edit) form(list.find((a) => a.id === t.dataset.edit));
    else if (t.dataset.del) {
      if (!confirm('¿Borrar este equipo?')) return;
      await fetch(`/setup/actuators/${t.dataset.del}`, { method: 'DELETE' });
      load();
    }
  });

  const input = (id, label, value, extra = '') => `<div class="row"><label for="${id}" style="font-size:15px">${label}</label><input id="${id}" class="inp" type="text" autocomplete="off" spellcheck="false" value="${esc(value ?? '')}" ${extra}></div>`;
  const httpRow = (x = {}) => `<div class="row h-act" style="flex-wrap:wrap;gap:8px">
      <input class="inp h-n" placeholder="Acción (ej. prender)" value="${esc(x.nombre || '')}" style="width:150px">
      <select class="inp h-m" style="width:90px">${['GET', 'POST', 'PUT'].map((m) => `<option${(x.metodo || 'GET') === m ? ' selected' : ''}>${m}</option>`).join('')}</select>
      <input class="inp mono h-u" placeholder="http://192.168.0.50/relay/0?turn=on" value="${esc(x.url || '')}" style="flex:1;min-width:220px">
      <input class="inp mono h-b" placeholder="Cuerpo (opcional, JSON)" value="${esc(x.cuerpo || '')}" style="flex-basis:100%">
    </div>`;

  function form(a) {
    const b = a.bambu || {};
    $('#a-form').innerHTML = grp(a.id ? `Editar: ${esc(a.nombre)}` : 'Equipo nuevo', card(`
      ${input('f-n', 'Nombre', a.nombre, 'placeholder="Luz de la impresora 2"')}
      ${input('f-al', 'También le dicen', (a.alias || []).join(', '), 'placeholder="X2D, la impresora grande"')}
      <div class="row"><span style="font-size:15px">Tipo</span>${seg('f-t', Object.entries({ bambu: 'Bambu Lab', http: 'HTTP' }), a.tipo, 'Tipo')}</div>
      <div class="row"><span class="lbl" style="font-size:15px">Pide el PIN${info('Si está prendido, solo se puede usar después de decir el PIN del modo encargado (como el volumen).', 'el PIN')}</span>${sw('f-pin', a.pin, 'Pide el PIN')}</div>
      <div id="f-bambu" ${a.tipo === 'bambu' ? '' : 'hidden'}>
        ${input('f-ip', 'IP de la impresora', b.ip, 'placeholder="192.168.0.40" inputmode="decimal"')}
        ${input('f-se', 'Número de serie', b.serie)}
        ${input('f-co', 'Código de acceso', b.codigo)}
        <div class="row"><span class="mut" style="font-size:13px">IP y código: en la pantalla de la impresora › Red. Tiene que estar en modo LAN con el modo desarrollador prendido. Acciones: prender luz, apagar luz.</span></div>
      </div>
      <div id="f-http" ${a.tipo === 'http' ? '' : 'hidden'}>
        <div id="f-acts">${(a.http?.acciones?.length ? a.http.acciones : [{}]).map(httpRow).join('')}</div>
        <div class="row"><button type="button" class="btn sm" id="f-add">Otra acción</button></div>
      </div>
      <div class="row"><span></span><span class="btns"><button type="button" class="btn sm" id="f-cancel">Cancelar</button><button type="button" class="btn sm primary" id="f-save">Guardar</button></span></div>
    `) + '<p class="msg" id="f-msg" role="status"></p>');
    let tipo = a.tipo, pin = !!a.pin;
    wireSeg(el, 'f-t', (k) => { tipo = k; $('#f-bambu').hidden = k !== 'bambu'; $('#f-http').hidden = k !== 'http'; });
    wireSwitch(el, 'f-pin', (on) => { pin = on; });
    $('#f-add').onclick = () => $('#f-acts').insertAdjacentHTML('beforeend', httpRow());
    $('#f-cancel').onclick = () => { $('#a-form').innerHTML = ''; };
    $('#f-save').onclick = async () => {
      const body = {
        id: a.id, nombre: $('#f-n').value, tipo, pin,
        alias: $('#f-al').value.split(',').map((s) => s.trim()).filter(Boolean),
        bambu: { ip: $('#f-ip').value.trim(), serie: $('#f-se').value.trim(), codigo: $('#f-co').value.trim() },
        http: { acciones: [...el.querySelectorAll('.h-act')].map((r) => ({ nombre: r.querySelector('.h-n').value.trim(), metodo: r.querySelector('.h-m').value, url: r.querySelector('.h-u').value.trim(), cuerpo: r.querySelector('.h-b').value.trim() })).filter((x) => x.nombre || x.url) },
      };
      try {
        const r = await post('/setup/actuators', body);
        if (!r.ok) throw new Error(r.error || 'No se pudo guardar');
        $('#a-form').innerHTML = ''; toast('Guardado'); load();
      } catch (err) { $('#f-msg').textContent = err.message; $('#f-msg').className = 'msg bad'; }
    };
    $('#a-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function load() {
    try { list = (await get('/setup/actuators')).actuadores || []; } catch (e) { toast(e.message, true); }
    renderList();
  }
  load();
};

})();
