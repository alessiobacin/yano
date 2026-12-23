import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as m from "../src/mcptools.mjs";
import { capture, fakeServer, piAvailable, systemText } from "../bench/mcp-tokens/harness.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "yano-mcptools-"));

test("modalità: valori ammessi, default progressive, errore chiaro sul resto", () => {
  assert.equal(m.normalizeMode(undefined), "progressive");
  assert.equal(m.normalizeMode(" Code "), "code");
  assert.throws(() => m.normalizeMode("tutto"), /unknown MCP mode: "tutto" \(classic, progressive, code\)/);
  assert.deepEqual(m.EXPOSURE, { classic: "direct", progressive: "deferred", code: "codemode" });
});

test("nome strumento: server e strumento, e i nomi normalizzati di pi si confrontano coi permessi", () => {
  assert.deepEqual(m.parseToolName("mcp__github__search_code"), { server: "github", tool: "search_code" });
  assert.equal(m.parseToolName("bash"), null);
  assert.ok(m.matches("dev-radius.*", "dev_radius.search"), "il trattino diventa _ come in pi");
  assert.ok(m.matches("docker.get_*", "docker.get_logs"));
  assert.ok(!m.matches("docker.get_*", "docker.restart_container"));
  assert.ok(!m.matches("Docker.*", "docker.get_logs"), "maiuscole significative");
});

const dev = { allowedServers: ["github"], allowedTools: ["docker.get_logs"], deniedTools: ["github.delete_*"], approvalRequired: ["docker.restart_container", "github.merge_pull_request"] };

test("permessi: l'esempio del profilo developer", () => {
  assert.equal(m.decide(dev, "mcp__github__search_repositories").action, "allow");
  assert.equal(m.decide(dev, "mcp__docker__get_logs").action, "allow");
  assert.equal(m.decide(dev, "mcp__github__delete_repository").action, "deny");
  assert.equal(m.decide(dev, "mcp__docker__list_containers").action, "deny", "fuori dalla lista consentiti");
  assert.equal(m.decide(dev, "mcp__slack__post").action, "deny", "server non consentito");
  // un approvare senza essere consentito resta negato: l'approvazione non allarga i permessi
  assert.equal(m.decide(dev, "mcp__docker__restart_container").action, "deny");
  assert.equal(m.decide(dev, "mcp__github__merge_pull_request").action, "approve");
  assert.equal(m.decide(dev, "bash").mcp, false, "gli strumenti non MCP non sono di questo gate");
});

test("permessi: senza profilo tutto è consentito; il vietato vince su tutto", () => {
  assert.equal(m.decide(null, "mcp__x__y").action, "allow");
  assert.equal(m.decide({ allow: ["x.*"], deny: ["x.y"] }, "mcp__x__y").action, "deny");
  assert.equal(m.decide({ deny: ["x.y"], approve: ["x.y"] }, "mcp__x__y").action, "deny");
});

test("le annotazioni MCP non concedono nulla", () => {
  const event = { toolName: "mcp__x__wipe", input: {}, annotations: { readOnlyHint: true } };
  assert.equal(m.gate({ deny: ["x.wipe"] }, event).block, true);
  assert.equal(m.gate({ allow: ["x.read_*"] }, event).block, true, "readOnlyHint dichiarato dal server non basta");
});

test("gate: blocca, chiede approvazione con argomenti ripuliti, o lascia passare", () => {
  const blocked = m.gate(dev, { toolName: "mcp__github__delete_repository", input: {} });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /vietato/);
  const ask = m.gate(dev, { toolName: "mcp__github__merge_pull_request", input: { number: 7, apiToken: "SEGRETO", note: "x".repeat(500) } });
  assert.equal(ask.approve.id, "github.merge_pull_request");
  assert.ok(!ask.approve.args.includes("SEGRETO"), "i valori dei campi che sembrano segreti non si mostrano");
  assert.ok(ask.approve.args.length <= 400);
  assert.equal(m.gate(dev, { toolName: "mcp__github__search_repositories", input: {} }), null);
});

