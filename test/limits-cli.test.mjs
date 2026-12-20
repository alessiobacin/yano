import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFile } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);

// --- t152 (t141-CLI-2): show/set locali e grant/answer via broker effimero + finto motore ---
// Solo client: payload esatto registrato su Aedes effimero, round-trip mock, errori mock propagati.
// Niente engine/daemon reale, niente porte fisse (3100 riservata, NON usata qui).
const limTmp = fs.mkdtempSync(path.join(os.tmpdir(), "limits-cli2-"));
const limHome = path.join(limTmp, "home");
const limYano = path.join(limTmp, "yano-home");
fs.mkdirSync(limHome, { recursive: true });
fs.mkdirSync(limYano, { recursive: true });
const limEnv = (extra = {}) => {
  const env = { ...process.env, HOME: limHome, TMPDIR: limTmp, TMP: limTmp, TEMP: limTmp, YANO_HOME: limYano, YANO_WORK: path.join(limTmp, "work") };
  for (const k of Object.keys(env)) if (/^YANO_(LIMIT|TOPICS|MQTT)/.test(k) || k === "YANO_BROKER" || k === "YANO_AGENT" || k === "YANO_TEAM_TOKEN" || k === "YANO_CODE_URL") delete env[k];
  return { ...env, ...extra };
};
const limRun = (...args) => execFileP(process.execPath, [path.join(root, "bin", "yano.mjs"), "limits", ...args], { cwd: root, encoding: "utf8", timeout: 30000, env: limEnv() });
const limFails = (...args) => limRun(...args).then(() => { throw new Error(`doveva fallire: ${args.join(" ")}`); }, (e) => e);
const limFile = () => path.join(limYano, "limits.json");
const limRead = () => JSON.parse(fs.readFileSync(limFile(), "utf8"));

