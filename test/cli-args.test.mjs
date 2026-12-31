// Analisi degli argomenti dei comandi di bin/yano.mjs (contratto v33, B): pura e senza I/O.
// La guardia finale confronta i comandi dispatchati in bin, le chiavi di SPECS e i flag della
// riga di USAGE: un comando nuovo senza caso di test, o un flag documentato e non dichiarato,
// fa fallire il test.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  splitArgs, SPECS, parseTask, parseQueueAdd, parseDesign, parseScan, parseContext,
  parseResume, parseCeleris, parseAnalystStats, parseMemory, parseApp, parseModelTask, parseChat, parseLimits,
} from "../src/cliargs.mjs";
import { COMMANDS, help, usage as fullUsage } from "../src/help.mjs";

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "yano.mjs");

test("splitArgs: flag con valore, booleani, ordine dei positional, valore mancante", () => {
  const spec = { flags: { "--uno": true, "--due": false } };
  assert.deepEqual(splitArgs(["a", "--uno", "x", "b", "--due"], spec), { values: { "--uno": "x", "--due": true }, positional: ["a", "b"] });
  assert.deepEqual(splitArgs([], spec), { values: {}, positional: [] });
  // Un valore che sembra un flag resta il valore del flag che lo precede.
  assert.deepEqual(splitArgs(["--uno", "--due"], spec), { values: { "--uno": "--due" }, positional: [] });
  assert.throws(() => splitArgs(["a", "--uno"], spec), /usage: --uno wants a value/);
  assert.throws(() => splitArgs(["--sconosciuto"], spec), /usage: unknown flag: --sconosciuto/);
});

