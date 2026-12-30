'use strict';

/**
 * lib/connections.js
 *
 * Las conexiones guardadas del panel (Conexión): a qué servidor habla Brumexa
 * y con qué nombre y clave se presenta. Se guardan en el .env, en los mismos
 * CREDS_PRESET_n_* de siempre; la que está en uso es RAG_API_URL +
 * BRUMEXA_DEVICE_ID + BRUMEXA_API_KEY, así que sobrevive a los reinicios.
 *
 *   list(remote)                                       → para pintar (sin claves)
 *   save({ slot?, name, url, deviceId, apiKey? }, remote) → { slot }  sin slot = nueva
 *   use(slot, remote)                                  → conecta con esa
 *   remove(slot)
 *
 * Los errores son textos para mostrar. Al conectar, primero prueba y después
 * cambia: si el servidor no responde o rechaza la clave, todo queda como estaba.
 */

const MAX_CONNECTIONS = 10;
const NAME_MAX = 24;
// Render (plan gratis) se duerme sin uso y tarda hasta ~1 min en despertar.
const REMOTE_TIMEOUT_MS = 75000;
const LOCAL_TIMEOUT_MS  = 5000;

const one   = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();   // una línea: va a un .env
const clean = (u) => one(u).replace(/\/+$/, '');
const fail  = (msg) => { throw new Error(msg); };

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return ''; }
}
const isSelf = (h) => h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
const isLan  = (h) => isSelf(h) || h.endsWith('.local') || /^f[cd][0-9a-f]{2}:/.test(h) ||
  (/^\d+(\.\d+){3}$/.test(h) && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(h));

/** URL de la API en la compu que abrió el panel (puerto 4000), o null. */
function thisComputerUrl(remote) {
  const ip = String(remote || '').replace(/^::ffff:/i, '');
  if (!ip || /^fe80:/i.test(ip)) return null;   // IPv6 de enlace local: no sirve en una URL
  if (isSelf(ip)) return 'http://localhost:4000';
  return `http://${ip.includes(':') ? `[${ip}]` : ip}:4000`;
}

/**
 * getVal(key)   valor actual del .env ('' si no está)
 * write(vars)   guarda esas variables en el .env
 * connect(c)    pasa a hablar con { url, deviceId, apiKey } ya mismo
 */
