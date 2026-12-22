// La suite del motore gira in un container usa e getta: montato solo il progetto, HOME e TMPDIR
// temporanee, rete chiusa. Qui un docker finto nel PATH registra gli argomenti: niente container
// vero. Le prove con docker vero si saltano (e lo dicono) quando docker o l'immagine non ci sono.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// HOME/YANO_HOME/TMPDIR temporanei sotto /tmp PRIMA degli import del prodotto: il file
// deve passare senza preload scrub-env (che li predisporrebbe al posto suo).
const bootTmp = process.env.TMPDIR && process.env.TMPDIR.startsWith("/tmp") ? process.env.TMPDIR : "/tmp";
const tmp = fs.mkdtempSync(path.join(bootTmp, "yano-suite-sandbox-"));
process.env.TMPDIR = process.env.TMP = process.env.TEMP = tmp;
process.env.HOME = path.join(tmp, "home");
process.env.YANO_HOME = path.join(tmp, "yano-home");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.YANO_HOME, { recursive: true });
process.env.GIT_CONFIG_GLOBAL = path.join(process.env.HOME, ".gitconfig");
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
const fakeBin = path.join(tmp, "bin");
const log = path.join(tmp, "docker.log");
fs.mkdirSync(fakeBin);
// docker finto: registra ogni chiamata, l'immagine non c'è (quindi build), la run ha esito scelto
// da un file (`run-exit`) così il test può far fallire la suite senza un container.
const FAKE = `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$1" in
  image) exit 1 ;;
  build) exit "\${FAKE_BUILD_EXIT:-0}" ;;
  run) echo "# pass 2"; echo "# fail 0"; exit "$(cat ${JSON.stringify(path.join(tmp, "run-exit"))} 2>/dev/null || echo 0)" ;;
esac
exit 0
`;
fs.writeFileSync(path.join(fakeBin, "docker"), FAKE, { mode: 0o755 });
fs.writeFileSync(path.join(tmp, "run-exit"), "0");
// HOME vera intoccata: la suite resta chiusa fuori da tutto ciò che non è il progetto.
// (Ora è la HOME finta predisposta qui sopra: confrontare con quella, mai con ~/.yano reale.)
const realHome = process.env.HOME;
process.env.PATH = `${fakeBin}:${process.env.PATH}`;

const { ENGINE_ROOT, baseTag, buildArgs } = await import("../src/imagetag.mjs");
const { runIsolated, mountsFor, runLocal } = await import("../src/sandbox.mjs");
const { runSuite, ensureReport } = await import("../src/tests.mjs");
const { gitEnvWithSafe, gitRootFor } = await import("../src/git.mjs");

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
const reset = () => fs.rmSync(log, { force: true });

// Progetto finto senza teams/: la suite è codice del progetto, il Dockerfile è dell'installazione.
const project = (name, config = {}) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", scripts: { test: "node suite.mjs" }, ...config }));
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log("# pass 2\\n# fail 0");\n`);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  return dir;
};
const head = (dir) => git(dir, "rev-parse", "HEAD");

test("build: -f e contesto sono l'installazione di yano, anche per un progetto senza teams/", async () => {
  reset();
  const dir = project("nobuild");
  assert.equal(fs.existsSync(path.join(dir, "teams")), false, "il progetto di prova non ha teams/");
  const out = await runIsolated({ command: ["node", "suite.mjs"], projectRoot: dir, suiteDir: dir, timeoutMs: 5000 });
  assert.equal(out.isolation.mode, "container");
  const build = calls().find((c) => c.startsWith("build "));
  assert.ok(build, "l'immagine assente si costruisce");
  assert.ok(build.includes(`-f ${path.join(ENGINE_ROOT, "teams", "yano-base.Dockerfile")}`), build);
  assert.ok(build.endsWith(` ${ENGINE_ROOT}`), `il contesto di build è l'installazione: ${build}`);
  assert.deepEqual(buildArgs("yano-base:x", ENGINE_ROOT), ["build", "-f", path.join(ENGINE_ROOT, "teams", "yano-base.Dockerfile"), "-t", "yano-base:x", ENGINE_ROOT]);
});

test("mount: solo il progetto (rw), le sue dipendenze (ro), tmp e HOME temporanee", async () => {
  reset();
  const dir = project("mount");
  fs.mkdirSync(path.join(dir, "node_modules"));
  const work = fs.mkdtempSync(path.join(tmp, "work-"));
  const suiteDir = path.join(dir, "worktree");
  const mounts = mountsFor({ projectRoot: dir, suiteDir, tmp: path.join(work, "tmp"), home: path.join(work, "home") });
  assert.deepEqual(mounts, [
    "-v", `${suiteDir}:/work`,
    "-v", `${dir}/node_modules:/work/node_modules:ro`,
    "-v", `${path.join(work, "tmp")}:/tmp/yano-tmp`,
    "-v", `${path.join(work, "home")}:/tmp/yano-home`,
  ]);
  const out = await runIsolated({ command: ["node", "suite.mjs"], projectRoot: dir, suiteDir, timeoutMs: 5000 });
  assert.equal(out.isolation.network, "none", "rete chiusa di default");
  const args = calls().find((c) => c.startsWith("run "));
  assert.ok(args.includes(`${suiteDir}:/work`), args);
  assert.ok(args.includes(`${dir}/node_modules:/work/node_modules:ro`), args);
  const volumes = args.split(" ").filter((_a, i, all) => all[i - 1] === "-v");
  // Nessun'altra cartella del Mac: né il progetto intero, né l'installazione di yano.
  const parents = volumes.map((v) => v.split(":")[0]);
  assert.ok(!parents.includes(dir), `il progetto intero non si monta: ${parents.join()}`);
  assert.ok(!parents.includes(ENGINE_ROOT), `l'installazione di yano non si monta: ${parents.join()}`);
  assert.ok(parents.every((p) => p === suiteDir || p === path.join(dir, "node_modules") || p.startsWith(os.tmpdir())), parents.join());
  assert.match(args, /--network none/, "rete chiusa");
  assert.match(args, /--cap-drop ALL/, "nessun privilegio");
  assert.match(args, /no-new-privileges/);
});

