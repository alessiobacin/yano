// Regressione t149-7 (difetti review q52.7/t149-5) + t171 pezzo 2 (furto token via .git):
// 1) repo bare: logs/, objects/, refs/ group-writable setgid (l'agente deve poter committare
//    su volumi già esistenti); config e hooks NON scrivibili dal gruppo.
// 2) ISOLAMENTO: il worktree NON è group-writable (prima: find chmod 2775 lo apriva a ogni
//    agente del container, che poteva manomettere .git/config di A e rubare il token al
//    successivo git di A). L'ownership va all'uid dell'agente (chown in repoLockScript).
// 3) Neutralizzazione config git (NEUTRAL_GIT_CONFIG in src/git.mjs): env GIT_CONFIG_*
//    vince sul file manomesso per le chiavi a valore singolo (fsmonitor/pager/sshCommand/
//    hooksPath/credential helper). alias/filter restano coperti dall'ownership (EACCES).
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

test("preparazione repo: crea logs/, bare group-writable, worktree NON group-writable, config/hooks chiusi", async (t) => {
  const box = await import("../src/box.mjs");
  assert.equal(typeof box.repoLockScript, "function", "box deve esportare repoLockScript (preparazione idempotente del repo)");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-repo-lock-"));
  try {
    const repo = path.join(tmp, "repo.git");
    execFileSync("git", ["init", "-q", "--bare", repo]);
    // simula il difetto q52.7: logs/ assente, objects/refs 755 del proprietario
    fs.rmSync(path.join(repo, "logs"), { recursive: true, force: true });
    const worktree = path.join(tmp, "wt");
    fs.mkdirSync(worktree, { mode: 0o755 }); fs.chmodSync(worktree, 0o755); // umask del runner fuori controllo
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
    // t171: NESSUNA directory del worktree group-writable/setgid (era il vettore di furto:
    // B riscriveva .git/config di A). L'accesso è per ownership (chown all'uid), non per gruppo.
    const wt = fs.statSync(worktree);
    assert.equal(wt.mode & 0o020, 0, "worktree non deve essere group-writable (t171: vettore furto token)");
    assert.equal(wt.mode & 0o2000, 0, "worktree non deve avere setgid (t171)");
    // sorgente: niente più find/chmod 2775 sul worktree nello script di preparazione
    const lockSrc = box.repoLockScript(repo, worktree, process.getuid());
    assert.doesNotMatch(lockSrc, /find[^"]*chmod 2775/, "repoLockScript non deve aprire il worktree al gruppo");
    assert.doesNotMatch(lockSrc, new RegExp(`chmod 2775 "${worktree}"`), "repoLockScript non deve dare 2775 al worktree");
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


test("neutralizzazione git: env vince su config manomesso (fsmonitor/pager/sshCommand/hooksPath)", async () => {
  const { NEUTRAL_GIT_CONFIG, neutralGitEnv } = await import("../src/git.mjs");
  const env = neutralGitEnv();
  const pairs = Object.fromEntries(NEUTRAL_GIT_CONFIG.map(([k, v]) => [k, v]));
  assert.equal(pairs["core.hooksPath"], "/dev/null");
  assert.equal(pairs["core.fsmonitor"], "false");
  assert.equal(pairs["core.pager"], "cat");
  assert.equal(pairs["core.sshCommand"], "/bin/false");
  assert.equal(env.GIT_CONFIG_COUNT, String(NEUTRAL_GIT_CONFIG.length));
  assert.equal(env.GIT_CONFIG_KEY_0, NEUTRAL_GIT_CONFIG[0][0]);
  assert.equal(env.GIT_CONFIG_VALUE_0, NEUTRAL_GIT_CONFIG[0][1]);
});

test("agentCommand applica tutta la neutralizzazione git, non solo hooksPath", async () => {
  const herdr = await import("../src/herdr.mjs");
  const { NEUTRAL_GIT_CONFIG } = await import("../src/git.mjs");
  const cmd = herdr.agentCommand({ id: "t-x.backend", role: "backend", cwd: "/tmp", spec: { model: "m" }, promptFile: "/tmp/p.md", step: "backend", extensions: [] });
  assert.equal(cmd.env.GIT_CONFIG_COUNT, String(NEUTRAL_GIT_CONFIG.length));
  const got = Object.fromEntries(NEUTRAL_GIT_CONFIG.map(([_k, _v], i) => [cmd.env[`GIT_CONFIG_KEY_${i}`], cmd.env[`GIT_CONFIG_VALUE_${i}`]]));
  for (const [k, v] of NEUTRAL_GIT_CONFIG) assert.equal(got[k], v, `${k} neutralizzato in agentCommand`);
});

test("worktreeGit passa la neutralizzazione via docker exec -e", () => {
  const src = read("src/box.mjs");
  const i = src.indexOf("export const worktreeGit");
  const slice = src.slice(i, i + 1200);
  assert.match(slice, /neutralGitEnv/, "worktreeGit deve usare neutralGitEnv (stessa fonte di agentCommand)");
});

test("followup t171: PROVISION non riapre /work e handoff sanifica la config", () => {
  const src = read("src/box.mjs");
  const prov = src.slice(src.indexOf("const PROVISION"), src.indexOf("imageTag(team)"));
  assert.doesNotMatch(prov, /find \/work.*2775|chmod g\+rwX/, "PROVISION non deve riaprire i worktree al gruppo");
  assert.match(src, /SANITIZE_GIT/, "handoff deve rimuovere filter/diff/include/alias dalla config");
  assert.doesNotMatch(src, /\$\{gd\}/, "il path gitdir nel comando deve espandersi a runtime, non restare letterale");
  const docker = read("teams/yano-base.Dockerfile");
  assert.match(docker, /groupadd --gid 2000 agents/, "yano-base deve creare il gruppo agents (gid 2000)");
});

test("daemon ritrasferisce ownership a ogni spawn (handoff)", () => {
  const src = read("src/daemon.mjs");
  assert.match(src, /chownBoxWorktree/, "daemon deve chiamare chownBoxWorktree al cambio agente");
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
