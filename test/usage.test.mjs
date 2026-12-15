// Conteggio dei token di un incarico: inferenze, ingresso, uscita, cache, contesto massimo, compattazioni.
import test from "node:test";
import assert from "node:assert/strict";
import { planProofs } from "./fixtures/proofs.mjs";
import * as usage from "../src/usage.mjs";

const total = (list) => list.reduce((acc, u) => usage.addUsage(acc, u), usage.emptyUsage());

test("un incarico somma i suoi token e tiene il contesto massimo, non la somma dei contesti", () => {
  const one = { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 50, totalTokens: 3100 };
  const two = { input: 400, output: 80, cacheRead: 9000, cacheWrite: 0, totalTokens: 9480 };
  const u = total([{ inferences: 1, ...one }, { inferences: 1, ...two }]);
  assert.deepEqual(u, { inferences: 2, input: 1400, output: 180, cacheRead: 11000, cacheWrite: 50, maxContext: 9480, compactions: 0 });
});

test("valori assenti, negativi, non finiti o testo valgono zero e non fanno fallire niente", () => {
  const u = total([undefined, null, {}, { inferences: -3, input: "tanti", output: NaN, cacheRead: null, maxContext: -1, compactions: Infinity }]);
  assert.deepEqual(u, usage.emptyUsage());
  assert.deepEqual(usage.addUsage(undefined, { totalTokens: 10, inferences: 1 }).maxContext, 10);
  // Un usage arrivato dal motore (già in forma nostra) si risomma senza perdere i campi.
  const again = usage.addUsage({ inferences: 2, input: 10, output: 1, cacheRead: 0, cacheWrite: 0, maxContext: 50, compactions: 1 }, { inferences: 1, input: 5, maxContext: 60, compactions: 1 });
  assert.deepEqual(again, { inferences: 3, input: 15, output: 1, cacheRead: 0, cacheWrite: 0, maxContext: 60, compactions: 2 });
});

test("i token si leggono corti ma non si arrotondano ai numeri veri", () => {
  assert.equal(usage.formatTokens(0), "0");
  assert.equal(usage.formatTokens(999), "999");
  assert.equal(usage.formatTokens(120000), "120 000");
  assert.equal(usage.formatTokens(24800000), "24 800 000");
  assert.equal(usage.formatTokens(undefined), "-");
  assert.equal(usage.formatTokens(-5), "-");
});

test("il motore somma il consumo per passo, anche dopo una bocciatura", async () => {
  const engine = await import("../src/engine.mjs");
  const { loadPlaybook } = await import("../src/config.mjs");
  const t = engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
  const give = (role, verdict, usage) => {
    const a = t.assignments[role];
    const plan = t.playbook.steps.find((s) => s.id === a.step)?.allowSkip;
    const r = engine.submit(t, role, { assignmentId: a.id, verdict, summary: "s", models: [role === "backend" ? "a" : "b"], usage, ...(plan && a.kind === "work" ? { paths: ["src/"], tests: planProofs(t) } : {}) });
    assert.ok(r.ok, r.error);
    if (plan && a.kind === "review" && verdict === "approved") engine.admit(t);
  };
  give("backend", "done", { inferences: 10, input: 50000, output: 2000, cacheRead: 0, cacheWrite: 0, maxContext: 52000, compactions: 0 });
  assert.deepEqual(t.steps.plan.usage, { inferences: 10, input: 50000, output: 2000, cacheRead: 0, cacheWrite: 0, maxContext: 52000, compactions: 0 });
  // Bocciatura del piano: stesso passo, secondo giro: i numeri si sommano, il contesto resta il massimo.
  give("cto", "changes_requested", { inferences: 2, input: 9000, output: 500, maxContext: 61000 });
  give("backend", "done", { inferences: 5, input: 20000, output: 1000, maxContext: 30000, compactions: 1 });
  assert.deepEqual(t.steps.plan.usage, { inferences: 17, input: 79000, output: 3500, cacheRead: 0, cacheWrite: 0, maxContext: 61000, compactions: 1 });
  // La consegna senza consumo non rompe niente e non azzera i conti.
  give("cto", "approved");
  assert.equal(t.steps.plan.usage.inferences, 17);
  assert.equal(t.history.at(-1).usage, undefined);
});

test("il diario mostra per ogni passo inferenze, token, cache, contesto massimo e compattazioni", async () => {
  const engine = await import("../src/engine.mjs");
  const diary = await import("../src/diary.mjs");
  const { loadPlaybook } = await import("../src/config.mjs");
  const t = engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
  const give = (role, verdict, usage) => {
    const a = t.assignments[role];
    const plan = t.playbook.steps.find((s) => s.id === a.step)?.allowSkip;
    const r = engine.submit(t, role, { assignmentId: a.id, verdict, summary: "s", models: [role === "backend" ? "a" : "b"], usage, ...(plan && a.kind === "work" ? { paths: ["src/"], tests: planProofs(t) } : {}) });
    if (plan && a.kind === "review" && verdict === "approved") engine.admit(t);
    return r;
  };
  give("backend", "done", { inferences: 31, input: 180400, output: 12100, cacheRead: 0, cacheWrite: 0, maxContext: 96300, compactions: 0 });
  give("cto", "approved", { inferences: 4, input: 8000, output: 300, maxContext: 9000 });
  give("backend", "done", { inferences: 42, input: 310000, output: 21000, maxContext: 118400, compactions: 1 });
  give("frontend", "done", { inferences: 7, input: 15000, output: 900, maxContext: 16000 });
  const text = diary.render(t);
  assert.match(text, /## Consumo per passo/);
  assert.match(text, /\| Passo \| Inferenze \| Token in \| Token out \| Da cache \| Contesto max \| Compattazioni \|/);
  assert.match(text, /\| plan \| 35 \| 188 400 \| 12 400 \| 0 \| 96 300 \| 0 \|/);
  assert.match(text, /\| backend \| 42 \| 310 000 \| 21 000 \| 0 \| 118 400 \| 1 \|/);
  assert.match(text, /\| \*\*totale\*\* \| 84 \| 513 400 \| 34 300 \| 0 \| 118 400 \| 1 \|/);
  // Passi senza consumo: nessuna riga inventata.
  assert.doesNotMatch(text, /\| qa \|/);
});

test("il consumo si conta anche se l'incarico finisce bloccato, e lo stato del task lo espone", async () => {
  const engine = await import("../src/engine.mjs");
  const { loadPlaybook } = await import("../src/config.mjs");
  const t = engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
  const a = t.assignments.backend;
  const r = engine.submit(t, "backend", { assignmentId: a.id, verdict: "stalled", summary: "non riesco", models: ["a"], usage: { inferences: 2, input: 1000, output: 100, maxContext: 1100 } });
  assert.ok(r.ok);
  assert.deepEqual(engine.usages(t).plan, { inferences: 2, input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, maxContext: 1100, compactions: 0 });
  // Un incarico rifiutato per errore non conta: l'agente lo sta ancora facendo.
  engine.retry(t, "riprova");
  const again = t.assignments.backend.id;
  assert.equal(engine.submit(t, "backend", { assignmentId: again, verdict: "boh", usage: { inferences: 99 } }).ok, false);
  assert.equal(t.steps.plan.usage.inferences, 2);
});
