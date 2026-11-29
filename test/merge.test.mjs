// `mergeTask` su repository veri: un `main` sporco si rifiuta prima di toccare git, con l'elenco dei
// file e senza lasciare un merge a metà (contratto v14, F). Repo temporanei, nessun ~/.yano.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-merge-"));
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();

const { createWorktree, mergeTask, head } = await import("../src/git.mjs");

const newProject = () => {
  const project = fs.mkdtempSync(path.join(tmp, "progetto-"));
  git(project, "init", "-b", "main");
  git(project, "config", "user.email", "t@t");
  git(project, "config", "user.name", "t");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "init");
  return project;
};

// Progetto con un worktree del task e un commit dentro: il lavoro pronto da unire.
const ready = (id = "t1") => {
  const project = newProject();
  const wt = createWorktree(project, id);
  fs.writeFileSync(path.join(wt.worktree, "lavoro.txt"), "fatto\n");
  git(wt.worktree, "add", "-A");
  git(wt.worktree, "commit", "-m", "lavoro del task");
  const task = { id, root: project, base: wt.base, worktree: wt.worktree, branch: wt.branch, title: "prova merge" };
  return { project, task };
};

test("main pulita: il merge avviene come prima", () => {
  const { project, task } = ready("t2");
  const before = head(project);
  assert.deepEqual(mergeTask(task), { ok: true });
  assert.notEqual(head(project), before);
  assert.match(git(project, "log", "-1", "--pretty=%s"), /yano: prova merge/);
  assert.equal(git(project, "status", "--porcelain"), "", "nessun residuo in main");
  assert.equal(fs.readFileSync(path.join(project, "lavoro.txt"), "utf8"), "fatto\n");
});

test("main con un file modificato e uno non tracciato: rifiutato con l'elenco, nessun merge", () => {
  const { project, task } = ready("t3");
  fs.writeFileSync(path.join(project, "a.txt"), "modificato a mano\n");
  fs.writeFileSync(path.join(project, "appunti.txt"), "non tracciato\n");
  const before = head(project);
  const branchBefore = git(project, "rev-parse", task.branch);

  const r = mergeTask(task);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "user", "non è colpa degli agenti: decide l'utente");
  assert.match(r.detail, /modifiche non committate/);
  assert.match(r.detail, /a\.txt/);
  assert.match(r.detail, /appunti\.txt/);
  assert.match(r.detail, /yano retry t3/);

  // Nessun comando git di merge eseguito: HEAD, branch del task e file sono come prima.
  assert.equal(head(project), before);
  assert.equal(git(project, "rev-parse", task.branch), branchBefore);
  assert.equal(fs.readFileSync(path.join(project, "a.txt"), "utf8"), "modificato a mano\n");
  assert.equal(fs.readFileSync(path.join(project, "appunti.txt"), "utf8"), "non tracciato\n");
  assert.equal(fs.existsSync(path.join(project, "lavoro.txt")), false, "il lavoro del task non è entrato");
});

test("main sporca ma su un altro branch: decide prima il branch sbagliato", () => {
  const { project, task } = ready("t4");
  git(project, "checkout", "-b", "altro");
  fs.writeFileSync(path.join(project, "appunti.txt"), "x\n");
  const r = mergeTask(task);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "user");
  assert.match(r.detail, /invece di main/);
});

test("worktree sporco: resta `dirty`, la pulizia è degli agenti", () => {
  const { task } = ready("t5");
  fs.writeFileSync(path.join(task.worktree, "lavoro.txt"), "non committato\n");
  const r = mergeTask(task);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "dirty");
  assert.match(r.detail, /lavoro\.txt/);
});
