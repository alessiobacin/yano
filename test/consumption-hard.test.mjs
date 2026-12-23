process.env.YANO_CACHE_WEIGHT = "1"; // questi test contano ogni token letto allo stesso modo
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkLive, checkTasks, hardStops, limits, taskCapReason } from "../src/consumption.mjs";

const templateFile = new URL("../config/limits.json", import.meta.url);
const task = (extra = {}) => ({ id: "t1", status: "running", assignments: { backend: { id: "a1", step: "backend" } }, steps: {}, ...extra });
const beat = (usage, role = "backend") => new Map([[`t1.${role}`, { busy: true, usage }]]);
const withActive = (mutate, fn) => {
  const old = process.env.YANO_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-limits-"));
  const cfg = JSON.parse(fs.readFileSync(templateFile, "utf8"));
  mutate(cfg);
  const file = path.join(home, "limits.json");
  fs.writeFileSync(file, JSON.stringify(cfg));
  fs.chmodSync(file, 0o600);
  process.env.YANO_HOME = home;
  try { return fn(); } finally {
    if (old === undefined) delete process.env.YANO_HOME; else process.env.YANO_HOME = old;
  }
};

test("tetto duro: sotto i limiti nessuno si ferma, oltre il tetto effettivo del passo sì", () => {
  assert.deepEqual(hardStops(beat({ input: 1000, output: 10, inferences: 5 }), [task()]), []);
  assert.deepEqual(hardStops(beat({ cacheRead: 8_000_000, inferences: 50 }), [task()]), []);
  const r = hardStops(beat({ cacheRead: 8_000_001, inferences: 50 }), [task()]);
  assert.equal(r.length, 1);
  assert.equal(r[0].role, "backend");
  assert.match(r[0].why, /token in un passo \(tetto 8 000 000\)/);
});

test("tetto duro: troppe inferenze, o il totale del task, fermano; agenti fermi o task chiusi no", () => {
  assert.match(hardStops(beat({ inferences: 151 }), [task()])[0].why, /151 inferenze in un passo \(tetto 150\)/);
  const prior = { steps: { plan: { usage: { cacheRead: 35_000_000 } } } };
  assert.match(hardStops(beat({ cacheRead: 100, inferences: 2 }), [task(prior)])[0].why, /tutto il task \(tetto 30 000 000\)/);
  assert.deepEqual(hardStops(beat({ cacheRead: 100, inferences: 2 }), [task({ ...prior, extraTokens: 6_000_000 })]), []);
  const idle = new Map([["t1.backend", { busy: false, usage: { cacheRead: 99_000_000 } }]]);
  assert.deepEqual(hardStops(idle, [task()]), []);
  assert.deepEqual(hardStops(beat({ cacheRead: 99_000_000 }), [task({ status: "done" })]), []);
  assert.deepEqual(hardStops(beat({ cacheRead: 99_000_000 }), [task({ assignments: {} })]), []);
});

test("tetto duro: una sola voce compactions, con il tetto effettivo; extraTokens non la allarga", () => {
  const t = () => task({ assignments: { backend: { id: "a1", step: "backend" } } });
  assert.deepEqual(hardStops(beat({ input: 10, inferences: 5, compactions: 6 }), [t()]), []);
  const r = hardStops(beat({ input: 10, inferences: 5, compactions: 7 }), [t()]);
  assert.equal(r.length, 1);
  assert.match(r[0].why, /compattazioni in un passo \(tetto 6\)/);
  const ext = t(); ext.extraTokens = 2_000_000;
  assert.equal(hardStops(beat({ input: 10, inferences: 5, compactions: 8 }), [ext]).length, 1);
});

