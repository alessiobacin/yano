import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { effectiveLevels, candidates, modeText } from "../src/fallback.mjs";
import { writeActive, readActive, levelsHash } from "../src/config.mjs";

const K = "group:kimi-k3.1-pro", D = "group:deepseek-v4.1-flash", M = "group:muse-spark-1.3-contributor", F = "group:nvidia/nemotron-3.5-super-vl:free";
const declared = { orchestrator: K, manager: K, advisor: K, workers: [M, D] };
// Regola come quella vera: l'advisor non coincide con chi controlla (workers[0]).
const rules = (lv) => (lv.advisor === lv.workers[0] ? ["advisor e controllore usano lo stesso modello"] : []);

test("tutto risponde: nessun cambio", () => {
  const r = effectiveLevels(declared, () => true, rules);
  assert.deepEqual(r.swaps, []);
  assert.equal(r.levels, declared);
});

test("Muse giù: restano 2 modelli, si va avanti senza advisor e il controllore resta diverso", () => {
  const r = effectiveLevels(declared, (m) => m !== M, rules);
  assert.equal(r.error, null);
  assert.equal(r.mode, "no-advisor");
  assert.equal(r.levels.advisor, null);
  assert.notEqual(r.levels.workers[0], r.levels.workers[1], "controllore e sviluppatore diversi");
  assert.match(modeText(r), /solo 2 modelli.*senza advisor/);
});

test("con 4 modelli che rispondono e uno giù ne restano 3: advisor ancora acceso", () => {
  const A = "orcarouter/free", G = "z-ai/glm-5.3-flash-free";
  const lv = { orchestrator: K, manager: K, advisor: A, workers: [G, D] };
  const r = effectiveLevels(lv, (m) => m !== G, () => []);
  assert.equal(r.mode, null);
  assert.ok(r.levels.advisor);
});

test("i gratuiti non entrano mai, nemmeno dalla riserva", () => {
  assert.ok(!candidates({ ...declared, reserve: [F] }).includes(F));
  const r = effectiveLevels({ ...declared, reserve: [F] }, (m) => m === F || m === D, rules);
  const used = [r.levels.orchestrator, r.levels.manager, r.levels.advisor, ...r.levels.workers];
  assert.ok(!used.includes(F));
});

test("risponde un solo modello: lo usa per tutto, senza advisor, e lo dice", () => {
  const r = effectiveLevels(declared, (m) => m === K, rules);
  assert.equal(r.mode, "solo");
  assert.deepEqual(r.levels.workers, [K, K]);
  assert.equal(r.levels.advisor, null);
  assert.match(modeText(r), /un solo modello/);
  assert.match(effectiveLevels(declared, () => false, rules).error, /nessun modello dei livelli risponde/);
});

test("la riserva dichiarata copre un modello giù", () => {
  const X = "group:altro-modello";
  // Solo Muse e la riserva rispondono: Kimi e DeepSeek giù, la riserva entra dove serve.
  const r = effectiveLevels({ ...declared, reserve: [X] }, (m) => m === M || m === X, rules);
  assert.equal(r.error, null);
  assert.deepEqual(new Set(r.levels.workers), new Set([M, X]));
  assert.ok(r.levels.advisor !== r.levels.workers[0]);
});

test("levels-active: vale solo per lo stesso levels.json; swaps vuoti lo tolgono", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-fb-"));
  const lv = path.join(dir, "levels.json"), act = path.join(dir, "levels-active.json");
  fs.writeFileSync(lv, JSON.stringify({ version: 1, ...declared }));
  const base = levelsHash(lv);
  writeActive({ levels: { ...declared, workers: [K, D], advisor: D }, swaps: [{ level: "workers[0]", from: M, to: K }] }, { file: act, base });
  const a = readActive(act);
  assert.equal(a.base, base);
  assert.deepEqual(a.levels.workers, [K, D]);
  assert.equal((fs.statSync(act).mode & 0o777).toString(8), "600");
  fs.writeFileSync(lv, JSON.stringify({ version: 1, ...declared, advisor: D }));
  assert.notEqual(levelsHash(lv), base, "un cambio dell'utente invalida il fallback");
  writeActive({ levels: declared, swaps: [] }, { file: act, base });
  assert.equal(readActive(act), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("i livelli degradati sono validi: advisor spento e un solo modello ovunque passano levelsErrors", async () => {
  const { levelsErrors, resolveTeam, loadTeam, teamPlaybooks, modelRuleErrors } = await import("../src/config.mjs");
  const lv = { orchestrator: K, manager: K, advisor: null, workers: [K, K], mode: "solo" };
  assert.deepEqual(levelsErrors(lv), []);
  assert.ok(levelsErrors({ ...lv, mode: undefined }).length, "senza modo l'advisor nullo e i doppioni restano errori");
  const team = loadTeam("dev");
  for (const p of teamPlaybooks(team)) {
    const view = resolveTeam(team, p, lv);
    assert.equal(view.advisor, null);
    assert.deepEqual(modelRuleErrors(view, p), []);
  }
});
