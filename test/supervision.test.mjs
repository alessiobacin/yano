import test from "node:test";
import assert from "node:assert/strict";
import { classify, digest, taskRow, anomaliesOf, duplicatePids, createGuard, forOrchestrator, persistent, render, CAUSES } from "../src/supervision.mjs";

const NOW = Date.parse("2026-12-20T15:00:00Z");
const task = (over = {}) => ({ id: "t1", title: "Titolo", team: "dev", status: "running", steps: { plan: { status: "done" }, backend: { status: "working" } }, assignments: { backend: { role: "backend" } }, history: [], ...over });

test("classify: le cause di oggi si riconoscono dal testo", () => {
  assert.equal(classify("npm error EACCES: permission denied, rmdir '/work/tasks/t171/broker/node_modules/.bin'").cause, "permessi");
  assert.equal(classify("docker: pull access denied for yano-team-dev").cause, "immagine");
  assert.equal(classify("l'agente non si collega dopo 3 riavvii in 10 minuti").cause, "collegamento");
  assert.equal(classify("402 free_quota_exhausted").cause, "provider");
  assert.equal(classify("prova non conforme").cause, "test");
  assert.equal(classify("npm ci in broker/ non riuscito").cause, "dipendenza");
  assert.equal(classify("qualcosa di mai visto").cause, "sconosciuta");
  assert.equal(classify("", { kind: "limits" }).cause, "limiti");
  assert.equal(classify("x", { kind: "independence" }).cause, "indipendenza");
});

test("classify: permessi e immagine sono infrastruttura con riparazione, il resto no", () => {
  assert.deepEqual([classify("EACCES").infra, classify("EACCES").repair], [true, "permessi"]);
  assert.deepEqual([classify("pull access denied").infra, classify("pull access denied").repair], [true, "immagine"]);
  for (const [id, c] of Object.entries(CAUSES)) if (!["permessi", "immagine", "duplicati"].includes(id)) assert.equal(c.infra, false, id);
});

test("classify non lancia mai", () => {
  assert.doesNotThrow(() => classify(undefined, undefined));
  assert.doesNotThrow(() => classify({ no: "stringa" }, null));
});

test("taskRow: passo bloccato classificato, da quanti minuti, chi lavora", () => {
  const t = task({ steps: { plan: { status: "done" }, backend: { status: "blocked", blockReason: "EACCES su node_modules" } }, assignments: {}, history: [{ step: "backend", at: "2026-12-20T14:30:00Z", type: "blocked" }] });
  const r = taskRow(t, NOW);
  assert.equal(r.blocked.length, 1);
  assert.deepEqual([r.blocked[0].cause, r.blocked[0].infra, r.blocked[0].minutes], ["permessi", true, 30]);
});

test("digest: task che lavora o in pausa per sovrapposizione non è un'anomalia", () => {
  const paused = task({ id: "t2", paused: { by: "t1", reason: "sovrapposizione" }, assignments: {} });
  const d = digest([task(), paused, task({ id: "t3", status: "done" })], { now: NOW });
  assert.equal(d.totals.running, 2);
  assert.equal(d.totals.paused, 1);
  assert.equal(d.quiet, true);
  assert.match(d.line, /nessuna anomalia/);
});

test("digest: blocchi e attese dell'utente oltre un'ora sono anomalie, con testo e chiave stabile", () => {
  const blocked = task({ id: "t5", steps: { backend: { status: "blocked", blockReason: "pull access denied" } }, assignments: {}, history: [{ step: "backend", at: "2026-12-20T14:50:00Z" }] });
  const waiting = task({ id: "t6", assignments: {}, pending: { kind: "command", at: "2026-12-20T13:00:00Z" } });
  const d = digest([blocked, waiting], { now: NOW });
  assert.equal(d.quiet, false);
  assert.deepEqual(d.anomalies.map((a) => a.key), ["t5.backend.immagine", "t6.attesa"]);
  assert.match(d.line, /t5\.backend: immagine del container mancante da 10 min/);
});

test("digest: task fermo senza nessuno al lavoro da 10 minuti è un'anomalia", () => {
  const idle = task({ id: "t7", assignments: {}, idleSince: NOW - 12 * 60_000, steps: { backend: { status: "pending" } } });
  assert.equal(anomaliesOf(taskRow(idle, NOW))[0].key, "t7.fermo");
});

test("persistent: solo ciò che c'era anche al giro prima", () => {
  const a = [{ key: "x" }, { key: "y" }];
  assert.deepEqual(persistent(a, new Set(["y"])).map((x) => x.key), ["y"]);
});

test("forOrchestrator: l'infrastruttura riparabile non sale finché restano tentativi", () => {
  const a = [{ key: "1", infra: true, repair: "permessi" }, { key: "2", infra: false, repair: null }, { key: "3", infra: true, repair: "permessi" }];
  assert.deepEqual(forOrchestrator(a, { repairsLeft: (x) => (x.key === "3" ? 0 : 1) }).map((x) => x.key), ["2", "3"]);
});

test("duplicatePids: di ogni agente resta la copia più recente", () => {
  const procs = [
    { pid: 1, agent: "t1.reviewer", start: "100" }, { pid: 2, agent: "t1.reviewer", start: "300" }, { pid: 3, agent: "t1.reviewer", start: "200" },
    { pid: 4, agent: "t2.reviewer", start: "50" }, { pid: 5, agent: "", start: "1" },
  ];
  assert.deepEqual(duplicatePids(procs).map((p) => p.pid).sort(), [1, 3]);
  assert.deepEqual(duplicatePids([{ pid: 9, agent: "a.b", start: "1" }]), []);
});

test("createGuard: doppioni e cause di infrastruttura già note si rifiutano, task dell'utente no", () => {
  const open = [task({ id: "t10", title: "Cassaforte: ritocchi" })];
  assert.match(createGuard({ title: "Cassaforte ritocchi" }, open), /esiste già t10/);
  const anomalies = [{ infra: true, cause: "permessi" }];
  assert.match(createGuard({ title: "Fix worktree", description: "EACCES nel worktree" }, open, anomalies), /infrastruttura/);
  assert.equal(createGuard({ title: "Fix worktree", description: "EACCES nel worktree" }, open, []), null);
  assert.equal(createGuard({ title: "Cassaforte ritocchi", requestedBy: "utente" }, open), null);
  assert.equal(createGuard({ title: "Cassaforte ritocchi", replaces: "t9" }, open), null);
});

test("render: una riga per task con passi e blocchi", () => {
  const d = digest([task()], { now: NOW });
  const text = render(d);
  assert.match(text, /dev: 1 task/);
  assert.match(text, /t1 Titolo/);
});