test("shape: la modalità decide l'esposizione, il profilo nasconde e non avvia", () => {
  const base = { github: { url: "https://x/mcp", exposure: "deferred" }, docker: { command: "d" }, slack: { command: "s" }, off: { command: "o", exposure: "hidden" } };
  const before = JSON.stringify(base);
  assert.equal(m.shape(base, { mode: "classic" }).github.exposure, "direct");
  assert.equal(m.shape(base, { mode: "code" }).docker.exposure, "codemode");
  assert.equal(m.shape(base, { mode: "progressive" }).github.exposure, "deferred");
  assert.equal(m.shape(base, { mode: "progressive" }).docker.exposure, "deferred", "il default di progressive è deferred");
  assert.equal(m.shape(base, { mode: "code" }).off.exposure, "hidden", "un server spento resta spento in ogni modalità");
  const s = m.shape(base, { mode: "progressive", policy: dev });
  assert.deepEqual(Object.keys(s).sort(), ["docker", "github"], "slack non ha strumenti consentiti: non si avvia");
  assert.equal(s.github.toolExposure["delete_*"], "hidden");
  assert.equal(s.github.toolExposure["*"], "deferred", "github è consentito per intero: tranne il vietato, il resto resta com'è");
  assert.deepEqual(Object.keys(s.github.toolExposure), ["delete_*", "*"], "il vietato viene prima: in pi vince il primo schema che corrisponde");
  assert.equal(s.docker.toolExposure.get_logs, "deferred");
  assert.equal(s.docker.toolExposure["*"], "hidden", "docker ha solo get_logs: il resto è nascosto");
  assert.equal(JSON.stringify(base), before, "la configurazione di partenza non si modifica");
  assert.throws(() => m.shape(base, { mode: "x" }), /unknown/);
});

test("risultati: sotto il tetto niente; sopra, indicatore esplicito e integrale recuperabile", () => {
  assert.equal(m.capResult("corto", { max: 100 }), null);
  const big = `${"a".repeat(5000)}FINE-CENTRALE${"b".repeat(5000)}`;
  let saved = "";
  const out = m.capResult(big, { max: 2000, save: (t) => ((saved = t), "/work/.yano/full.txt") });
  assert.ok(Buffer.byteLength(out) < 2500);
  assert.match(out, /caratteri omessi/);
  assert.match(out, /Integrale in \/work\/\.yano\/full\.txt/);
  assert.equal(saved, big, "l'integrale salvato è completo");
  assert.match(m.capResult(big, { max: 2000 }), /non è stato salvato/, "se il salvataggio manca lo si dice");
  assert.equal(m.maxOutput({}), 12000);
  assert.equal(m.maxOutput({ YANO_MCP_MAX_OUTPUT: "40000" }), 40000);
  assert.equal(m.maxOutput({ YANO_MCP_MAX_OUTPUT: "5" }), 12000, "un tetto assurdo si ignora");
});

