'use strict';

/**
 * lib/business-data.js
 *
 * ¿El negocio ya tiene cargados sus datos para el agente?
 *
 *   check() → Promise<true | false | null>
 *     true  = hay datos (instrucciones propias, documentos o planillas)
 *     false = faltan: no hay agente, o es el "Principal" que se crea solo con
 *             el negocio (descripción de plantilla) y sin documentos
 *     null  = no se pudo saber (API caída, etc.) — no se avisa nada
 *
 * Usa GET /agent/config de la API (el mismo que usa el agente de voz).
 */

const ragAuth  = require('./rag-auth');
const ragToken = require('./rag-token');

// Descripción que la API le pone al agente al crear el negocio
// (brumexa-rag-api-v2/src/routes/admin/businesses.ts).
const TEMPLATE_CONTEXT = /^Sos el asistente de voz de .*\. Respondé de forma amable y concisa\.$/;

async function check() {
  try {
    await ragAuth.ensureAuth();
    const businessId = ragAuth.getBusinessId();
    if (!businessId) return null;
    const { url, deviceId } = ragToken.getApiInfo();
    const qs = new URLSearchParams({ businessId, ...(deviceId ? { deviceId } : {}) });
    const res = await fetch(`${url}/agent/config?${qs}`, {
      headers: { Authorization: ragAuth.getAuthHeader() },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const cfg = await res.json();
    if (!cfg.agentId) return false;

    const context = String(cfg.resolved?.businessContext || '').trim();
    const ownContext = !!context && !TEMPLATE_CONTEXT.test(context);
    const k = cfg.inlineKnowledge;
    const hasDocs = !!k && ((k.docs || 0) + (k.left || 0) > 0);
    return ownContext || hasDocs;
  } catch (e) {
    console.warn('[business-data] no pude chequear los datos del negocio:', e.message);
    return null;
  }
}

module.exports = { check };
