import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { checkCache, checkCli, checkMcp, parseCacheUsage, servedModels, summarizeProbe } from "../src/health.mjs";
import { plist } from "../src/autostart.mjs";

const server = `process.stdin.on("data", (d) => { for (const l of String(d).split("\\n").filter(Boolean)) { const m = JSON.parse(l); if (m.id) console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{}, {}] } })); } });`;

test("un MCP è sano solo se elenca i suoi strumenti", async () => {
  const good = await checkMcp("finto", { command: process.execPath, args: ["-e", server] }, 5000);
  assert.deepEqual([good.ok, good.detail], [true, "2 strumenti"]);
  assert.equal((await checkMcp("rotto", { command: process.execPath, args: ["-e", "process.exit(1)"] }, 5000)).ok, false);
  assert.equal((await checkMcp("assente", { command: "non-esiste-yano" }, 5000)).ok, false);
});

test("una CLI è sana solo se risponde", async () => {
  assert.equal((await checkCli("git")).ok, true);
  assert.equal((await checkCli("non-esiste-yano")).ok, false);
});

test("il LaunchAgent esegue yano boot, si riavvia solo se cade e protegge i caratteri speciali", () => {
  const out = plist({ node: "/usr/bin/node", env: { PATH: "/a&b", VUOTA: "" } });
  assert.match(out, /<string>boot<\/string>/);
  assert.match(out, /<key>SuccessfulExit<\/key><false\/>/);
  assert.match(out, /\/a&amp;b/);
  assert.doesNotMatch(out, /VUOTA/);
});

test("si legge il modello che ha risposto davvero", () => {
  const out = [JSON.stringify({ type: "message_end", message: { role: "assistant", model: "x:y", responseModel: "y" } }), "rumore"].join("\n");
  assert.deepEqual(servedModels(out), ["y"]);
});

test("modello senza responseModel: ha risposto quello richiesto; un errore non conta", () => {
  const ok = JSON.stringify({ type: "message_end", message: { role: "assistant", model: "deepseek/deepseek-v4.1-flash", stopReason: "stop", content: [{ type: "text", text: "ok" }] } });
  assert.deepEqual(servedModels(ok), ["deepseek/deepseek-v4.1-flash"]);
  const err = JSON.stringify({ type: "message_end", message: { role: "assistant", model: "x", stopReason: "error", errorMessage: "402" } });
  assert.deepEqual(servedModels(err), []);
  // Il nome dichiarato dal provider vince su quello richiesto: così si vede uno scambio di modello.
  const swapped = JSON.stringify({ type: "message_end", message: { role: "assistant", model: "a/b", responseModel: "altro" } });
  assert.deepEqual(servedModels(swapped), ["altro"]);
});

test("la prova della cache legge solo numeri, in tutte e due le forme di usage", () => {
  assert.deepEqual(parseCacheUsage({ usage: { input_tokens: 12, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 5 } }), { input: 12, output: 2, cacheRead: 0, cacheWrite: 5 });
  assert.deepEqual(parseCacheUsage({ usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 8 } } }), { input: 10, output: 1, cacheRead: 8, cacheWrite: 0 });
  assert.deepEqual(parseCacheUsage({}), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("l'esito della prova dice se la cache funziona o se il provider non la riporta", () => {
  const none = summarizeProbe([{ input: 1800, output: 2, cacheRead: 0, cacheWrite: 0 }, { input: 1800, output: 2, cacheRead: 0, cacheWrite: 0 }]);
  assert.equal(none.cached, false);
  assert.match(none.line, /does not report the cache/);
  const works = summarizeProbe([{ input: 1800, output: 2, cacheRead: 0, cacheWrite: 1800 }, { input: 1800, output: 2, cacheRead: 1790, cacheWrite: 0 }]);
  assert.equal(works.cached, true);
  assert.match(works.line, /read 1 790 tokens back from the cache/);
  // Nessun numero inventato quando il provider non risponde affatto.
  assert.equal(summarizeProbe([]).cached, false);
});

test("senza models.json la cache non si misura e lo dice, senza inventare risultati", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "yano-cache-")), "models.json");
  const r = await checkCache({ file });
  assert.equal(r.ok, false);
  assert.match(r.detail, /not measurable/);
  assert.doesNotMatch(r.detail, /sk-|key/i);
});

