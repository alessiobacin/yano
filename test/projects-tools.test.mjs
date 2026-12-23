// Gli strumenti che leggono il disco al posto della shell: perimetro dei progetti, segreti,
// git in sola lettura. Codice deterministico: nessun comando scelto dall'agente.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-projects-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
// Home finta: i segreti veri dell'utente non si toccano mai.
const USER_HOME = path.join(tmp, "user");
fs.mkdirSync(path.join(USER_HOME, ".ssh"), { recursive: true });
fs.mkdirSync(path.join(USER_HOME, ".yano"), { recursive: true });
process.env.HOME = USER_HOME;

const projects = await import("../src/projects.mjs");
const gitread = await import("../src/gitread.mjs");
const queue = await import("../src/queue.mjs");

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const project = path.join(tmp, "app");
write(path.join(project, "src", "index.ts"), "export const ciao = 1;\n");
write(path.join(project, "README.md"), "# app\nuna riga con PAROLA dentro\n");
write(path.join(project, "src", "b.ts"), "// parola in un altro file\n");
write(path.join(project, ".env"), "SEGRETO=1\nparola nel .env\n");
write(path.join(project, "secrets.json"), '{ "parola": "nascosta" }\n');
write(path.join(project, "id_rsa"), "-----BEGIN PRIVATE KEY-----\nparola\n");
write(path.join(project, "cert.pem"), "parola nel certificato\n");
write(path.join(project, "credentials.json"), '{ "parola": "credenziale" }\n');
write(path.join(project, ".git", "config"), "[core]\n\tpager = tocca-spia\n");
fs.mkdirSync(path.join(project, ".git", "hooks"), { recursive: true });

