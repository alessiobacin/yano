// Dotazioni degli agenti: server MCP pronti, accesso dal browser, provider di modelli diretti, guida delle API.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-equipment-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const HOME = process.env.YANO_HOME;
fs.mkdirSync(HOME, { recursive: true });
const write = (file, value) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)));
write(path.join(tmp, "work", "teams", "prova", "team.json"), {
  name: "prova", label: "Prova", playbook: "incarico", playbooks: ["incarico"], container: { cpus: 1 }, origin: { source: "x" },
  agents: { capo: { level: "manager", prompt: "a.md", cli: { git: "storia" } }, autore: { level: "worker", prompt: "a.md" } },
  mcpAvailable: {
    "brave-search": { config: { command: "npx", args: ["-y", "x"], env: { BRAVE_API_KEY: "${BRAVE_API_KEY}" }, url: null }, needs: ["BRAVE_API_KEY"], roles: ["autore"] },
    "stripe-sandbox": { config: { url: "https://mcp.stripe.com", command: null }, needs: [], roles: ["capo"] },
    "google-analytics": { config: null, needs: [], roles: ["capo"] },
  },
});
write(path.join(tmp, "work", "teams", "prova", "playbooks", "incarico.json"), { name: "incarico", title: "Incarico", escalateTo: "capo", maxRounds: 2, steps: [{ id: "lavoro", role: "autore", review: "capo", goal: "fai" }, { id: "merge", type: "merge", needs: ["lavoro"], review: "autore" }] });

const mcp = await import("../src/mcpmanage.mjs");
const oauth = await import("../src/mcpoauth.mjs");
const providers = await import("../src/providers.mjs");
const env = await import("../src/env.mjs");
const config = await import("../src/config.mjs");
const apitools = await import("../src/apitools.mjs");
const guide = await import("../src/apiguide.mjs");
const extras = await import("../src/teamextras.mjs");
const { startGateway } = await import("../src/gateway.mjs");
const { usableMcp, agentCommand } = await import("../src/herdr.mjs");
const { withPackages } = await import("../src/pack.mjs");
const { detail } = await import("../src/teamconfig.mjs");

const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
};
const bodyOf = async (req) => { let t = ""; for await (const c of req) t += c; return t; };

test("i server pronti di un agente dicono cosa manca; acceso senza chiave resta spento per l'agente", () => {
  const [brave] = mcp.available("prova", "autore", { vaultNames: ["mio-brave-search-brave_api_key", "altro"] });
  assert.deepEqual(brave.keys, [{ name: "BRAVE_API_KEY", set: false, vault: ["mio-brave-search-brave_api_key"] }]);
  const boss = mcp.available("prova", "capo");
  assert.deepEqual(boss.map((s) => [s.name, s.configured, s.auth, s.connected]), [["stripe-sandbox", true, "oauth", false], ["google-analytics", false, undefined, undefined]]);

  assert.deepEqual(mcp.enableServer({ team: "prova", role: "autore", name: "brave-search" }), { missing: ["BRAVE_API_KEY"], connect: false });
  assert.deepEqual(mcp.available("prova", "autore"), [], "acceso: non è più fra i pronti");
  const own = mcp.applyOverlay(config.loadTeam("prova").agents.autore, "prova", "autore").mcp;
  assert.deepEqual(usableMcp(own, env.envFor("prova")), {}, "senza chiave non parte");
  env.set("BRAVE_API_KEY", "chiave");
  assert.equal(usableMcp(own, env.envFor("prova"))["brave-search"].env.BRAVE_API_KEY, "${BRAVE_API_KEY}");
  mcp.removeServer({ team: "prova", role: "autore", name: "brave-search" });
  assert.deepEqual(mcp.enableReady("prova"), ["autore/brave-search"], "solo quelli a cui non manca niente");
  assert.throws(() => mcp.enableServer({ team: "prova", role: "capo", name: "google-analytics" }), /its address is missing/);
  assert.throws(() => mcp.enableServer({ team: "prova", role: "capo", name: "sconosciuto" }), /not among the servers ready/);
});

test("la chiave di un MCP aggiunto a mano arriva al team anche se il team non la dichiara", () => {
  mcp.addServer({ team: "prova", role: "capo", name: "mio", command: "npx", args: ["-y", "mio"], keys: ["MIA_CHIAVE"] });
  env.set("MIA_CHIAVE", "x1");
  assert.equal(env.envFor("prova").MIA_CHIAVE, "x1");
  mcp.removeServer({ team: "prova", role: "capo", name: "mio" });
  assert.equal(env.envFor("prova").MIA_CHIAVE, undefined);
});