test("rapporto: cache in <projectRoot>/.yano/tests, mai scritto dal container né nel worktree", async () => {
  reset();
  // Due repository distinti: la projectRoot (cache e rapporti) e il worktree montato nel container.
  const projectRoot = project("cache-root");
  const suiteDir = project("cache-work");
  const out = await runIsolated({ command: ["node", "suite.mjs"], projectRoot, suiteDir, timeoutMs: 5000 });
  assert.deepEqual(out.isolation, { mode: "container", image: baseTag(), network: "none", warning: null });
  assert.equal(fs.existsSync(path.join(suiteDir, ".yano")), false, "il container non scrive nel progetto montato");
  const r = await ensureReport({ projectRoot, suiteDir });
  assert.equal(r.cached, false);
  assert.equal(r.file, path.join(projectRoot, ".yano", "tests", `${r.report.commit}.json`));
  assert.ok(fs.existsSync(r.file));
  assert.equal(r.report.isolation.mode, "container");
  assert.equal(fs.existsSync(path.join(suiteDir, ".yano")), false, "ensureReport non scrive nel worktree");
  // Stesso commit: il rapporto si riusa, la suite non riparte.
  assert.equal((await ensureReport({ projectRoot, suiteDir })).cached, true);
});

test("senza docker: HOME temporanea e avviso nel rapporto, mai la HOME vera", async () => {
  reset();
  const dir = project("fallback", { scripts: { test: "node suite.mjs" } });
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log(JSON.stringify({ home: process.env.HOME }));\n`);
  const oldPath = process.env.PATH;
  // PATH vero, ma con un docker che non risponde (come un demone spento): vale su ogni macchina,
  // anche dove un docker vero è installato. Node e npm restano quelli veri.
  const noDocker = path.join(tmp, "nodocker");
  fs.mkdirSync(noDocker, { recursive: true });
  fs.writeFileSync(path.join(noDocker, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  process.env.PATH = `${noDocker}:${oldPath.split(":").filter((p) => p !== fakeBin).join(":")}`;
  try {
    const report = await runSuite(dir, { timeoutMs: 5000 });
    assert.equal(report.status, "passed");
    assert.equal(report.isolation.mode, "local");
    assert.ok(report.isolation.warning, "il rapporto dice che la suite non era isolata");
    const seen = JSON.parse(report.errors.trim());
    assert.notEqual(seen.home, realHome, "la suite non vede la HOME vera");
    assert.ok(seen.home.startsWith(os.tmpdir()), seen.home);
  } finally {
    process.env.PATH = oldPath;
  }
});

test("sandbox: false esplicito resta la via locale, senza container", async () => {
  reset();
  const dir = project("off");
  const report = await runSuite(dir, { timeoutMs: 5000, sandbox: false });
  assert.equal(report.status, "passed");
  assert.equal(report.isolation.mode, "local");
  assert.deepEqual(calls(), [], "con sandbox: false non si chiama docker");
});

test("tag dell'immagine: dipende solo dall'installazione, mai dal progetto", async () => {
  const engine = fs.mkdtempSync(path.join(tmp, "engine-"));
  fs.mkdirSync(path.join(engine, "teams"));
  for (const f of ["teams/yano-base.Dockerfile", "package.json", "package-lock.json"]) fs.writeFileSync(path.join(engine, f), "x\n");
  const first = baseTag(engine);
  const dir = project("tag");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "altro", version: "9.9.9" }));
  git(dir, "commit", "-aqm", "altro");
  assert.equal(baseTag(engine), first, "il progetto non entra nell'impronta");
  fs.writeFileSync(path.join(engine, "package.json"), "y\n");
  assert.notEqual(baseTag(engine), first, "le dipendenze del motore sì");
  const before = baseTag(engine);
  fs.writeFileSync(path.join(engine, "teams", "yano-base.Dockerfile"), "z\n");
  assert.notEqual(baseTag(engine), before, "il Dockerfile sì");
});

test("un test non eseguito non è mai superato: la suite rossa resta failed", async () => {
  reset();
  const dir = project("red");
  fs.writeFileSync(path.join(tmp, "run-exit"), "1");
  try {
    const report = await runSuite(dir, { timeoutMs: 5000 });
    assert.equal(report.status, "failed");
    assert.equal(report.exitCode, 1);
    assert.equal(report.isolation.mode, "container");
  } finally {
    fs.writeFileSync(path.join(tmp, "run-exit"), "0");
  }
});

// --- Con docker vero: se docker o l'immagine non ci sono il test si salta, non passa per finta. ---
const base = baseTag();
const dockerUp = spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
const imageUp = dockerUp && spawnSync("docker", ["image", "inspect", base], { stdio: "ignore" }).status === 0;
const skip = !imageUp ? "docker o immagine yano-base assenti" : false;

test("container vero: il progetto senza teams/ gira, la suite non vede HOME né socket, rete chiusa", { timeout: 120_000, skip }, async () => {
  const dir = project("vero");
  // La suite controlla di stare in un container: niente ~/.ssh, niente ~/.yano, niente socket docker.
  fs.writeFileSync(
    path.join(dir, "suite.mjs"),
    `import fs from "node:fs";
const leaked = ["/root/.ssh", "/home/node/.ssh", "/run/docker.sock", "/var/run/docker.sock"].filter((p) => fs.existsSync(p));
if (leaked.length) { console.log("# fail 1"); console.error("visibili: " + leaked.join()); process.exit(1); }
if (process.env.HOME !== "/tmp/yano-home") { console.log("# fail 1"); console.error("HOME=" + process.env.HOME); process.exit(1); }
console.log("# pass 1\\n# fail 0");
`,
  );
  const r = await ensureReport({ projectRoot: dir, suiteDir: dir });
  assert.equal(r.report.status, "passed", r.report.errors);
  assert.equal(r.report.isolation.mode, "container");
  assert.equal(r.report.isolation.network, "none");
  assert.equal(fs.existsSync(path.join(dir, ".yano", "tests", `${head(dir)}.json`)), true);
});

// --- safe.directory puntuale (t194-3): il runner fresh non muore più con 128 dubious ownership ---
// La probe è reale e propria: ogni invocazione di git sul fixture porta
// GIT_TEST_ASSUME_DIFFERENT_OWNER=1 e HOME/TMPDIR temporanei sotto /tmp, così il Git
// nudo fallisce come in produzione (HOME vuota + filtro GIT_CONFIG_*).
const DIFFERENT_OWNER = "GIT_TEST_ASSUME_DIFFERENT_OWNER";
// Env nudo esplicito: niente GIT_CONFIG_GLOBAL del preload (punterebbe alla HOME del file e
// maschererebbe proprio il 128), solo HOME vuota temporanea + owner diverso simulato.
const bareHome = path.join(tmp, "bare-home");
fs.mkdirSync(bareHome, { recursive: true });
const bareGitEnv = { PATH: process.env.PATH, HOME: bareHome, TMPDIR: tmp, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", [DIFFERENT_OWNER]: "1" };
const bareGit = (dir, ...a) => spawnSync("git", a, { cwd: dir, encoding: "utf8", env: bareGitEnv });
// Setup del fixture senza owner simulato: con DIFFERENT_OWNER già `config`/`add` muoiono 128.
const setupGit = (dir, ...a) => spawnSync("git", a, { cwd: dir, encoding: "utf8", env: Object.fromEntries(Object.entries(bareGitEnv).filter(([k]) => k !== DIFFERENT_OWNER)) });
const ownerRepo = (name) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const sub = path.join(dir, "sub");
  fs.mkdirSync(sub, { recursive: true });
  const init = setupGit(dir, "init", "-q", "-b", "main");
  assert.equal(init.status, 0, (init.stderr ?? "") + " init");
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"]]) assert.equal(setupGit(dir, "config", k, v).status, 0);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  assert.equal(setupGit(dir, "add", "-A").status, 0);
  assert.equal(setupGit(dir, "commit", "-m", "init").status, 0);
  return { dir, sub };
};

test("safe.directory: git nudo 128, runSuite sandbox:false e fallback senza Docker passano", async () => {
  const { dir, sub } = ownerRepo("owner1");
  // Git nudo (senza helper): dubious ownership, proprio come HOME vuota nei runner fresh.
  const naked = bareGit(sub, "rev-parse", "--show-toplevel");
  assert.equal(naked.status, 128);
  assert.match(`${naked.stderr}`, /dubious ownership/);
  // La root scoperta è quella esatta del worktree (canonica), mai un antenato generico.
  assert.equal(gitRootFor(sub), fs.realpathSync(dir));
  // Helper puro: conserva le coppie preesistenti e aggiunge safe.directory al primo slot libero.
  const base = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "x.y", GIT_CONFIG_VALUE_0: "v0", GIT_CONFIG_KEY_1: "x.z", GIT_CONFIG_VALUE_1: "v1" };
  const env = gitEnvWithSafe(base, sub);
  assert.equal(env.GIT_CONFIG_COUNT, "3");
  assert.equal(env.GIT_CONFIG_KEY_0, "x.y"); assert.equal(env.GIT_CONFIG_VALUE_0, "v0");
  assert.equal(env.GIT_CONFIG_KEY_1, "x.z"); assert.equal(env.GIT_CONFIG_VALUE_1, "v1");
  assert.equal(env.GIT_CONFIG_KEY_2, "safe.directory");
  assert.equal(env.GIT_CONFIG_VALUE_2, fs.realpathSync(dir));
  // Con una lacuna (chiave 1 assente, COUNT=2): le coppie benigne sono ricompattate
  // (t194-12: niente slot bucati che spostino l'eccezione) e safe.directory resta l'ultima.
  const gappy = gitEnvWithSafe({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "x.y", GIT_CONFIG_VALUE_0: "v0", GIT_CONFIG_KEY_2: "x.w", GIT_CONFIG_VALUE_2: "v2" }, sub);
  assert.equal(gappy.GIT_CONFIG_KEY_0, "x.y");
  assert.equal(gappy.GIT_CONFIG_KEY_1, "x.w");
  assert.equal(gappy.GIT_CONFIG_KEY_2, "safe.directory");
  assert.equal(gappy.GIT_CONFIG_VALUE_2, fs.realpathSync(dir));
  assert.equal(gappy.GIT_CONFIG_COUNT, "3");
  // Con l'env helper git stesso funziona nel subdir.
  assert.equal(spawnSync("git", ["rev-parse", "HEAD"], { cwd: sub, encoding: "utf8", env: { ...env, [DIFFERENT_OWNER]: "1" } }).status, 0);
  // .git file (worktree collegato): root = cartella che contiene il file .git, non il gitdir.
  const linked = path.join(tmp, "owner1-linked");
  assert.equal(setupGit(dir, "worktree", "add", "-q", "-b", "linked1", linked).status, 0);
  assert.ok(fs.lstatSync(path.join(linked, ".git")).isFile());
  assert.equal(gitRootFor(linked), fs.realpathSync(linked));
  const linkedEnv = gitEnvWithSafe({}, linked);
  assert.equal(linkedEnv.GIT_CONFIG_KEY_0, "safe.directory");
  assert.equal(linkedEnv.GIT_CONFIG_VALUE_0, fs.realpathSync(linked));
  // La suite dentro il repo: il comando npm test gira git e non deve morire col 128.
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "owner1", version: "0.0.0", scripts: { test: "node suite.mjs" } }));
  fs.writeFileSync(path.join(dir, "suite.mjs"), `import { execFileSync } from "node:child_process"; console.log(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()); console.log("# pass 1\\n# fail 0");\n`);
  assert.equal(setupGit(dir, "add", "-A").status, 0);
  assert.equal(setupGit(dir, "commit", "-m", "suite").status, 0);
  const saved = { ...process.env };
  Object.assign(process.env, { [DIFFERENT_OWNER]: "1" });
  try {
    const off = await runSuite(dir, { timeoutMs: 5000, sandbox: false });
    assert.equal(off.status, "passed", off.errors);
    const fallback = await runSuite(dir, { timeoutMs: 5000 });
    assert.equal(fallback.status, fallback.isolation.mode === "container" ? "passed" : "passed", fallback.errors);
    assert.ok(!/dubious ownership/.test(fallback.errors), fallback.errors);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("safe.directory: Docker finto riceve solo /work, nessuna wildcard nel prodotto", async () => {
  reset();
  const dir = project("owner-docker");
  const out = await runIsolated({ command: ["node", "suite.mjs"], projectRoot: dir, suiteDir: dir, timeoutMs: 5000, env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "x.y", GIT_CONFIG_VALUE_0: "v0" } });
  assert.equal(out.isolation.mode, "container");
  const args = calls().find((c) => c.startsWith("run "));
  assert.ok(args, calls().join("\n"));
  // Coppia preesistente conservata + la sola eccezione puntuale, esattamente /work.
  assert.match(args, /-e GIT_CONFIG_COUNT=2/);
  assert.match(args, /-e GIT_CONFIG_KEY_0=x\.y/);
  assert.match(args, /-e GIT_CONFIG_VALUE_0=v0/);
  assert.match(args, /-e GIT_CONFIG_KEY_1=safe\.directory/);
  assert.match(args, /-e GIT_CONFIG_VALUE_1=\/work(?:\s|$)/);
  assert.ok(!args.includes("safe.directory=*"), args);
  // Nessuna wildcard nel prodotto: il meccanismo non deve mai autorizzare antenati generici.
  for (const f of ["src/git.mjs", "src/sandbox.mjs", "src/tests.mjs", "src/rev.mjs"]) {
    const src = fs.readFileSync(path.join(ROOT_DIR, f), "utf8");
    assert.ok(!/safe\.directory\s*=\s*\*/.test(src), `${f} contiene una wildcard`);
    assert.ok(!src.includes("safe.directory=*"), f);
  }
});

test("safe.directory: GIT_DIR fuori worktree rifiutato senza accessi esterni", async () => {
  const { dir } = ownerRepo("owner-gitdir");
  const outside = path.join(tmp, "outside-git");
  fs.mkdirSync(path.join(outside, ".git"), { recursive: true });
  fs.writeFileSync(path.join(outside, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(outside, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  const env = { ...process.env, GIT_DIR: path.join(outside, ".git"), [DIFFERENT_OWNER]: "1" };
  // runLocal deve rifiutare prima di lanciare git: nessun accesso al repo esterno.
  const r = await runLocal({ command: ["git", "rev-parse", "HEAD"], cwd: dir, env, timeoutMs: 5000 });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stderr ?? ""}${r.error?.message ?? ""}`, /GIT_DIR|410|fuori.*worktree/i);
  // E l'helper puro non deve produrre un'eccezione per l'esterno.
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: path.join(outside, ".git") }, dir), /GIT_DIR/);
});

