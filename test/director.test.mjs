// Il CTO è il responsabile tecnico dell'azienda: sta in teams/org e guida ogni team tecnico.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const { loadTeam, loadPlaybook, agentDirOf, ORG_DIR } = await import("../src/config.mjs");
const { waitingOf } = await import("../src/pending.mjs");

test("il CTO non è di nessun team, ma ogni team tecnico lo ha come capo", () => {
  for (const name of ["dev", "team-and-agent-builder"]) {
    const team = loadTeam(name);
    assert.equal(team.reportsTo, "cto");
    assert.ok(team.agents.cto, `${name} non riceve il CTO`);
    assert.equal(agentDirOf(name, "cto"), ORG_DIR);
    const raw = JSON.parse(fs.readFileSync(path.join("teams", name, "team.json"), "utf8"));
    assert.equal(raw.agents.cto, undefined);
  }
  assert.equal(loadTeam("team-and-agent-builder").agents.designer.level, "worker");
});

test("le escalation dei team sotto il CTO vanno a lui", () => {
  assert.equal(loadPlaybook("build", "team-and-agent-builder").escalateTo, "cto");
});

test("la pagina Inbox riceve il necessario per spiegare verifiche, comandi e pubblicazioni", () => {
  const review = waitingOf({ id: "t1", title: "A", brief: "Voglio X", status: "review_pending", steps: { qa: { status: "done", summary: "tutto ok\naltro" } }, paths: ["a.js"] });
  assert.deepEqual(review[0].detail, { asked: "Voglio X", checks: [{ step: "qa", text: "tutto ok" }], files: 1 });
  const command = waitingOf({ id: "t2", title: "B", status: "running", pending: { kind: "command", label: "rm -rf build", command: "rm -rf build", why: "serve", role: "backend" } });
  assert.equal(command[0].detail.command, "rm -rf build");
  assert.equal(command[0].detail.reason, "serve");
  const release = waitingOf({ id: "t3", title: "C", status: "running", pending: { kind: "production", label: "deploy in production" } });
  assert.equal(release[0].kind, "approval");
  assert.equal(release[0].detail.stage, "production");
});