function createConnections({ getVal, write, connect, fetchImpl = fetch, remoteTimeoutMs = REMOTE_TIMEOUT_MS, localTimeoutMs = LOCAL_TIMEOUT_MS }) {
  let busy = false;
  async function exclusive(fn) {
    if (busy) fail('Ya se está cambiando de servidor: esperá un momento.');
    busy = true;
    try { return await fn(); } finally { busy = false; }
  }

  const same    = (a, b) => a.url === b.url && a.deviceId === b.deviceId && a.apiKey === b.apiKey;
  const current = () => ({ url: clean(getVal('RAG_API_URL')), deviceId: getVal('BRUMEXA_DEVICE_ID'), apiKey: getVal('BRUMEXA_API_KEY') });
  const read    = (slot) => ({ slot, name: getVal(`CREDS_PRESET_${slot}_NAME`), url: clean(getVal(`CREDS_PRESET_${slot}_URL`)), deviceId: getVal(`CREDS_PRESET_${slot}_DEVICE`), apiKey: getVal(`CREDS_PRESET_${slot}_KEY`) });
  const slots   = () => Array.from({ length: MAX_CONNECTIONS }, (_, i) => read(i + 1));
  const saved   = () => slots().filter((c) => c.name || c.url || c.deviceId || c.apiKey);
  const activeOf = (all) => { const cur = current(); return all.find((c) => same(c, cur)) || null; };
  const vars    = (slot, c) => ({ [`CREDS_PRESET_${slot}_NAME`]: c.name, [`CREDS_PRESET_${slot}_URL`]: c.url, [`CREDS_PRESET_${slot}_DEVICE`]: c.deviceId, [`CREDS_PRESET_${slot}_KEY`]: c.apiKey });
  const envVars = (c) => ({ RAG_API_URL: c.url, BRUMEXA_DEVICE_ID: c.deviceId, BRUMEXA_API_KEY: c.apiKey });

  function freeSlot() {
    const used = new Set(saved().map((c) => c.slot));
    for (let s = 1; s <= MAX_CONNECTIONS; s++) if (!used.has(s)) return s;
    return fail(`Ya hay ${MAX_CONNECTIONS} conexiones guardadas: borrá una primero.`);
  }
  function find(slot) {
    return saved().find((c) => c.slot === Number(slot)) || fail('Esa conexión ya no existe. Recargá la página.');
  }
  // Nombre para la conexión en uso cuando todavía no tiene (equipos de antes).
  function guessName(url) {
    const h = hostOf(url), base = (isLan(h) ? 'Local' : /onrender\.com$/.test(h) ? 'Hosteado' : h || 'Actual').slice(0, NAME_MAX - 3);
    const names = new Set(saved().map((c) => c.name.toLowerCase()));
    let name = base;
    for (let i = 2; names.has(name.toLowerCase()); i++) name = `${base} ${i}`;
    return name;
  }

  function list(remote) {
    const all = saved(), active = activeOf(all), cur = current();
    return {
      connections: all.map((c) => ({ slot: c.slot, name: c.name || '(sin nombre)', url: c.url, deviceId: c.deviceId, hasKey: !!c.apiKey, active: c === active })),
      current: { url: cur.url, deviceId: cur.deviceId, hasKey: !!cur.apiKey, saved: !!active, suggestedName: active ? active.name : guessName(cur.url) },
      thisComputer: thisComputerUrl(remote),
    };
  }

  /** Lanza si no se puede conectar con esos datos. No cambia nada. */
  async function check(c, remote) {
    const h = hostOf(c.url), lan = isLan(h);
    let up = false;
    try {
      const r = await fetchImpl(`${c.url}/health`, { signal: AbortSignal.timeout(lan ? localTimeoutMs : remoteTimeoutMs) });
      up = r.ok && (await r.json()).status === 'ok';   // no alcanza con que algo conteste
    } catch { /* no responde */ }
    if (!up) {
      const mine = thisComputerUrl(remote);
      if (isSelf(h) && mine && !isSelf(hostOf(mine))) fail(`"localhost" es el propio dispositivo, no tu compu. Para conectarte a esta compu usá ${mine}`);
      fail(lan ? `No encontré Brumexa prendido en ${c.url}. Levantalo y probá de nuevo; si ya está prendido, puede estar bloqueándolo el firewall de esa compu.`
        : `${c.url} no responde. Revisá la dirección y que Brumexa tenga internet, y probá de nuevo.`);
    }
    let r;
    try {
      r = await fetchImpl(`${c.url}/auth/device`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: c.deviceId, api_key: c.apiKey }), signal: AbortSignal.timeout(15000),
      });
    } catch { fail('El servidor dejó de responder. Probá de nuevo.'); }
    if (r.ok) return;
    if (r.status === 429) fail('El servidor frenó los intentos por unos minutos. Esperá y probá de nuevo.');
    if (r.status === 401) fail(`El servidor responde, pero rechazó la clave de "${c.deviceId}". Generá una nueva en el admin de ese servidor: Dispositivos → ${c.deviceId} → Credenciales y provisión.`);
    if (r.status === 403) fail(`"${c.deviceId}" está inactivo en ese servidor. Activalo en el admin.`);
    fail(`El servidor respondió con un error (${r.status}). Probá de nuevo.`);
  }

  // Los datos de la pantalla de edición. Clave vacía = la que ya estaba guardada.
  function fromForm(input) {
    const all = saved(), active = activeOf(all), cur = current();
    const old = input.slot ? find(input.slot) : input.fromCurrent && !active ? cur : null;
    const c = { name: one(input.name), url: clean(input.url), deviceId: one(input.deviceId), apiKey: one(input.apiKey) || old?.apiKey || '' };
    return { all, active, cur, old, c };
  }
  function checkFields(c, old) {
    if (!/^https?:$/.test((() => { try { return new URL(c.url).protocol; } catch { return ''; } })())) fail('La dirección del servidor tiene que empezar con http:// o https://');
    if (!c.deviceId) fail('Falta el nombre del equipo.');
    if (!c.apiKey) fail('Falta la clave del equipo.');
    if (c.apiKey !== old?.apiKey && !/^brx_[0-9a-f]{64}$/i.test(c.apiKey)) fail(`La clave parece incompleta: tiene ${c.apiKey.length} caracteres y deberían ser 68 (empieza con "brx_").`);
  }

  /** Prueba los datos tal como están en pantalla, sin guardarlos. inUse: son los que Brumexa ya está usando. */
  function test(input, remote) {
    return exclusive(async () => {
      const { cur, old, c } = fromForm(input);
      checkFields(c, old);
      await check(c, remote);
      return { inUse: same(c, cur) };
    });
  }

  /** fromCurrent: guarda la conexión en uso, que todavía no tenía nombre. */
  function save(input, remote) {
    return exclusive(async () => {
      const { all, active, cur, old, c } = fromForm(input);
      if (!c.name) fail('Ponele un nombre a la conexión.');
      if (c.name.length > NAME_MAX) fail(`El nombre puede tener hasta ${NAME_MAX} letras.`);
      if (all.some((x) => x !== old && x.slot !== old?.slot && x.name.toLowerCase() === c.name.toLowerCase())) fail(`Ya hay una conexión que se llama "${c.name}". Elegí otro nombre.`);
      checkFields(c, old);

      const inUse = !!old && (old === cur || old.slot === active?.slot);
      const changed = inUse && !same(c, cur);
      if (changed) await check(c, remote);
      const slot = old?.slot || freeSlot();
      write({ ...vars(slot, c), ...(changed ? envVars(c) : {}) });
      if (changed) connect(c);
      return { slot };
    });
  }

  function use(slot, remote) {
    return exclusive(async () => {
      const c = find(slot), cur = current(), active = activeOf(saved());
      if (!c.url || !c.deviceId || !c.apiKey) fail(`A "${c.name}" le faltan datos: completala en Editar.`);
      if (active?.slot === c.slot) return;
      await check(c, remote);
      // La que estaba en uso sin guardar no se pierde: queda en la lista.
      const keep = !active && cur.url && cur.deviceId && cur.apiKey ? vars(freeSlot(), { ...cur, name: guessName(cur.url) }) : {};
      write({ ...keep, ...envVars(c) });
      connect(c);
    });
  }

  function remove(slot) {
    return exclusive(async () => {
      const c = find(slot);
      if (activeOf(saved())?.slot === c.slot) fail('Está en uso. Elegí otra conexión antes de borrarla.');
      write(vars(c.slot, { name: '', url: '', deviceId: '', apiKey: '' }));
    });
  }

  return { list, test, save, use, remove };
}

module.exports = { createConnections, hostOf, isSelf, isLan, thisComputerUrl, MAX_CONNECTIONS };
