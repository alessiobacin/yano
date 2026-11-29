import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SECRET, SUPPRESSIONS, diary, live, waitFor, newTask, ignoreFile } from "./daemon-scan.setup.mjs";

test("la scansione grave torna a chi sviluppa senza spendere un agente", { timeout: 40_000 }, async () => {
  const { project, task, live: t } = await newTask();
  const report = path.join(project, ".yano", "scan", "scan.json");
  await waitFor(() => fs.existsSync(report));
  const data = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(data.grave, true, JSON.stringify(data.tools));
  assert.equal(JSON.stringify(data).includes(SECRET), false);

  assert.equal(t.assignments.security, undefined, "security non deve ricevere incarichi su esito grave");
  assert.match(t.steps.backend.feedback.join("\n"), /src\/config\.js:3 generic-api-key/);
  // Nel task e nel diario non finisce mai il valore del segreto.
  assert.equal(JSON.stringify(t).includes(SECRET), false);
  assert.equal(fs.readFileSync(path.join(project, ".yano", "scan", "scan.md"), "utf8").includes(SECRET), false);
  assert.equal(fs.readFileSync(diary.fileFor(t), "utf8").includes(SECRET), false);
  assert.equal(fs.existsSync(ignoreFile(project)), false);
});

test("un'eccezione scritta nel worktree non vale: contano solo quelle approvate nella radice", { timeout: 40_000 }, async () => {
  const { project, task, live: t } = await newTask((task) => {
    // Chi scrive il codice prova a mettersi l'eccezione da sé, nel proprio worktree.
    const stray = SUPPRESSIONS.map((e) => ({ ...e, by: "security" }));
    fs.writeFileSync(path.join(task.worktree, ".yano-scan-ignore.json"), JSON.stringify({ version: 1, ignore: stray }));
  });
  const report = path.join(project, ".yano", "scan", "scan.json");
  await waitFor(() => fs.existsSync(report));
  const data = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(data.suppressed.length, 0, JSON.stringify(data.suppressed));
  assert.equal(data.grave, true);
  assert.equal(t.assignments.security, undefined);
  assert.equal(fs.existsSync(ignoreFile(project)), false);
});
