import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ok, call, ignoreFile, toApproval } from "./daemon-scan.setup.mjs";

test("approvazione negata: nessuna eccezione, passo bloccato", { timeout: 60_000 }, async () => {
  const { project, task, t } = await toApproval();
  await call({ op: "approve", taskId: task.id, ok: false, by: "Alessio" });
  assert.equal(t.steps.scan.status, "blocked");
  assert.equal(t.steps.scan.blockReason, "eccezioni alla scansione negate da Alessio");
  assert.equal(fs.existsSync(ignoreFile(project)), false);
  assert.equal(t.assignments.security, undefined);
});

test("eccezioni non salvate: file illeggibile mai sovrascritto", { timeout: 60_000 }, async () => {
  const { project, task, t } = await toApproval();
  fs.writeFileSync(ignoreFile(project), "{ rotto");
  await call({ op: "approve", taskId: task.id, ok: true, by: "Alessio" });
  assert.equal(t.steps.scan.status, "blocked");
  assert.equal(t.steps.scan.blockReason, "eccezioni non salvate: .yano-scan-ignore.json non leggibile");
  assert.equal(fs.readFileSync(ignoreFile(project), "utf8"), "{ rotto");
});
