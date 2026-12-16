// Uscita dalla modalità solo e proroga del tetto: motore puro, nessun processo.
import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import { loadPlaybook } from "../src/config.mjs";
import { hardStops, limits } from "../src/consumption.mjs";

const A = "opencode-go:deepseek-v4.1-flash";
const B = "opencode-go:tencent-hy4-flash";
const C = "opencode-go:kimi-k3.1-pro";
const D = "opencode-go:glm-5.3-flash";

const solo = () => {
  const t = engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3100 }).task;
  t.assignments = {};
  t.models = { agents: { cto: B, reviewer: B, qa: B, security: B, backend: B, frontend: B }, advisor: B, manager: B, mode: "solo" };
  for (const id of Object.keys(t.steps)) { t.steps[id].authorModels = [B]; t.steps[id].advisorModels = []; }
  return t;
};

test("uscita da solo: i controlli passano a un modello diverso dagli autori e cade il marcatore", () => {
  const t = solo();
  const r = engine.leaveSolo(t, [B, A, C, D]);
  assert.equal(r.ok, true);
  assert.equal(t.models.mode, undefined);
  assert.notEqual(t.models.agents.reviewer, B);
  assert.deepEqual(engine.snapshotRuleErrors(t), []);
});

test("uscita da solo: con un solo modello vivo il task resta solo", () => {
  const t = solo();
  const r = engine.leaveSolo(t, [B]);
  assert.equal(r.ok, false);
  assert.equal(t.models.mode, "solo");
});

test("proroga: il tetto del task sale di extraTokens", () => {
  const lim = limits();
  const task = { id: "t1", status: "running", assignments: { qa: {} }, steps: { s: { usage: { input: lim.taskTokens, output: 1, cacheRead: 0, cacheWrite: 0, inferences: 1 } } } };
  const beats = new Map([["t1.qa", { busy: true, usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, inferences: 1 } }]]);
  const a = hardStops(beats, [task], lim);
  assert.equal(a[0]?.kind, "task");
  task.extraTokens = 9_000_000;
  assert.deepEqual(hardStops(beats, [task], lim), []);
});

test("uscita da solo: il modello costoso va solo al capo, gli altri ruoli restano nella fascia economica", () => {
  const t = solo();
  const r = engine.leaveSolo(t, [C, A, D, B], { workerPool: [A, D, B], managers: [] });
  assert.equal(r.ok, true);
  for (const role of ["reviewer", "qa", "security", "backend"]) assert.notEqual(t.models.agents[role], C, `${role} non deve usare il modello costoso`);
});

test("enterSolo: serve il motivo, mette il task in solo e lo registra; non due volte", async () => {
  const engine = await import("../src/engine.mjs");
  const { loadPlaybook } = await import("../src/config.mjs");
  const t = engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
  assert.equal(engine.enterSolo(t, { by: "x", reason: "" }).ok, false);
  assert.ok(engine.enterSolo(t, { by: "Alessio", reason: "pochi modelli" }).ok);
  assert.equal(t.models.mode, "solo");
  assert.equal(engine.enterSolo(t, { by: "x", reason: "y" }).ok, false);
});
