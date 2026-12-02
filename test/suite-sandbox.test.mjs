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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-suite-sandbox-"));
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
const realHome = process.env.HOME;
process.env.PATH = `${fakeBin}:${process.env.PATH}`;

const { ENGINE_ROOT, baseTag, buildArgs } = await import("../src/imagetag.mjs");
const { runIsolated, mountsFor } = await import("../src/sandbox.mjs");
const { runSuite, ensureReport } = await import("../src/tests.mjs");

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