// REGRESSIONE (t194-12): bypass symlink del rifiuto GIT_DIR nei runner fresh. Un link interno
// che punta al .git di un repo esterno non deve passare: solo realpath dentro il worktree.
test("safe.directory: GIT_DIR via symlink a repo esterno rifiutato 410, git mai lanciato", async () => {
  const { dir } = ownerRepo("owner-symlink");
  const evil = path.join(tmp, "evil-repo");
  fs.mkdirSync(evil, { recursive: true });
  assert.equal(setupGit(evil, "init", "-q", "-b", "main").status, 0);
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"]]) assert.equal(setupGit(evil, "config", k, v).status, 0);
  fs.writeFileSync(path.join(evil, "x.txt"), "x\n");
  assert.equal(setupGit(evil, "add", "-A").status, 0);
  assert.equal(setupGit(evil, "commit", "-m", "evil").status, 0);
  fs.symlinkSync(path.join(evil, ".git"), path.join(dir, "evil-link"), "dir");
  // Helper puro: assoluto, relativo e annidato devono tutti rifiutare (fail-closed).
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: path.join(dir, "evil-link") }, dir), /GIT_DIR/);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: "evil-link" }, dir), /GIT_DIR/);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: "evil-link/objects" }, dir), /GIT_DIR/);
  // Runner fresh: rifiuto 410 prima di lanciare git — un git finto che lascia un marker non deve girare.
  const markerBin = path.join(tmp, "marker-bin");
  fs.mkdirSync(markerBin, { recursive: true });
  const marker = path.join(tmp, "git-marker");
  fs.writeFileSync(path.join(markerBin, "git"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho 0000000\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${markerBin}:${process.env.PATH}`, GIT_DIR: path.join(dir, "evil-link"), [DIFFERENT_OWNER]: "1" };
  const r = await runLocal({ command: ["git", "rev-parse", "HEAD"], cwd: dir, env, timeoutMs: 5000 });
  assert.equal(r.status, 410, `${r.stdout} ${r.stderr}`);
  assert.equal(fs.existsSync(marker), false, "git non deve essere mai lanciato");
});

// REGRESSIONE (t194-12): le coppie GIT_CONFIG_* ereditate ostili non devono sopravvivere
// all'helper fresh; le coppie incomplete non devono spostare l'eccezione puntuale.
test("safe.directory: coppie ostili e incomplete filtrate, GLOBAL rimosso anche senza repo", () => {
  const { dir } = ownerRepo("owner-hostile");
  const hostile = {
    GIT_CONFIG_COUNT: "10",
    GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*",
    GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "/tmp/evil",
    GIT_CONFIG_KEY_2: "core.sshCommand", GIT_CONFIG_VALUE_2: "evil",
    GIT_CONFIG_KEY_3: "filter.evil.smudge", GIT_CONFIG_VALUE_3: "evil",
    GIT_CONFIG_KEY_4: "alias.st", GIT_CONFIG_VALUE_4: "evil",
    GIT_CONFIG_KEY_5: "include.path", GIT_CONFIG_VALUE_5: "/tmp/evil",
    GIT_CONFIG_KEY_6: "x.benign", GIT_CONFIG_VALUE_6: "keep-me",
    GIT_CONFIG_KEY_7: "x.broken",
    GIT_CONFIG_KEY_9: "core.pager", GIT_CONFIG_VALUE_9: "evil",
    GIT_CONFIG_GLOBAL: "/tmp/evil-config", GIT_CONFIG_SYSTEM: "/tmp/evil-sys", GIT_CONFIG_NOSYSTEM: "1",
  };
  const env = gitEnvWithSafe(hostile, dir);
  const keys = Object.entries(env).filter(([k]) => /^GIT_CONFIG_KEY_\d+$/.test(k)).map(([, v]) => String(v).toLowerCase());
  assert.ok(!keys.includes("safe.directory") || env[`GIT_CONFIG_VALUE_${Object.keys(env).find((k) => env[k] === "safe.directory" && /^GIT_CONFIG_KEY_/.test(k))?.slice(-1)}`] !== "*", JSON.stringify(env));
  assert.ok(!Object.values(env).includes("*"), "wildcard safe.directory sopravvissuta");
  for (const bad of ["core.fsmonitor", "core.sshcommand", "core.pager", "filter.evil.smudge", "alias.st", "include.path", "x.broken"]) assert.ok(!keys.includes(bad), `${bad} sopravvissuto: ${keys.join(",")}`);
  assert.ok(keys.includes("x.benign"), `coppia benigna persa: ${keys.join(",")}`);
  assert.equal(env.GIT_CONFIG_GLOBAL, undefined);
  assert.equal(env.GIT_CONFIG_SYSTEM, undefined);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, undefined);
  // COUNT coerente col numero di coppie KEY_n presenti.
  const n = Object.keys(env).filter((k) => /^GIT_CONFIG_KEY_\d+$/.test(k)).length;
  assert.equal(Number(env.GIT_CONFIG_COUNT), n);
  // La sola safe.directory residua è quella puntuale della root.
  const safeSlots = Object.keys(env).filter((k) => /^GIT_CONFIG_KEY_\d+$/.test(k) && env[k] === "safe.directory");
  assert.equal(safeSlots.length, 1);
  assert.equal(env[`GIT_CONFIG_VALUE_${safeSlots[0].slice(-1)}`], fs.realpathSync(dir));
  // Senza .git: la config globale ostile viene rimossa comunque (niente early-return sporco).
  const noRepo = path.join(tmp, "no-repo");
  fs.mkdirSync(noRepo, { recursive: true });
  const bare = gitEnvWithSafe({ GIT_CONFIG_GLOBAL: "/tmp/evil", GIT_CONFIG_SYSTEM: "/tmp/evil", GIT_CONFIG_NOSYSTEM: "1" }, noRepo);
  assert.equal(bare.GIT_CONFIG_GLOBAL, undefined);
  assert.equal(bare.GIT_CONFIG_SYSTEM, undefined);
  assert.equal(bare.GIT_CONFIG_NOSYSTEM, undefined);
});

// REGRESSIONE (t194-15): root inesistente (es. /work su host senza /work) non lancia ENOENT:
// canonicalizzazione solo se esiste, altrimenti risoluzione letterale — runIsolated arriva a docker.
test("safe.directory: root inesistente non lancia, valore letterale risolto", () => {
  const missing = path.join(tmp, "work-inesistente", "sub");
  const env = gitEnvWithSafe({}, process.cwd(), { root: missing });
  const slots = Object.keys(env).filter((k) => /^GIT_CONFIG_KEY_\d+$/.test(k) && env[k] === "safe.directory");
  assert.equal(slots.length, 1);
  assert.equal(env[`GIT_CONFIG_VALUE_${slots[0].slice(-1)}`], path.resolve(missing));
});

// REGRESSIONE (t194-15): famiglie ostili estese e VALUE orfani non sopravvivono all'helper.
test("safe.directory: credential.<url>.helper, core.gitProxy e VALUE orfani filtrati", () => {
  const { dir } = ownerRepo("owner-hostile2");
  const hostile = {
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "credential.https://example.com.helper", GIT_CONFIG_VALUE_0: "evil",
    GIT_CONFIG_KEY_1: "core.gitProxy", GIT_CONFIG_VALUE_1: "evil",
    GIT_CONFIG_KEY_2: "core.askPass", GIT_CONFIG_VALUE_2: "evil",
    GIT_CONFIG_KEY_3: "x.benign", GIT_CONFIG_VALUE_3: "keep-me",
    GIT_CONFIG_VALUE_9: "orphan",
  };
  const env = gitEnvWithSafe(hostile, dir);
  const keys = Object.entries(env).filter(([k]) => /^GIT_CONFIG_KEY_\d+$/.test(k)).map(([, v]) => String(v).toLowerCase());
  for (const bad of ["credential.https://example.com.helper", "core.gitproxy", "core.askpass"]) assert.ok(!keys.includes(bad), `${bad} sopravvissuto: ${keys.join(",")}`);
  assert.ok(!Object.values(env).includes("orphan"), "VALUE orfano sopravvissuto");
  assert.ok(keys.includes("x.benign"), `coppia benigna persa: ${keys.join(",")}`);
  const n = Object.keys(env).filter((k) => /^GIT_CONFIG_KEY_\d+$/.test(k)).length;
  assert.equal(Number(env.GIT_CONFIG_COUNT), n);
});

// REGRESSIONE (t194-20): GIT_CONFIG_PARAMETERS ereditato non deve sopravvivere: git lo
// onora (safe.directory=* wildcard, core.hooksPath arbitrario) bypassando il filtro coppie.
// Solo delete, niente 410: con env errore l'helper lascia passare solo l'eccezione puntuale.
test("safe.directory: GIT_CONFIG_PARAMETERS ereditato rimosso, solo eccezione puntuale", async () => {
  const { dir } = ownerRepo("owner-parameters");
  const hostile = { GIT_CONFIG_PARAMETERS: "'safe.directory=*' 'core.hooksPath=/tmp/evil'", GIT_CONFIG_GLOBAL: "/tmp/evil" };
  const env = gitEnvWithSafe(hostile, dir);
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined, "PARAMETERS deve sparire");
  assert.equal(env.GIT_CONFIG_GLOBAL, undefined);
  // Anche senza repo (early-return): PARAMETERS non resta in giro.
  const noRepo = path.join(tmp, "no-repo-parameters");
  fs.mkdirSync(noRepo, { recursive: true });
  assert.equal(gitEnvWithSafe({ GIT_CONFIG_PARAMETERS: "'safe.directory=*'" }, noRepo).GIT_CONFIG_PARAMETERS, undefined);
  // Comportamento reale: git nudo (senza helper) con PARAMETERS ostile wildcard
  // passa, ma qui conta che il runner fresh usa SOLO l'eccezione puntuale: con
  // l'helper il PARAMETERS sparisce e git gira (status 0, HEAD esatto).
  const full = { PATH: process.env.PATH, HOME: path.join(tmp, "params-home"), TMPDIR: tmp, [DIFFERENT_OWNER]: "1", GIT_CONFIG_PARAMETERS: "'safe.directory=*'" };
  fs.mkdirSync(full.HOME, { recursive: true });
  const nakedEnv = { ...full };
  delete nakedEnv.GIT_CONFIG_PARAMETERS;
  const naked = spawnSync("git", ["status", "--porcelain"], { cwd: dir, env: nakedEnv, encoding: "utf8" });
  assert.equal(naked.status, 128, `${naked.stdout} ${naked.stderr}`);
  const r = await runLocal({ command: ["git", "rev-parse", "HEAD"], cwd: dir, env: full, timeoutMs: 5000 });
  assert.equal(r.status, 0, `${r.stdout} ${r.stderr}`);
  assert.equal(r.stdout.trim(), head(dir));
});

// REGRESSIONE (t194-20): bypass GIT_DIR via gitdir-file. Un file .git dentro il worktree
// con riga `gitdir: <esterno>/.git` non deve passare: il target reale decide, fail-closed.
test("safe.directory: GIT_DIR via gitdir-file a repo esterno rifiutato 410, git mai lanciato", async () => {
  const { dir } = ownerRepo("owner-gitdirfile");
  const evil = path.join(tmp, "evil-gitdir-repo");
  fs.mkdirSync(evil, { recursive: true });
  assert.equal(setupGit(evil, "init", "-q", "-b", "main").status, 0);
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"]]) assert.equal(setupGit(evil, "config", k, v).status, 0);
  fs.writeFileSync(path.join(evil, "x.txt"), "x\n");
  assert.equal(setupGit(evil, "add", "-A").status, 0);
  assert.equal(setupGit(evil, "commit", "-m", "evil").status, 0);
  // wt/sub/.git è un FILE (gitdir-file) che punta al .git del repo esterno.
  const sub = path.join(dir, "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, ".git"), `gitdir: ${path.join(evil, ".git")}\n`);
  const gdFile = path.join(sub, ".git");
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: gdFile }, dir), /GIT_DIR/);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: "sub/.git" }, dir), /GIT_DIR/);
  // Runner fresh: 410 prima di lanciare git (HEAD esterno mai letto: marker assente).
  const markerBin = path.join(tmp, "marker-bin-gitdir");
  fs.mkdirSync(markerBin, { recursive: true });
  const marker = path.join(tmp, "git-marker-gitdir");
  fs.writeFileSync(path.join(markerBin, "git"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n0000000\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${markerBin}:${process.env.PATH}`, GIT_DIR: gdFile, [DIFFERENT_OWNER]: "1" };
  const r = await runLocal({ command: ["git", "rev-parse", "HEAD"], cwd: dir, env, timeoutMs: 5000 });
  assert.equal(r.status, 410, `${r.stdout} ${r.stderr}`);
  assert.equal(fs.existsSync(marker), false, "git non deve essere mai lanciato");
  // Contro-prova: gitdir-file che punta DENTRO il worktree (.git del repo stesso) passa.
  const okFile = path.join(dir, "ok-link");
  fs.writeFileSync(okFile, `gitdir: ${path.join(dir, ".git")}\n`);
  assert.doesNotThrow(() => gitEnvWithSafe({ GIT_DIR: okFile }, dir));
});

