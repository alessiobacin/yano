// Cosa aspetta l'utente: elenco, Telegram, redazione, motore fermo (contratto t66).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pending-"));
process.env.YANO_HOME = path.join(tmp, "home");
const HOME = process.env.YANO_HOME;
fs.mkdirSync(HOME, { recursive: true });

const { writeJson } = await import("../src/config.mjs");
const engine = await import("../src/engine.mjs");
const queue = await import("../src/queue.mjs");
const pending = await import("../src/pending.mjs");

const iso = (min = 0) => new Date(Date.UTC(2025, 11, 1, 10, min)).toISOString();
const mkHome = () => fs.mkdtempSync(path.join(tmp, "h-"));
const save = (home, task) => writeJson(path.join(home, "tasks", `${task.id}.json`), task);
const makeTask = (id, steps, meta = {}) =>
  engine.createTask({ steps, maxRounds: 3, escalateTo: "cto" }, { id, title: `task ${id}`, team: "dev", root: "/tmp/app", ...meta }).task;
const collected = (home) => pending.collect({ home });
const kinds = (home) => collected(home).waiting.map((w) => w.kind);
const one = (home, id) => collected(home).waiting.find((w) => w.task === id);

test("elenco vuoto: una riga sola, exit 0, nessun file scritto", () => {
  const home = mkHome();
  const before = walk(home);
  const data = collected(home);
  assert.deepEqual(data.waiting, []);
  assert.deepEqual(pending.lines(data.waiting), ["niente in attesa: tutto va avanti da solo"]);
  assert.equal(pending.json(data.waiting, data.generatedAt).count, 0);
  assert.deepEqual(walk(home), before);
});

test("domanda aperta: engine.submit(needs_user) produce question con il comando retry", () => {
  const home = mkHome();
  const task = makeTask("t1", [{ id: "work", role: "dev", needs: [] }]);
  engine.submit(task, "dev", { assignmentId: task.assignments.dev.id, verdict: "needs_user", summary: "quale DB?" });
  save(home, task);
  const w = one(home, "t1");
  assert.equal(w.kind, "question");
  assert.equal(w.why, "quale DB?");
  assert.equal(w.project, "app");
  assert.deepEqual(w.commands, ['yano retry t1 "<risposta>"']);
  assert.equal(collected(home).totals.skipped, 0);
});

test("stallo: engine.submit(stalled) produce blocked", () => {
  const home = mkHome();
  const task = makeTask("t2", [{ id: "work", role: "dev", needs: [] }]);
  engine.submit(task, "dev", { assignmentId: task.assignments.dev.id, verdict: "stalled", summary: "non riesco a leggere il file" });
  save(home, task);
  const w = one(home, "t2");
  assert.equal(w.kind, "blocked");
  assert.equal(w.why, "non riesco a leggere il file");
  assert.equal(w.commands[0], 'yano retry t2 "<indicazione>"');
  assert.equal(collected(home).totals.skipped, 0);
});

test("merge rimandato: blocked con il testo della voce merge_problem", () => {
  const home = mkHome();
  const task = makeTask("t3", [{ id: "merge", type: "merge", role: "cto", needs: [] }]);
  engine.merged(task, "merge", { ok: false, kind: "user", detail: "il branch è sporco" });
  save(home, task);
  const w = one(home, "t3");
  assert.equal(w.kind, "blocked");
  assert.match(w.why, /Merge rimandato \(user\): il branch è sporco/);
  assert.match(w.commands[0], /^yano retry t3/);
  assert.equal(collected(home).totals.skipped, 0);
});

test("eccezioni negate: engine.decisionScan(ok:false) produce blocked con blockReason", () => {
  const home = mkHome();
  const task = makeTask("t4", [{ id: "sec", role: "security", kind: "judgment", needs: [] }]);
  task.steps.sec.graveKeys = ["secrets|env|.env|1|"];
  const r = engine.submit(task, "security", {
    assignmentId: task.assignments.security.id,
    verdict: "done",
    suppressions: [{ tool: "secrets", rule: "env", file: ".env", line: 1, reason: "falso positivo" }],
  });
  assert.equal(r.ok, true);
  assert.equal(task.pending.kind, "scan");
  engine.decisionScan(task, { ok: false });
  save(home, task);
  const w = one(home, "t4");
  assert.equal(w.kind, "blocked");
  assert.match(w.why, /negate da/);
  assert.equal(w.commands[0], 'yano retry t4 "<indicazione>"');
  assert.equal(collected(home).totals.skipped, 0);
});