test("tetto duro: il piano si ferma a 80 inferenze, extraTokens non aggiunge supplementi per milione", () => {
  const plan = task({ assignments: { backend: { id: "a1", step: "plan" } } });
  const work = task({ assignments: { backend: { id: "a1", step: "backend" } } });
  assert.deepEqual(hardStops(beat({ input: 10, inferences: 80, compactions: 0 }), [plan]), []);
  const r = hardStops(beat({ input: 10, inferences: 81, compactions: 0 }), [plan]);
  assert.match(r[0].why, /nel piano \(tetto 80\)/);
  const ext = { ...plan, extraTokens: 2_000_000 };
  assert.match(hardStops(beat({ input: 10, inferences: 81, compactions: 0 }), [ext])[0].why, /nel piano \(tetto 80\)/);
  assert.deepEqual(hardStops(beat({ input: 10, inferences: 81, compactions: 0 }), [work]), []);
});

test("stop e concessioni ai livelli L0-L3: il giro viene da task.stepExtra[ruolo]", () => {
  const expected = [
    { tokens: 8_000_000, compactions: 6, inferences: 150 },
    { tokens: 12_000_000, compactions: 9, inferences: 225 },
    { tokens: 16_000_000, compactions: 12, inferences: 300 },
    { tokens: 20_000_000, compactions: 15, inferences: 375 },
  ];
  for (let round = 0; round < expected.length; round++) {
    const lim = limits({ round });
    assert.deepEqual(
      [lim.stepTokens, lim.compactions, lim.stepInferences],
      [expected[round].tokens, expected[round].compactions, expected[round].inferences],
    );
    const t = task({ stepExtra: round ? { backend: round } : {} });
    assert.deepEqual(hardStops(beat({ cacheRead: expected[round].tokens, compactions: expected[round].compactions, inferences: 1 }), [t]), []);
    assert.match(hardStops(beat({ cacheRead: expected[round].tokens + 1, inferences: 1 }), [t])[0].why, /token in un passo/);
    const c = hardStops(beat({ input: 1, inferences: 1, compactions: expected[round].compactions + 1 }), [t]);
    assert.match(c[0].why, new RegExp(`compattazioni in un passo \\(tetto ${expected[round].compactions}\\)`));
  }
});

test("il ruolo viene da task.team/ruolo e il team vince sul ruolo", () => {
  const research = task({ assignments: { researcher: { id: "r1", step: "backend" } } });
  assert.deepEqual(hardStops(beat({ cacheRead: 9_000_000, inferences: 50 }, "researcher"), [research]), []);
  assert.equal(hardStops(beat({ cacheRead: 9_000_000, inferences: 50 }), [task()]).length, 1);
  withActive((cfg) => {
    cfg.fields.stepTokens.teams.rosso = { L0: 4_000_000, L1: 6_000_000, L2: 8_000_000, L3: 10_000_000 };
  }, () => {
    const red = task({ team: "rosso" });
    const blue = task({ team: "blu" });
    const r = hardStops(beat({ cacheRead: 5_000_000, inferences: 1 }), [red]);
    assert.match(r[0].why, /tetto 4 000 000/);
    assert.deepEqual(hardStops(beat({ cacheRead: 5_000_000, inferences: 1 }), [blue]), []);
  });
});

test("taskCapReason, checkTasks e hardStops risolvono team, ruolo e giro; extraTokens resta additive", () => {
  const base = { id: "t1", status: "running", team: "blu", assignments: {}, steps: { plan: { usage: { cacheRead: 35_000_000 } } } };
  assert.match(taskCapReason(base), /35 000 000 tokens in the whole task \(cap 30 000 000\)/);
  assert.equal(taskCapReason({ ...base, stepExtra: { backend: 1 } }), null);
  assert.equal(taskCapReason({ ...base, extraTokens: 6_000_000 }), null);

  const t9 = { id: "t9", team: "blu", steps: { backend: { usage: { input: 1, output: 1, cacheRead: 9_000_000, inferences: 50 } } } };
  assert.ok(checkTasks([t9]).some((f) => f.rule === "tokens"));
  assert.ok(!checkTasks([{ ...t9, stepExtra: { backend: 1 } }]).some((f) => f.rule === "tokens"));
  const research = { ...t9, playbook: { steps: [{ id: "backend", role: "researcher" }] } };
  assert.ok(!checkTasks([research]).some((f) => f.rule === "tokens"));

  withActive((cfg) => {
    cfg.fields.taskTokens.teams.rosso = { L0: 20_000_000, L1: 30_000_000, L2: 40_000_000, L3: 50_000_000 };
  }, () => {
    assert.match(taskCapReason({ ...base, team: "rosso" }), /35 000 000 tokens in the whole task \(cap 20 000 000\)/);
    assert.equal(checkTasks([{ ...t9, team: "rosso" }]).some((f) => f.rule === "task"), false, "9M sta sotto il tetto task del team");
    assert.ok(checkTasks([{ id: "t7", team: "rosso", steps: { a: { usage: { cacheRead: 21_000_000 } }, b: { usage: { cacheRead: 1 } } } }]).some((f) => f.rule === "task"));
  });
});

