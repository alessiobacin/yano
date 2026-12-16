// Push: il broker NON crea notifiche. Usa l'Android MCP, con il segreto api registrato
// in `mfa.push.mcp`, solo per rilevare — entro l'allowlist app+testo — e approvare la notifica
// che il servizio ha già inviato, con l'id opaco che restituisce il tool.
import { YError } from '../errors.mjs';
import { callMcpHttp, mcpHttpTarget } from '../broker/mcphttp.mjs';
import { ARC_ACTION, ARC_LIST, actionFor, jsonBlock, matchesNotification, notificationsOf } from '../broker/androidmcp.mjs';

const REQUIRED_TOOLS = ['get_device_status', 'wait_notification', 'approve_notification'];
const WAIT_SLICE_SEC = 20; // una chiamata breve alla volta: il broker controlla anche la pagina
const ARC_SLICE_MS = 1000; // ARC 1.13.0 elenca, non attende: si interroga a passi brevi

function unavailable(message) {
  return new YError('MFA_UNAVAILABLE', message);
}

/** Target validato: se il segreto api non ha la forma attesa, ci si ferma (fail-closed). */
function target(secret) {
  try {
    return mcpHttpTarget(secret);
  } catch (e) {
    throw unavailable(`server Android MCP non utilizzabile: ${e.message}`);
  }
}

async function rpc({ secret, method, params, timeoutMs = 30000, redact = (s) => s, lookup }) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  let out;
  try {
    out = await callMcpHttp({ secret, headers: { 'content-type': 'application/json', accept: 'application/json' }, body, timeoutMs, redact, lookup });
  } catch (e) {
    if (e?.code === 'TIMEOUT') throw e;
    throw unavailable('server Android MCP non raggiungibile');
  }
  let reply;
  try {
    reply = JSON.parse(out.body.toString('utf8'));
  } catch {
    throw new YError('MFA_RESOLVER_FAILED', 'risposta del server Android MCP non leggibile');
  }
  if (reply.error) throw new YError('MFA_RESOLVER_FAILED', `server Android MCP: ${reply.error.message ?? 'errore'}`);
  // tools/list restituisce il valore direttamente, tools/call dentro un blocco di contenuto
  if (reply.result?.tools) return { isError: false, value: reply.result, text: null };
  const content = reply.result?.content?.find((c) => c.type === 'text');
  const text = content?.text;
  let value = {};
  if (content) {
    try {
      value = JSON.parse(content.text);
    } catch {
      value = {};
    }
  }
  if (reply.result?.isError) return { isError: true, value, text };
  return { isError: false, value, text };
}

/**
 * ARC 1.13.0: solo due tool sulle notifiche. Il primo elenco fa da stato — se il telefono o il
 * listener non rispondono ci si ferma —, poi si interroga a passi brevi fino alla scadenza.
 */
async function arcApprove({ cfg, secret, submittedAt, timeoutMs, redact, lookup }) {
  const notBeforeMs = submittedAt - cfg.clockSkewSec * 1000;
  const deadline = Date.now() + timeoutMs;
  const list = async () => {
    const call = await rpc({
      secret,
      method: 'tools/call',
      params: { name: ARC_LIST, arguments: { package_name: cfg.app, limit: 50 } },
      timeoutMs: 15000,
      redact,
      lookup,
    });
    // un errore del telefono o del listener non è «nessuna notifica»: ci si ferma
    if (call.isError) throw unavailable('il telefono non ha restituito le notifiche: controlla il collegamento e il listener');
    return notificationsOf(jsonBlock(call.text));
  };
  let found = (await list()).filter((n) => matchesNotification(n, cfg, notBeforeMs));
  while (!found.length) {
    const leftMs = deadline - Date.now();
    if (leftMs <= 0) throw new YError('TIMEOUT', 'nessuna approvazione entro il tempo previsto');
    await new Promise((r) => setTimeout(r, Math.min(ARC_SLICE_MS, leftMs)));
    found = (await list()).filter((n) => matchesNotification(n, cfg, notBeforeMs));
  }
  // più notifiche del servizio: non si sceglie la prima, si dice che è ambiguo
  if (found.length > 1) throw new YError('MFA_RESOLVER_FAILED', 'più notifiche del servizio: non si sceglie la prima');
  const pick = actionFor(found[0], cfg.approveAction);
  const verdict = await rpc({
    secret,
    method: 'tools/call',
    params: { name: ARC_ACTION, arguments: { notification_id: pick.notificationId, action_id: pick.actionId } },
    timeoutMs: 15000,
    redact,
    lookup,
  });
  // una sola volta per login: nessun secondo tentativo con lo stesso id
  if (verdict.isError) throw new YError('MFA_RESOLVER_FAILED', 'approvazione della notifica non riuscita');
  return { method: 'push' };
}