// Un caso per ogni comando dispatchato in bin/yano.mjs: argv → positional e flag interpretati.
// I comandi senza flag dichiarati non devono inventarne: i positional restano intatti.
const CASES = {
  up: { argv: [], values: {}, positional: [] },
  help: { argv: ["mcp"], values: {}, positional: ["mcp"] },
  persist: { argv: ["on"], values: {}, positional: ["on"] },
  watch: { argv: [], values: {}, positional: [] },
  browser: { argv: ["off"], values: {}, positional: ["off"] },
  studio: { argv: ["start", "--port", "3190", "--dev"], values: { "--port": "3190", "--dev": true }, positional: ["start"] },
  boot: { argv: [], values: {}, positional: [] },
  autostart: { argv: ["on"], values: {}, positional: ["on"] },
  build: { argv: ["dev"], values: {}, positional: ["dev"] },
  cron: { argv: ["edit", "c1", "--when", "0 9 * * 1", "--on"], values: { "--when": "0 9 * * 1", "--on": true }, positional: ["edit", "c1"] },
  telegram: { argv: ["after", "30"], values: {}, positional: ["after", "30"] },
  team: { argv: ["import", "x.pack", "--all"], values: { "--all": true }, positional: ["import", "x.pack"] },
  teams: { argv: ["list", "sorgente"], values: {}, positional: ["list", "sorgente"] },
  agent: { argv: ["pack", "/tmp/agente"], values: {}, positional: ["pack", "/tmp/agente"] },
  env: { argv: ["set", "NOME", "--team", "dev"], values: { "--team": "dev" }, positional: ["set", "NOME"] },
  secret: { argv: ["rm", "NOME"], values: {}, positional: ["rm", "NOME"] },
  secrets: { argv: ["apply"], values: {}, positional: ["apply"] },
  vault: { argv: ["add", "nome", "--kind", "ssh"], values: { "--kind": "ssh" }, positional: ["add", "nome"] },
  projects: { argv: ["add", "/tmp/progetto"], values: {}, positional: ["add", "/tmp/progetto"] },
  import: { argv: ["paperclip", "--source", "segreto-ssh", "--apply"], values: { "--source": "segreto-ssh", "--apply": true }, positional: ["paperclip"] },
  server: { argv: ["add", "s1", "--host", "h", "--auth", "key"], values: { "--host": "h", "--auth": "key" }, positional: ["add", "s1"] },
  setup: { argv: [], values: {}, positional: [] },
  storage: { argv: ["add", "disco", "--share", "//h/f", "--user", "u1"], values: { "--share": "//h/f", "--user": "u1" }, positional: ["add", "disco"] },
  log: { argv: ["t1"], values: {}, positional: ["t1"] },
  tasklog: { argv: ["t1", "--json"], values: { "--json": true }, positional: ["t1"] },
  live: { argv: ["--once"], values: { "--once": true }, positional: [] },
  scan: { argv: ["/tmp/progetto", "--json", "--tools", "/tmp/tools.json"], values: { "--json": true, "--tools": "/tmp/tools.json" }, positional: ["/tmp/progetto"] },
  design: { argv: ["brand", "acme", "--team", "dev", "--project", "/tmp/p"], values: { "--team": "dev", "--project": "/tmp/p" }, positional: ["brand", "acme"] },
  approve: { argv: ["t1", "--no"], values: { "--no": true }, positional: ["t1"] },
  inventory: { argv: ["/tmp/p", "--json"], values: { "--json": true }, positional: ["/tmp/p"] },
  parity: { argv: ["t1", "--json"], values: { "--json": true }, positional: ["t1"] },
  release: { argv: ["reject", "t42", "--note", "il totale e' sbagliato"], values: { "--note": "il totale e' sbagliato" }, positional: ["reject", "t42"] },
  mcp: { argv: ["key", "add", "nome", "--team", "dev"], values: { "--team": "dev" }, positional: ["key", "add", "nome"] },
  pending: { argv: ["--json", "--telegram"], values: { "--json": true, "--telegram": true }, positional: [] },
  supervisione: { argv: ["--json"], values: { "--json": true }, positional: [] },
  api: { argv: ["add", "stripe", "o.json", "--team", "dev"], values: { "--team": "dev" }, positional: ["add", "stripe", "o.json"] },
  mcptools: { argv: ["--since", "6", "--json"], values: { "--since": "6", "--json": true }, positional: [] },
  page: { argv: ["serve", "--port", "3100", "--host", "127.0.0.1"], values: { "--port": "3100", "--host": "127.0.0.1" }, positional: ["serve"] },
  memory: { argv: ["search", "testo", "--ns", "utente", "--limit", "5", "--json"], values: { "--ns": "utente", "--limit": "5", "--json": true }, positional: ["search", "testo"] },
  // Le chiavi finte si compongono a pezzi: qui è solo un nome di segreto.
  whatsapp: {
    argv: ["setup", "/tmp/p", "--channel", "evolution", "--secret", ["whatsapp", "finta", "nome"].join("-"), "--base-url", "https://example.test", "--instance", "yano", "--interval", "60", "--cap", "80", "--all", "--code", "123456"],
    values: { "--channel": "evolution", "--secret": ["whatsapp", "finta", "nome"].join("-"), "--base-url": "https://example.test", "--instance": "yano", "--interval": "60", "--cap": "80", "--all": true, "--code": "123456" },
    positional: ["setup", "/tmp/p"],
  },
  down: { argv: [], values: {}, positional: [] },
  requirements: { argv: ["--json"], values: { "--json": true }, positional: [] },
  install: { argv: ["--check"], values: { "--check": true }, positional: [] },
  health: { argv: [], values: {}, positional: [] },
  gc: { argv: ["--apply", "--keep-hours", "48"], values: { "--apply": true, "--keep-hours": "48" }, positional: [] },
  usage: { argv: ["--days", "3", "--check"], values: { "--days": "3", "--check": true }, positional: [] },
  doctor: { argv: [], values: {}, positional: [] },
  logs: { argv: [], values: {}, positional: [] },
  demo: { argv: ["/tmp/app"], values: {}, positional: ["/tmp/app"] },
  cli: { argv: ["add", "dev", "backend", "node", "serve"], values: {}, positional: ["add", "dev", "backend", "node", "serve"] },
  model: { argv: ["task", "t59", "--control", "group:kimi-k3.1-pro"], values: { "--control": "group:kimi-k3.1-pro" }, positional: ["task", "t59"] },
  shots: { argv: ["https://example.test"], values: {}, positional: ["https://example.test"] },
  status: { argv: ["t1"], values: {}, positional: ["t1"] },
  queue: { argv: ["add", "/tmp/p", "titolo", "brief", "dev", "feature", "--after", "q1,q2", "--needs-user", "--parallel"], values: { "--after": "q1,q2", "--needs-user": true, "--parallel": true }, positional: ["add", "/tmp/p", "titolo", "brief", "dev", "feature"] },
  limits: { argv: ["show", "--json"], values: { "--json": true }, positional: ["show"] },
  analyst: { argv: ["stats", "--date", "2026-01-02"], values: { "--date": "2026-01-02" }, positional: ["stats"] },
  update: { argv: ["retry"], values: {}, positional: ["retry"] },
  celeris: { argv: ["on", "xss", "--force"], values: { "--force": true }, positional: ["on", "xss"] },
  context: { argv: ["--probe"], values: { "--probe": true }, positional: [] },
  task: { argv: ["/tmp/p", "titolo", "descrizione", "ops", "feature", "--design", '{"a":1}', "--credentials", "A,B"], values: { "--design": '{"a":1}', "--credentials": "A,B" }, positional: ["/tmp/p", "titolo", "descrizione", "ops", "feature"] },
  retry: { argv: ["t1", "nota"], values: {}, positional: ["t1", "nota"] },
  extend: { argv: ["t1", "5m", "motivo"], values: {}, positional: ["t1", "5m", "motivo"] },
  solo: { argv: ["t1", "motivo"], values: {}, positional: ["t1", "motivo"] },
  "waive": { argv: ["t1", "motivo"], values: {}, positional: ["t1", "motivo"] },
  "cancel": { argv: ["t1"], values: {}, positional: ["t1"] },
  ok: { argv: ["t1"], values: {}, positional: ["t1"] },
  scheda: { argv: ["--days", "7"], values: { "--days": "7" }, positional: [] },
  no: { argv: ["t1", "nota"], values: {}, positional: ["t1", "nota"] },
  resume: { argv: ["t1", "backend", "nota"], values: {}, positional: ["t1", "backend", "nota"] },
  app: { argv: ["t1", "--remove"], values: { "--remove": true }, positional: ["t1"] },
  close: { argv: ["t1"], values: {}, positional: ["t1"] },
  chat: { argv: ["read", "--after", "3", "--wait", "5", "--json"], values: { "--after": "3", "--wait": "5", "--json": true }, positional: ["read"] },
};

