'use strict';

(function () {

// Voz: tiempos y volúmenes de la charla. Cada slider guarda solo
// (POST /setup/config) y se aplica en caliente.
UX.view('voz', {
  title: 'Voz',
  mount(el) {
    const { get, save, toast, grp, card, range, wireRange, info, sw, wireSwitch, head } = UX;
    const ROWS = [
      { id: 'v-pre', key: 'micPrerollMs', label: 'No perder el comienzo', min: 100, max: 500, step: 50, def: 300, fmt: (v) => `${v} ms`, out: (v) => v,
        infoText: 'Guarda un poquito de audio antes de confirmar que es voz, así no se pierde la primera sílaba. Este tiempo se suma a cada respuesta. Recomendado: 300 ms.' },
      { id: 'v-pau', key: 'ledHangoverMs', label: 'Pausa antes de responder', min: 400, max: 1500, step: 50, def: 600, fmt: (v) => `${v} ms`, out: (v) => v,
        infoText: 'Cuánto silencio espera antes de dar por terminada tu frase. Más corto responde antes; muy corto te puede cortar a mitad de frase. Recomendado: 600 ms.' },
      { id: 'v-sil', key: 'silenceTimeoutMs', label: 'Terminar si nadie habla', min: 0, max: 120, step: 5, def: 20, fmt: (v) => (+v ? `${v} s` : 'nunca'), inn: (v) => Math.round((parseInt(v, 10) || 20000) / 1000), out: (v) => Math.round(parseFloat(v) * 1000),
        infoText: 'Si nadie habla en este tiempo, termina la charla y vuelve a dormirse. Todo a la izquierda: nunca la termina sola.' },
      { id: 'v-mic', key: 'micGain', label: 'Volumen del micrófono', min: 0, max: 20, step: 0.5, def: 4, fmt: (v) => `${(+v).toFixed(1)}×`, out: (v) => v,
        infoText: 'Cuánto amplifica el micrófono. Subilo si te oye bajito; bajalo si se satura.' },
      { id: 'v-not', key: 'notificationVolume', label: 'Volumen de avisos', min: 0, max: 3, step: 0.1, def: 1, fmt: (v) => `${(+v).toFixed(1)}×`, out: (v) => v,
        infoText: 'Qué tan fuerte suenan los avisos (conectada, sin Wi‑Fi, etc.), aparte de la voz de Brumexa.' },
    ];
    el.innerHTML = `
      ${head('Voz')}
      ${grp('Tiempos y volúmenes', card(ROWS.map((r) => range({ ...r, value: r.def })).join('')))}
      ${grp('Avisos', card(`<div class="row"><span class="lbl">Sonidos de aviso${info('Los sonidos cortos al conectarse, al quedarse sin Wi‑Fi o sin servidor. Apagados, Brumexa avisa solo con la luz.', 'Sonidos de aviso')}</span>${sw('v-snd', true, 'Sonidos de aviso')}</div>`))}
      <p class="note">Los cambios se aplican al instante. La sensibilidad de Silero se prueba en Sistema › Pruebas.</p>`;

    get('/setup/config').then((c) => {
      ROWS.forEach((r) => {
        const raw = c[r.key], v = r.inn ? r.inn(raw) : (raw === undefined || raw === '' ? r.def : parseFloat(raw));
        const inp = el.querySelector(`#${r.id}`); inp.value = v;
        el.querySelector(`#${r.id}-v`).textContent = r.fmt(inp.value);
      });
      el.querySelector('#v-snd').setAttribute('aria-checked', String(c.notificationSoundsEnabled !== 'false'));
    }).catch((e) => toast(`No se pudo leer la configuración: ${e.message}`, true));

    ROWS.forEach((r) => wireRange(el, r.id, r.fmt, (v) => save({ [r.key]: r.out(v) })));
    wireSwitch(el, 'v-snd', (on) => save({ notificationSoundsEnabled: on }));
  },
});
})();