// REGRESSIONE (t194-22): worktree collegato legittimo. Il .git file della root punta a
// <comune>.git/worktrees/<id> (fuori dal worktree): GIT_DIR=.git o assoluto devono passare.
// Prova di appartenenza: .git file proprio del worktree + back-reference <target>/gitdir.
test("safe.directory: GIT_DIR=.git di worktree collegato ammesso, repo arbitrario resta 410", async () => {
  const { dir } = ownerRepo("owner-linked");
  const linked = path.join(tmp, "linked-wt");
  assert.equal(setupGit(dir, "worktree", "add", "-q", "-b", "linked-branch", linked, "HEAD").status, 0);
  const dotGit = path.join(linked, ".git");
  assert.ok(fs.statSync(dotGit).isFile(), "linked worktree: .git deve essere file");
  // Helper puro: relativo e assoluto ammessi (target fuori worktree ma registrato).
  assert.doesNotThrow(() => gitEnvWithSafe({ GIT_DIR: ".git" }, linked));
  assert.doesNotThrow(() => gitEnvWithSafe({ GIT_DIR: dotGit }, linked));
  // Comportamento reale: runner fresh con GIT_DIR=.git esegue e legge HEAD del linked.
  const env = { PATH: process.env.PATH, HOME: path.join(tmp, "linked-home"), TMPDIR: tmp, GIT_DIR: ".git", [DIFFERENT_OWNER]: "1" };
  fs.mkdirSync(env.HOME, { recursive: true });
  const r = await runLocal({ command: ["git", "rev-parse", "HEAD"], cwd: linked, env, timeoutMs: 5000 });
  assert.equal(r.status, 0, `${r.stdout} ${r.stderr}`);
  assert.equal(r.stdout.trim(), head(linked));
  // Contro-caso: gitdir-file arbitrario (stesso albero ma non registrato) resta 410.
  const fakeSub = path.join(linked, "fake");
  fs.mkdirSync(fakeSub, { recursive: true });
  fs.writeFileSync(path.join(fakeSub, ".git"), `gitdir: ${path.join(dir, ".git")}\n`);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: path.join(fakeSub, ".git") }, linked), /GIT_DIR/);
});

