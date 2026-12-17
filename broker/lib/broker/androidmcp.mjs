// Adattatore per Android Remote Control MCP 1.13.0 (danielealbano/android-remote-control-mcp,
// GPL-3.0-or-later, programma esterno: qui non c'è suo codice, solo il protocollo via rete).
// Solo i due tool delle notifiche: qualunque altra richiesta non arriva al telefono.
import { YError } from '../errors.mjs';
import { tailnetOrigin } from '../mfa/tailnet.mjs';

export const ARC_LIST = 'android_notification_list';
export const ARC_ACTION = 'android_notification_action';

// Protocollo minimo: niente risorse, prompt, sampling o batch.
const RPC_METHODS = new Set(['initialize', 'ping', 'tools/list', 'tools/call', 'notifications/initialized', 'notifications/cancelled']);

/** Il target di un segreto `mcp.tailnetOnly` è un IP della tailnet: vale a ogni richiesta, non al salvataggio. */
export function assertTailnetTarget(secret) {
  if (!secret?.mcp?.tailnetOnly) return;
  if (!secret.origin || !tailnetOrigin(secret.origin)) {
    throw new YError('SSRF_BLOCKED', "l'MCP Android si raggiunge solo su un IP letterale della tailnet");
  }
}

/**
 * Un solo messaggio JSON-RPC ammesso, con i soli metodi necessari: un `tools/call` fuori elenco
 * viene fermato qui, prima dell'upstream.
 */
export function checkRpc(secret, body) {
  let msg;
  try {
    msg = JSON.parse(body.toString('utf8'));
  } catch {
    throw new YError('BAD_REQUEST', 'corpo JSON-RPC non valido');
  }
  if (Array.isArray(msg) || typeof msg !== 'object' || msg === null) throw new YError('BAD_REQUEST', 'un solo messaggio JSON-RPC alla volta');
  if (typeof msg.method !== 'string' || !RPC_METHODS.has(msg.method)) throw new YError('BAD_REQUEST', `metodo non ammesso: ${msg.method}`);
  if (msg.method === 'tools/call' && !secret.mcp.tools.includes(msg.params?.name)) {
    throw new YError('FORBIDDEN', `tool non ammesso: ${msg.params?.name}`);
  }
  return { method: msg.method };
}

/** `tools/list` mostrato al client: solo le definizioni dichiarate nel segreto, id e metadati intatti. */
export function filterToolsList(secret, text) {
  let reply;
  try {
    reply = JSON.parse(text);
  } catch {
    return JSON.stringify({ result: { tools: [] } });
  }
  if (!Array.isArray(reply?.result?.tools)) {
    return JSON.stringify({ ...reply, result: { ...reply?.result, tools: [] } });
  }
  const tools = reply.result.tools.filter((t) => secret.mcp.tools.includes(t?.name));
  return JSON.stringify({ ...reply, result: { ...reply.result, tools } });
}

// ARC mette un avviso anti-prompt-injection prima del JSON: si legge il blocco, non il primo carattere.
// shortcut: si prende il primo { o [ della risposta, non un formato dichiarato; se ARC cambia forma, si aggiorna qui.
export function jsonBlock(text) {
  const s = String(text ?? '');
  const at = s.search(/[[{]/);
  if (at < 0) return null;
  try {
    return JSON.parse(s.slice(at));
  } catch {
    return null;
  }
}

/** Elenco delle notifiche, qualunque sia l'involucro che l'app usa. */
export function notificationsOf(value) {
  const list = Array.isArray(value) ? value : value?.notifications;
  return Array.isArray(list) ? list.filter((n) => n && typeof n === 'object') : [];
}

const stamp = (value) => {
  if (typeof value === 'number') {
    // epoch in secondi o millisecondi: sotto 1e11 sono secondi (fino al 5138 in ms)
    return value < 1e11 ? value * 1000 : value;
  }
  return Date.parse(String(value ?? ''));
};

/** App, testo e tempo: la notifica è quella del servizio solo se tutti e tre tornano. */
export function matchesNotification(n, cfg, notBeforeMs) {
  if ((n.package_name ?? n.package) !== cfg.app) return false;
  const text = [n.text, n.big_text].filter((t) => typeof t === 'string').join('\n');
  if (!text.includes(cfg.textPattern)) return false;
  const ts = stamp(n.timestamp ?? n.posted_at ?? n.postedAt);
  return Number.isFinite(ts) && ts >= notBeforeMs;
}

/**
 * Il bottone da premere: `approveAction` esatto (case-sensitive) oppure l'unico bottone non testuale.
 * Mai il primo di molti: due candidati sono un errore, non una scelta.
 */
export function actionFor(n, approveAction) {
  const all = (Array.isArray(n.actions) ? n.actions : []).filter((a) => a && typeof a.action_id === 'string' && a.action_id);
  let pick;
  if (approveAction) {
    const hit = all.filter((a) => a.title === approveAction);
    if (hit.length !== 1) throw new YError('MFA_RESOLVER_FAILED', `azione "${approveAction}" non presente una volta sola nella notifica`);
    pick = hit[0];
  } else {
    // le azioni di risposta testuale non approvano niente
    const plain = all.filter((a) => typeof a.title === 'string' && a.title.trim() && !a.remote_input && !a.is_reply && a.semantic_action !== 'reply');
    if (plain.length !== 1) throw new YError('MFA_RESOLVER_FAILED', 'notifica con più azioni: serve mfa.push.approveAction');
    pick = plain[0];
  }
  const notificationId = n.id ?? n.notification_id ?? n.key ?? null;
  if (!notificationId) throw new YError('MFA_RESOLVER_FAILED', 'notifica senza identificativo');
  return { notificationId, actionId: pick.action_id };
}
