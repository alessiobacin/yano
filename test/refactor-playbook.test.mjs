// Playbook refactoring: passi, blocchi, ruoli; validateTeam e simulazione fino al merge (K1).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-refpl-home-"));
process.env.YANO_HOME = home;
const { ROOT, readJson } = await import("../src/config.mjs");
const { validateTeam } = await import("../src/pack.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-refpl-"));
const write = (file, content) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content)));
const playbook = readJson(path.join(ROOT, "playbooks", "refactoring.json"));

const models = { architect: "m/arch", tester: "m/test", refactorer: "m/ref", qa: "m/qa", reviewer: "m/rev", security: "m/sec", deployer: "m/dep", cto: "m/cto" };
const team = ({ without = [], ...over } = {}) => ({
  name: "rifacimento",
  description: "team di refactoring",
  playbooks: ["refactoring"],
  escalateTo: "cto",
  ...over,
  agents: Object.fromEntries(Object.entries(models).filter(([role]) => !without.includes(role)).map(([role, model]) => [role, { model, prompt: `${role}.md` }])),
});
const source = path.join(tmp, "nuovo");
const put = (t = team(), p = playbook) => {
  fs.rmSync(source, { recursive: true, force: true });
  write(path.join(source, "team.json"), t);
  write(path.join(source, "playbooks", "refactoring.json"), p);
  for (const role of Object.keys(models)) write(path.join(source, "prompts", `${role}.md`), "testo");
};

test("playbook refactoring: struttura e validateTeam verde", () => {
  put();
  const { errors } = validateTeam(source);
  assert.deepEqual(errors, []);
  const ids = playbook.steps.map((s) => s.id);
  assert.deepEqual(ids, ["inventory", "proposal", "baseline", "stability", "rewrite", "blockqa", "parity", "scan", "security", "migration", "staging", "production", "merge"]);
  assert.deepEqual(playbook.blocks, ["rewrite", "blockqa"]);
  const proposal = playbook.steps.find((s) => s.id === "proposal");
  assert.equal(proposal.approveAfter, "proposal");
  assert.equal(proposal.allowSkip, true);
  assert.equal(playbook.steps.find((s) => s.id === "staging").pauseBefore, "staging");
  assert.equal(playbook.steps.find((s) => s.id === "production").pauseBefore, "production");
});

test("playbook refactoring: ruolo mancante, needs e blocks inesistenti bocciano il team", () => {
  put(team({ without: ["qa"] }));
  assert.ok(validateTeam(source).errors.some((e) => /blockqa.*(role|goal)/.test(e)), `${validateTeam(source).errors}`);
  put(team(), { ...playbook, steps: playbook.steps.map((s) => (s.id === "baseline" ? { ...s, needs: ["fantasma"] } : s)) });
  assert.ok(validateTeam(source).errors.some((e) => /baseline: needs verso un passo inesistente/.test(e)), `${validateTeam(source).errors}`);
  put(team(), { ...playbook, blocks: ["rewrite", "inesistente"] });
  assert.ok(validateTeam(source).errors.some((e) => /blocks cita un passo inesistente/.test(e)), `${validateTeam(source).errors}`);
});

test("playbook refactoring: senza inventario la simulazione non arriva al merge", () => {
  // Senza il passo inventory il motore non può approvare la proposta: decisionAwait fallisce,
  // e la simulazione deve fermarsi, non ignorare il rifiuto (K1).
  const broken = { ...playbook, steps: playbook.steps.filter((s) => s.id !== "inventory").map((s) => (s.id === "proposal" ? { ...s, needs: [] } : s)) };
  put(team(), broken);
  assert.ok(validateTeam(source).errors.some((e) => /non si arriva al merge/.test(e)), `${validateTeam(source).errors}`);
});