test("dopo engine.retry la domanda non riappare", () => {
  const home = mkHome();
  const task = makeTask("t5", [{ id: "work", role: "dev", needs: [] }]);
  engine.submit(task, "dev", { assignmentId: task.assignments.dev.id, verdict: "needs_user", summary: "quale DB?" });
  save(home, task);
  assert.equal(one(home, "t5").kind, "question");
  engine.retry(task, "usa postgres");
  save(home, task);
  assert.equal(one(home, "t5"), undefined);
});

test("`task.pending` ha la precedenza solo sul proprio passo", () => {
  const home = mkHome();
  const task = makeTask("t6", [{ id: "one", role: "dev", needs: [] }, { id: "two", role: "qa", needs: [] }]);
  engine.submit(task, "dev", { assignmentId: task.assignments.dev.id, verdict: "needs_user", summary: "quale DB?" });
  engine.submit(task, "qa", { assignmentId: task.assignments.qa.id, verdict: "stalled", summary: "server non risponde" });
  engine.credentialsMissing(task, { step: "one", names: ["API_KEY"] });
  save(home, task);
  const mine = collected(home).waiting.filter((w) => w.task === "t6");
  assert.deepEqual(mine.map((w) => w.kind).sort(), ["blocked", "credentials"]);
  const cred = mine.find((w) => w.kind === "credentials");
  assert.deepEqual(cred.commands, ["yano env set API_KEY"]);
  const blocked = mine.find((w) => w.kind === "blocked");
  assert.equal(blocked.why, "server non risponde");
});

test("passo bloccato senza voce: elemento blocked con why null, mai in skipped", () => {
  const home = mkHome();
  const task = makeTask("t7", [{ id: "work", role: "dev", needs: [] }]);
  task.steps.work.status = "blocked";
  save(home, task);
  const w = one(home, "t7");
  assert.equal(w.kind, "blocked");
  assert.equal(w.why, null);
  assert.equal(collected(home).totals.skipped, 0);
});

test("verifica: review_pending produce review con la scadenza", () => {
  const home = mkHome();
  const task = makeTask("t8", [{ id: "merge", type: "merge", role: "cto", needs: [] }]);
  engine.merged(task, "merge", { ok: true });
  save(home, task);
  const w = one(home, "t8");
  assert.equal(w.kind, "review");
  assert.equal(w.why, task.review.dueAt);
  assert.deepEqual(w.commands, ["yano ok t8", 'yano no t8 "<cosa cambiare>"']);
});

test("approvazione e coda: approvazione ha approve/--no, coda ha queue start", () => {
  const home = mkHome();
  const task = makeTask("t9", [{ id: "work", role: "dev", needs: [] }]);
  task.pending = { kind: "command", label: "serve autorizzare `rm -rf build`", at: iso(1) };
  save(home, task);
  const state = queue.empty();
  state.items.push({ id: "q3", project: "/tmp/sito", title: "restyling", status: "waiting_user", needsUser: true, createdAt: iso(2), reason: "aspetta te: yano queue start q3", after: [] });
  writeJson(path.join(home, "queue.json"), state);
  const list = collected(home).waiting;
  assert.deepEqual(list.map((w) => w.kind), ["approval", "queue"]);
  assert.deepEqual(list[0].commands, ["yano approve t9", "yano approve t9 --no"]);
  assert.deepEqual(list[1].commands, ["yano queue start q3"]);
  assert.equal(list[1].project, "sito");
});

test("sovrapposizione: pending kind overlap produce voce overlap con approve/--no (t146 D1)", () => {
  const home = mkHome();
  const task = makeTask("t11", [{ id: "work", role: "dev", needs: [] }]);
  task.pending = { kind: "overlap", by: "t1", paths: ["src/a.mjs"], label: "stessi file di t1: ok?", at: iso(4) };
  save(home, task);
  const w = one(home, "t11");
  assert.equal(w.kind, "overlap");
  assert.equal(pending.KIND_LABEL.overlap, "sovrapposizione");
  assert.match(w.why, /stessi file/);
  assert.deepEqual(w.commands, ["yano approve t11", "yano approve t11 --no"]);
});

