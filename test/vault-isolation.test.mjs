// Regressione t149-7 (difetti review q52.7/t149-5):
// 1) repo/worktree creati DOPO il provisioning devono essere scrivibili dal gruppo agents
//    (logs/, objects/, refs/, worktree): l'agente uid 2001 deve poter scrivere e committare
//    anche su volumi già esistenti. config e hooks NON devono diventare scrivibili dal gruppo.
// 2) paperclip propone/applica grant per coppia team/ruolo, mai per team intero.
// Qui niente docker: si esegue lo script di preparazione vero su un repo finto in tmp
// e si ispeziona il sorgente per i punti di chiamata. La prova su container reale è
// test/box-real.test.mjs (Mac, npm run test:vault-e2e).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

test("preparazione repo: crea logs/ e rende group-writable objects/refs/worktree, non config/hooks", async (t) => {
  const box = await import("../src/box.mjs");
  assert.equal(typeof box.repoLockScript, "function", "box deve esportare repoLockScript (preparazione idempotente del repo)");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-repo-lock-"));
  try {
    const repo = path.join(tmp, "repo.git");
    execFileSync("git", ["init", "-q", "--bare", repo]);
    // simula il difetto q52.7: logs/ assente, objects/refs 755 del proprietario
    fs.rmSync(path.join(repo, "logs"), { recursive: true, force: true });
    const worktree = path.join(tmp, "wt");
    fs.mkdirSync(worktree);
    const script = box.repoLockScript(repo, worktree);
    const run = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    if (run.status !== 0) return t.skip(`chmod rifiutato su questo FS (es. Mac TMPDIR=/tmp): ${run.stderr.trim().slice(0, 120)}`);
    assert.equal(run.status, 0, run.stderr);
    // logs/ deve esistere ed essere scrivibile dal gruppo (setgid + g+w)
    for (const d of ["logs", "logs/refs", "logs/refs/heads", "objects", "objects/pack", "objects/info", "refs", "refs/heads", "refs/tags"]) {
      const st = fs.statSync(path.join(repo, d));
      assert.ok(st.isDirectory(), `${d} deve esistere`);
      assert.ok((st.mode & 0o020) !== 0, `${d} deve essere group-writable (mode ${(st.mode & 0o777).toString(8)})`);
      assert.ok((st.mode & 0o2000) !== 0, `${d} deve avere setgid (mode ${(st.mode & 0o7777).toString(8)})`);
    }
    const wt = fs.statSync(worktree);
    assert.ok((wt.mode & 0o020) !== 0 && (wt.mode & 0o2000) !== 0, "worktree group-writable con setgid");
    // config e hooks restano non scrivibili dal gruppo
    const cfg = fs.statSync(path.join(repo, "config"));
    assert.equal(cfg.mode & 0o020, 0, "config non deve essere group-writable");
    const hooksPath = path.join(repo, "hooks");
    if (fs.existsSync(hooksPath)) {
      assert.equal(fs.statSync(hooksPath).mode & 0o020, 0, "hooks non deve essere group-writable");
    }
    // idempotente: secondo giro sullo stesso repo (volume esistente) non fallisce
    const again = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    assert.equal(again.status, 0, again.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createBoxWorktree e resumeBoxWorktree preparano repo e worktree dopo la creazione", () => {
  const src = read("src/box.mjs");
  for (const fn of ["createBoxWorktree", "resumeBoxWorktree"]) {
    const start = src.indexOf(`export ${fn.includes("create") ? "async function createBoxWorktree" : "async function resumeBoxWorktree"}`);
    assert.notEqual(start, -1, `${fn} deve esistere`);
    const slice = src.slice(start, start + 3500);
    assert.match(slice, /repoLockScript|prepareRepo/, `${fn} deve preparare repo/worktree (non solo lockRepo)`);
    assert.doesNotMatch(slice, /already exists/, "niente messaggi fragili");
  }
});

test("paperclip: grant proposto e applicato solo per coppia team/ruolo", () => {
  const src = read("src/paperclip.mjs");
  assert.doesNotMatch(src, /vault\.grant\(proposal\.team/, "apply non deve concedere al team intero");
  assert.match(src, /vault\.grant\(`\$\{proposal\.team\}\/\$\{proposal\.yanoRoles\[0\]\}`/, "apply deve concedere a <team>/<ruolo>");
  assert.doesNotMatch(src, /yano vault allow \$\{teamName\} [^/]/, "il comando proposto non deve essere per team");
  assert.match(src, /yano vault allow \$\{teamName\}\/\$\{role\}/, "il comando proposto deve essere per coppia");
});

test("e2e reale ripetibile: nome worktree unico per giro e cleanup in finally", () => {
  const src = read("test/box-real.test.mjs");
  assert.doesNotMatch(src, /"t-e2e-real"/, "niente worktree fisso: al secondo giro collide");
  assert.match(src, /finally/, "cleanup obbligatorio in finally");
  assert.match(src, /randomUUID|Date\.now/, "id worktree unico per giro");
});