for (const [cmd, c] of Object.entries(CASES)) {
  test(`argomenti di \`yano ${cmd}\``, () => {
    assert.deepEqual(splitArgs(c.argv, SPECS[cmd]), { values: c.values, positional: c.positional });
  });
}

test("model task: rapporto, --control e forma per ruolo", () => {
  assert.deepEqual(parseModelTask(["t59"]), { taskId: "t59", role: undefined, model: undefined });
  assert.deepEqual(parseModelTask(["t59", "--control", "group:kimi-k3.1-pro"]), { taskId: "t59", control: "group:kimi-k3.1-pro" });
  assert.deepEqual(parseModelTask(["t59", "reviewer", "group:kimi-k3.1-pro"]), { taskId: "t59", role: "reviewer", model: "group:kimi-k3.1-pro" });
  assert.throws(() => parseModelTask([]), /usage: yano model task/);
  assert.throws(() => parseModelTask(["t59", "--sconosciuto"]), /usage: unknown flag/);
});

test("chat: send/read, validazione e tetto di --wait", () => {
  assert.deepEqual(parseChat(["send", "ciao orchestratore"]), { action: "send", text: "ciao orchestratore" });
  assert.deepEqual(parseChat(["read"]), { action: "read", after: 0, wait: 0, json: false });
  assert.deepEqual(parseChat(["read", "--after", "3", "--wait", "1.5", "--json"]), { action: "read", after: 3, wait: 1.5, json: true });
  assert.deepEqual(parseChat(["read", "--wait", "90"]), { action: "read", after: 0, wait: 60, json: false });
  assert.throws(() => parseChat(["send"]), /usage: yano chat/);
  assert.throws(() => parseChat(["send", "   "]), /usage: yano chat/);
  assert.throws(() => parseChat(["send", "x", "--boh"]), /usage: unknown flag/);
  assert.throws(() => parseChat(["read", "--after", "-1"]), /usage: --after N \(intero >= 0\)/);
  assert.throws(() => parseChat(["read", "--after", "1.5"]), /usage: --after N \(intero >= 0\)/);
  assert.throws(() => parseChat(["read", "--wait", "-1"]), /usage: --wait S \(numero >= 0\)/);
  assert.throws(() => parseChat(["read", "--wait", "x"]), /usage: --wait S \(numero >= 0\)/);
  assert.throws(() => parseChat(["read", "extra"]), /usage: yano chat read \[--after N\] \[--wait S\] \[--json\]/);
  assert.throws(() => parseChat(["boh"]), /usage: yano chat/);
});