test("la prova della cache manda una sessione stabile e legge anche la forma annidata di OpenAI", async (t) => {
  const sessions = [];
  let calls = 0;
  const up = http.createServer((req, res) => {
    sessions.push(req.headers["x-opencode-session"]);
    req.resume();
    req.on("end", () => {
      calls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usage: { input_tokens: 500, input_tokens_details: calls === 1 ? { cached_tokens: 0 } : { cached_tokens: 8 } } }));
    });
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  t.after(() => { up.closeAllConnections(); up.close(); });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "yano-cache-")), "models.json");
  fs.writeFileSync(file, JSON.stringify({ providers: { llmproxy: { baseUrl: `http://127.0.0.1:${up.address().port}`, apiKey: "CHIAVE-FINTA", models: [{ id: "finto" }] } } }));

  const r = await checkCache({ file });
  assert.equal(r.ok, true, r.detail);
  // Le due richieste sono la stessa sessione: senza, la cache non ritrova il prefisso.
  assert.deepEqual(sessions, ["yano-probe", "yano-probe"]);
  assert.match(r.detail, /read 8 tokens back from the cache/);
  assert.equal(r.cache.requests.at(-1).cacheRead, 8);
  // Solo numeri: la chiave non esce.
  assert.doesNotMatch(JSON.stringify(r), /CHIAVE-FINTA/);

  assert.deepEqual(parseCacheUsage({ usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 7 } } }), { input: 10, output: 0, cacheRead: 7, cacheWrite: 0 });
});

