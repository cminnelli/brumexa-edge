'use strict';

/**
 * lib/environments.js
 *
 * El switch Local / Hosteado del panel (Conexión): con qué servidor habla
 * Brumexa, sin tipear URLs ni claves.
 *
 *   status(remote)            → { active, current, hosted, local }
 *   switchTo(target, remote)  → { ok, ... }  (lanza Error con un texto para mostrar)
 *
 * "local" es la compu desde donde se abrió el panel: `remote` es la IP de ese
 * navegador, así que no hay que saber ni escribir la IP (y sigue andando si el
 * router se la cambia). "localhost" no sirve: para la Raspberry es ella misma.
 *
 * Primero prueba y después cambia: si el servidor no responde o no conoce a
 * este equipo, todo queda como estaba.
 */

const HOSTED_API   = 'https://brumexa-rag-api.onrender.com';
const HOSTED_ADMIN = 'https://brumexaadmin.vercel.app';
const LOCAL_API_PORT   = 4000;
const LOCAL_ADMIN_PORT = 4200;

// Render (plan gratis) se duerme sin uso y tarda hasta ~1 min en despertar.
const HOSTED_TIMEOUT_MS = 75000;
const LOCAL_TIMEOUT_MS  = 4000;

const clean = (u) => String(u || '').trim().replace(/\/+$/, '');

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return ''; }
}

function isLocalHost(h) {
  if (h === 'localhost' || h === '::1' || h.endsWith('.local') || /^f[cd][0-9a-f]{2}:/.test(h)) return true;
  return /^\d+(\.\d+){3}$/.test(h) && /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(h);
}

/** URL de la API en la compu que abrió el panel, o null si no se puede armar. */
function localUrlFrom(remote) {
  const ip = String(remote || '').replace(/^::ffff:/i, '');
  if (!ip || /^fe80:/i.test(ip)) return null;   // IPv6 de enlace local: no sirve en una URL
  if (ip === '::1' || ip.startsWith('127.')) return `http://localhost:${LOCAL_API_PORT}`;
  return `http://${ip.includes(':') ? `[${ip}]` : ip}:${LOCAL_API_PORT}`;
}

/**
 * getVal(key)   valor actual del .env ('' si no está)
 * apply(vars)   guarda esas variables en el .env y conecta con las credenciales nuevas
 */