const git = (...args) => execFileSync("git", args, { cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
git("init", "-b", "main");
git("config", "user.email", "t@t");
git("config", "user.name", "t");
git("add", "README.md", "src", ".env");
git("commit", "-m", "init");

const registered = path.join(tmp, "registered");
fs.mkdirSync(registered, { recursive: true });

test("registro: add, list, rm, doppioni e cartelle non ammesse", () => {
  assert.deepEqual(projects.list(), [], "registro vuoto all'inizio");
  projects.add(project);
  projects.add(project);
  assert.equal(projects.list().length, 1, "un doppione non si registra due volte");
  assert.throws(() => projects.add(path.join(tmp, "non-esiste")), /role[\s\S]*: model[\s\S]*no longer exists \(served:|coverage\.json: probe "[\s\S]*" does not exist in parity\.config\.json \(entry|project not allowed: it does not exist \(/);
  assert.throws(() => projects.add(path.join(USER_HOME, ".yano")), /reserved folder/);
  assert.throws(() => projects.add(path.join(USER_HOME, ".ssh")), /reserved folder/);
  assert.throws(() => projects.add(process.cwd()), /it is the yano repo|reserved folder/);
  projects.add(registered);
  assert.equal(projects.list().length, 2);
  assert.equal(projects.remove(registered), true);
  assert.equal(projects.list().length, 1);
  assert.equal(fs.statSync(projects.REGISTRY).mode & 0o777, 0o600, "il registro è leggibile solo dall'utente");
});

test("perimetro: progetto non registrato, .., link simbolici", () => {
  assert.throws(() => projects.read({ project: registered, path: "x" }), /project not registered: .*yano projects add/);
  assert.throws(() => projects.read({ project, path: "../../etc/passwd" }), /path outside the project/);
  assert.throws(() => projects.read({ project, path: "/etc/passwd" }), /path outside the project/);
  // Un link innocuo dentro il progetto che punta fuori non è una via d'uscita.
  fs.symlinkSync(path.join(USER_HOME, ".ssh"), path.join(project, "uscita"));
  assert.throws(() => projects.read({ project, path: "uscita/id_rsa" }), /percorso fuori dal progetto|percorso riservato/);
  fs.unlinkSync(path.join(project, "uscita"));
});

test("segreti: sempre esclusi, anche se dentro il progetto", () => {
  for (const f of [".env", "secrets.json", "id_rsa", "cert.pem", "credentials.json", ".git/config"]) {
    assert.throws(() => projects.read({ project, path: f }), /percorso riservato/, `${f} non è riservato`);
  }
  assert.throws(() => projects.read({ project, path: ".git" }), /percorso riservato/);
});

test("read: solo testo, dentro il progetto, esclusi i segreti", () => {
  assert.deepEqual(projects.read({ project, path: "src/index.ts" }), { path: "src/index.ts", text: "export const ciao = 1;\n" });
  assert.throws(() => projects.read({ project, path: "manca.txt" }), /file not readable/);
});

test("search: letterale, non restituisce righe dei file esclusi", () => {
  const r = projects.search({ project, query: "parola" });
  const files = new Set(r.matches.map((m) => m.path));
  assert.ok(files.has("README.md"), "il match nel README manca");
  assert.ok(files.has("src/b.ts"), "il match in src/b.ts manca");
  for (const bad of [".env", "secrets.json", "id_rsa", "cert.pem", "credentials.json", ".git/config"]) {
    assert.ok(!files.has(bad), `la ricerca ha letto ${bad}`);
  }
  assert.ok(r.matches.every((m) => typeof m.line === "number" && typeof m.text === "string"));
  // La ricerca è letterale: una regex non ha un significato speciale.
  assert.equal(projects.search({ project, query: "PAR.*" }).matches.length, 0);
  assert.equal(projects.search({ project, query: "parola", limit: 1 }).matches.length, 1);
});

test("list: elenca la cartella senza .git", () => {
  const dirs = projects.list();
  assert.ok(dirs.includes(fs.realpathSync(project)));
  const entries = projects.list(project, "src");
  assert.deepEqual(entries.entries.map((e) => e.name).sort(), ["b.ts", "index.ts"]);
  const root = projects.list(project);
  assert.ok(!root.entries.some((e) => e.name === ".git"), ".git non deve comparire");
  assert.ok(!root.entries.some((e) => e.name === ".env"), ".env non deve comparire");
  // Un progetto non registrato non si elenca.
  assert.throws(() => projects.list(registered), /project not registered/);
});

// --- git in sola lettura ---
const spy = path.join(tmp, "spia");
const script = path.join(tmp, "spia.sh");
fs.writeFileSync(script, `#!/bin/sh\necho eseguito >> ${spy}\nexit 0\n`, { mode: 0o755 });
git("config", "core.pager", script);
git("config", "core.fsmonitor", script);
git("config", "diff.mydriver.textconv", script);
git("config", "diff.external", script);
write(path.join(project, ".gitattributes"), "*.myd diff=mydriver\n");
write(path.join(project, "nota.myd"), "contenuto\n");
git("add", ".gitattributes", "nota.myd");
git("commit", "-m", "driver");
// Un file escluso non compare nemmeno in status.
write(path.join(project, ".env"), "SEGRETO=2\n");

test("git: status, log, diff, show senza pager, hook, textconv o driver esterni", () => {
  const actions = [
    { action: "status" },
    { action: "log", lines: 5 },
    { action: "diff" },
    { action: "show", rev: "HEAD" },
  ];
  for (const a of actions) {
    fs.rmSync(spy, { force: true });
    const r = gitread.gitRead({ project, ...a });
    assert.equal(typeof r.text, "string", `${a.action}: nessun testo`);
    assert.equal(fs.existsSync(spy), false, `${a.action} ha eseguito codice della config del repository`);
  }
  const status = gitread.gitRead({ project, action: "status" }).text;
  assert.doesNotMatch(status, /\.env/, "status non deve mostrare i file esclusi");
  const log = gitread.gitRead({ project, action: "log", lines: 5 }).text;
  assert.match(log, /init/);
  // Il contenuto del .env committato non deve uscire, non solo il suo nome.
  const diff = gitread.gitRead({ project, action: "diff" }).text;
  assert.doesNotMatch(diff, /SEGRETO/, "il contenuto del .env è finito nel diff");
  const show = gitread.gitRead({ project, action: "show", rev: "HEAD" }).text;
  assert.doesNotMatch(show, /\.env/, "il percorso .env è finito in show");
  // Un segreto annidato (creds/secrets.json) non deve uscire: né nome né contenuto.
  write(path.join(project, "creds", "secrets.json"), '{"token":"LEAK-ME-789"}\n');
  git("add", "-f", "creds/secrets.json");
  git("commit", "-m", "credenziale annidata");
  write(path.join(project, "creds", "secrets.json"), '{"token":"LEAK-ME-790"}\n');
  write(path.join(project, "sub", "service-account.json"), '{"key":"LEAK-ME-791"}\n');
  const nestedStatus = gitread.gitRead({ project, action: "status" }).text;
  assert.doesNotMatch(nestedStatus, /secrets\.json|service-account/, `status mostra un segreto annidato:\n${nestedStatus}`);
  const nestedDiff = gitread.gitRead({ project, action: "diff" }).text;
  assert.doesNotMatch(nestedDiff, /LEAK-ME|secrets\.json/, `diff mostra un segreto annidato:\n${nestedDiff}`);
  git("add", "-f", "sub/service-account.json");
  git("commit", "-m", "chiave di servizio annidata");
  const nestedShow = gitread.gitRead({ project, action: "show", rev: "HEAD" }).text;
  assert.doesNotMatch(nestedShow, /LEAK-ME|service-account/, `show mostra un segreto annidato:\n${nestedShow}`);
  assert.doesNotMatch(show, /\.env/, "il percorso .env è finito in show");
});

test("git: rev e path non ammessi sono rifiutati", () => {
  assert.throws(() => gitread.gitRead({ project, action: "show", rev: "--upload-pack=x" }), /option not allowed: --upload-pack=x/);
  assert.throws(() => gitread.gitRead({ project, action: "diff", path: "../../etc" }), /option not allowed: \.\.\/\.\.\/etc/);
  assert.throws(() => gitread.gitRead({ project, action: "diff", rev: "HEAD;rm -rf /" }), /option not allowed/);
  assert.throws(() => gitread.gitRead({ project: registered, action: "status" }), /project not registered/);
  const plain = path.join(tmp, "non-repo");
  fs.mkdirSync(plain);
  projects.add(plain);
  assert.throws(() => gitread.gitRead({ project: plain, action: "status" }), /not a git repository/);
});

test("argomenti dei task: project e images non sfuggono dal perimetro", () => {
  assert.equal(projects.checkProject(project), fs.realpathSync(project));
  assert.throws(() => projects.checkProject(path.join(USER_HOME, ".ssh")), /project not allowed/);
  assert.throws(() => projects.checkProject(path.join(tmp, "assente")), /project not allowed/);
  assert.throws(() => projects.checkProject(process.cwd()), /project not allowed/);
  assert.equal(projects.checkProject(process.cwd(), { task: true }), fs.realpathSync(process.cwd()));

  const good = path.join(tmp, "vero.png");
  fs.writeFileSync(good, "png");
  assert.equal(projects.checkImages([good]).length, 1);
  // Un segreto rinominato resta un segreto.
  const key = path.join(tmp, "id_rsa.png");
  fs.writeFileSync(key, "chiave");
  assert.throws(() => projects.checkImages([key]), /image not allowed/);
  const envp = path.join(tmp, ".env.png");
  fs.writeFileSync(envp, "segreto");
  assert.throws(() => projects.checkImages([envp]), /image not allowed/);
  const ssh = path.join(USER_HOME, ".ssh", "foto.png");
  fs.writeFileSync(ssh, "chiave");
  assert.throws(() => projects.checkImages([ssh]), /image not allowed/);
  assert.throws(() => projects.checkImages([path.join(tmp, "assente.png")]), /image not allowed/);
  assert.throws(() => projects.checkImages(Array.from({ length: 11 }, (_v, i) => { const f = path.join(tmp, `m${i}.png`); fs.writeFileSync(f, "x"); return f; })), /image not allowed/);
});

test("perimetro: la repo di yano non è leggibile, nemmeno per una sua sottocartella", () => {
  const repo = fs.realpathSync(process.cwd());
  const sub = path.join(repo, "src");
  // add non la registra, né la repo né un suo discendente.
  assert.throws(() => projects.add(repo), /project not allowed: it is the yano repo/);
  assert.throws(() => projects.add(sub), /project not allowed: it is the yano repo/);
  // Un registro vecchio o manomesso con ROOT/src non rende leggibile la repo.
  const before = projects.load();
  const dirty = { version: 1, dirs: [...before.dirs, sub] };
  projects.save(dirty);
  try {
    assert.throws(() => projects.list(sub), /project not allowed|project not registered/);
    assert.throws(() => projects.read({ project: sub, path: "projects.mjs" }), /project not allowed|project not registered/);
    assert.throws(() => projects.search({ project: repo, query: "yano" }), /project not allowed|project not registered/);
  } finally {
    projects.save(before);
  }
});

test("esperimenti dell'analista: i cloni si accettano, ma gli strumenti non li leggono", () => {
  const yanoHome = process.env.YANO_HOME;
  const experiments = path.join(yanoHome, "experiments");
  const clone = path.join(experiments, "e1");
  fs.mkdirSync(clone, { recursive: true });
  fs.writeFileSync(path.join(clone, "README.md"), "clone\n");
  fs.mkdirSync(path.join(clone, "src"), { recursive: true });
  fs.mkdirSync(path.join(clone, "repo", "src"), { recursive: true });
  // Il clone che il motore mette in coda è `e<N>/repo`.
  assert.equal(projects.checkProject(path.join(clone, "repo")), fs.realpathSync(path.join(clone, "repo")));
  assert.throws(() => projects.checkProject(path.join(clone, "repo", "src")), /reserved folder/);
  fs.mkdirSync(path.join(experiments, "altro"), { recursive: true });
  // create e queue li accettano, col percorso vero.
  assert.equal(projects.checkProject(clone), fs.realpathSync(clone));
  // Il resto di YANO_HOME resta riservato: la cartella experiments, le sue altre voci e le sottocartelle.
  assert.throws(() => projects.checkProject(yanoHome), /reserved folder/);
  assert.throws(() => projects.checkProject(experiments), /reserved folder/);
  assert.throws(() => projects.checkProject(path.join(experiments, "altro")), /reserved folder/);
  assert.throws(() => projects.checkProject(path.join(clone, "src")), /reserved folder/);
  // Un link dentro experiments/ che punta fuori non è un clone.
  const outside = path.join(tmp, "fuori-clone");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(experiments, "e9"));
  // Il link si risolve al bersaglio: non è un clone, quindi non gode dell'eccezione.
  assert.equal(projects.experimentDir(fs.realpathSync(path.join(experiments, "e9"))), false);
  // Gli strumenti di lettura non li registrano e non li leggono.
  const before = projects.list();
  projects.register(clone);
  assert.deepEqual(projects.list(), before, "un clone è entrato nel registro di lettura");
  assert.throws(() => projects.read({ project: clone, path: "README.md" }), /project not registered/);
  assert.throws(() => projects.search({ project: clone, query: "clone" }), /project not registered/);
  assert.throws(() => projects.list(clone), /project not registered/);
});

test("perimetro: un antenato dei segreti non è un progetto", () => {
  const yanoHome = process.env.YANO_HOME;
  const home = process.env.HOME;
  const parent = path.dirname(yanoHome);
  fs.writeFileSync(path.join(yanoHome, "vault-token"), "VAULT-FINTO\n");
  for (const d of ["/", parent, path.dirname(home)]) {
    assert.throws(() => projects.checkProject(d), /reserved folder/, `${d} è stato accettato`);
    assert.throws(() => projects.add(d), /reserved folder/, `${d} è stato registrato`);
  }
  // Difesa in profondità: un registro manomesso con "/" o col genitore non apre read e search.
  const before = projects.load();
  projects.save({ version: 1, dirs: [...before.dirs, "/", parent] });
  try {
    const secret = path.join(home, ".supermemory", "key");
    assert.throws(() => projects.read({ project: "/", path: path.relative("/", secret) }), /project not allowed|project not registered|reserved path/);
    assert.throws(() => projects.search({ project: "/", query: "MASTER-FINTO" }), /project not allowed|project not registered/);
    assert.throws(() => projects.read({ project: parent, path: "home/vault-token" }), /project not allowed|project not registered|reserved path/);
    assert.throws(() => projects.search({ project: parent, query: "VAULT-FINTO" }), /project not allowed|project not registered/);
  } finally {
    projects.save(before);
  }
});

test("perimetro: la home e le sue dot-dir sensibili non sono progetti", () => {
  const home = process.env.HOME;
  for (const d of [".pi/agent", ".supermemory", ".config/llmproxy", ".docker"]) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, ".pi", "agent", "auth.json"), '{"key":"FAKE"}\n');
  fs.writeFileSync(path.join(home, ".supermemory", "key"), "MASTER-FINTO\n");
  fs.writeFileSync(path.join(home, ".config", "llmproxy", "token"), "FAKE\n");
  for (const d of [home, path.join(home, ".pi"), path.join(home, ".supermemory"), path.join(home, ".config", "llmproxy"), path.join(home, ".docker")]) {
    assert.throws(() => projects.checkProject(d), /reserved folder/, `${d} è stato accettato`);
    assert.throws(() => projects.add(d), /reserved folder/, `${d} è stato registrato`);
  }
  // Difesa in profondità: un registro manomesso non apre read e search.
  const before = projects.load();
  projects.save({ version: 1, dirs: [...before.dirs, fs.realpathSync(home)] });
  try {
    assert.throws(() => projects.read({ project: home, path: ".pi/agent/auth.json" }), /project not allowed|project not registered|reserved path/);
    assert.throws(() => projects.search({ project: home, query: "FAKE" }), /project not allowed|project not registered/);
    assert.throws(() => projects.list(home), /project not allowed|project not registered/);
  } finally {
    projects.save(before);
  }
});

test("images: symlink a un segreto e file in una dot-dir sensibile sono rifiutati", () => {
  const home = process.env.HOME;
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(path.join(home, ".pi", "agent", "auth.json"), '{"key":"FAKE"}\n');
  const link = path.join(tmp, "foto.png");
  fs.symlinkSync(path.join(home, ".pi", "agent", "auth.json"), link);
  assert.throws(() => projects.checkImages([link]), /image not allowed/, "un symlink a un segreto è passato");
  const inside = path.join(home, ".pi", "agent", "foto.png");
  fs.writeFileSync(inside, "png");
  assert.throws(() => projects.checkImages([inside]), /image not allowed/, "un png in ~/.pi è passato");
  const ok = path.join(tmp, "vera.png");
  fs.writeFileSync(ok, "png");
  assert.equal(projects.checkImages([ok]).length, 1, "un'immagine vera deve passare");
});

test("registro: nessun percorso duplicato fra cartelle annidate", () => {
  const before = projects.list();
  projects.add(path.join(project, "src"));
  assert.deepEqual(projects.list(), before, "una cartella già coperta non si registra");
  const parent = path.join(tmp, "capostipite");
  fs.mkdirSync(path.join(parent, "figlio"), { recursive: true });
  projects.add(path.join(parent, "figlio"));
  projects.add(parent);
  const dirs = projects.list();
  assert.ok(dirs.includes(fs.realpathSync(parent)), "il genitore non è registrato");
  assert.ok(!dirs.includes(path.join(fs.realpathSync(parent), "figlio")), "il figlio deve essere assorbito dal genitore");
});

test("git: .git non si tocca nemmeno con maiuscole diverse", () => {
  for (const p of [".git/config", ".GIT/config", "src/../.git/config"]) {
    assert.throws(() => gitread.gitRead({ project, action: "diff", path: p }), /option not allowed/, `${p} è stato accettato`);
  }
});

test("task e coda sulla repo di yano: ammessi solo sulla radice, mai leggibili", () => {
  const repo = fs.realpathSync(process.cwd());
  assert.equal(projects.checkProject(repo, { task: true }), repo);
  assert.throws(() => projects.checkProject(path.join(repo, "src"), { task: true }), /off \(only the yano repo, or: yano celeris allow <project>\)|the yano repo is not a project: another folder is needed|project not allowed: it is the yano repo \(|image not allowed: it is inside the yano repo \(/);
  const state = { items: [] };
  assert.equal(queue.add(state, { project: repo, title: "migliora yano" }).project, repo);
  // La voce di coda non fa entrare la repo nel perimetro di lettura.
  assert.ok(!projects.load().dirs.includes(repo));
  assert.throws(() => projects.add(repo), /off \(only the yano repo, or: yano celeris allow <project>\)|the yano repo is not a project: another folder is needed|project not allowed: it is the yano repo \(|image not allowed: it is inside the yano repo \(/);
});

test("images: rifiutata un'immagine dentro la repo di yano", () => {
  const inside = path.join(process.cwd(), ".t54-immagine.png");
  fs.writeFileSync(inside, "png");
  try {
    assert.throws(() => projects.checkImages([inside]), /image not allowed/);
  } finally {
    fs.rmSync(inside, { force: true });
  }
});

test("CLI: yano projects add, list, rm; yano sandbox non esiste più", () => {
  const bin = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: process.env });
  const dir = path.join(tmp, "da-cli");
  fs.mkdirSync(dir);
  const add = run("projects", "add", dir);
  assert.equal(add.status, 0, add.stderr);
  const list = run("projects");
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes(fs.realpathSync(dir)), "la cartella aggiunta non compare nell'elenco");
  const rm = run("projects", "rm", dir);
  assert.equal(rm.status, 0, rm.stderr);
  assert.ok(!run("projects").stdout.includes(fs.realpathSync(dir)));
  const bad = run("projects", "add", path.join(tmp, "non-esiste"));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /role[\s\S]*: model[\s\S]*no longer exists \(served:|coverage\.json: probe "[\s\S]*" does not exist in parity\.config\.json \(entry|project not allowed: it does not exist \(/);
  const sandbox = run("sandbox");
  assert.notEqual(sandbox.status, 0);
  assert.match(sandbox.stderr, /unknown command|Unknown command/);
});