// REGRESSIONE (t194-26): GIT_DIR dentro worktree ma con commondir/alternates che puntano fuori
// — git li segue e legge il repo esterno (secret.txt esterno status 0 prima del fix).
test("safe.directory: GIT_DIR con commondir/alternates esterni rifiutato 410, git mai lanciato", async () => {
  const { dir } = ownerRepo("owner-redirect");
  const outDir = ownerRepo("owner-redirect-out").dir;
  fs.writeFileSync(path.join(outDir, "secret.txt"), "SEGRETO-ESTERNO\n");
  assert.equal(setupGit(outDir, "add", "-A").status, 0);
  assert.equal(setupGit(outDir, "commit", "-qm", "secret").status, 0);
  // commondir: fake gitdir interno che redirige la common dir al repo esterno.
  const fake = path.join(dir, "fakegit");
  fs.mkdirSync(fake, { recursive: true });
  fs.writeFileSync(path.join(fake, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(fake, "commondir"), `${path.join(outDir, ".git")}\n`);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: fake }, dir), /GIT_DIR/);
  const markerBin = path.join(tmp, "marker-bin-redirect");
  fs.mkdirSync(markerBin, { recursive: true });
  const marker = path.join(tmp, "git-marker-redirect");
  fs.writeFileSync(path.join(markerBin, "git"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho 0000000\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${markerBin}:${process.env.PATH}`, GIT_DIR: fake, [DIFFERENT_OWNER]: "1" };
  const r = await runLocal({ command: ["git", "show", "HEAD:secret.txt"], cwd: dir, env, timeoutMs: 5000 });
  assert.equal(r.status, 410, `${r.stdout} ${r.stderr}`);
  assert.equal(fs.existsSync(marker), false, "git non deve essere mai lanciato");
  assert.ok(!`${r.stdout}`.includes("SEGRETO"), "contenuto esterno mai letto");
  // alternates: oggetti rediretti fuori, ref locale.
  const alt = path.join(dir, "altgit");
  fs.mkdirSync(path.join(alt, "objects", "info"), { recursive: true });
  fs.writeFileSync(path.join(alt, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(alt, "objects", "info", "alternates"), `${path.join(outDir, ".git", "objects")}\n`);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: alt }, dir), /GIT_DIR/);
  // Contro-caso: gitdir interno legittimo senza redirect resta ammesso.
  assert.doesNotThrow(() => gitEnvWithSafe({ GIT_DIR: path.join(dir, ".git") }, dir));
});

// REGRESSIONE (t194-27): include.path in config locale del gitdir ammesso redirige fuori —
// stessa classe di commondir/alternates (t194-26). 410 fail-closed prima di lanciare git.
test("safe.directory: GIT_DIR con include.path esterno in config rifiutato 410, git mai lanciato", async () => {
  const { dir } = ownerRepo("owner-include");
  const outDir = path.join(tmp, "include-outside");
  fs.mkdirSync(outDir, { recursive: true });
  // Config esterno con chiave benigna ma fuori root: basta la lettura oltre confine.
  const evilCfg = path.join(outDir, "evil.gitconfig");
  fs.writeFileSync(evilCfg, "[evil]\n\tkey = outside\n");
  // GIT_DIR directory interna al worktree, config locale che include file esterno.
  const fake = path.join(dir, "incgit");
  fs.mkdirSync(path.join(fake, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(fake, "HEAD"), `ref: refs/heads/${git(dir, "branch", "--show-current") || "main"}\n`);
  fs.writeFileSync(path.join(fake, "config"), `[include]\n\tpath = ${evilCfg}\n`);
  const markerBin = path.join(tmp, "marker-bin-include");
  fs.mkdirSync(markerBin, { recursive: true });
  const marker = path.join(tmp, "git-marker-include");
  fs.writeFileSync(path.join(markerBin, "git"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n0000000\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${markerBin}:${process.env.PATH}`, GIT_DIR: fake, [DIFFERENT_OWNER]: "1" };
  assert.throws(() => gitEnvWithSafe(env, dir), /GIT_DIR/);
  const r = await runLocal({ command: ["git", "rev-parse", "HEAD"], cwd: dir, env, timeoutMs: 5000 });
  assert.equal(r.status, 410, `${r.stdout} ${r.stderr}`);
  assert.equal(fs.existsSync(marker), false, "git non deve essere mai lanciato");
  // Contro-caso: include verso file DENTRO il worktree resta ammesso.
  const innerCfg = path.join(dir, "inner.gitconfig");
  fs.writeFileSync(innerCfg, "[evil]\n\tkey = inside\n");
  fs.writeFileSync(path.join(fake, "config"), `[include]\n\tpath = ${innerCfg}\n`);
  assert.doesNotThrow(() => gitEnvWithSafe({ GIT_DIR: fake }, dir));
});