// Regressione: senza --design il nome del team spariva (dj = -1 rendeva "preso" l'indice 0).
test("task senza --design: team e playbook restano al loro posto", () => {
  const t = parseTask(["/p", "titolo", "descrizione", "ops", "feature"]);
  assert.equal(t.team, "ops");
  assert.equal(t.playbook, "feature");
  assert.equal(t.description, "descrizione");
  assert.equal(t.design, undefined);
  assert.equal(t.credentials, undefined);
});

test("task: default dev, flag estratti per nome in qualunque posizione", () => {
  assert.equal(parseTask(["/p", "titolo"]).team, "dev");
  assert.equal(parseTask(["/p", "titolo"]).project, "/p");
  const t = parseTask(["/p", "titolo", "descrizione", "ops", "feature", "--design", '{"marchio":"acme"}', "--credentials", "A, B"]);
  assert.deepEqual([t.team, t.playbook], ["ops", "feature"]);
  assert.deepEqual(t.design, { marchio: "acme" });
  assert.deepEqual(t.credentials, ["A", "B"]);
  assert.throws(() => parseTask(["/p", "titolo", "descrizione", "--credentials", ""]), /usage: --credentials/);
  assert.throws(() => parseTask(["/p", "titolo", "descrizione", "--sconosciuto"]), /usage: unknown flag/);
  assert.throws(() => parseTask(["/p", "titolo", "descrizione", "--design"]), /usage: --design wants a value/);
  assert.throws(() => parseTask(["/p"]), /usage: yano task/);
});

