import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SECRET, gitIn, ok, call, waitFor, ignoreFile, toApproval } from "./daemon-scan.setup.mjs";

test("stesse segnalazioni: security le giudica e l'eccezione vale solo dopo l'ok", { timeout: 60_000 }, async () => {
  const { project, task, t } = await toApproval();
  assert.deepEqual(t.pending.entries.map((e) => [e.tool, e.rule]), [["gitleaks", "generic-api-key"], ["npm", "lodash"]]);
  assert.match(t.pending.label, /scan exceptions: 2 reports \(gitleaks generic-api-key src\/config\.js:3; npm lodash package-lock\.json:\?\)/);

  await call({ op: "approve", taskId: task.id, ok: true, by: "Alessio" });
  await waitFor(() => t.steps.scan.status === "done");

  // L'eccezione sta nella radice del progetto (non nel worktree) con chi ha approvato e quando.
  const saved = JSON.parse(fs.readFileSync(ignoreFile(project), "utf8"));
  assert.equal(saved.ignore.length, 2);
  assert.equal(saved.ignore[0].by, "Alessio");
  assert.ok(Date.parse(saved.ignore[0].at));
  assert.equal(fs.statSync(ignoreFile(project)).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(task.worktree, ".yano-scan-ignore.json")), false);
  assert.equal(JSON.stringify(saved).includes(SECRET), false);
  // Il motore committa subito il solo file che ha scritto: in main non resta niente di non committato.
  assert.equal(gitIn(project, "status", "--porcelain"), "", "main pulita dopo il commit delle eccezioni");
  assert.equal(gitIn(project, "show", "--name-only", "--pretty=format:", "HEAD"), ".yano-scan-ignore.json", "un commit con un solo file");

  // La riscansione le riporta come soppresse: niente più segnalazioni gravi, security riceve il suo incarico.
  const data = JSON.parse(fs.readFileSync(path.join(project, ".yano", "scan", "scan.json"), "utf8"));
  assert.equal(data.grave, false);
  assert.equal(data.suppressed.length, 2);
  assert.equal(data.suppressed.find((f) => f.tool === "gitleaks").reason, "chiave finta del fixture");
  assert.equal(JSON.stringify(data).includes("\"by\""), false);
  assert.equal(t.assignments.security.step, "security");
  // La decisione non passa dal broker dei segreti: nessuna approvazione di comandi registrata.
  assert.equal(fs.existsSync(path.join(process.env.YANO_HOME, "broker", "approvals.json")), false);
});

test("commit impossibile (file in .gitignore): commit_failed, eccezioni comunque valide", { timeout: 60_000 }, async () => {
  const { project, task, t } = await toApproval();
  // Una riga dell'utente che tiene il file fuori da git: il commit non può riuscire.
  fs.writeFileSync(path.join(project, ".gitignore"), ".yano-scan-ignore.json\n");
  gitIn(project, "add", ".gitignore");
  gitIn(project, "commit", "-m", "ignoro il file delle eccezioni");

  await call({ op: "approve", taskId: task.id, ok: true, by: "Alessio" });
  await waitFor(() => t.steps.scan.status === "done");

  // Le eccezioni restano scritte e valide: non si perde nessuna approvazione.
  const saved = JSON.parse(fs.readFileSync(ignoreFile(project), "utf8"));
  assert.equal(saved.ignore.length, 2);
  assert.equal(t.history.some((h) => h.type === "commit_failed" && /non riuscito/.test(h.text)), true, "evento commit_failed nel diario");
  assert.equal(gitIn(project, "status", "--porcelain", "--", ".yano-scan-ignore.json"), "");
  const data = JSON.parse(fs.readFileSync(path.join(project, ".yano", "scan", "scan.json"), "utf8"));
  assert.equal(data.suppressed.length, 2, "la riscansione le usa lo stesso");
  assert.equal(data.grave, false);
});