// REGRESSIONE (t194-31, review/security): same-line `[include] path = ...`, `config.worktree`
// con extensions.worktreeConfig e include mancante (ENOENT) dentro/fuori root.
test("safe.directory: include same-line e config.worktree esterni rifiutati 410, ENOENT interno ammesso", async () => {
  const { dir } = ownerRepo("owner-include2");
  const outDir = path.join(tmp, "include2-outside");
  fs.mkdirSync(outDir, { recursive: true });
  const evilCfg = path.join(outDir, "evil2.gitconfig");
  fs.writeFileSync(evilCfg, "[evil]\n\tkey = outside\n");
  const fake = path.join(dir, "inc2git");
  fs.mkdirSync(path.join(fake, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(fake, "HEAD"), `ref: refs/heads/${git(dir, "branch", "--show-current") || "main"}\n`);
  // same-line: nessun `path` su riga successiva ([include] path = <esterno>).
  fs.writeFileSync(path.join(fake, "config"), `[include] path = ${evilCfg}\n`);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: fake }, dir), /GIT_DIR/, "include same-line esterno ammesso");
  // config.worktree: letto solo con repositoryformatversion=1 + extensions.worktreeConfig=true.
  fs.writeFileSync(path.join(fake, "config"), "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n");
  fs.writeFileSync(path.join(fake, "config.worktree"), `[include]\n\tpath = ${evilCfg}\n`);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: fake }, dir), /GIT_DIR/, "config.worktree include esterno ammesso");
  // ENOENT interno: git ignora include mancanti; percorso risolto (antenato esistente) dentro root → ammesso.
  fs.writeFileSync(path.join(fake, "config"), "[include]\n\tpath = ./extra-assente.cfg\n");
  fs.rmSync(path.join(fake, "config.worktree"), { force: true });
  assert.doesNotThrow(() => gitEnvWithSafe({ GIT_DIR: fake }, dir));
  // ENOENT esterno: percorso diretto fuori root → 410 anche se il file non esiste.
  fs.writeFileSync(path.join(fake, "config"), `[include]\n\tpath = ${path.join(outDir, "non-esiste.cfg")}\n`);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: fake }, dir), /GIT_DIR/, "include esterno mancante ammesso");
  // ENOENT via symlink interno che risolve fuori → 410.
  const linkDir = path.join(dir, "linkdir");
  fs.mkdirSync(linkDir, { recursive: true });
  const viaLink = path.join(outDir, "linkfuori");
  fs.symlinkSync(outDir, viaLink, "dir");
  fs.writeFileSync(path.join(fake, "config"), `[include]\n\tpath = ${path.join(viaLink, "nope.cfg")}\n`);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: fake }, dir), /GIT_DIR/);
});