test("queue add, design, scan, context, resume, celeris, analyst stats, memory", () => {
  const q = parseQueueAdd(["/p", "titolo", "brief", "dev", "feature", "--after", "q1, q2", "--needs-user", "--parallel", "--design", '{"a":1}']);
  assert.deepEqual([q.project, q.title, q.brief, q.team, q.playbook], ["/p", "titolo", "brief", "dev", "feature"]);
  assert.deepEqual(q.after, ["q1", "q2"]);
  assert.deepEqual([q.needsUser, q.parallel, q.design], [true, true, { a: 1 }]);
  assert.throws(() => parseQueueAdd(["/p"]), /usage: yano queue add/);

  assert.deepEqual(parseDesign(["list"]), { action: "list", value: undefined, team: "dev", project: undefined });
  assert.deepEqual(parseDesign(["ref", "https://esempio.test", "--project", "/p"]), { action: "ref", value: "https://esempio.test", team: "dev", project: "/p" });

  assert.deepEqual(parseScan(["/p", "--json"]), { target: "/p", json: true, tools: undefined });
  assert.throws(() => parseScan([]), /usage: yano scan/);

  assert.deepEqual(parseContext([]), { probe: false });
  assert.deepEqual(parseContext(["--probe"]), { probe: true });

  assert.deepEqual(parseResume(["t1", "nota"]), { taskId: "t1", roles: [], note: "nota" });
  assert.deepEqual(parseResume(["t1", "backend", "nota lunga"]), { taskId: "t1", roles: ["backend"], note: "nota lunga" });
  assert.throws(() => parseResume([]), /usage: yano resume/);

  assert.deepEqual(parseCeleris(["report", "--giorni", "7"]), { sub: "report", arg: undefined, file: undefined, days: "7", force: false });
  assert.deepEqual(parseCeleris(["eval", "xss", "campioni.jsonl"]), { sub: "eval", arg: "xss", file: "campioni.jsonl", days: undefined, force: false });
  assert.deepEqual(parseCeleris(["on", "xss", "--force"]), { sub: "on", arg: "xss", file: undefined, days: undefined, force: true });
  assert.deepEqual(parseCeleris([]), { sub: "status", arg: undefined, file: undefined, days: undefined, force: false });

  assert.deepEqual(parseAnalystStats(["--date", "2026-01-02"]), { day: "2026-01-02" });
  assert.deepEqual(parseAnalystStats([]), { day: undefined });

  assert.deepEqual(parseMemory(["search", "testo", "--ns", "utente", "--limit", "5"]), { action: "search", query: "testo", id: undefined, ns: "utente", task: undefined, limit: 5, json: false });
  assert.deepEqual(parseMemory(["rm", "abc", "--ns", "utente"]), { action: "rm", query: undefined, id: "abc", ns: "utente", task: undefined, limit: 20, json: false });
  assert.deepEqual(parseMemory(["status"]), { action: "status", query: undefined, id: undefined, ns: undefined, task: undefined, limit: 20, json: false });

  // `yano app`: il comando dopo `--` non passa da splitArgs (i suoi flag non sono di yano).
  assert.deepEqual(parseApp(["t1", "--", "node", "bin/yano.mjs", "page", "serve", "--port", "{port}"]), { taskId: "t1", remove: false, argv: ["node", "bin/yano.mjs", "page", "serve", "--port", "{port}"] });
  assert.deepEqual(parseApp(["t1", "--remove"]), { taskId: "t1", remove: true, argv: [] });
  assert.throws(() => parseApp([]), /usage: yano app/);
  assert.throws(() => parseApp(["t1"]), /usage: yano app/);
  assert.throws(() => parseApp(["t1", "--remove", "--", "node", "x.mjs"]), /usage: --remove does not take a command/);
  assert.throws(() => parseApp(["t1", "--sconosciuto", "--", "node", "x.mjs"]), /usage: unknown flag: --sconosciuto/);
});

// Guardia anti-deriva: comandi dispatchati in bin = chiavi di SPECS = casi di questo test;
// e i flag dichiarati in SPECS per un comando sono quelli della sua riga di USAGE.
test("--dev: il tipo di sviluppo su task e coda, con valore obbligatorio e tipo noto", () => {
  assert.equal(parseTask(["p", "t", "d", "--dev", "veloce"]).development, "veloce");
  assert.equal(parseTask(["p", "t"]).development, undefined, "assente: il motore applica medio");
  assert.throws(() => parseTask(["p", "t", "d", "--dev"]), /usage: --dev wants a value/);
  assert.throws(() => parseTask(["p", "t", "d", "--dev", "lento"]), /invalid development type: lento \(veloce, medio, approfondito\)/);
  assert.equal(parseQueueAdd(["p", "t", "b", "dev", "feature", "--dev", "approfondito"]).development, "approfondito");
  assert.throws(() => parseQueueAdd(["p", "t", "--dev"]), /usage: --dev wants a value/);
  assert.throws(() => parseQueueAdd(["p", "t", "--dev", "Medio"]), /invalid development type: Medio \(veloce, medio, approfondito\)/);
});