test("checkLive usa i task ricevuti e l'orchestratore resta senza regole per passo", () => {
  const usage = { inferences: 400, compactions: 30, input: 1, output: 1, cacheRead: 100, cacheWrite: 0, maxContext: 10000 };
  const beats = new Map([
    ["orchestrator", { busy: true, usage, ctx: 10000, model: "x" }],
    ["t1.backend", { busy: true, usage, ctx: 10000, model: "x" }],
  ]);
  const tasks = [task()];
  const out = checkLive(beats, undefined, () => false, tasks);
  assert.equal(out.filter((f) => f.text.startsWith("orchestrator:") && /in un passo/.test(f.text)).length, 0);
  assert.ok(out.some((f) => f.text.startsWith("t1.backend:") && /compattazioni in un passo \(limite 6\)/.test(f.text)), "i passi veri restano controllati");
});

test("limiti: null usa la configurazione, un numero non viene ignorato in silenzio", () => {
  assert.equal(limits(null).stepTokens, limits().stepTokens);
  assert.throws(() => limits(50_000), /limits: object expected/);
});

test("hardStops A1 espone field/observed/from/ceiling su tetto passo e task (override incluso)", () => {
  const research = task({ assignments: { researcher: { id: "r1", step: "backend" } } });
  assert.deepEqual(hardStops(beat({ cacheRead: 33_000_123, inferences: 1 }, "researcher"), [research]), [{
    id: "t1.researcher", taskId: "t1", role: "researcher",
    why: "33 000 123 token in un passo (tetto 16 000 000)", kind: "step",
    field: "stepTokens", observed: 33_000_123, from: 32_000_000, ceiling: 40_000_000,
  }]);
  withActive((cfg) => {
    cfg.fields.taskTokens.teams.rosso = { L0: 20_000_000, L1: 25_000_000, L2: 40_000_000, L3: 50_000_000 };
  }, () => {
    const red = task({ team: "rosso", steps: { a: { usage: { cacheRead: 35_000_000 } } } });
    assert.deepEqual(hardStops(beat({ cacheRead: 100 }), [red]), [{
      id: "t1.backend", taskId: "t1", role: "backend",
      why: "35 000 100 token in tutto il task (tetto 20 000 000)", kind: "task",
      field: "taskTokens", observed: 35_000_100, from: 25_000_000, ceiling: 40_000_000,
    }]);
  });
});

test("ruolo o team malformati non rompono controlli e tetti", () => {
  const weird = task({
    team: "bad/team",
    playbook: { steps: [{ id: "backend", role: "bad/role" }] },
    assignments: { "bad/role": { id: "a1", step: "backend" } },
    steps: { backend: { usage: { cacheRead: 9_000_000, inferences: 50 } } },
  });
  const beats = beat({ cacheRead: 9_000_000, inferences: 50 }, "bad/role");
  assert.doesNotThrow(() => checkLive(beats, undefined, () => false, [weird]));
  assert.equal(hardStops(beats, [weird]).length, 1);
  assert.equal(checkTasks([weird])[0].rule, "tokens");
  assert.equal(taskCapReason(weird), null);
});