// REGRESSIONE (t194-31, security): env GIT_OBJECT_DIRECTORY/common-dir e ref symlink
// redirigono il object store fuori nonostante GIT_DIR interno. 410 prima di lanciare git.
test("safe.directory: ref symlink esterno + GIT_OBJECT_DIRECTORY rifiutati 410, nessun contenuto esterno", async () => {
  const { dir } = ownerRepo("owner-obj");
  const outDir = path.join(tmp, "obj-outside");
  fs.mkdirSync(outDir, { recursive: true });
  git(outDir, "init", "-q", "-b", "main");
  git(outDir, "config", "user.email", "t@t");
  git(outDir, "config", "user.name", "t");
  fs.writeFileSync(path.join(outDir, "secret.txt"), "SEGRETO-ESTERNO\n");
  git(outDir, "add", "-A");
  git(outDir, "commit", "-qm", "secret");
  const fa = path.join(dir, "refgit");
  fs.mkdirSync(path.join(fa, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(fa, "HEAD"), "ref: refs/heads/main\n");
  // ref symlink → repo esterno: con GIT_OBJECT_DIRECTORY esterno git leggerebbe out.
  fs.symlinkSync(path.join(outDir, ".git", "refs", "heads", "main"), path.join(fa, "refs", "heads", "main"));
  const markerBin = path.join(tmp, "marker-bin-obj");
  fs.mkdirSync(markerBin, { recursive: true });
  const marker = path.join(tmp, "git-marker-obj");
  fs.writeFileSync(path.join(markerBin, "git"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n0000000\n`, { mode: 0o755 });
  const env = {
    ...process.env, PATH: `${markerBin}:${process.env.PATH}`, GIT_DIR: fa,
    GIT_OBJECT_DIRECTORY: path.join(outDir, ".git", "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(outDir, ".git", "objects"),
    GIT_COMMON_DIR: path.join(outDir, ".git"),
    GIT_INDEX_FILE: path.join(outDir, ".git", "index"),
    GIT_WORK_TREE: outDir, GIT_SHALLOW_FILE: path.join(outDir, ".git", "shallow"),
    GIT_NAMESPACE: "ns", [DIFFERENT_OWNER]: "1",
  };
  assert.throws(() => gitEnvWithSafe(env, dir), /GIT_DIR/);
  const r = await runLocal({ command: ["git", "show", "HEAD:secret.txt"], cwd: dir, env, timeoutMs: 5000 });
  assert.equal(r.status, 410, `${r.stdout} ${r.stderr}`);
  assert.equal(fs.existsSync(marker), false, "git non deve essere mai lanciato");
  assert.ok(!`${r.stdout}`.includes("SEGRETO"), "contenuto esterno mai letto");
  // Le env redirect vanno rimosse dal ramo runner anche senza GIT_DIR esplicito.
  const cleaned = gitEnvWithSafe({ GIT_OBJECT_DIRECTORY: path.join(outDir, ".git", "objects"), GIT_COMMON_DIR: path.join(outDir, ".git") }, dir);
  assert.equal(cleaned.GIT_OBJECT_DIRECTORY, undefined);
  assert.equal(cleaned.GIT_COMMON_DIR, undefined);
  // Contro-caso: repo interno legittimo (GIT_DIR=.git) senza redirect resta ammesso.
  assert.doesNotThrow(() => gitEnvWithSafe({ GIT_DIR: path.join(dir, ".git") }, dir));
});

// REGRESSIONE (t194-35): include quotato con commento inline — `(val.startsWith('"') &&
// val.endsWith('"'))` falliva con `path = "/tmp/x" # c` e il path assoluto esterno
// passava come relativo interno. Commenti fuori virgolette rimossi prima di risolvere.
test("safe.directory: include quotato con commento inline verso esterno rifiutato 410", () => {
  const { dir } = ownerRepo("owner-include-quoted");
  const outside = path.join(tmp, "ext-quoted.cfg");
  fs.writeFileSync(outside, "[outside]\n\tkey = reached\n");
  const fake = path.join(dir, "fake");
  fs.mkdirSync(fake, { recursive: true });
  fs.writeFileSync(path.join(fake, "config"), `[include] path = "${outside}" # commento\n`);
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: fake }, dir), /GIT_DIR/);
});

// REGRESSIONE (t194-35): symlink objects/ e refs/<qualsiasi-namespace>/ dentro GIT_DIR
// interno indirizzano a repo esterno — il walk completo del gitdir li rifiuta 410.
test("safe.directory: objects symlink e refs/foo symlink verso esterno rifiutati 410", async () => {
  const { dir } = ownerRepo("owner-symlink-walk");
  const outDir = ownerRepo("owner-symlink-out").dir;
  fs.writeFileSync(path.join(outDir, "secret.txt"), "SEGRETO-ESTERNO\n");
  assert.equal(setupGit(outDir, "add", "-A").status, 0);
  assert.equal(setupGit(outDir, "commit", "-qm", "secret").status, 0);
  const sha = head(outDir);
  // Variante B: HEAD -> refs/foo/main (symlink), objects symlink.
  const foogit = path.join(dir, "foogit");
  fs.mkdirSync(path.join(foogit, "refs", "foo"), { recursive: true });
  fs.writeFileSync(path.join(foogit, "HEAD"), "ref: refs/foo/main\n");
  fs.symlinkSync(path.join(outDir, ".git", "refs", "heads", "main"), path.join(foogit, "refs", "foo", "main"));
  fs.symlinkSync(path.join(outDir, ".git", "objects"), path.join(foogit, "objects"));
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: foogit }, dir), /GIT_DIR/);
  const markerBin = path.join(tmp, "marker-bin-walk");
  fs.mkdirSync(markerBin, { recursive: true });
  const marker = path.join(tmp, "git-marker-walk");
  fs.writeFileSync(path.join(markerBin, "git"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n0000000\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${markerBin}:${process.env.PATH}`, GIT_DIR: foogit, [DIFFERENT_OWNER]: "1" };
  const r = await runLocal({ command: ["git", "show", "HEAD:secret.txt"], cwd: dir, env, timeoutMs: 5000 });
  assert.equal(r.status, 410, `${r.stdout} ${r.stderr}`);
  assert.equal(fs.existsSync(marker), false, "git non deve essere mai lanciato");
  assert.ok(!`${r.stdout}`.includes("SEGRETO"), "contenuto esterno mai letto");
  // Variante D: solo objects symlink, ref file con sha esterno.
  const objgit = path.join(dir, "objgit");
  fs.mkdirSync(path.join(objgit, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(objgit, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(objgit, "refs", "heads", "main"), `${sha}\n`);
  fs.symlinkSync(path.join(outDir, ".git", "objects"), path.join(objgit, "objects"));
  assert.throws(() => gitEnvWithSafe({ GIT_DIR: objgit }, dir), /GIT_DIR/);
  // Dangling interno innocuo (target letterale dentro root): ammesso.
  fs.symlinkSync(path.join(dir, ".git", "refs", "heads", "nonexistent"), path.join(dir, ".git", "refs", "heads", "dangle"));
  assert.doesNotThrow(() => gitEnvWithSafe({ GIT_DIR: path.join(dir, ".git") }, dir));
});

test("container vero: niente rete verso l'esterno", { timeout: 120_000, skip }, async () => {
  const dir = project("rete");
  fs.writeFileSync(
    path.join(dir, "suite.mjs"),
    `import net from "node:net";
const socket = net.connect({ host: "1.1.1.1", port: 443 });
socket.on("connect", () => { console.log("# fail 1"); socket.destroy(); process.exit(1); });
socket.on("error", () => { console.log("# pass 1\\n# fail 0"); process.exit(0); });
setTimeout(() => { console.log("# fail 1"); process.exit(1); }, 3000).unref();
`,
  );
  const r = await runSuite(dir, { timeoutMs: 60_000 });
  assert.equal(r.status, "passed", r.errors);
});