test("memoria: controllata ma non vitale; se è ferma yano parte lo stesso", async () => {
  const { checkMemory } = await import("../src/health.mjs");
  const { vitalFails, vitalNames } = await import("../src/health.mjs");
  const url = process.env.YANO_MEMORY_URL;
  const home = process.env.YANO_HOME;
  // La HOME si legge a runtime: si usa una cartella temporanea, mai la ~/.yano vera.
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "yano-health-mem-"));
  process.env.YANO_HOME = tmpHome;
  // Servizio fermo: il controllo è rosso, ma non entra nei vitali.
  process.env.YANO_MEMORY_URL = "http://127.0.0.1:1";
  const down = await checkMemory();
  assert.equal(down.name, "memoria");
  assert.equal(down.ok, false);
  assert.deepEqual(vitalFails([down]), []);
  assert.ok(!vitalNames().includes("memoria"));
  // Servizio su e nessuna voce non salvata: verde.
  const up = http.createServer((req, res) => (req.url === "/health" ? res.end("ok") : res.writeHead(404).end("{}")));
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  try {
    process.env.YANO_MEMORY_URL = `http://127.0.0.1:${up.address().port}`;
    const ok = await checkMemory();
    assert.equal(ok.ok, true);
    assert.equal(ok.name, "memoria");
    // Un ricordo mai arrivato a monte (vecchia voce senza id) fa rosso il controllo, e lo dice.
    const tasks = path.join(tmpHome, "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    fs.writeFileSync(path.join(tasks, "t43.json"), JSON.stringify({ id: "t43", memory: { enabled: true, written: [{ ns: "progetto_app", id: null, hash: "h1", kind: "fallito", at: "2024-01-01T00:00:00.000Z" }], queue: [], deleted: [] } }));
    const unsaved = await checkMemory();
    assert.equal(unsaved.ok, false);
    assert.match(unsaved.detail, /· 1 non salvati$/);
    assert.deepEqual(vitalFails([unsaved]), [], "resta fuori dai vitali: yano up non si ferma");
  } finally {
    up.closeAllConnections();
    up.close();
    if (url === undefined) delete process.env.YANO_MEMORY_URL;
    else process.env.YANO_MEMORY_URL = url;
    if (home === undefined) delete process.env.YANO_HOME;
    else process.env.YANO_HOME = home;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("i servizi di yano sono tre, in un posto solo: gateway, segreti, mqtt", async () => {
  const { checkServices } = await import("../src/health.mjs");
  const checks = await checkServices();
  assert.deepEqual(checks.map((c) => c.name), ["gateway", "segreti", "mqtt"]);
  // Nessuno dei tre è un errore che sfugge: sono controlli, anche quando il servizio è fermo.
  for (const c of checks) assert.equal(typeof c.ok, "boolean", c.name);
});

test("staleFails: guasti vitali e servizi rimasti sul codice vecchio, non tutto il resto", async () => {
  const { staleFails } = await import("../src/health.mjs");
  const checks = [
    { name: "herdr", ok: false, detail: "server non in esecuzione" },
    { name: "gateway", ok: false, stale: true, detail: "gira 1111111, atteso 2222222" },
    { name: "memoria", ok: false, detail: "ferma" },
    { name: "segreti", ok: true, detail: "http://127.0.0.1:3200 · 2222222" },
    { name: "un-servizio-vecchio", ok: false, stale: true },
  ];
  const fails = staleFails(checks);
  assert.equal(fails.length, 3, fails.join("; "));
  assert.ok(fails.some((f) => /^herdr/.test(f)));
  assert.ok(fails.some((f) => /^gateway: gira 1111111, atteso 2222222/.test(f)));
  assert.ok(!fails.some((f) => /memoria/.test(f)), "un guasto non vitale non ferma l'aggiornamento");
  assert.ok(!fails.some((f) => /segreti/.test(f)));
  assert.deepEqual(staleFails([]), []);
});

test("checkTeamModels: un modello sparito si dice con ruolo e modello, senza accuse senza lista", async () => {
  const { checkTeamModels } = await import("../src/health.mjs");
  const { loadTeam, bareModel, resolveTeam, loadPlaybook } = await import("../src/config.mjs");
  const roles = Object.entries(resolveTeam(loadTeam("dev"), loadPlaybook("feature")).agents).filter(([, a]) => a.model && a.model !== "llmproxy");
  assert.ok(roles.length >= 2, "il team dev ha ruoli con modello risolto");
  const [role, agent] = roles[0];
  // Il prefisso del provider non conta: `openai:x` serve il modello `x`. Il modello del ruolo scelto
  // non è servito da nessuno (il team può avere più ruoli sullo stesso modello: si controlla il nome).
  const served = roles.filter(([, a]) => bareModel(a.model) !== bareModel(agent.model)).map(([, a]) => `openai:${bareModel(a.model)}`);
  const bad = await checkTeamModels("dev", { models: served });
  assert.equal(bad.name, "models of team dev");
  assert.equal(bad.ok, false);
  assert.match(bad.detail, new RegExp(`role ${role}: model ${agent.model} no longer exists`));
  assert.match(bad.detail, /served: /);

  const good = await checkTeamModels("dev", { models: roles.map(([, a]) => bareModel(a.model)) });
  assert.deepEqual([good.ok, good.detail], [true, ""]);

  // llmProxy giù: nessuna accusa, altrimenti si cambierebbe configurazione per niente.
  const unreadable = await checkTeamModels("dev", { models: () => { throw new Error("llmproxy non risponde"); } });
  assert.equal(unreadable.ok, true);
  assert.match(unreadable.detail, /not readable/);
});

test("teamModelIssues: un ruolo con modello automatico non si controlla", async () => {
  const { teamModelIssues } = await import("../src/health.mjs");
  const agents = { backend: { model: "opencode-go:vecchio" }, qa: { model: "llmproxy" }, cto: { model: "group:nuovo" } };
  const lines = teamModelIssues(agents, ["nuovo"]);
  assert.deepEqual(lines, ["role backend: model opencode-go:vecchio no longer exists (served: nuovo)"]);
  assert.deepEqual(teamModelIssues(agents, ["vecchio", "nuovo"]), []);
});