test("una variabile può rimandare alla cassaforte: arriva il valore, mai il rimando", () => {
  env.readVaultWith((name) => (name === "segreto" ? "valore-vero" : ""));
  env.set("BRAVE_API_KEY", "vault:segreto");
  assert.equal(env.envFor("prova").BRAVE_API_KEY, "valore-vero");
  env.set("BRAVE_API_KEY", "vault:sparito");
  assert.equal(env.envFor("prova").BRAVE_API_KEY, undefined, "un segreto che non c'è più non diventa un valore");
  env.set("BRAVE_API_KEY", "chiave");
});

test("accesso dal browser: registrazione, ritorno, rinnovo; l'agente passa dal gateway e non vede il token", async (t) => {
  let issued = 0;
  const seen = [];
  const site = await listen(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const json = (v, status = 200) => { res.writeHead(status, { "content-type": "application/json", "mcp-session-id": "s1" }); res.end(JSON.stringify(v)); };
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return json({ resource: `${site.base}/mcp`, authorization_servers: [site.base], scopes_supported: ["read"] });
    if (url.pathname === "/.well-known/oauth-authorization-server") return json({ authorization_endpoint: `${site.base}/auth`, token_endpoint: `${site.base}/token`, registration_endpoint: `${site.base}/register` });
    const body = await bodyOf(req);
    seen.push([url.pathname, req.headers.authorization, body]);
    if (url.pathname === "/register") return json({ client_id: "cli-1" }, 201);
    if (url.pathname === "/token") return json({ access_token: `tok-${++issued}`, refresh_token: `ref-${issued}`, expires_in: issued === 1 ? 1 : 3600 });
    return json({ ok: true });
  });
  const gw = await startGateway({ port: 0, tokens: () => ({ prova: "pw", altro: "pw2" }) });
  t.after(() => { site.close(); gw.closeAllConnections(); gw.close(); });
  const gate = `http://127.0.0.1:${gw.address().port}`;

  const at = new URL(await oauth.begin("finto", { url: `${site.base}/mcp` }));
  assert.equal(at.searchParams.get("client_id"), "cli-1");
  assert.equal(at.searchParams.get("code_challenge_method"), "S256");
  assert.equal(oauth.connected("finto"), false);
  const back = (state) => fetch(`${gate}/oauth/callback?code=c1&state=${state}`).then((r) => r.text());
  assert.match(await back("inventato"), /expired/);
  assert.match(await back(at.searchParams.get("state")), /^finto: collegato/);
  assert.match(await back(at.searchParams.get("state")), /expired/, "lo stato vale una volta sola");
  assert.equal(oauth.connected("finto"), true);
  assert.equal(fs.statSync(path.join(HOME, "mcp-oauth.json")).mode & 0o777, 0o600);

  const call = (key) => fetch(`${gate}/mcp/finto`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{}" });
  assert.equal((await call("pw")).status, 403, "nessun agente del team lo usa");
  write(path.join(HOME, "mcp-servers.json"), { agents: { "prova/capo": { servers: { finto: { url: `${site.base}/mcp`, auth: "oauth" } } } } });
  const ok = await call("pw");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("mcp-session-id"), "s1");
  assert.equal(seen.at(-1)[1], "Bearer tok-2", "scaduto: rinnovato prima di chiamare");
  assert.equal((await call("pw2")).status, 403);

  const mcpConfig = mcp.applyOverlay({}, "prova", "capo").mcp;
  assert.deepEqual(usableMcp(mcpConfig, {}), {}, "senza gateway non si configura");
  const given = usableMcp(mcpConfig, {}, { oauth: { base: "http://gw", ready: oauth.connected } });
  assert.deepEqual(given.finto, { url: "http://gw/mcp/finto", headers: { authorization: "Bearer ${YANO_TEAM_TOKEN}" }, exposure: "deferred" });
  oauth.forget("finto");
  assert.deepEqual(usableMcp(mcpConfig, {}, { oauth: { base: "http://gw", ready: oauth.connected } }), {});
});

test("un servizio che non registra le applicazioni chiede client id e secret", async () => {
  const fetcher = async (url) => new Response(JSON.stringify(/protected-resource/.test(url) ? { resource: "https://x.test/mcp", authorization_servers: ["https://as.test"] } : { authorization_endpoint: "https://as.test/a", token_endpoint: "https://as.test/t" }));
  await assert.rejects(() => oauth.begin("g", { url: "https://x.test/mcp", client: "manual" }, { fetcher }), (e) => e.needsClient === true);
  const url = await oauth.begin("g", { url: "https://x.test/mcp", client: "manual", scopes: ["a", "b"], params: { access_type: "offline" } }, { fetcher, clientId: "mio", clientSecret: "s3" });
  assert.match(url, /client_id=mio/);
  assert.match(url, /access_type=offline/);
  assert.ok(!url.includes("s3"), "il secret non va nell'indirizzo");
});

