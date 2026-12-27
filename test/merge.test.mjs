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

test("main pulita: il merge avviene come prima", async () => {
  const { project, task } = ready("t2");
  const before = head(project);
  assert.deepEqual(await mergeTask(task), { ok: true });
  assert.notEqual(head(project), before);
  assert.match(git(project, "log", "-1", "--pretty=%s"), /yano: prova merge/);
  assert.equal(git(project, "status", "--porcelain"), "", "nessun residuo in main");
  assert.equal(fs.readFileSync(path.join(project, "lavoro.txt"), "utf8"), "fatto\n");
});

test("main con un file modificato e uno non tracciato: rifiutato con l'elenco, nessun merge", async () => {
  const { project, task } = ready("t3");
  fs.writeFileSync(path.join(project, "a.txt"), "modificato a mano\n");
  fs.writeFileSync(path.join(project, "appunti.txt"), "non tracciato\n");
  const before = head(project);
  const branchBefore = git(project, "rev-parse", task.branch);

  const r = await mergeTask(task);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "user", "non è colpa degli agenti: decide l'utente");
  assert.match(r.detail, /branch[\s\S]*has uncommitted changes:[\s\S]*yano does not touch them: commit or set them aside, then `yano retry/);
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

test("main sporca ma su un altro branch: decide prima il branch sbagliato", async () => {
  const { project, task } = ready("t4");
  git(project, "checkout", "-b", "altro");
  fs.writeFileSync(path.join(project, "appunti.txt"), "x\n");
  const r = await mergeTask(task);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "user");
  assert.match(r.detail, /the project is on branch altro instead of main/);
});

test("worktree sporco: resta `dirty`, la pulizia è degli agenti", async () => {
  const { task } = ready("t5");
  fs.writeFileSync(path.join(task.worktree, "lavoro.txt"), "non committato\n");
  const r = await mergeTask(task);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "dirty");
  assert.match(r.detail, /lavoro\.txt/);
});

// I file che il task ha davvero toccato servono al gate dei percorsi (v17, C1): merge-base con la
// base, non il commit di creazione, così dopo un merge della base restano solo i file del task.
const { changedPaths } = await import("../src/git.mjs");

test("changedPaths: i file del task dal merge-base, più quelli non tracciati", () => {
  const { project, task } = ready("t6");
  // La base va avanti dopo la creazione del task: il suo file non è roba del task.
  fs.writeFileSync(path.join(project, "altro.txt"), "altro\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "la base va avanti");
  fs.writeFileSync(path.join(task.worktree, "bozza.txt"), "non tracciato\n");
  assert.deepEqual(changedPaths(task.worktree, task.base), ["bozza.txt", "lavoro.txt"]);
});

test("base mossa: `updated`, nessun merge nel progetto", async () => {
  const { project, task } = ready("t7");
  const before = head(project);
  fs.writeFileSync(path.join(project, "nuovo.txt"), "novità\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "novità in main");
  const moved = head(project);
  const r = await mergeTask(task);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "updated");
  assert.equal(head(project), moved, "main non è stata toccata dal merge del task");
  assert.equal(fs.existsSync(path.join(task.worktree, "nuovo.txt")), true, "la base è entrata nel ramo del task");
});

test("conflitto: `kind: \"conflict\"`, il worktree non resta a metà merge", async () => {
  const { project, task } = ready("t8");
  fs.writeFileSync(path.join(project, "lavoro.txt"), "versione di main\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "main tocca lo stesso file");
  const r = await mergeTask(task);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "conflict");
  // git localizzato (Mac LANG=it_IT.UTF-8): "CONFLITTO ... Merge automatico fallito".
  assert.match(r.detail, /CONFLICT|CONFLITTO|Automatic merge failed|Merge automatico fallito/);
  assert.equal(git(task.worktree, "status", "--porcelain"), "", "merge annullato: niente conflitti a metà");
  assert.equal(fs.readFileSync(path.join(task.worktree, "lavoro.txt"), "utf8"), "fatto\n", "il lavoro del task è intatto");
  assert.equal(fs.existsSync(path.join(project, ".git", "MERGE_HEAD")), false, "niente merge aperto in main");
});

// Due task partiti insieme con politica `parte` (t146) e finiscono sullo stesso file: il primo
// entra in main, il secondo ribasa sul primo al merge e il conflitto arriva al revisore.
test("due task sullo stesso file: il secondo ribasa al merge e trova il conflitto", async () => {
  const project = newProject();
  const mk = (id, testo) => {
    const wt = createWorktree(project, id);
    fs.writeFileSync(path.join(wt.worktree, "a.txt"), testo);
    git(wt.worktree, "add", "-A");
    git(wt.worktree, "commit", "-m", `lavoro ${id}`);
    return { id, root: project, base: wt.base, worktree: wt.worktree, branch: wt.branch, title: `task ${id}` };
  };
  const first = mk("t10", "versione del primo\n");
  const second = mk("t11", "versione del secondo\n");
  assert.deepEqual(await mergeTask(first), { ok: true });
  const r = await mergeTask(second);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "conflict", "il ribasamento sul primo fa emergere il conflitto, non un merge sporco");
  assert.equal(fs.readFileSync(path.join(project, "a.txt"), "utf8"), "versione del primo\n", "main tiene il primo");
  assert.equal(fs.readFileSync(path.join(second.worktree, "a.txt"), "utf8"), "versione del secondo\n", "il lavoro del secondo è intatto per il revisore");
  assert.equal(git(second.worktree, "status", "--porcelain"), "", "nessun merge a metà nel worktree");
});

test("changedPaths: modifiche non committate, in staging, committate e non tracciate", () => {
  const project = newProject();
  fs.writeFileSync(path.join(project, "b.txt"), "b\n");
  git(project, "add", "-A");
  git(project, "commit", "-m", "secondo file");
  const wt = createWorktree(project, "t9");
  // Quattro modi di toccare un file, tutti da vedere prima del commit.
  fs.writeFileSync(path.join(wt.worktree, "a.txt"), "a modificato, non in staging\n");
  fs.writeFileSync(path.join(wt.worktree, "b.txt"), "b in staging\n");
  git(wt.worktree, "add", "b.txt");
  fs.writeFileSync(path.join(wt.worktree, "c.txt"), "c\n");
  git(wt.worktree, "add", "c.txt");
  git(wt.worktree, "commit", "-m", "c del task");
  fs.writeFileSync(path.join(wt.worktree, "d.txt"), "d\n");
  assert.deepEqual(changedPaths(wt.worktree, wt.base), ["a.txt", "b.txt", "c.txt", "d.txt"]);
  // Un file tornato identico alla base non è un file toccato.
  git(wt.worktree, "checkout", "--", "a.txt");
  assert.deepEqual(changedPaths(wt.worktree, wt.base), ["b.txt", "c.txt", "d.txt"]);
});

test("le cartelle di yano non tracciate in main non fermano il merge", async () => {
  const { project, task } = ready("t9");
  // un progetto che non le esclude, come la cartella di lavoro dei documenti con i task nel container
  fs.writeFileSync(path.join(project, ".git", "info", "exclude"), "");
  fs.mkdirSync(path.join(project, ".yano", "logs"), { recursive: true });
  fs.writeFileSync(path.join(project, ".yano", "logs", "x.md"), "registro\n");
  assert.deepEqual(await mergeTask(task), { ok: true });
});