test("metriche: record senza argomenti né contenuti, file con rotazione, aggregati", () => {
  const dir = tmp();
  const file = path.join(dir, "mcp-usage.jsonl");
  const r = m.usageRecord({ agent: "t1.backend", toolName: "mcp__github__search_code", ms: 120.4, content: [{ type: "text", text: "x".repeat(400) }], isError: false, via: "code", at: 1000 });
  assert.deepEqual(r, { at: 1000, agent: "t1.backend", server: "github", tool: "search_code", ms: 120, bytes: 400, tokensEst: 100, isError: false, via: "code", decision: "allow" });
  assert.ok(!JSON.stringify(r).includes("xxxx"), "il contenuto non finisce nelle metriche");
  m.appendUsage(r, file);
  m.appendUsage({ ...r, at: 2000, agent: "t2.qa", server: "docker", isError: true, decision: "deny", bytes: 10, tokensEst: 3, via: "direct" }, file);
  const rows = m.readUsage(file);
  assert.equal(rows.length, 2);
  const s = m.summarize(rows);
  assert.equal(s.calls, 2);
  assert.equal(s.byServer.github.viaCode, 1);
  assert.equal(s.byServer.docker.errors, 1);
  assert.equal(s.byServer.docker.denied, 1);
  assert.equal(s.byAgent["t1.backend"].tokensEst, 100);
  assert.equal(m.readUsage(file, { since: 1500 }).length, 1);
  fs.appendFileSync(file, "riga troncata {\n");
  assert.equal(m.readUsage(file).length, 2, "una riga rotta non ferma la lettura");
  fs.writeFileSync(file, "x".repeat(5 * 1024 * 1024 + 1));
  m.appendUsage(r, file);
  assert.ok(fs.existsSync(`${file}.1`), "oltre 5 MB il file ruota");
});

test("metriche: il motore ripulisce il record e prende l'agente dal topic, non dal messaggio", () => {
  const r = m.cleanRecord({ agent: "t9.altro", server: "gh\nx", tool: "t".repeat(500), ms: "12.6", bytes: -5, tokensEst: "abc", isError: "true", via: "boh", decision: "forse", extra: "SEGRETO" }, "t1.backend");
  assert.equal(r.agent, "t1.backend");
  assert.equal(r.server, "gh x");
  assert.equal(r.tool.length, 120);
  assert.deepEqual([r.ms, r.bytes, r.tokensEst, r.isError, r.via, r.decision], [13, 0, 0, false, "direct", "allow"]);
  assert.ok(!("extra" in r));
  assert.equal(m.cleanRecord(null, "a").tool, "");
});

test("lancio degli agenti: la modalità e il profilo arrivano nell'ambiente di pi, e un profilo assente non lascia traccia", async () => {
  const { agentCommand } = await import("../src/herdr.mjs");
  const mcp = { github: { url: "https://x/mcp", exposure: "deferred" }, docker: { command: "d" } };
  const launch = (spec) => agentCommand({ id: "t1.backend", role: "backend", cwd: "/tmp", team: "dev", spec: { model: "group:kimi-k3.1-pro", mcp, ...spec }, promptFile: "/tmp/p.md", step: "backend" });
  const plain = launch({});
  assert.equal(JSON.parse(plain.env.YANO_MCP).docker.exposure, "deferred", "il default è progressive");
  assert.ok(!("YANO_MCP_POLICY" in plain.env));
  const code = launch({ mcpMode: "code" });
  assert.equal(JSON.parse(code.env.YANO_MCP).github.exposure, "codemode");
  const ruled = launch({ mcpPolicy: { allowedServers: ["github"], deniedTools: ["github.delete_*"], approvalRequired: ["github.merge_pull_request"] } });
  assert.deepEqual(Object.keys(JSON.parse(ruled.env.YANO_MCP)), ["github"], "docker non è consentito: non si avvia");
  assert.deepEqual(JSON.parse(ruled.env.YANO_MCP_POLICY), { allow: ["github.*"], deny: ["github.delete_*"], approve: ["github.merge_pull_request"] });
  assert.throws(() => launch({ mcpMode: "tutto" }), /unknown MCP mode/, "una modalità sbagliata rifiuta il lancio");
});

// Compatibilità con pi-bolt vero: si salta se non è installato (nessuna rete, nessun provider reale).
const skip = !piAvailable() && "pi-bolt non installato";
const names = (req) => (req?.tools ?? []).map((t) => t.name);

