// Identità dei commit fatti dal motore (contratto v33, C): quella configurata nella repo del
// progetto (locale prima della globale, come fa git), ripiego `yano <yano@localhost>` solo quando
// non c'è nessuna identità. Repo temporanee e HOME temporanea: mai ~/.yano né ~/.ssh veri.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-git-ident-"));

// HOME di prova con la sola config globale: la config vera del Mac non entra nei test.
const home = path.join(tmp, "home");
fs.mkdirSync(home, { recursive: true });
const globalConfig = path.join(home, ".gitconfig");
fs.writeFileSync(globalConfig, "[user]\n\tname = globale\n\temail = g@globale\n");
process.env.HOME = home;
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_SYSTEM = "/dev/null";

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
// La prima commit di una repo si crea senza passare dall'identità in prova.
const birth = (dir, ...a) => execFileSync("git", ["-c", "user.name=nascita", "-c", "user.email=n@nascita", ...a], { cwd: dir, encoding: "utf8" }).trim();

const { commitFiles, createWorktree, mergeTask, gitIdentity } = await import("../src/git.mjs");

const newProject = ({ identity } = {}) => {
  const project = fs.mkdtempSync(path.join(tmp, "progetto-"));
  git(project, "init", "-b", "main");
  if (identity) {
    git(project, "config", "user.name", identity.name);
    git(project, "config", "user.email", identity.email);
  }
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git(project, "add", "-A");
  birth(project, "commit", "-m", "init");
  return project;
};

const lastAuthor = (dir) => git(dir, "log", "-1", "--pretty=%an <%ae>");

test("gitIdentity: legge la repo del progetto, non la globale", () => {
  const project = newProject({ identity: { name: "progetto", email: "p@progetto" } });
  assert.deepEqual(gitIdentity(project), { name: "progetto", email: "p@progetto" });
});

test("commitFiles: firma con l'identità locale della repo, mai con la globale", () => {
  const project = newProject({ identity: { name: "progetto", email: "p@progetto" } });
  fs.writeFileSync(path.join(project, "b.txt"), "b\n");
  assert.equal(commitFiles(project, ["b.txt"], "lavoro del motore"), true);
  assert.equal(lastAuthor(project), "progetto <p@progetto>");
});

test("commitFiles: senza identità locale firma la globale", () => {
  const project = newProject();
  fs.writeFileSync(path.join(project, "b.txt"), "b\n");
  assert.equal(commitFiles(project, ["b.txt"], "lavoro del motore"), true);
  assert.equal(lastAuthor(project), "globale <g@globale>");
});

test("commitFiles: nessuna identità da nessuna parte, il commit riesce con yano", () => {
  const empty = path.join(tmp, "nessuna-config");
  fs.mkdirSync(empty, { recursive: true });
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.HOME = empty;
  try {
    const project = newProject();
    fs.writeFileSync(path.join(project, "b.txt"), "b\n");
    assert.equal(commitFiles(project, ["b.txt"], "lavoro del motore"), true, "il commit non fallisce con \"Author identity unknown\"");
    assert.equal(lastAuthor(project), "yano <yano@localhost>");
  } finally {
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.HOME = home;
  }
});

test("mergeTask: il commit di merge è firmato dall'identità della repo del progetto", async () => {
  const project = newProject({ identity: { name: "progetto", email: "p@progetto" } });
  const wt = createWorktree(project, "t1");
  fs.writeFileSync(path.join(wt.worktree, "lavoro.txt"), "fatto\n");
  git(wt.worktree, "add", "-A");
  git(wt.worktree, "commit", "-m", "lavoro del task");
  const task = { id: "t1", root: project, base: wt.base, worktree: wt.worktree, branch: wt.branch, title: "prova merge" };
  assert.deepEqual(await mergeTask(task), { ok: true });
  assert.equal(lastAuthor(project), "progetto <p@progetto>");
});

test("commitFiles: con un merge in corso (conflitti risolti) conclude il merge senza commit parziale", () => {
  const project = newProject({ identity: { name: "progetto", email: "p@progetto" } });
  git(project, "checkout", "-b", "ramo");
  fs.writeFileSync(path.join(project, "a.txt"), "ramo\n");
  git(project, "commit", "-am", "ramo");
  git(project, "checkout", "main");
  fs.writeFileSync(path.join(project, "a.txt"), "main\n");
  git(project, "commit", "-am", "main");
  try { git(project, "merge", "ramo"); } catch { /* conflitto atteso */ }
  fs.writeFileSync(path.join(project, "a.txt"), "risolto\n");
  assert.equal(commitFiles(project, ["a.txt"], "concludo il merge"), true);
  assert.equal(git(project, "log", "-1", "--pretty=%P").split(" ").length, 2, "il commit ha due genitori");
});
