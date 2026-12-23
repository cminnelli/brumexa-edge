'use strict';

/**
 * lib/rag-token.js
 *
 * Pide un token de LiveKit por conversación a brumexa-rag-api-v2
 * (POST /livekit/token). Cada llamada crea una sala nueva y efímera
 * en LiveKit (no hay una sala fija por dispositivo) — por eso se llama
 * una vez por sesión, nunca se reutiliza el token entre sesiones.
 *
 * Puerto de brumexa-device-client/src/livekitToken.ts.
 */

const ragAuth = require('./rag-auth');

// let (no const) — setCredentials() los cambia en caliente junto con
// ragAuth.setCredentials() desde /configuracion, sin reiniciar el proceso.
// Mismo motivo que en rag-auth.js: sacar la barra final evita un
// "//livekit/token" si alguien la tipeó con "/" al final.
function _stripTrailingSlash(url) { return url ? url.replace(/\/+$/, '') : url; }

let RAG_API_URL = _stripTrailingSlash(process.env.RAG_API_URL) || 'http://localhost:4000';
let DEVICE_ID    = process.env.BRUMEXA_DEVICE_ID;

function setCredentials({ ragApiUrl, deviceId } = {}) {
  if (ragApiUrl !== undefined && ragApiUrl !== '') RAG_API_URL = _stripTrailingSlash(ragApiUrl);
  if (deviceId  !== undefined && deviceId  !== '') DEVICE_ID   = deviceId;
}

// Para otros pedidos a la misma API (ver lib/local-greeting.js).
function getApiInfo() { return { url: RAG_API_URL, deviceId: DEVICE_ID }; }

// Devuelve { token, roomName, serverUrl, businessId }.
// listenFirst: "hey brumexa" → el agente no saluda; la primera pregunta va
// grabada (ver lib/livekit-session.js sendQuestion).
// preconnect: sala sin agente; se lo llama después con requestDispatch().
async function requestRoomToken({ listenFirst = false, preconnect = false } = {}) {
  await ragAuth.ensureAuth();

  const businessId = ragAuth.getBusinessId();
  const branchId    = ragAuth.getBranchId();
  if (!businessId) {
    throw new Error('No hay businessId — revisá BRUMEXA_DEVICE_ID/DEFAULT_BUSINESS_ID en .env');
  }

  console.log('🎫 API RAG → pidiendo token de LiveKit…');
  const ask = () => fetch(`${RAG_API_URL}/livekit/token`, {
    method:  'POST',
    headers: {
      'Authorization': ragAuth.getAuthHeader(),
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      businessId,
      deviceId: DEVICE_ID,
      ...(branchId ? { branchId } : {}),
      identity: `device-${DEVICE_ID}-${Date.now()}`,
      ...(listenFirst ? { listenFirst: true } : {}),
      ...(preconnect ? { preconnect: true } : {}),
    }),
  });
  let res = await ask();
  // Token de dispositivo rechazado (vencido o revocado): se pide uno nuevo y
  // se reintenta una vez, así un "ei brúmexa" no falla por la credencial.
  if (res.status === 401) {
    ragAuth.invalidate();
    await ragAuth.ensureAuth();
    res = await ask();
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    console.log(`❌ API RAG → no se pudo obtener el token (HTTP ${res.status})`);
    throw new Error(`Error obteniendo token LiveKit (${res.status}): ${body?.error || 'desconocido'}`);
  }

  const data = await res.json();
  console.log(`✅ Token LiveKit → recibido, sala "${data.roomName}"`);
  return data;
}

// Llama al agente a una sala pre-conectada (POST /livekit/dispatch).
async function requestDispatch(roomName) {
  await ragAuth.ensureAuth();
  const res = await fetch(`${RAG_API_URL}/livekit/dispatch`, {
    method: 'POST',
    headers: { 'Authorization': ragAuth.getAuthHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName, businessId: ragAuth.getBusinessId() }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`No se pudo llamar al agente (HTTP ${res.status})`);
}

module.exports = { requestRoomToken, requestDispatch, setCredentials, getApiInfo };