test("parseLimits set (t151): campi estesi, XOR level/round e role/team", () => {
  assert.deepEqual(parseLimits(["show"]), { action: "show", json: false });
  assert.deepEqual(parseLimits(["show", "--json"]), { action: "show", json: true });
  assert.deepEqual(parseLimits(["set", "taskTokens", "2000000"]), { action: "set", field: "taskTokens", value: 2000000, level: "L0", json: false });
  assert.deepEqual(parseLimits(["set", "stepTokens", "12000", "--level=L2", "--team", "dev", "--json"]), { action: "set", field: "stepTokens", value: 12000, level: "L2", team: "dev", json: true });
  assert.deepEqual(parseLimits(["set", "compactions", "3", "--round", "2", "--role=backend"]), { action: "set", field: "compactions", value: 3, round: 2, role: "backend", json: false });
  assert.deepEqual(parseLimits(["set", "maxParallelGlobal", "12", "--json"]), { action: "set", field: "maxParallelGlobal", value: 12, json: true });
  assert.deepEqual(parseLimits(["set", "overlapPolicy", "ask"]), { action: "set", field: "overlapPolicy", value: "ask", json: false });
  for (const field of ["contextTokens", "stepInferences", "planInferences"]) assert.equal(parseLimits(["set", field, "1"]).field, field);
  for (const [field, value] of [["maxParallelSameProject", "32"], ["maxParallelOverlapping", "8"], ["overlapPolicy", "wait"], ["overlapPolicy", "start-and-review"]]) assert.equal(parseLimits(["set", field, value]).field, field);

  assert.throws(() => parseLimits(["set", "taskTokens", "1", "--level", "L0", "--round", "0"]), /alternative/);
  assert.throws(() => parseLimits(["set", "taskTokens", "1", "--role", "backend", "--team", "dev"]), /alternative/);
  for (const level of ["L4", "l0", "0"]) assert.throws(() => parseLimits(["set", "taskTokens", "1", "--level", level]), /invalid level/);
  for (const round of ["-1", "4", "1.5", "x"]) assert.throws(() => parseLimits(["set", "taskTokens", "1", "--round", round]), /invalid round/);
  for (const role of ["../backend", "constructor", "a".repeat(65)]) assert.throws(() => parseLimits(["set", "taskTokens", "1", "--role", role]), /invalid ruolo/);
  assert.throws(() => parseLimits(["set", "taskTokens", "1", "--team", "../dev"]), /invalid team:/);
  for (const flag of ["--level", "--round", "--role", "--team"]) assert.throws(() => parseLimits(["set", "maxParallelGlobal", "8", flag, "L0"]), /does not apply/);
  assert.throws(() => parseLimits(["set", "maxParallelGlobal", "33"]), /usage: value of maxParallelGlobal out of range: integer between 1 and/);
  assert.throws(() => parseLimits(["set", "maxParallelOverlapping", "0"]), /intero positivo/);
  for (const value of ["9", "12", "16", "17"]) assert.throws(() => parseLimits(["set", "maxParallelOverlapping", value]), /between 1 and 8/, `overlapping ${value}: range motore [1,8], parser deve rifiutare (t151 review)`);
  assert.equal(parseLimits(["set", "maxParallelOverlapping", "8"]).value, 8);
  assert.throws(() => parseLimits(["set", "overlapPolicy", "always"]), /invalid overlapPolicy/);
  for (const value of ["0", "-1", "1.5", "1e3", "0x10", "x"]) assert.throws(() => parseLimits(["set", "taskTokens", value]), /intero positivo/);
  assert.throws(() => parseLimits(["set", "campoSconosciuto", "3"]), /invalid field/);
  assert.throws(() => parseLimits(["show", "extra"]), /usage: yano limits show \[--json\]/);
  assert.throws(() => parseLimits(["set", "maxParallelGlobal"]), /yano limits set/);
  assert.throws(() => parseLimits(["bogus"]), /show\|set\|grant\|answer/);
});

test("parseLimits grant: un solo margine, why obbligatorio e close-task booleano", () => {
  assert.deepEqual(parseLimits(["grant", "t1", "stepTokens", "--to=16000000", "--why", "chiude il task", "--role", "backend", "--close-task", "--json"]), {
    action: "grant", taskId: "t1", field: "stepTokens", level: 2, role: "backend", to: 16000000, why: "chiude il task", closeTask: true, json: true,
  });
  assert.deepEqual(parseLimits(["grant", "t1", "taskTokens", "--amount", "1000", "--why=chiude"]), {
    action: "grant", taskId: "t1", field: "taskTokens", level: 2, amount: 1000, why: "chiude", closeTask: false, json: false,
  });
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--why", "chiude"]), /exactly one/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--amount", "2", "--why", "chiude"]), /exactly one/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10"]), /--why/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why", "  "]), /--why/);
  assert.equal(parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why", "  ok  "]).why, "ok", "why grant trimmata (t151 review)");
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why", "ok", "--close-task=true"]), /does not take a value/);
  assert.throws(() => parseLimits(["grant", "t1", "maxParallelGlobal", "--to", "10", "--why", "ok"]), /invalid field/);
  for (const value of ["0", "-1", "1.5", "x"]) assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", value, "--why", "ok"]), /intero positivo/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why", "ok", "--role", "__proto__"]), /invalid ruolo/);
  assert.throws(() => parseLimits(["grant", "../t1", "stepTokens", "--to", "10", "--why", "ok"]), /invalid task:/);
});