/**
 * Attende e approva la notifica del servizio. Restituisce `{ method: 'push' }` quando
 * l'utente ha approvato; altrimenti solleva l'errore del contratto (424/403/504).
 */
export async function awaitPushApproval({ cfg, secret, submittedAt, now = Date.now(), timeoutMs = cfg.timeoutSec * 1000, redact, lookup }) {
  target(secret);
  const list = await rpc({ secret, method: 'tools/list', timeoutMs: 10000, redact, lookup });
  const names = new Set((list.value.tools ?? []).map((t) => t?.name));
  // ARC 1.13.0: i due tool reali delle notifiche, non quelli astratti del ramo legacy
  if (names.has(ARC_LIST) && names.has(ARC_ACTION)) return await arcApprove({ cfg, secret, submittedAt, timeoutMs, redact, lookup });
  const missing = REQUIRED_TOOLS.filter((n) => !names.has(n));
  if (missing.length) throw unavailable(`server Android MCP senza i tool richiesti: ${missing.join(', ')}`);

  const status = await rpc({ secret, method: 'tools/call', params: { name: 'get_device_status', arguments: {} }, timeoutMs: 10000, redact, lookup });
  // senza telefono collegato il broker si ferma e chiede: nessun tentativo di aggirare
  if (status.isError || status.value.connected !== true) throw unavailable('nessun telefono collegato: collega il dispositivo e riprova');

  // tolleranza di orologio fra telefono e broker sul campo postedAt
  const notBefore = new Date(submittedAt - cfg.clockSkewSec * 1000).toISOString();
  const deadline = now + timeoutMs;
  for (;;) {
    const leftSec = Math.ceil((deadline - Date.now()) / 1000);
    if (leftSec <= 0) break;
    const wait = await rpc({
      secret,
      method: 'tools/call',
      params: { name: 'wait_notification', arguments: { app: cfg.app, text: cfg.textPattern, notBefore, timeoutSec: Math.min(WAIT_SLICE_SEC, leftSec) } },
      timeoutMs: (Math.min(WAIT_SLICE_SEC, leftSec) + 5) * 1000,
      redact,
      lookup,
    });
    const n = wait.value;
    const matches =
      !wait.isError &&
      n?.notificationId &&
      n.app === cfg.app &&
      String(n.text ?? '').includes(cfg.textPattern) &&
      Date.parse(n.postedAt) >= Date.parse(notBefore);
    // notifica di un'altra app o con altro testo: ignorata, non approvata
    if (!matches) {
      await new Promise((r) => setTimeout(r, 300)); // nessuna attesa affannosa sull'MCP
      continue;
    }
    const verdict = await rpc({ secret, method: 'tools/call', params: { name: 'approve_notification', arguments: { notificationId: n.notificationId } }, timeoutMs: 15000, redact, lookup });
    if (verdict.isError) throw new YError('MFA_RESOLVER_FAILED', 'approvazione della notifica non riuscita');
    if (verdict.value.result === 'denied') throw new YError('MFA_APPROVAL_DENIED', "l'utente ha negato l'accesso");
    if (verdict.value.result !== 'approved') throw new YError('MFA_RESOLVER_FAILED', 'esito di approvazione non riconosciuto');
    return { method: 'push' };
  }
  throw new YError('TIMEOUT', 'nessuna approvazione entro il tempo previsto');
}