function createEnvironments({ getVal, apply, fetchImpl = fetch, hostedTimeoutMs = HOSTED_TIMEOUT_MS, localTimeoutMs = LOCAL_TIMEOUT_MS }) {
  let busy = false;

  const hostedUrl = () => clean(getVal('HOSTED_API_URL')) || HOSTED_API;
  const current   = () => ({ url: clean(getVal('RAG_API_URL')), deviceId: getVal('BRUMEXA_DEVICE_ID'), apiKey: getVal('BRUMEXA_API_KEY') });
  const kindOf    = (url) => {
    const h = hostOf(url);
    return !h ? 'other' : h === hostOf(hostedUrl()) ? 'hosted' : isLocalHost(h) ? 'local' : 'other';
  };
  // Los "Entornos guardados" de Conexión → Cuenta también sirven de fuente.
  const presets = (kind) => [1, 2, 3]
    .map((n) => ({ url: clean(getVal(`CREDS_PRESET_${n}_URL`)), deviceId: getVal(`CREDS_PRESET_${n}_DEVICE`), apiKey: getVal(`CREDS_PRESET_${n}_KEY`) }))
    .filter((p) => kindOf(p.url) === kind);

  function localUrls(remote) {
    const cur = current().url;
    return [...new Set([localUrlFrom(remote), clean(getVal('LOCAL_API_URL')), kindOf(cur) === 'local' ? cur : '', ...presets('local').map((p) => p.url)].filter(Boolean))];
  }

  function credentials(kind) {
    const K = kind.toUpperCase(), seen = new Set();
    return [{ deviceId: getVal(`ENV_${K}_DEVICE`), apiKey: getVal(`ENV_${K}_KEY`) }, ...presets(kind), current()]
      .filter((c) => c.deviceId && c.apiKey && !seen.has(`${c.deviceId}|${c.apiKey}`) && seen.add(`${c.deviceId}|${c.apiKey}`));
  }

  function status(remote) {
    const { url } = current();
    return {
      active: kindOf(url), current: url,
      hosted: { url: hostedUrl(), adminUrl: clean(getVal('HOSTED_ADMIN_URL')) || HOSTED_ADMIN },
      // El admin local solo atiende en la misma compu: por eso localhost.
      local:  { url: localUrls(remote)[0] || null, adminUrl: `http://localhost:${LOCAL_ADMIN_PORT}` },
    };
  }

  /** ¿Hay una API de Brumexa ahí? (no alcanza con que algo conteste) */
  async function responds(url, timeoutMs) {
    try {
      const r = await fetchImpl(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      return r.ok && (await r.json()).status === 'ok';
    } catch { return false; }
  }

  /** true = entra; false = la API no conoce ese equipo o esa clave. */
  async function accepts(url, c) {
    let r;
    try {
      r = await fetchImpl(`${url}/auth/device`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: c.deviceId, api_key: c.apiKey }), signal: AbortSignal.timeout(15000),
      });
    } catch { throw new Error('El servidor dejó de responder. Probá de nuevo.'); }
    if (r.ok) return true;
    if (r.status === 429) throw new Error('Demasiados intentos seguidos. Esperá unos minutos y probá de nuevo.');
    if (r.status >= 500) throw new Error(`El servidor respondió con un error (${r.status}). Probá de nuevo.`);
    return false;
  }

  async function switchTo(target, remote) {
    if (target !== 'hosted' && target !== 'local') throw new Error('Entorno inválido');
    if (busy) throw new Error('Ya se está cambiando de servidor: esperá un momento.');
    busy = true;
    try {
      const urls = target === 'hosted' ? [hostedUrl()] : localUrls(remote);
      const timeout = target === 'hosted' ? hostedTimeoutMs : localTimeoutMs;
      const up = await Promise.all(urls.map((u) => responds(u, timeout)));
      const url = urls[up.indexOf(true)];
      if (!url) {
        throw new Error(target === 'hosted'
          ? 'El servidor hosteado no responde. Fijate que Brumexa tenga internet y probá de nuevo.'
          : `No encontré Brumexa prendido en esta compu${urls[0] ? ` (${urls[0]})` : ''}. Abrí esta página desde la compu donde corre, levantá Brumexa ahí y probá de nuevo. Si ya está prendido, puede estar bloqueándolo el firewall de Windows (puerto ${LOCAL_API_PORT}).`);
      }

      let creds = null;
      for (const c of credentials(target)) if (await accepts(url, c)) { creds = c; break; }
      if (!creds) {
        throw new Error(`El servidor ${target === 'hosted' ? 'hosteado' : 'local'} responde, pero no conoce a este equipo. Crealo en el admin de ese servidor y cargá su nombre y clave en Cuenta.`);
      }

      // Se recuerda el equipo de cada lado: puede tener otra clave en cada base.
      const vars = { RAG_API_URL: url, BRUMEXA_DEVICE_ID: creds.deviceId, BRUMEXA_API_KEY: creds.apiKey };
      const from = current(), fromKind = kindOf(from.url);
      if (fromKind !== 'other' && fromKind !== target && from.deviceId && from.apiKey) {
        vars[`ENV_${fromKind.toUpperCase()}_DEVICE`] = from.deviceId;
        vars[`ENV_${fromKind.toUpperCase()}_KEY`]    = from.apiKey;
      }
      vars[`ENV_${target.toUpperCase()}_DEVICE`] = creds.deviceId;
      vars[`ENV_${target.toUpperCase()}_KEY`]    = creds.apiKey;
      if (target === 'local') vars.LOCAL_API_URL = url;
      await apply(vars);
      return { ok: true, ...status(remote) };
    } finally { busy = false; }
  }

  return { status, switchTo };
}

module.exports = { createEnvironments, localUrlFrom, isLocalHost };