const { Aedes } = await import("aedes");
const limAedes = await Aedes.createBroker();
const limServer = createServer(limAedes.handle);
await new Promise((r) => limServer.listen(0, "127.0.0.1", r));
const limBroker = `mqtt://127.0.0.1:${limServer.address().port}`;
delete process.env.YANO_TOPICS; // topics dell'agente (yano/teams/dev) farebbero parlare il figlio CLI col motore vero: timeout
process.env.YANO_BROKER = limBroker;
const { connect: limConnect, T: limT } = await import("../src/bus.mjs");
const limClient = limConnect({ reconnectPeriod: 0 });
await new Promise((r) => limClient.once("connect", r));
await limClient.subscribeAsync(limT.engine, { qos: 1 });
let limSeen = [];
let limRespond = () => ({ ok: true, data: { ok: true } });
limClient.on("message", (topic, raw) => {
  if (topic !== limT.engine) return;
  const msg = JSON.parse(raw);
  const { reqId, ...payload } = msg;
  limSeen.push(payload);
  limClient.send(limT.reply(reqId), limRespond(payload));
});
after(async () => {
  limClient.end(true);
  await new Promise((r) => limServer.close(r));
  limAedes.close();
});
beforeEach(() => {
  limSeen = [];
  limRespond = () => ({ ok: true, data: { ok: true } });
  fs.rmSync(limFile(), { force: true });
});
const limRunBroker = (...args) => execFileP(process.execPath, [path.join(root, "bin", "yano.mjs"), "limits", ...args], { cwd: root, encoding: "utf8", timeout: 30000, env: limEnv({ YANO_BROKER: limBroker }) });
const limFailsBroker = (...args) => limRunBroker(...args).then(() => { throw new Error(`doveva fallire: ${args.join(" ")}`); }, (e) => e);
const expectJsonOk = (r, expected) => {
  assert.equal(r.stderr ?? "", "", `stderr deve essere vuoto: ${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout), expected);
};


const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const doc = fs.readFileSync(path.join(root, "docs", "api-contract.md"), "utf8");
const flat = doc.replace(/\s+/g, " ");
const checks = JSON.parse(fs.readFileSync(path.join(root, "yano-checks.json"), "utf8"));
const GRANT_KEYS = ["id", "at", "level", "by", "role", "field", "from", "to", "amount", "why", "round"];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "limits-cli-"));
const home = path.join(tmp, "home");
const yanoHome = path.join(tmp, "yano-home");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(yanoHome, "tasks"), { recursive: true });

function run(args) {
  const r = spawnSync(process.execPath, [path.join(root, "bin", "yano.mjs"), "scheda", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, YANO_HOME: yanoHome, YANO_WORK: path.join(tmp, "work") },
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

const day = 86400_000;
const ms = (d) => new Date(Date.now() - d * day).toISOString();
const grant = { id: "g1", at: "2026-12-17T04:00:00Z", level: 2, by: "manager", role: "worker", field: "taskTokens", from: 1000, to: 5000, amount: 4000, why: "serve piu margine per chiudere il giro", round: 2 };
const baseTask = { title: "Prova", status: "done", activeMs: 3.6e6, touched: ["a"], development: { type: "veloce" }, steps: {} };
fs.writeFileSync(path.join(yanoHome, "tasks", "t1.json"), JSON.stringify({ ...baseTask, id: "t1", createdAt: ms(1), grants: [grant, { ...grant, id: "g2", at: "2026-12-17T02:00:00Z" }] }));
fs.writeFileSync(path.join(yanoHome, "tasks", "t2.json"), JSON.stringify({ ...baseTask, id: "t2", title: "Legacy", createdAt: ms(2) }));
fs.writeFileSync(path.join(yanoHome, "tasks", "t3.json"), JSON.stringify({ ...baseTask, id: "t3", title: "Vecchio", createdAt: ms(20) }));
fs.writeFileSync(path.join(yanoHome, "tasks", "t4.json"), JSON.stringify({ ...baseTask, id: "t4", title: "Annullato", status: "cancelled", createdAt: ms(1) }));

test("docs: sezione scheda/grants presente, limits non duplicato", () => {
  assert.ok(flat.includes("Scheda `yano scheda` e grants (t116d)"), "manca la sezione scheda");
  for (const key of GRANT_KEYS) assert.ok(flat.includes(key), `contratto scheda senza chiave ${key}`);
  for (const text of ["`grants`, **sempre array**", "legacy", "--days N", "testo", "JSON", "nessun task negli ultimi giorni", "`[]`", "exit code `0`"]) {
    assert.ok(flat.toLowerCase().includes(text.toLowerCase()), `contratto scheda incompleto: ${text}`);
  }
  assert.equal(doc.split("### `limitsGrant`").length - 1, 1, "sezione limitsGrant duplicata");
  assert.equal(doc.split("### `limitsAnswer`").length - 1, 1, "sezione limitsAnswer duplicata");
  assert.equal(doc.split("## Scheda `yano scheda` e grants (t116d)").length - 1, 1, "sezione scheda duplicata");
});

test("yano-checks: id t116d-cli-limiti-eseguibile unico e file referenziati esistenti", () => {
  const matches = checks.checks.filter((c) => c.id === "t116d-cli-limiti-eseguibile");
  assert.equal(matches.length, 1);
  const cmd = matches[0].command.join(" ");
  assert.ok(cmd.includes("test/limits-cli.test.mjs"));
  assert.ok(cmd.includes("test/limits-contract.test.mjs"));
  assert.ok(typeof matches[0].reason === "string" && matches[0].reason.length > 0, "reason mancante");
  assert.match(matches[0].reason, /non copre la cli limits/i, "reason non dichiara il perimetro reale");
  for (const c of checks.checks) {
    for (const arg of c.command.filter((a) => /^test\/.*\.test\.mjs$/.test(a))) {
      assert.ok(fs.existsSync(path.join(root, arg)), `${c.id}: file inesistente ${arg}`);
    }
  }
});

test("CLI scheda: testo con grant completi, legacy ok, vecchi e annullati esclusi", () => {
  const r = run([]);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes("t1") && r.out.includes("t2") && !r.out.includes("t3") && !r.out.includes("t4"));
  const grantRow = r.out.split("\n").find((l) => l.includes("grant id=g1"));
  assert.ok(grantRow, "riga grant g1 mancante");
  for (const key of GRANT_KEYS) assert.ok(grantRow.includes(`${key}=`), `riga grant senza ${key}`);
  assert.ok(grantRow.includes(grant.why), "why troncato");
  assert.ok(grantRow.includes(String(grant.to)) && grantRow.includes(String(grant.amount)));
});

test("CLI scheda --json: grants sempre array, 11 chiavi, ordinati, legacy []", () => {
  const r = run(["--json"]);
  assert.equal(r.code, 0, r.err);
  const cards = JSON.parse(r.out);
  assert.deepEqual(cards.map((c) => c.id), ["t2", "t1"]);
  const legacy = cards.find((c) => c.id === "t2");
  assert.deepEqual(legacy.grants, []);
  const withGrants = cards.find((c) => c.id === "t1");
  assert.deepEqual(withGrants.grants.map((g) => g.id), ["g2", "g1"], "ordinati per at");
  for (const g of withGrants.grants) assert.deepEqual(Object.keys(g).sort(), [...GRANT_KEYS].sort());
});

test("CLI scheda --days invariato: 30 giorni include il vecchio, annullato resta fuori", () => {
  const r = run(["--days", "30", "--json"]);
  assert.equal(r.code, 0, r.err);
  const cards = JSON.parse(r.out);
  assert.deepEqual(cards.map((c) => c.id), ["t3", "t2", "t1"]);
});

test("limits show: testo legacy, unico JSON con --json, selettori rifiutati a 0 scritture", async () => {
  const text = await limRun("show");
  assert.equal(text.stderr, "");
  assert.match(text.stdout, /taskTokens:/);
  assert.match(text.stdout, /maxParallelGlobal:/);
  const j = await limRun("show", "--json");
  assert.equal(j.stderr, "");
  const shown = JSON.parse(j.stdout);
  for (const k of ["contextTokens", "compactions", "stepInferences", "stepTokens", "taskTokens", "planInferences"]) assert.ok(shown.fields?.[k], `fields.${k}`);
  for (const k of ["contextTokens", "compactions", "stepInferences", "stepTokens", "taskTokens", "planInferences", "maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping"]) assert.ok(k in shown.effective, `effective.${k}`);
  for (const k of ["maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping", "overlapPolicy"]) assert.ok(k in shown.parallel, `parallel.${k}`);
  assert.ok(!("overlapPolicy" in shown.effective), "overlapPolicy solo in parallel");
  assert.ok(shown.parallel?.maxParallelGlobal && shown.parallel?.overlapPolicy, "parallel presente");
  assert.equal(limSeen.length, 0);
  // limitsConfig semina limits.json al primo uso (readActiveUnlocked): show valido puo crearlo
  // con il seed; cio che conta: show rifiutato non lo modifica.
  const beforeShow = fs.existsSync(limFile()) ? fs.readFileSync(limFile(), "utf8") : null;
  for (const args of [["show", "--level", "L0"], ["show", "--role", "backend"], ["show", "--boh"], ["show", "extra"]]) {
    const e = await limFails(...args);
    assert.equal(e.code, 1, args.join(" "));
    assert.equal(e.stdout ?? "", "", `stdout vuoto: ${args.join(" ")}`);
    assert.ok((e.stderr ?? "").length > 0, `stderr: ${args.join(" ")}`);
    assert.equal(fs.existsSync(limFile()) ? fs.readFileSync(limFile(), "utf8") : null, beforeShow, `show rifiutato non modifica: ${args.join(" ")}`);
  }
  assert.ok(beforeShow === null || JSON.parse(beforeShow).fields, "limits.json seminato valido");
});

test("limits set: soglie L0 di default e selettori, paralleli legacy, unico JSON su stdout", async () => {
  const r = await limRun("set", "taskTokens", "2000000", "--json");
  expectJsonOk(r, { field: "taskTokens", value: 2000000, level: "L0" });
  assert.equal(limRead().fields.taskTokens.default, 2000000);
  assert.equal(limRead().fields.taskTokens.levels.L0, 2000000);
  const r2 = await limRun("set", "compactions", "3", "--round", "2", "--role", "backend", "--json");
  expectJsonOk(r2, { field: "compactions", value: 3, round: 2, role: "backend" });
  // round 2 -> L2 (rounds mappa), ruolo insieme ammesso: roles.backend.L2.
  assert.equal(limRead().fields.compactions.roles.backend.L2, 3);
  assert.equal(limRead().fields.compactions.levels.L0, limRead().fields.compactions.default);
  const r3 = await limRun("set", "stepTokens", "12000", "--level=L2", "--team", "dev", "--json");
  expectJsonOk(r3, { field: "stepTokens", value: 12000, level: "L2", team: "dev" });
  assert.equal(limRead().fields.stepTokens.teams.dev.L2, 12000);
  const p = await limRun("set", "maxParallelGlobal", "12", "--json");
  expectJsonOk(p, { field: "maxParallelGlobal", value: 12 });
  assert.equal(limRead().fields.maxParallelGlobal.default, 12);
  const pol = await limRun("set", "overlapPolicy", "wait");
  assert.equal(pol.stderr, "");
  assert.equal(pol.stdout.trim(), "overlapPolicy: wait");
  assert.equal(limRead().parallel.overlapPolicy.default, "wait");
  const human = await limRun("set", "taskTokens", "3000000");
  assert.equal(human.stderr, "");
  assert.equal(human.stdout.trim(), "taskTokens: 3000000");
  assert.equal(limSeen.length, 0, "set locale: nessun messaggio al motore");
});

test("limits set: input invalidi e XOR rifiutati, file invariato o mai creato", async () => {
  const bad = [
    ["set", "taskTokens", "0"], ["set", "taskTokens", "1.5"], ["set", "taskTokens", "x"], ["set", "taskTokens", "-1"],
    ["set", "campoSconosciuto", "3"], ["set", "taskTokens", "1", "--boh"],
    ["set", "taskTokens", "1", "--level", "L0", "--round", "0"],
    ["set", "taskTokens", "1", "--role", "backend", "--team", "dev"],
    ["set", "maxParallelGlobal", "33"], ["set", "maxParallelGlobal", "8", "--level", "L0"],
    ["set", "overlapPolicy", "always"],
  ];
  for (const args of bad) {
    const e = await limFails(...args);
    assert.equal(e.code, 1, args.join(" "));
    assert.equal(e.stdout ?? "", "", `stdout vuoto: ${args.join(" ")}`);
    assert.ok(!fs.existsSync(limFile()), `nessun file per rifiuto: ${args.join(" ")}`);
  }
  await limRun("set", "taskTokens", "111");
  const before = fs.readFileSync(limFile(), "utf8");
  const e = await limFails("set", "taskTokens", "0");
  assert.equal(e.code, 1);
  assert.equal(fs.readFileSync(limFile(), "utf8"), before, "file invariato dopo rifiuto parser");
  const e2 = await limFails("set", "maxParallelGlobal", "40");
  assert.equal(e2.code, 1);
  assert.equal(fs.readFileSync(limFile(), "utf8"), before, "file invariato dopo rifiuto modulo");
});

test("limits grant: mapping esatto to/amount->daemon, mai by/reason/tokens, stdout JSON", async () => {
  limRespond = () => ({ ok: true, data: { granted: true, id: "g9" } });
  const r = await limRunBroker("grant", "t1", "stepTokens", "--to=16000000", "--why", "chiude il task", "--role", "backend", "--close-task", "--json");
  expectJsonOk(r, { granted: true, id: "g9" });
  assert.deepEqual(limSeen, [{ op: "limitsGrant", taskId: "t1", level: 2, field: "stepTokens", role: "backend", to: 16000000, why: "chiude il task", closeTask: true }]);
  assert.ok(!("by" in limSeen[0]) && !("reason" in limSeen[0]) && !("tokens" in limSeen[0]));
  limSeen = [];
  limRespond = () => ({ ok: true, data: { granted: true, id: "g10" } });
  const r2 = await limRunBroker("grant", "t1", "taskTokens", "--amount", "1000", "--why=chiude");
  assert.equal(r2.stderr, "");
  assert.deepEqual(JSON.parse(r2.stdout), { granted: true, id: "g10" });
  assert.deepEqual(limSeen, [{ op: "limitsGrant", taskId: "t1", level: 2, field: "taskTokens", amount: 1000, why: "chiude", closeTask: false }]);
});

test("limits grant: rifiuti parser a zero messaggi", async () => {
  const bad = [
    ["grant", "t1", "stepTokens", "--why", "x"],
    ["grant", "t1", "stepTokens", "--to", "10", "--amount", "2", "--why", "x"],
    ["grant", "t1", "stepTokens", "--to", "10"],
    ["grant", "t1", "stepTokens", "--to", "10", "--why", "  "],
    ["grant", "t1", "campoX", "--to", "10", "--why", "x"],
    ["grant", "t1", "stepTokens", "--to", "0", "--why", "x"],
    ["grant", "t1", "stepTokens", "--to", "10", "--why", "x", "--level", "L2"],
    ["grant", "t1", "stepTokens", "--to", "10", "--why", "x", "--reason", "x"],
  ];
  for (const args of bad) {
    const e = await limFailsBroker(...args);
    assert.equal(e.code, 1, args.join(" "));
    assert.equal(e.stdout ?? "", "", `stdout vuoto: ${args.join(" ")}`);
    assert.equal(limSeen.length, 0, `zero messaggi: ${args.join(" ")}`);
  }
});

test("limits answer: mapping esatto grant/split/postpone/cancel/resume, id invariato, mai limitsGrant", async () => {
  limRespond = () => ({ ok: true, data: { answered: true } });
  const g = await limRunBroker("answer", "t1", "grant", "stepTokens", "--proposal=p1", "--amount", "1000", "--role", "backend", "--close-task");
  expectJsonOk(g, { answered: true });
  assert.deepEqual(limSeen, [{ op: "limitsAnswer", taskId: "t1", action: "grant", proposalId: "p1", field: "stepTokens", role: "backend", amount: 1000, closeTask: true }]);
  assert.ok(limSeen.every((m) => m.op !== "limitsGrant"), "answer grant non deve mai chiamare limitsGrant");
  limSeen = [];
  await limRunBroker("answer", "t1", "grant", "--to", "10", "--why", "chiude");
  assert.deepEqual(limSeen, [{ op: "limitsAnswer", taskId: "t1", action: "grant", to: 10, why: "chiude" }]);
  limSeen = [];
  await limRunBroker("answer", "t1", "grant");
  assert.deepEqual(limSeen, [{ op: "limitsAnswer", taskId: "t1", action: "grant" }]);
  for (const act of ["split", "postpone", "cancel", "resume"]) {
    limSeen = [];
    const r = await limRunBroker("answer", "t77", act, "--proposal", "pXYZ-9");
    assert.equal(r.stderr, "");
    assert.deepEqual(limSeen, [{ op: "limitsAnswer", taskId: "t77", action: act, proposalId: "pXYZ-9" }], act);
  }
  limSeen = [];
  await limRunBroker("answer", "t77", "cancel");
  assert.deepEqual(limSeen, [{ op: "limitsAnswer", taskId: "t77", action: "cancel" }]);
});

test("limits answer: parametri grant su azioni non-grant, --note e alias rifiutati a zero messaggi", async () => {
  const bad = [
    ["answer", "t1", "cancel", "--why", "x"],
    ["answer", "t1", "split", "--to", "10"],
    ["answer", "t1", "postpone", "stepTokens"],
    ["answer", "t1", "resume", "--close-task"],
    ["answer", "t1", "grant", "--note", "x"],
    ["answer", "t1", "accept"],
    ["answer", "t1", "grant", "--to", "10", "--amount", "2", "--proposal", "p1"],
  ];
  for (const args of bad) {
    const e = await limFailsBroker(...args);
    assert.equal(e.code, 1, args.join(" "));
    assert.equal(e.stdout ?? "", "", `stdout vuoto: ${args.join(" ")}`);
    assert.equal(limSeen.length, 0, `zero messaggi: ${args.join(" ")}`);
  }
});

test("limits grant/answer: errori mock propagati su stderr exit 1, stdout vuoto, nessuna conferma", async () => {
  limRespond = () => ({ ok: false, error: "LIMIT_PROPOSAL_INVALID: proposta assente" });
  const e1 = await limFailsBroker("answer", "t1", "split");
  assert.equal(e1.code, 1);
  assert.equal(e1.stdout ?? "", "");
  assert.match(e1.stderr ?? "", /LIMIT_PROPOSAL_INVALID/);
  assert.deepEqual(limSeen, [{ op: "limitsAnswer", taskId: "t1", action: "split" }]);
  limSeen = [];
  limRespond = () => ({ ok: false, error: "LIMIT_PROPOSAL_INVALID: proposta ambigua p1" });
  const e2 = await limFailsBroker("answer", "t1", "postpone", "--proposal", "p1");
  assert.equal(e2.code, 1);
  assert.equal(e2.stdout ?? "", "");
  assert.match(e2.stderr ?? "", /LIMIT_PROPOSAL_INVALID/);
  assert.deepEqual(limSeen, [{ op: "limitsAnswer", taskId: "t1", action: "postpone", proposalId: "p1" }]);
  limSeen = [];
  limRespond = () => ({ ok: false, error: "motore occupato" });
  const e3 = await limFailsBroker("grant", "t1", "taskTokens", "--amount", "5", "--why", "ok");
  assert.equal(e3.code, 1);
  assert.equal(e3.stdout ?? "", "");
  assert.match(e3.stderr ?? "", /motore occupato/);
  limSeen = [];
  limRespond = () => ({ ok: true, data: null });
  const e4 = await limFailsBroker("grant", "t1", "taskTokens", "--amount", "5", "--why", "ok");
  assert.equal(e4.code, 1, "data null = nessuna falsa conferma");
  assert.equal(e4.stdout ?? "", "");
  for (const falsy of ["", 0, false, {}]) {
    limSeen = [];
    limRespond = () => ({ ok: true, data: falsy });
    const eg = await limFailsBroker("grant", "t1", "taskTokens", "--amount", "5", "--why", "ok");
    assert.equal(eg.code, 1, `grant data=${JSON.stringify(falsy)} = nessuna falsa conferma`);
    assert.equal(eg.stdout ?? "", "");
    const ea = await limFailsBroker("answer", "t1", "cancel");
    assert.equal(ea.code, 1, `answer data=${JSON.stringify(falsy)} = nessuna falsa conferma`);
    assert.equal(ea.stdout ?? "", "");
  }
});

test("CLI scheda lista vuota: messaggio testo e [] JSON, exit 0", () => {
  const empty = path.join(tmp, "vuoto");
  const env = { ...process.env, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, YANO_HOME: empty, YANO_WORK: path.join(tmp, "work") };
  const text = spawnSync(process.execPath, [path.join(root, "bin", "yano.mjs"), "scheda"], { cwd: root, encoding: "utf8", timeout: 30000, env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /nessun task negli ultimi giorni/);
  const json = spawnSync(process.execPath, [path.join(root, "bin", "yano.mjs"), "scheda", "--json"], { cwd: root, encoding: "utf8", timeout: 30000, env });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), []);
});