test("parseLimits answer: sole azioni previste, proposal e payload grant", () => {
  assert.deepEqual(parseLimits(["answer", "t1", "resume", "--json"]), { action: "answer", taskId: "t1", answerAction: "resume", json: true });
  for (const answerAction of ["split", "postpone", "cancel"]) {
    assert.deepEqual(parseLimits(["answer", "t1", answerAction, "--proposal", "p1"]), { action: "answer", taskId: "t1", answerAction, proposalId: "p1", json: false });
  }
  assert.deepEqual(parseLimits(["answer", "t1", "grant", "stepTokens", "--proposal=p1", "--amount", "1000", "--role", "backend", "--close-task"]), {
    action: "answer", taskId: "t1", answerAction: "grant", field: "stepTokens", proposalId: "p1", role: "backend", amount: 1000, closeTask: true, json: false,
  });
  assert.equal(parseLimits(["answer", "t1", "grant", "--to", "10", "--why", "chiude"]).why, "chiude");
  assert.deepEqual(parseLimits(["answer", "t1", "grant"]), { action: "answer", taskId: "t1", answerAction: "grant", closeTask: false, json: false }, "il daemon conserva i default e le regole del grant diretto L3");
  for (const answerAction of ["retry", "approve", "GRANT", "extend"]) assert.throws(() => parseLimits(["answer", "t1", answerAction]), /resume\|grant\|split\|postpone\|cancel/);
  assert.throws(() => parseLimits(["answer", "t1", "grant", "--proposal", "p1", "--to", "10", "--amount", "2"]), /alternative/);
  assert.throws(() => parseLimits(["answer", "t1", "grant", "maxParallelGlobal", "--proposal", "p1"]), /invalid field/);
  assert.throws(() => parseLimits(["answer", "../t1", "resume"]), /invalid task:/);
  assert.throws(() => parseLimits(["answer", "t1", "resume", "--proposal", "../p1"]), /invalid proposal:/);
  for (const answerAction of ["resume", "split", "postpone", "cancel"]) {
    assert.throws(() => parseLimits(["answer", "t1", answerAction, "stepTokens"]), answerAction === "resume" ? /invalid field|grant parameters/ : /grant parameters/);
    assert.throws(() => parseLimits(["answer", "t1", answerAction, "--why", "non pertinente"]), /grant parameters/);
  }
  assert.throws(() => parseLimits(["answer", "t1", "grant", "stepTokens", "extra", "--proposal", "p1"]), /yano limits answer/);
});

test("parseLimits strict: flag non pertinenti, duplicati, valori mancanti e coda dopo --", () => {
  assert.throws(() => parseLimits(["show", "--level", "L0"]), /does not apply/);
  assert.throws(() => parseLimits(["set", "taskTokens", "1", "--why", "x"]), /does not apply/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why", "ok", "--level", "L2"]), /does not apply/);
  assert.throws(() => parseLimits(["answer", "t1", "resume", "--team", "dev"]), /does not apply/);
  assert.throws(() => parseLimits(["show", "--sconosciuto"]), /unknown flag/);
  for (const flag of ["--path", "--config", "--home", "--file"]) assert.throws(() => parseLimits(["show", flag, "/tmp/vietato"]), /unknown flag/);
  assert.throws(() => parseLimits(["set", "taskTokens", "1", "--level=L0", "--level", "L1"]), /flag ripetuto/);
  assert.throws(() => parseLimits(["set", "taskTokens", "1", "--level", "L0", "--level=L1"]), /flag ripetuto/);
  assert.throws(() => parseLimits(["show", "--json", "--json"]), /flag ripetuto/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why", "ok", "--close-task", "--close-task"]), /flag ripetuto/);
  assert.throws(() => parseLimits(["set", "taskTokens", "1", "--level="]), /wants a value|does not take a value/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why"]), /wants a value|does not take a value/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why", "--close-task"]), /wants a value|does not take a value/);
  assert.throws(() => parseLimits(["show", "--", "extra"]), /yano limits show/);
  assert.throws(() => parseLimits(["set", "taskTokens", "1", "--", "extra"]), /yano limits set/);
  assert.throws(() => parseLimits(["grant", "t1", "stepTokens", "--to", "10", "--why", "ok", "--", "extra"]), /yano limits grant/);
  assert.throws(() => parseLimits(["answer", "t1", "resume", "--", "extra"]), /yano limits answer|parametri di grant/);
});