test("modello diretto: solo quello scelto per il team, chiave messa dal gateway, mai nel container", async (t) => {
  assert.deepEqual(providers.parse("direct.openrouter:openai/gpt-x:free"), { provider: "openrouter", model: "openai/gpt-x:free" });
  assert.equal(providers.parse("group:kimi"), null);
  const seen = [];
  const up = await listen(async (req, res) => { seen.push([req.url, req.headers.authorization, JSON.parse(await bodyOf(req)).model]); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  assert.throws(() => providers.add("mio", { url: "http://esempio.it/v1" }), /only on the local network/);
  providers.add("mio", { url: `${up.base}/v1`, label: "Mio" });
  env.set("LLM_MIO_API_KEY", "CHIAVE-VERA");
  assert.equal(env.envFor("prova").LLM_MIO_API_KEY, undefined);
  const failures = path.join(tmp, "avail.jsonl");
  const gw = await startGateway({ port: 0, failures, tokens: () => ({ prova: "pw" }) });
  t.after(() => { up.close(); gw.closeAllConnections(); gw.close(); });
  const call = (route, model) => fetch(`http://127.0.0.1:${gw.address().port}/direct/mio${route}`, { method: "POST", headers: { authorization: "Bearer pw" }, body: JSON.stringify({ model }) });
  assert.equal((await call("/chat/completions", "m1")).status, 403, "non scelto");

  const deps = { listModels: async () => ["group:altro"], probeModel: (m) => providers.probe(m) };
  config.saveLevels(config.DEFAULT_LEVELS);
  assert.equal(await config.setModel(["prova", "autore", "direct.mio:m1"], deps), "prova/autore -> direct.mio:m1");
  assert.equal(config.loadTeam("prova").agents.autore.model, "direct.mio:m1");
  await assert.rejects(() => config.setModel(["manager", "direct.mio:m1"], deps), /only for a single agent/);
  assert.equal((await call("/chat/completions", "m1")).status, 200);
  assert.deepEqual(seen.at(-1), ["/v1/chat/completions", "Bearer CHIAVE-VERA", "m1"]);
  assert.equal((await call("/models", "m1")).status, 403, "solo inferenza");

  const pi = providers.forPi("http://gw", "pw");
  assert.equal(pi["direct-mio"].baseUrl, "http://gw/direct/mio");
  assert.ok(!JSON.stringify(pi).includes("CHIAVE-VERA"));
  const { args } = agentCommand({ id: "a", role: "autore", cwd: "/", team: "prova", spec: { model: "direct.mio:m1" }, promptFile: "p" });
  assert.equal(args[args.indexOf("--provider") + 1], "direct-mio");
  assert.equal(args[args.indexOf("--model") + 1], "m1");

  await config.setModel(["prova", "autore", "off"], deps);
  assert.equal(config.loadTeam("prova").agents.autore.model, undefined);
  assert.equal((await call("/chat/completions", "m1")).status, 200, "un task già partito continua");
});

const SPEC = {
  openapi: "3.0.0", info: { title: "Fatture" }, servers: [{ url: "https://api.esempio.it/v2" }],
  components: { securitySchemes: { k: { type: "apiKey", in: "header", name: "X-Key" } } },
  paths: {
    "/fatture": { get: { operationId: "listInvoices", summary: "List" }, post: { operationId: "createInvoice", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["cliente"], properties: { cliente: { type: "string" }, note: { type: "string" } } } } } } } },
    "/fatture/{id}": { get: { operationId: "getInvoice", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] } },
  },
};

test("la specifica dice indirizzo e chiave; il percorso fisso entra nelle operazioni; Swagger 2 si legge", () => {
  assert.deepEqual(apitools.connection(SPEC), { origin: "https://api.esempio.it", auth: { type: "header", name: "X-Key", scheme: "" }, title: "Fatture" });
  assert.equal(apitools.operationsFrom(SPEC, "f").ops[0].path, "/v2/fatture");
  const old = { swagger: "2.0", host: "h.test", basePath: "/v1", schemes: ["https"], securityDefinitions: { b: { type: "apiKey", in: "query", name: "token" } }, definitions: { P: { type: "object", properties: { nome: { type: "string" } } } }, paths: { "/p": { post: { operationId: "addPet", parameters: [{ in: "body", name: "b", required: true, schema: { $ref: "#/definitions/P" } }, { in: "query", name: "q", type: "integer" }] } } } };
  const { ops } = apitools.operationsFrom(old, "p");
  assert.equal(ops[0].path, "/v1/p");
  assert.equal(ops[0].bodyRequired, true);
  assert.equal(ops[0].params[0].schema.type, "integer");
  assert.deepEqual(apitools.connection(apitools.upgrade(old)).auth, { type: "query", name: "token" });
});

