'use strict';

// Pantalla "Actualizando Brumexa" — se monta sola en la web (la carga
// public/index.html). Mientras se instala una versión nueva (pedida desde el admin
// o desde /configuracion) tapa la página y no deja tocar nada: al final el
// server se reinicia y cualquier cambio a medias se perdería. Muestra el paso
// real (GET /configuracion/update/status), sigue durante el reinicio y, cuando
// vuelve con la versión nueva, muestra "Lista" y recarga.
// La esfera es la de Inicio pensando, con la misma luz que corre por la tira
// de la Brumexa real mientras se actualiza (leds.updating: un cometa).
// Si hay una orden del admin esperando que termine la charla, muestra un
// aviso chico abajo.
(function () {
  if (window.__bxUpdateOverlay) return;
  window.__bxUpdateOverlay = true;

  const STEPS = {
    prepare:  { label: 'Preparando',                   pct: 4 },
    download: { label: 'Descargando la versión nueva', pct: 16 },
    verify:   { label: 'Verificando la descarga',      pct: 30 },
    install:  { label: 'Instalando componentes',       pct: 40 },
    switch:   { label: 'Cambiando a la versión nueva', pct: 88 },
    restart:  { label: 'Reiniciando',                  pct: 94 },
  };
  const ORDER = Object.keys(STEPS);
  const INSTALL_TO = 85;          // "instalando" es el paso largo: la barra avanza sola hasta acá
  const INSTALL_TAU_MS = 45000;

  let phase = 'idle';             // idle | running | restarting | done | failed
  let startVersion = null, startBoot = null, info = {}, step = null, stepSince = 0, timer = null, root = null, pill = null, orb = null;

  const css = `
  #bx-up{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:20px;overflow:auto;
    background:var(--bg,#f5f5f7);font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;
    color:var(--text,#1d1d1f);animation:bxFade .5s ease both}
  #bx-up .box{width:min(380px,100%);text-align:center}
  #bx-up .orb{width:min(300px,72vw,42vh);margin:0 auto -4px}
  #bx-up h2{margin:0;font:800 26px/1.2 Manrope,Inter,system-ui,sans-serif;letter-spacing:-.02em;text-wrap:balance}
  #bx-up .sub{margin:8px 0 0;font-size:14px;line-height:1.45;text-wrap:balance;color:var(--muted,#86868b)}
  #bx-up .bar{height:4px;margin:28px 0 10px;border-radius:99px;overflow:hidden;background:color-mix(in srgb,var(--text,#000) 9%,transparent)}
  #bx-up .fill{height:100%;width:0;border-radius:99px;background:var(--accent,#8b7cf0);transition:width .9s cubic-bezier(.4,0,.2,1)}
  #bx-up[data-phase="done"] .fill{background:var(--ok,#30b15c)}
  #bx-up[data-phase="failed"] .bar{display:none}
  #bx-up .step{display:flex;justify-content:space-between;gap:12px;font-size:13px;color:var(--text,#1d1d1f)}
  #bx-up .step span:last-child{color:var(--muted,#86868b);font-variant-numeric:tabular-nums}
  #bx-up .note{margin:22px 0 0;font-size:13px;line-height:1.45;text-wrap:balance;color:var(--muted,#86868b)}
  #bx-up .btn{display:none;margin:20px auto 0;padding:13px 24px;border:0;border-radius:99px;cursor:pointer;
    background:var(--text,#1d1d1f);color:var(--bg,#fff);font:600 14px/1 Inter,system-ui,sans-serif}
  #bx-up .btn:focus-visible{outline:3px solid color-mix(in srgb,var(--accent,#6d28d9) 40%,transparent);outline-offset:2px}
  #bx-up[data-phase="failed"] .btn{display:inline-block}
  #bx-up .cancel{display:none;margin:16px auto 0;padding:12px 22px;border-radius:99px;cursor:pointer;background:transparent;
    border:1px solid color-mix(in srgb,var(--text,#000) 14%,transparent);color:var(--text,#1d1d1f);font:500 14px/1 Inter,system-ui,sans-serif;transition:background .2s}
  #bx-up .cancel:hover:not(:disabled){background:color-mix(in srgb,var(--text,#000) 6%,transparent)}
  #bx-up .cancel:disabled{opacity:.5;cursor:default}
  #bx-up .cancel:focus-visible{outline:3px solid color-mix(in srgb,var(--accent,#6d28d9) 40%,transparent);outline-offset:2px}
  #bx-up[data-phase="running"] .cancel,#bx-up[data-phase="restarting"] .cancel{display:inline-block}
  #bx-up[data-cancel="0"] .cancel{visibility:hidden}   /* guarda el lugar: que no salte todo */
  #bx-up[data-phase="cancelled"] .bar,#bx-up[data-phase="cancelled"] .step{display:none}
  #bx-up[data-phase="done"] .step,#bx-up[data-phase="failed"] .step{display:none}
  #bx-pill{position:fixed;left:50%;bottom:calc(18px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:2147482999;
    display:flex;align-items:center;gap:9px;max-width:calc(100% - 32px);padding:10px 16px;border-radius:99px;
    background:color-mix(in srgb,var(--surface,#fff) 82%,transparent);-webkit-backdrop-filter:blur(18px) saturate(170%);backdrop-filter:blur(18px) saturate(170%);
    border:1px solid color-mix(in srgb,var(--text,#000) 9%,transparent);box-shadow:0 10px 30px -12px rgba(0,0,0,.3);
    font:500 12.5px/1.3 -apple-system,BlinkMacSystemFont,"Inter",system-ui,sans-serif;color:var(--text,#1d1d1f);animation:bxFade .4s ease both}
  #bx-pill i{width:7px;height:7px;flex:none;border-radius:50%;background:var(--accent,#6d28d9);animation:bxBreath 1.6s ease-in-out infinite}
  @keyframes bxFade{from{opacity:0}to{opacity:1}}
  @keyframes bxBreath{0%,100%{opacity:.35}50%{opacity:1}}
  @media (prefers-reduced-motion:reduce){#bx-up,#bx-up *,#bx-pill,#bx-pill *{animation:none!important;transition:none!important}}`;

  function el(tag, attrs, html) {
    const e = document.createElement(tag);
    Object.assign(e, attrs || {});
    if (html != null) e.innerHTML = html;
    return e;
  }

  function mount() {
    if (root) return;
    document.head.appendChild(el('style', { id: 'bx-up-css', textContent: css }));
    root = el('div', { id: 'bx-up' });
    root.setAttribute('role', 'alertdialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-labelledby', 'bx-up-title');
    root.innerHTML = `
      <div class="box">
        <div class="orb" aria-hidden="true"><canvas></canvas></div>
        <h2 id="bx-up-title">Actualizando Brumexa</h2>
        <p class="sub"></p>
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="fill"></div></div>
        <div class="step" aria-live="polite"><span></span><span></span></div>
        <p class="note">No la desenchufes. Tarda alrededor de un minuto y vuelve sola.</p>
        <button type="button" class="cancel">Cancelar</button>
        <button type="button" class="btn">Entendido</button>
      </div>`;
    root.querySelector('.btn').addEventListener('click', unmount);
    root.querySelector('.cancel').addEventListener('click', cancel);
    document.body.appendChild(root);
    for (const c of document.body.children) if (c !== root && c.id !== 'bx-pill') c.inert = true;
    document.documentElement.style.overflow = 'hidden';
    startOrb();
  }

  function startOrb() {
    if (!window.BxOrb) return;
    const mine = orb = window.BxOrb(root.querySelector('.orb canvas'));
    // Los colores de este equipo. Si no llegan (ya se está reiniciando), quedan los de la marca.
    window.LedSim?.load().then((look) => {
      if (orb !== mine || (phase !== 'running' && phase !== 'restarting')) return;
      const strip = window.LedSim.mirror(look);
      strip.to('actualiza');
      mine.strip(strip.fill);
    }).catch(() => {});
  }

  function unmount() {
    if (!root) return;
    orb?.stop();
    orb = null;
    root.remove();
    root = null;
    for (const c of document.body.children) c.inert = false;
    document.documentElement.style.overflow = '';
    phase = 'idle';
    startVersion = null;
    startBoot = null;
  }

  const short = (h) => (h ? String(h).slice(0, 7) : '');

  function render(pct, stepText, stepCount) {
    mount();
    if (root.dataset.phase !== phase) {
      root.dataset.phase = phase;
      const busy = phase === 'running' || phase === 'restarting';
      if (!busy) orb?.strip(null);   // verde o rojo: son los colores de la esfera, no los de la tira
      orb?.set({ mode: busy ? 'think' : phase === 'done' ? 'ok' : phase === 'failed' ? 'err' : 'sleep', amp: 0 });
    }
    const title = phase === 'done' ? 'Lista' : phase === 'failed' ? 'No se pudo actualizar'
      : phase === 'cancelled' ? 'Actualización cancelada' : 'Actualizando Brumexa';
    root.querySelector('h2').textContent = title;
    const v = short(info.newVersion || info.target);
    const channel = info.branch === 'dev' ? 'canal Pruebas' : 'canal Estable';
    const who = info.source === 'admin' ? 'pedida desde el panel de administración' : 'pedida desde esta Brumexa';
    root.querySelector('.sub').textContent =
      phase === 'done' ? `Ya tiene la versión ${short(info.doneVersion)}. Recargando…`
      : phase === 'failed' ? (info.error || 'Algo falló durante la instalación.')
      : phase === 'cancelled' ? 'No se instaló nada.'
      : `${v ? 'Versión ' + v : 'Última versión'} · ${channel} · ${who}`;
    root.querySelector('.note').textContent = phase === 'failed'
      ? 'Sigue funcionando con la versión que tenía. Podés volver a intentarlo.'
      : phase === 'cancelled' ? 'Sigue funcionando con la versión que tenía.'
      : phase === 'done' ? 'Todo listo.' : 'No la desenchufes. Tarda alrededor de un minuto y vuelve sola.';
    // Cancelar: solo mientras se puede (antes del cambio de carpetas).
    const canCancel = phase === 'running' && (info.cancellable || info.cancelling);
    root.dataset.cancel = canCancel ? '1' : '0';
    const cb = root.querySelector('.cancel');
    cb.disabled = !!info.cancelling;
    cb.textContent = info.cancelling ? 'Cancelando…' : 'Cancelar';
    root.querySelector('.fill').style.width = pct + '%';
    root.querySelector('.bar').setAttribute('aria-valuenow', String(Math.round(pct)));
    const [a, b] = root.querySelectorAll('.step span');
    a.textContent = stepText || '';
    b.textContent = stepCount || '';
  }

  function progressPct() {
    const s = STEPS[step] || STEPS.prepare;
    if (step === 'install') {
      const k = 1 - Math.exp(-(Date.now() - stepSince) / INSTALL_TAU_MS);
      return s.pct + (INSTALL_TO - s.pct) * k;
    }
    return s.pct;
  }

  function showRunning() {
    const i = ORDER.indexOf(step);
    render(progressPct(), (STEPS[step] || STEPS.prepare).label + '…', i >= 0 ? `Paso ${i + 1} de ${ORDER.length}` : '');
  }

  function setPill(pending) {
    if (pending && !root) {
      if (!pill) {
        pill = el('div', { id: 'bx-pill' }, '<i></i><span>Hay una actualización lista: se instala cuando termine la charla.</span>');
        pill.setAttribute('role', 'status');
        if (!document.getElementById('bx-up-css')) document.head.appendChild(el('style', { id: 'bx-up-css', textContent: css }));
        document.body.appendChild(pill);
      }
    } else if (pill) { pill.remove(); pill = null; }
  }

  async function cancel() {
    info = { ...info, cancelling: true };
    showRunning();
    try {
      const r = await fetch('/configuracion/update/cancel', { method: 'POST' });
      if (!r.ok) info = { ...info, cancelling: false, cancellable: false };   // ya estaba terminando
    } catch { info = { ...info, cancelling: false }; }
    showRunning();
    poll();
  }

  async function poll() {
    let s = null;
    try {
      const r = await fetch('/configuracion/update/status', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (r.ok) s = await r.json();
    } catch { /* server reiniciándose o sin red */ }

    if (!s) {
      if (phase === 'running' || phase === 'restarting') { phase = 'restarting'; step = 'restart'; showRunning(); }
      return schedule();
    }
    setPill(s.pending);

    if (s.active) {
      if (phase !== 'running') { phase = 'running'; startVersion = startVersion || s.version; startBoot = startBoot || s.bootId; }
      if (s.step !== step) { step = s.step; stepSince = s.stepAt || Date.now(); }
      info = { ...info, ...s };
      showRunning();
    } else if (phase === 'running' || phase === 'restarting') {
      // Volvió con otra versión, o el server se reinició (mismo commit, otro canal).
      const newVersion = s.version && startVersion && s.version !== startVersion;
      const rebooted = s.bootId && startBoot && s.bootId !== startBoot;
      if (newVersion || rebooted || (phase === 'restarting' && !s.failed && !s.cancelled)) {
        phase = 'done';
        info.doneVersion = s.version;
        render(100, '', '');
        setTimeout(() => location.reload(), 2400);
        return;
      }
      if (s.cancelled) {
        phase = 'cancelled';
        render(0, '', '');
        setTimeout(unmount, 2600);
        return;
      }
      if (s.failed) {
        phase = 'failed';
        info = { ...info, error: s.error };
        render(0, '', '');
        root.querySelector('.btn').focus();
        return;
      }
      if (phase === 'running') unmount();     // ya estaba al día: no había nada que instalar
    }
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (phase === 'done' || phase === 'failed' || phase === 'cancelled') return;
    timer = setTimeout(poll, phase === 'running' || phase === 'restarting' ? 1000 : 4000);
  }

  // Si la pestaña estaba en segundo plano, mirar apenas vuelve.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && phase !== 'done' && phase !== 'failed' && phase !== 'cancelled') poll(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', poll);
  else poll();
})();