test("dispatch limits: atteso prima di status e operazioni daemon esplicite", () => {
  const source = fs.readFileSync(bin, "utf8");
  const dispatched = [...new Set([...source.matchAll(/cmd === "([a-z]+)"/g)].map((m) => m[1]))].sort();
  assert.ok(!dispatched.includes("limitsgrant") && !dispatched.includes("limitsanswer"));
  assert.match(source, /else if \(cmd === "limits"\) await limitsCommand\(\.\.\.args\)/);
  assert.ok(source.indexOf('else if (cmd === "limits")') < source.indexOf('else if (cmd === "status")'));
  assert.match(source, /daemonCall\("limitsGrant"/);
  assert.match(source, /daemonCall\("limitsAnswer"/);
});

test("SPECS, dispatch in bin/yano.mjs e USAGE restano allineati", () => {
  const source = fs.readFileSync(bin, "utf8");
  const dispatched = [...new Set([...source.matchAll(/cmd === "([a-z]+)"/g)].map((m) => m[1]))].sort();
  assert.deepEqual(Object.keys(SPECS).sort(), dispatched, "ogni comando dispatchato ha la sua riga in SPECS");
  assert.deepEqual(Object.keys(CASES).sort(), dispatched, "ogni comando dispatchato ha il suo caso di test");

  // Le righe di sintassi stanno in src/help.mjs, una voce per comando.
  const usage = COMMANDS.flatMap((c) => c.lines).map(([syntax, text]) => `${syntax}  ${text}`).join("\n");
  const aliases = { teams: "team", secret: "env", secrets: "env", doctor: "health" };
  const documented = {};
  for (const line of usage.split("\n")) {
    const [syntax] = line.split(/\s{2,}/);
    const m = syntax.match(/^yano ([a-z]+)\b/);
    if (!m) continue;
    const flags = (syntax.match(/--[a-z][a-z-]*(?=[\s\]|]|$)/g) ?? []).sort();
    documented[m[1]] = [...new Set([...(documented[m[1]] ?? []), ...flags])].sort();
  }
  for (const cmd of Object.keys(SPECS)) {
    const name = aliases[cmd] ?? cmd;
    assert.deepEqual(Object.keys(SPECS[cmd].flags).sort(), documented[name] ?? [],
      `i flag di \`yano ${cmd}\` in SPECS sono quelli della riga di USAGE`);
  }
  // I grant e i token per ruolo sono parte del contratto: USAGE deve dirlo, non solo il codice.
  for (const cmd of ["allow", "deny", "token"])
    assert.match(usage, new RegExp(`yano vault ${cmd} <team>/<agent>`), `yano vault ${cmd} documenta il ruolo`);
});

test("ogni comando ha un help con descrizione ed esempio", () => {
  const source = fs.readFileSync(bin, "utf8");
  const dispatched = new Set([...source.matchAll(/cmd === "([a-z-]+)"/g)].map((m) => m[1]));
  for (const cmd of dispatched) {
    const text = help(cmd);
    assert.ok(text, `manca l'help di yano ${cmd}`);
    assert.match(text, /Usage:\n  yano /);
    assert.match(text, /Examples?:\n  yano /);
  }
  for (const c of COMMANDS) assert.ok(dispatched.has(c.name), `help di un comando che non esiste: ${c.name}`);
  assert.ok(fullUsage().includes("yano studio start|stop"));
});