test("l'analisi descrive ogni operazione una volta, scarta le invenzioni e l'agente riceve un indice breve", async () => {
  const dir = extras.userApiDir("prova");
  write(path.join(dir, "fatture.json"), SPEC);
  const asked = [];
  const ask = async (system, text) => {
    asked.push(text);
    if (/index of an API/.test(system)) return { model: "m", tokens: 5, data: { purpose: "Gestisce le fatture", groups: [{ name: "Fatture", ops: ["createinvoice", "create_invoice", "get_invoice", "inventata"] }], recipes: [{ goal: "emettere", steps: ["create_invoice", "get_invoice (id)"] }, { goal: "falsa", steps: ["inventata"] }], notes: ["date ISO"] } };
    return { model: "m", tokens: 10, data: { ops: Object.fromEntries(text.match(/^[a-z_]+(?=: )/gm).filter((n) => !["args", "body"].includes(n)).map((n) => [n, { use: `uso di ${n}`, find: n === "create_invoice" ? "emettere bolletta" : "x", care: "" }])) } };
  };
  const g = await guide.analyze("prova", "fatture", { ask });
  assert.equal(g.status, "ok");
  assert.deepEqual(Object.keys(g.ops).sort(), ["create_invoice", "get_invoice", "list_invoices"]);
  assert.equal(g.recipes.length, 1);
  assert.ok(!asked.some((a) => a.includes("X-Key")), "al modello non vanno i dettagli della chiave");

  const catalog = apitools.loadCatalog(dir);
  assert.equal(catalog.ops.length, 3, "la guida non è una specifica");
  assert.equal(apitools.search(catalog.ops, "bolletta")[0].name, "create_invoice", "si trova con parole che la specifica non ha");
  const index = apitools.brief(catalog);
  assert.match(index, /^fatture: Gestisce le fatture/);
  assert.match(index, /create_invoice\(body:\{cliente,…\}\); get_invoice\(id\)/);
  assert.ok(!index.includes("inventata"));
  assert.ok(apitools.brief(catalog, { max: 120 }).length < 200);
  assert.equal(apitools.brief(catalog, { allowed: () => false }), "");

  const calls = asked.length;
  await guide.analyze("prova", "fatture", { ask });
  assert.equal(asked.length, calls, "specifica uguale: nessuna chiamata");
  const more = structuredClone(SPEC);
  more.paths["/clienti"] = { get: { operationId: "listClients", summary: "Clients" } };
  write(path.join(dir, "fatture.json"), more);
  assert.equal(guide.guideState("prova", "fatture", apitools.operationsFrom(more, "fatture").hash).status, "stale");
  await guide.analyze("prova", "fatture", { ask });
  assert.ok(!asked[calls].includes("create_invoice"), "si analizza solo ciò che è nuovo");

  const files = [];
  await extras.launchExtras("prova", "autore", { runDir: "/run", write: async (f) => files.push(f) });
  assert.deepEqual(files.sort(), ["/run/apis/prova/fatture.guide.json", "/run/apis/prova/fatture.json"]);
  const bad = await guide.analyze("prova", "fatture", { force: true, ask: async () => { throw new Error("giù"); } });
  assert.equal(bad.status, "failed");
});

test("un comando aggiunto a mano finisce nella scheda e il suo pacchetto nell'immagine", () => {
  extras.addCli({ team: "prova", role: "autore", name: "jq", note: "filtra JSON", apt: "jq" });
  assert.deepEqual(extras.extraPackages("prova"), { apt: ["jq"], npm: [] });
  assert.match(withPackages("FROM x\nARG TEAM=dev\nCOPY a b\n", { apt: ["jq"] }), /ARG TEAM=dev\nRUN apt-get update && apt-get install -y --no-install-recommends jq/);
  assert.throws(() => withPackages("", { apt: ["jq; rm -rf /"] }), /invalid apt package/);
  const agent = detail("prova").agents.find((a) => a.role === "autore");
  assert.deepEqual(agent.cli, [{ name: "jq", note: "filtra JSON", added: true }]);
  assert.deepEqual(agent.flows, ["Incarico"]);
  assert.throws(() => extras.addCli({ team: "prova", role: "capo", name: "git" }), /already has/);
  extras.removeCli({ team: "prova", role: "autore", name: "jq" });
  assert.deepEqual(extras.extraPackages("prova"), { apt: [], npm: [] });
});