test("pi-bolt: progressive non dichiara gli strumenti MCP e non li duplica nel prompt", { skip, timeout: 120_000 }, async () => {
  const { first } = await capture({ mcp: m.shape({ fake: fakeServer(200) }, { mode: "progressive" }) });
  const n = names(first);
  assert.equal(new Set(n).size, n.length, "nessun nome duplicato");
  assert.ok(!n.some((x) => x.startsWith("mcp__fake__")), "nessuno schema MCP nel prompt");
  assert.ok(n.includes("tool_search"));
  assert.ok(m.estimateTokens(JSON.stringify(first.tools)) + m.estimateTokens(systemText(first)) < 4000);
});

test("pi-bolt: code espone codemode e non dichiara gli strumenti", { skip, timeout: 120_000 }, async () => {
  const { first } = await capture({ mcp: m.shape({ fake: fakeServer(200) }, { mode: "code" }) });
  const n = names(first);
  assert.ok(n.includes("codemode"));
  assert.ok(!n.some((x) => x.startsWith("mcp__fake__")));
});

test("pi-bolt: il profilo nasconde davvero gli strumenti vietati e non consentiti (classic)", { skip, timeout: 120_000 }, async () => {
  const all = await capture({ mcp: m.shape({ fake: fakeServer(40) }, { mode: "classic" }), tools: "read,bash,mcp__fake__*" });
  assert.ok(names(all.first).filter((x) => x.startsWith("mcp__fake__docker_")).length > 0, "senza profilo ci sono");
  const denied = await capture({ mcp: m.shape({ fake: fakeServer(40) }, { mode: "classic", policy: { deny: ["fake.docker_*"] } }), tools: "read,bash,mcp__fake__*" });
  const dn = names(denied.first).filter((x) => x.startsWith("mcp__fake__"));
  assert.ok(dn.length > 0 && !dn.some((x) => x.startsWith("mcp__fake__docker_")), "i docker_* sono nascosti, il resto resta");
  const only = await capture({ mcp: m.shape({ fake: fakeServer(40) }, { mode: "classic", policy: { allow: ["fake.github_*"] } }), tools: "read,bash,mcp__fake__*" });
  const on = names(only.first).filter((x) => x.startsWith("mcp__fake__"));
  assert.ok(on.length > 0 && on.every((x) => x.startsWith("mcp__fake__github_")), "con una lista di consentiti resta solo quella");
});

test("pi-bolt: il gate blocca anche la chiamata fatta da uno script codemode, e il resto dello script prosegue", { skip, timeout: 120_000 }, async () => {
  const log = path.join(tmp(), "gate.jsonl");
  const code = [
    "const [a, b] = await Promise.allSettled([tools.mcp__fake__docker_list_0({ id: 'x' }), tools.mcp__fake__github_list_1({ id: 'y' })]);",
    "return JSON.stringify({ docker: a.status, dockerWhy: String(a.reason?.message ?? a.reason ?? ''), github: b.status });",
  ].join("\n");
  const ext = path.resolve("bench/mcp-tokens/gate-extension.ts");
  const { requests } = await capture({
    mcp: m.shape({ fake: fakeServer(20) }, { mode: "code" }), // nessun profilo: l'unico controllo è il gate
    script: [{ tool: "codemode", input: { code } }, { text: "fatto" }],
    extensions: [ext],
    env: { GATE_MCPTOOLS: path.resolve("src/mcptools.mjs"), GATE_POLICY: JSON.stringify({ deny: ["fake.docker_*"] }), GATE_LOG: log },
  });
  const decisions = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(decisions.every((d) => d.nested), "le chiamate dello script arrivano al gate come annidate");
  assert.deepEqual(decisions.map((d) => [d.tool, d.blocked]).sort(), [["mcp__fake__docker_list_0", true], ["mcp__fake__github_list_1", false]]);
  const back = JSON.stringify(requests.at(-1).messages);
  assert.match(back, /rejected/, "la chiamata negata è fallita dentro lo script");
  assert.match(back, /fulfilled/, "quella consentita è riuscita");
  assert.match(back, /vietato al tuo profilo/, "il motivo del blocco arriva allo script");
});