test("ordine: review, approval, scan, credentials, question, blocked, queue", () => {
  const home = mkHome();
  const review = makeTask("ta", [{ id: "merge", type: "merge", role: "cto", needs: [] }]);
  engine.merged(review, "merge", { ok: true });
  save(home, review);
  const approve = makeTask("tb", [{ id: "work", role: "dev", needs: [] }]);
  approve.pending = { kind: "command", label: "comando", at: iso(1) };
  save(home, approve);
  const question = makeTask("tc", [{ id: "work", role: "dev", needs: [] }]);
  engine.submit(question, "dev", { assignmentId: question.assignments.dev.id, verdict: "needs_user", summary: "quale?" });
  save(home, question);
  const state = queue.empty();
  state.items.push({ id: "q1", project: "/tmp/sito", title: "coda", status: "waiting_user", needsUser: true, createdAt: iso(3), reason: null, after: [] });
  writeJson(path.join(home, "queue.json"), state);
  assert.deepEqual(kinds(home), ["review", "approval", "question", "queue"]);
});

test("queue.blocked: la coppia esatta che scrive queue.block()", () => {
  const home = mkHome();
  const state = queue.empty();
  const at = Date.UTC(2025, 0, 2, 3, 4, 5);
  assert.equal(queue.block(state, "docker non risponde", at), true);
  writeJson(path.join(home, "queue.json"), state);
  const data = collected(home);
  assert.deepEqual(data.queue.blocked, { at: new Date(at).toISOString(), reason: "docker non risponde" });
});

test("file di task illeggibile: saltato e contato, gli altri restano", () => {
  const home = mkHome();
  const task = makeTask("t10", [{ id: "work", role: "dev", needs: [] }]);
  task.steps.work.status = "blocked";
  save(home, task);
  fs.writeFileSync(path.join(home, "tasks", "rotto.json"), "{ non json");
  const data = collected(home);
  assert.equal(data.totals.skipped, 1);
  assert.equal(one(home, "t10").kind, "blocked");
});

test("redazione: valori noti e forme riconoscibili, su righe, JSON e Telegram", () => {
  const secret = ["valore", "segreto", "t66", "abcdef"].join("-");
  const shape = ["sk", "finta", "t66", "segreto", "lungo"].join("-");
  fs.writeFileSync(path.join(HOME, ".env"), `FAKE_API_KEY=${secret}\n`);
  const home = mkHome();
  const task = makeTask("t11", [{ id: "work", role: "dev", needs: [] }]);
  task.title = `le note non si salvano ${secret} ${shape}`;
  task.pending = { kind: "command", label: `serve ${secret}`, at: iso(1) };
  save(home, task);
  const state = queue.empty();
  state.items.push({ id: "q4", project: "/tmp/sito", title: "coda", status: "waiting_user", needsUser: true, createdAt: iso(2), reason: `token ${secret}`, after: [] });
  writeJson(path.join(home, "queue.json"), state);
  const data = collected(home);
  const outputs = [pending.lines(data.waiting).join("\n"), JSON.stringify(pending.json(data.waiting, data.generatedAt)), pending.telegramText(data.waiting)];
  for (const out of outputs) {
    assert.ok(!out.includes(secret), `segreto noto visibile: ${out}`);
    assert.ok(!out.includes(shape), `segreto per forma visibile: ${out}`);
    assert.match(out, /\*\*\*/);
  }
});

test("ordine: un kind sconosciuto finisce in fondo, non primo", () => {
  const known = Object.keys(pending.KIND_LABEL).map(pending.kindRank);
  const last = Math.max(...known); // un kind noto sta prima o a questa soglia
  assert.equal(pending.kindRank("boh"), last + 1); // dietro l'ultimo noto: -1 lo metterebbe davanti a tutto
  for (const kind of Object.keys(pending.KIND_LABEL)) assert.ok(pending.kindRank(kind) <= last, kind);
});

test("testo Telegram identico alle righe umane", () => {
  const home = mkHome();
  const task = makeTask("t12", [{ id: "work", role: "dev", needs: [] }]);
  task.steps.work.status = "blocked";
  save(home, task);
  const data = collected(home);
  assert.equal(pending.telegramText(data.waiting), pending.lines(data.waiting).join("\n"));
});

// Nessun file deve cambiare sotto ~/.yano durante la lettura.
function walk(dir) {
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, walk(full));
    else out[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
  }
  return out;
}
