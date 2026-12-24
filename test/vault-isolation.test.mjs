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
  assert.match(src, /commondir/, "sanitize deve risolvere la common dir (config di repo), non solo $gd/config");
  assert.match(src, /config\.worktree/, "sanitize deve coprire config.worktree (extensions.worktreeConfig)");
  assert.match(src, /merge/, "sanitize deve coprire merge.*.driver");
  assert.match(src, /\/work\/repos\/\*\/worktrees\/\*/, "gd va validato per prefisso prima di chown -R da root");
  const gitSrc = read("src/git.mjs");
  for (const k of ["core.gitProxy", "core.askPass", "diff.external"]) assert.ok(gitSrc.includes(`["${k}"`), `NEUTRAL deve includere ${k}`);
  const docker = read("teams/yano-base.Dockerfile");
  assert.match(docker, /groupadd --gid 2000 agents/, "yano-base deve creare il gruppo agents (gid 2000)");
});

test("followup t171-33: sanitize rimuove le chiavi eseguibili da common, gitdir e config.worktree", () => {
  const box = fs.readFileSync(path.join(root, "src/box.mjs"), "utf8");
  const m = box.match(/for k in \$\(git config --file "([^"]+)" --list --name-only/);
  assert.ok(m, "sanitize deve enumerare le chiavi via git config --list --name-only");
  const loop = box.slice(box.indexOf(m[0]), box.indexOf(m[0]) + 600);
  const unset = loop.match(/git config --file "([^"]+)" --unset-all/);
  assert.ok(unset, "sanitize deve fare --unset-all per chiave");
  assert.equal(unset[1], m[1], "lista e unset devono puntare allo stesso file");
  const rawPattern = box.match(/grep -E '([^']+)'/)?.[1];
  assert.ok(rawPattern, "pattern grep presente nel sorgente");
  const pattern = rawPattern.replace(/\\\\\./g, "\\.");
  // repo finto con worktree collegato vero: common config e config.worktree
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-sanitize-"));
  try {
    const main = path.join(tmp, "main"); fs.mkdirSync(main);
    const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });
    g(main, "init", "-q"); g(main, "config", "user.email", "a@b.c"); g(main, "config", "user.name", "A");
    fs.writeFileSync(path.join(main, "f"), "x\n"); g(main, "add", "."); g(main, "commit", "-qm", "init");
    const wt = path.join(tmp, "wt"); g(main, "worktree", "add", "-q", "-b", "b1", wt);
    const gd = fs.readFileSync(path.join(wt, ".git"), "utf8").replace(/^gitdir: /, "").trim();
    const common = fs.readFileSync(path.join(gd, "commondir"), "utf8").trim();
    const commonAbs = path.isAbsolute(common) ? common : path.resolve(gd, common);
    const evil = { "filter.evil.smudge": "touch /tmp/pwn-filter", "merge.evil.driver": "touch /tmp/pwn-merge", "diff.evil.textconv": "touch /tmp/pwn-diff", "diff.external": "touch /tmp/pwn-ext", "alias.evil": "!touch /tmp/pwn-alias", "include.path": "/tmp/evil.cfg", "core.fsmonitor": "touch /tmp/pwn-fs", "core.gitProxy": "touch /tmp/pwn-proxy", "core.askPass": "touch /tmp/pwn-ask" };
    for (const [k, v] of Object.entries(evil)) g(main, "config", k, v);
    for (const [k, v] of Object.entries(evil)) g(main, "config", k, v); // anche in config.worktree sotto estensione
    g(main, "config", "extensions.worktreeConfig", "true");
    for (const [k, v] of Object.entries(evil)) execFileSync("git", ["config", "--file", path.join(gd, "config.worktree"), k, v]);
    // esegui il loop sanitize vero (sostituisci il file con un --file assoluto per giro)
    assert.ok(pattern, "pattern grep presente"); // pattern ricavato sopra dal sorgente
    for (const file of [path.join(commonAbs, "config"), path.join(gd, "config"), path.join(gd, "config.worktree")]) {
      const script = `for k in $(git config --file "${file}" --list --name-only 2>/dev/null | grep -E '${pattern}' || true); do git config --file "${file}" --unset-all "$k" 2>/dev/null || true; done`;
      const r = spawnSync("sh", ["-c", script], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    }
    const left = (f) => { try { return execFileSync("git", ["config", "--file", f, "--list", "--name-only"], { encoding: "utf8" }); } catch { return ""; } };
    for (const [k] of Object.entries(evil)) {
      assert.ok(!left(path.join(commonAbs, "config")).split("\n").includes(k), `${k} deve sparire dalla common config`);
      assert.ok(!left(path.join(gd, "config.worktree")).split("\n").includes(k), `${k} deve sparire da config.worktree`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("followup t171-33: chown rifiuta un .git con gitdir fuori da /work/repos/*/worktrees/*", () => {
  const src = read("src/box.mjs");
  const i = src.indexOf("export const chownBoxWorktree");
  const slice = src.slice(i, i + 1600);
  assert.match(slice, /case "\$gd" in \/work\/repos\/\*\/worktrees\/\*\)/, "gd va validato per prefisso prima del chown -R da root");
  assert.match(slice, /exit 1/, "gd non valida deve abortire prima del chown");
  const chownAt = slice.indexOf('chown -R ${uid}');
  const caseAt = slice.indexOf('case "$gd"');
  assert.ok(caseAt !== -1 && chownAt > caseAt, "la validazione deve precedere il chown -R");
});

test("followup t171-33: NEUTRAL copre gitProxy/askPass/diff.external per-chiave", async () => {
  const { NEUTRAL_GIT_CONFIG } = await import("../src/git.mjs");
  const pairs = Object.fromEntries(NEUTRAL_GIT_CONFIG);
  assert.equal(pairs["core.gitProxy"], "");
  assert.equal(pairs["core.askPass"], "");
  assert.equal(pairs["diff.external"], "");
});

test("followup t171-35: whitelist gd in release/repoLock e sanitize nel pattern", () => {
  const src = read("src/box.mjs");
  for (const fn of ["repoLockScript", "releaseWorktree", "chownBoxWorktree"]) {
    const i = src.indexOf(fn);
    const slice = src.slice(i, i + 2200);
    assert.match(slice, /case "\$gd" in \/work\/repos\/\*\/worktrees\/\*\)/, `${fn} deve validare gd prima del chown -R`);
  }
  assert.match(src, /credential/, "il pattern sanitize deve coprire credential.helper");
});

test("followup t171-35: resume sanifica prima del merge e gira con env neutralizzato", () => {
  const src = read("src/box.mjs");
  const i = src.indexOf("export async function resumeBoxWorktree");
  const slice = src.slice(i, i + 2800);
  assert.ok(slice.indexOf("chownBoxWorktree(task.team") !== -1 && slice.indexOf("chownBoxWorktree(task.team") < slice.indexOf('"merge"'), "sanitize (chownBoxWorktree) prima del merge");
  assert.match(slice, /neutralGitEnv/, "il merge a resume deve girare con l'env neutralizzato");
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

test("controllo t171-44: git() host senza neutralizzazione e ripulisce l'env agente ereditato", () => {
  const src = read("src/git.mjs");
  assert.doesNotMatch(src, /gitEnv = \(\) => \(\{[^}]*neutralGitEnv/, "git() sull'host fidato non deve splatare neutralGitEnv (rompe hook/ssh legittimi)");
  assert.match(src, /GIT_CONFIG_\(COUNT\|KEY_/, "gitEnv deve rimuovere le GIT_CONFIG_* ereditate");
  const ua = read("src/selfupdate.mjs");
  assert.match(ua, /safe\.directory/, "toplevel deve aggirare dubious ownership mirato");
});

test("merge main: checkout worktree senza filter smudge, repair senza .git, hooks senza rm cieco", () => {
  const box = read("src/box.mjs");
  assert.match(box, /worktree", "add", "--no-checkout"/, "createBoxWorktree deve creare senza checkout (config bare manomessa)");
  assert.doesNotMatch(box, /filter\.\*\.smudge=cat/, "-c filter.*.smudge NON copre filter.evil.smudge a nome libero (probe76): vietato");
  assert.match(box, /sanitizeRepoConfig/, "sanitize della common config PRIMA del checkout");
  const create = box.slice(box.indexOf("export async function createBoxWorktree"), box.indexOf("const releaseWorktree"));
  assert.ok(create.indexOf("sanitizeRepoConfig") < create.indexOf('"checkout"'), "create: sanitize deve precedere il checkout");
  const resume = box.slice(box.indexOf("export async function resumeBoxWorktree"));
  assert.match(resume, /worktree", "add", "--no-checkout"/, "resume deve creare senza checkout prima del sanitize");
  assert.ok(resume.indexOf("sanitizeRepoConfig") < resume.indexOf('"checkout"', resume.indexOf("sanitizeRepoConfig")), "resume: sanitize prima del checkout"); assert.ok(resume.indexOf('"checkout"') > resume.indexOf("sanitizeRepoConfig"), "resume: nessun checkout prima del sanitize");
  for (const pat of ["includeif", "pager\\\\.", "sequence\\\\.editor", "credential\\\\..*\\\\.helper", "core\\\\.(fsmonitor"]) assert.ok(box.includes(pat), `SANITIZE_CFG deve coprire ${pat}`);
  const rep = box.slice(box.indexOf("export async function repairPermissions"));
  assert.match(rep, /! -path '\*\/\.git\/\*'.*! -name \.git/, "repairPermissions non deve riaprire i .git dei worktree (furto token)");
  assert.doesNotMatch(box, /rm -rf \"$\{repo\}\/hooks\" && mkdir/, "repoLockScript non deve fare rm -rf cieco su hooks");
  assert.match(box, /! -L \"\$\{repo\}\/hooks\"/, "hooks va rimosso solo se directory vera, non symlink");
  const gitSrc = read("src/git.mjs");
  assert.match(gitSrc, /worktree", "add", "--no-checkout"/, "createWorktree host deve creare senza checkout");
  assert.doesNotMatch(gitSrc, /filter\.\*\.smudge=cat/, "host: -c filter.*.smudge non copre i filtri a nome libero");
  assert.match(gitSrc, /unset-all/, "createWorktree host deve sanificare la common config prima del checkout");
  assert.match(gitSrc, /includeif\\\./, "pattern host deve coprire includeIf");
  assert.match(gitSrc, /sequence\.editor/, "NEUTRAL host deve neutralizzare sequence.editor");
  assert.match(gitSrc, /core\.editor/, "NEUTRAL host deve neutralizzare core.editor");
});

test("e2e reale ripetibile: nome worktree unico per giro e cleanup in finally", () => {
  const src = read("test/box-real.test.mjs");
  assert.doesNotMatch(src, /"t-e2e-real"/, "niente worktree fisso: al secondo giro collide");
  assert.match(src, /finally/, "cleanup obbligatorio in finally");
  assert.match(src, /randomUUID|Date\.now/, "id worktree unico per giro");
});

test("gitdir canonico prima della whitelist: `..` e symlink non escono da /work/repos/*/worktrees/*", () => {
  const src = read("src/box.mjs");
  const re = /gd=\$\(sed -n 's\/\^gitdir: \/\/p'[^;]*;\s*gd=\$\(readlink -f -- "\$gd" 2>\/dev\/null \|\| echo "\?"\);/g;
  assert.equal((src.match(re) ?? []).length, 3, "repoLockScript, releaseWorktree e chownBoxWorktree canonicalizzano gd");
  // Il comportamento della shell: un percorso con `..` canonicalizzato non passa più il case.
  const sh = `gd=/work/repos/x/worktrees/../../../etc; gd=$(readlink -f -- "$gd" 2>/dev/null || echo "?"); case "$gd" in /work/repos/*/worktrees/*) echo OK ;; *) echo NO ;; esac`;
  assert.equal(execFileSync("sh", ["-c", sh], { encoding: "utf8" }).trim(), "NO");
});
