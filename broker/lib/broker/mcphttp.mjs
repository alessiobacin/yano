// Ponte MCP remoto via HTTP: il bearer lo inserisce il broker, il corpo JSON-RPC passa tal quale.
// Il client non sceglie host né percorso: la destinazione è l'origine fissa + l'unico percorso ammesso.
import http from 'node:http';
import https from 'node:https';
import { YError } from '../errors.mjs';
import { assertAllowedTarget } from './net.mjs';
import { validatePath } from './http.mjs';
import { assertTailnetTarget } from './androidmcp.mjs';

const MAX_RESPONSE = 1024 * 1024;
// Header inoltrati al server MCP: qualunque altro header del client è ignorato.
const FORWARD = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version'];

/** Destinazione e validazione: il segreto deve essere un api con auth header e un solo percorso POST. */
export function mcpHttpTarget(secret) {
  if (secret.kind !== 'api') throw new YError('USAGE_UNDECLARED', 'il segreto non è di tipo api');
  if (!secret.origin) throw new YError('USAGE_UNDECLARED', 'il segreto non ha un origine dichiarata');
  if ((secret.auth?.type ?? 'header') !== 'header') throw new YError('USAGE_UNDECLARED', 'MCP HTTP richiede autenticazione in un header');
  if (!secret.allow?.methods?.includes('POST')) throw new YError('USAGE_UNDECLARED', 'MCP HTTP richiede POST fra i metodi ammessi');
  if ((secret.allow?.paths ?? []).length !== 1) throw new YError('USAGE_UNDECLARED', 'MCP HTTP richiede un solo percorso in allow.paths');
  return { url: secret.origin + validatePath(secret.allow.paths[0]) };
}

function requestOnce({ url, headers, body, timeoutMs }) {
  const lib = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, { method: 'POST', headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) });
      };
      res.on('data', (c) => {
        if (size + c.length > MAX_RESPONSE) return res.destroy();
        chunks.push(c);
        size += c.length;
      });
      res.on('end', done);
      res.on('close', done);
      res.on('error', done);
    });
    req.on('timeout', () => req.destroy(new YError('TIMEOUT', `l upstream non ha risposto entro ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Inoltra un corpo JSON-RPC così com'è. `headers` sono quelli già filtrati dal chiamante.
 * Risposta: `{ status, contentType, sessionId, body }` col corpo già redatto.
 */
export async function callMcpHttp({ secret, headers = {}, body = Buffer.alloc(0), timeoutMs = 60000, redact = (s) => s, lookup } = {}) {
  const { url } = mcpHttpTarget(secret);
  // un segreto `mcp.tailnetOnly` non esce dalla tailnet nemmeno se il file cambia dopo il salvataggio
  assertTailnetTarget(secret);
  await assertAllowedTarget(secret.origin, { allowPrivate: secret.allowPrivate, lookup });
  const out = {};
  for (const name of FORWARD) if (headers[name] !== undefined) out[name] = String(headers[name]);
  out[secret.auth.name] = secret.auth.scheme ? `${secret.auth.scheme} ${secret.key}` : secret.key;
  out['content-length'] = String(body.length);
  let res;
  try {
    res = await requestOnce({ url, headers: out, body, timeoutMs });
  } catch (e) {
    if (e?.code === 'TIMEOUT') throw e;
    throw new YError('UPSTREAM_ERROR', `server MCP non raggiungibile: ${e?.message ?? e}`);
  }
  return {
    status: res.status,
    contentType: Array.isArray(res.headers['content-type']) ? res.headers['content-type'][0] : res.headers['content-type'],
    sessionId: res.headers['mcp-session-id'],
    body: Buffer.from(redact(res.buf.toString('utf8'))),
  };
}
