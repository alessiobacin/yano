// Accesso OAuth ai server MCP remoti (Stripe, Gmail, Meta…). L'utente entra dal browser una volta; i token stanno
// sul Mac (~/.yano/mcp-oauth.json, 0600) e si rinnovano da soli. Gli agenti passano dal gateway e non li vedono mai.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson } from "./config.mjs";

const file = () => path.join(HOME, "mcp-oauth.json");
export const CALLBACK = `http://127.0.0.1:${Number(process.env.YANO_GATEWAY_PORT || 7046)}/oauth/callback`;
const PENDING_MS = 15 * 60_000;
const load = () => {
  try { return { connections: {}, pending: {}, ...readJson(file()) }; } catch { return { connections: {}, pending: {} }; }
};
function save(data) {
  fs.mkdirSync(HOME, { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file());
}
const update = (fn) => { const data = load(); const out = fn(data); save(data); return out; };

const https = (value, what) => {
  const u = new URL(value);
  if (u.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(u.hostname)) throw new Error(`${what}: https is required`);
  return u;
};
const getJson = async (url, fetcher) => {
  try {
    const r = await fetcher(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
};
const wellKnown = (base, name) => {
  const u = new URL(base);
  const tail = u.pathname.replace(/\/$/, "");
  return [`${u.origin}/.well-known/${name}${tail}`, ...(tail ? [`${u.origin}${tail}/.well-known/${name}`, `${u.origin}/.well-known/${name}`] : [])];
};
const first = async (urls, fetcher, ok) => {
  for (const url of urls) {
    const found = await getJson(url, fetcher);
    if (found && ok(found)) return found;
  }
  return null;
};

/** Chi autorizza l'accesso a questo server (RFC 9728 e 8414). */
export async function discover(url, { fetcher = fetch } = {}) {
  https(url, "server address");
  const resource = await first(wellKnown(url, "oauth-protected-resource"), fetcher, (d) => d.resource);
  const issuer = resource?.authorization_servers?.[0] ?? new URL(url).origin;
  const server = await first([...wellKnown(issuer, "oauth-authorization-server"), ...wellKnown(issuer, "openid-configuration")], fetcher, (d) => d.authorization_endpoint && d.token_endpoint);
  if (!server) throw new Error(`${new URL(url).host} does not offer a browser sign-in`);
  for (const k of ["authorization_endpoint", "token_endpoint"]) https(server[k], k);
  return { resource: resource?.resource ?? null, scopes: resource?.scopes_supported ?? server.scopes_supported ?? [], server };
}

const clientFor = (endpoint) => Object.values(load().connections).find((c) => c.tokenEndpoint === endpoint && c.client?.secret)?.client ?? null;
/** C'è già un'applicazione da riusare (quella di Google vale per tutti i suoi servizi)? Allora non la si chiede di nuovo. */
export const hasClient = (name, config) => Boolean(load().connections[name]?.client || (/\.googleapis\.com\//.test(config.url) && clientFor("https://oauth2.googleapis.com/token")));

/** Prepara l'accesso: restituisce l'indirizzo da aprire nel browser. Il gateway riceve la risposta. */
export async function begin(name, config, { clientId, clientSecret, fetcher = fetch } = {}) {
  const found = await discover(config.url, { fetcher });
  // Un'applicazione propria (es. quella di Google) vale per tutti i servizi dello stesso fornitore.
  let client = clientId ? { id: clientId, secret: clientSecret || null } : (load().connections[name]?.client ?? (config.client === "manual" ? clientFor(found.server.token_endpoint) : null));
  if (!client) {
    if (!found.server.registration_endpoint) throw Object.assign(new Error(`${name} needs the client id and secret of your own OAuth application (redirect address: ${CALLBACK})`), { needsClient: true });
    const r = await fetcher(found.server.registration_endpoint, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ client_name: "yano", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body.client_id) throw new Error(`${name}: registration refused (HTTP ${r.status}${body.error_description ? `, ${String(body.error_description).slice(0, 160)}` : ""})`);
    client = { id: body.client_id, secret: body.client_secret ?? null };
  }
  const state = crypto.randomBytes(24).toString("base64url");
  const verifier = crypto.randomBytes(48).toString("base64url");
  const scopes = config.scopes ?? found.scopes;
  const auth = new URL(found.server.authorization_endpoint);
  const params = { response_type: "code", client_id: client.id, redirect_uri: CALLBACK, state, code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", ...(scopes.length ? { scope: scopes.join(" ") } : {}), ...(found.resource && !config.scopes ? { resource: found.resource } : {}), ...(config.params ?? {}) };
  for (const [k, v] of Object.entries(params)) auth.searchParams.set(k, v);
  update((d) => {
    for (const [k, p] of Object.entries(d.pending)) if (Date.now() - p.at > PENDING_MS) delete d.pending[k];
    d.pending[state] = { at: Date.now(), name, url: config.url, verifier, client, tokenEndpoint: found.server.token_endpoint, resource: config.scopes ? null : found.resource };
  });
  return auth.toString();
}

async function tokenRequest(endpoint, client, fields, fetcher) {
  const body = new URLSearchParams({ ...fields, client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}) });
  const r = await fetcher(endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body, signal: AbortSignal.timeout(20_000) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.access_token) throw new Error(`sign-in refused (HTTP ${r.status}${data.error ? `, ${String(data.error).slice(0, 80)}` : ""})`);
  return { access: data.access_token, refresh: data.refresh_token ?? null, expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null };
}

/** Risposta del browser: vale una volta sola e solo per un accesso chiesto da poco. */
export async function finish({ state, code, error }, { fetcher = fetch } = {}) {
  const pending = update((d) => { const p = d.pending[state]; delete d.pending[state]; return p; });
  if (!pending || Date.now() - pending.at > PENDING_MS) throw new Error("this sign-in has expired: start it again from yano");
  if (error || !code) throw new Error(`${pending.name}: sign-in refused (${String(error ?? "no code").slice(0, 80)})`);
  const token = await tokenRequest(pending.tokenEndpoint, pending.client, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, code_verifier: pending.verifier, ...(pending.resource ? { resource: pending.resource } : {}) }, fetcher);
  update((d) => { d.connections[pending.name] = { url: pending.url, client: pending.client, tokenEndpoint: pending.tokenEndpoint, resource: pending.resource, ...token, at: new Date().toISOString() }; });
  return pending.name;
}

const renewing = new Map();
/** Indirizzo e token valido di una connessione; si rinnova quando sta per scadere. */
export async function access(name, { fetcher = fetch } = {}) {
  const c = load().connections[name];
  if (!c) throw new Error(`${name}: not connected`);
  if (!c.expiresAt || c.expiresAt - Date.now() > 60_000) return { url: c.url, token: c.access };
  if (!c.refresh) throw new Error(`${name}: the sign-in has expired, connect it again`);
  // Due richieste insieme non devono consumare due volte lo stesso refresh token.
  if (!renewing.has(name)) renewing.set(name, (async () => {
    const t = await tokenRequest(c.tokenEndpoint, c.client, { grant_type: "refresh_token", refresh_token: c.refresh, ...(c.resource ? { resource: c.resource } : {}) }, fetcher);
    update((d) => { if (d.connections[name]) Object.assign(d.connections[name], t, { refresh: t.refresh ?? c.refresh }); });
    return { url: c.url, token: t.access };
  })().finally(() => renewing.delete(name)));
  return renewing.get(name);
}

/** Collegata e utilizzabile (senza rete): mai i valori. */
export function connected(name) {
  const c = load().connections[name];
  return Boolean(c && (c.refresh || !c.expiresAt || c.expiresAt > Date.now()));
}
export function forget(name) {
  return update((d) => { const had = Boolean(d.connections[name]); delete d.connections[name]; return had; });
}
