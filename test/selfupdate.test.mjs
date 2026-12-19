// L'aggiornamento del motore, da solo: riconoscimento del proprio repo, fasi ammesse, guardie del
// rollback, stato su file (contratto v14, A/B/H). Nessun docker, nessun MQTT, nessun ~/.yano reale.
import "./scrub-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-selfupdate-"));
process.env.YANO_HOME = path.join(tmp, "home");

const selfUpdate = await import("../src/selfupdate.mjs");
const { ROOT } = await import("../src/config.mjs");
const { createWorktree, mergeTask } = await import("../src/git.mjs");

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const newRepo = (name) => {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  return dir;
};
const state = (patch = {}) => ({ ...selfUpdate.idle(), ...patch });

test("il proprio repository si riconosce dal toplevel, mai con un'eccezione", () => {
  // ROOT è il repository da cui gira il motore: è il suo.
  assert.equal(selfUpdate.isOwnRepo(ROOT), true);
  assert.equal(selfUpdate.isOwnRepo(ROOT, { root: ROOT }), true);
  const other = newRepo("altro");
  assert.equal(selfUpdate.isOwnRepo(other, { root: ROOT }), false);
  assert.equal(selfUpdate.isOwnRepo(ROOT, { root: other }), false);
  // Una cartella dentro il repo è lo stesso repository (git risponde dalla radice).
  assert.equal(selfUpdate.isOwnRepo(path.join(ROOT, "src"), { root: ROOT }), true);
  // Cartelle che non sono repository: false, nessuna eccezione.
  assert.equal(selfUpdate.isOwnRepo(path.join(tmp, "vuota"), { root: ROOT }), false);
  assert.equal(selfUpdate.isOwnRepo(undefined, { root: ROOT }), false);
  assert.equal(selfUpdate.isOwnRepo(ROOT, { root: path.join(tmp, "niente") }), false);
});

test("quali file cambiano il motore", () => {
  for (const files of [["src/engine.mjs"], ["teams/dev/team.json"], ["playbooks/feature.json"], ["package.json"], ["bin/yano.mjs"], ["extension/yano.ts"], ["package-lock.json"], ["broker/bin/ysecret.mjs"], ["broker/package.json"], ["mqtt/mosquitto.conf"]]) {
    assert.equal(selfUpdate.affectsEngine(files), true, files.join(","));
  }
  assert.equal(selfUpdate.affectsEngine(["README.md", "docs/api-contract.md", "test/x.test.mjs"]), false);
  assert.equal(selfUpdate.affectsEngine([]), false);
  assert.equal(selfUpdate.affectsEngine(["srcs/roba.mjs", "team/x.json"]), false, "solo i prefissi veri");
});

test("merge che cambia il motore: pending, con from, commit, file e taskId", () => {
  const marked = selfUpdate.mark(state(), { taskId: "t3", from: "aaa1111", commit: "bbb2222", files: ["src/engine.mjs"], images: true });
  assert.equal(marked.phase, "pending");
  assert.equal(marked.from, "aaa1111");
  assert.equal(marked.commit, "bbb2222");
  assert.deepEqual(marked.files, ["src/engine.mjs"]);
  assert.equal(marked.taskId, "t3");
  assert.equal(marked.images, true);
  assert.equal(marked.attempts, 0);
  assert.ok(Date.parse(marked.at));
});

test("solo documentazione o from mancante: la fase resta idle", () => {
  assert.equal(selfUpdate.mark(state(), { taskId: "t3", from: "a", commit: "b", files: ["README.md"] }).phase, "idle");
  assert.equal(selfUpdate.mark(state(), { taskId: "t3", from: null, commit: "b", files: ["src/x.mjs"] }).phase, "idle");
});

test("YANO_UPDATE=off disattiva tutto, anche a metà", () => {
  assert.equal(selfUpdate.enabled(), true);
  assert.equal(selfUpdate.enabled({ YANO_UPDATE: "off" }), false);
  assert.equal(selfUpdate.enabled({ YANO_UPDATE: "OFF" }), false);
  assert.equal(selfUpdate.enabled({ YANO_UPDATE: "on" }), true);
  process.env.YANO_UPDATE = "off";
  try {
    assert.equal(selfUpdate.mark(state(), { taskId: "t3", from: "a", commit: "b", files: ["src/x.mjs"] }).phase, "idle");
  } finally {
    delete process.env.YANO_UPDATE;
  }
});

test("la coda si ferma solo nelle quattro fasi di attesa", () => {
  assert.equal(selfUpdate.blocks(selfUpdate.idle()), false);
  for (const phase of ["pending", "restarting", "tests_failed", "broken"]) assert.equal(selfUpdate.blocks(state({ phase })), true, phase);
  assert.equal(selfUpdate.blocks({ phase: "strano" }), false);
  assert.equal(selfUpdate.blocks(null), false);
});

test("stato su file: 0600, rilettura identica, file assente = idle", () => {
  fs.rmSync(selfUpdate.UPDATE_FILE, { force: true });
  assert.equal(selfUpdate.load().phase, "idle");
  assert.equal(fs.existsSync(selfUpdate.UPDATE_FILE), false, "leggere non crea il file");
  const saved = selfUpdate.save(selfUpdate.mark(state({ lastGood: { commit: "ccc3333", at: new Date().toISOString() } }), { taskId: "t4", from: "aaa1111", commit: "bbb2222", files: ["package.json"], images: false }));
  assert.equal(fs.statSync(selfUpdate.UPDATE_FILE).mode & 0o777, 0o600);
  assert.deepEqual(selfUpdate.load(), saved);
  // Un file scritto male non inventa una fase: si riparte da idle.
  fs.writeFileSync(selfUpdate.UPDATE_FILE, JSON.stringify({ phase: "boh" }));
  assert.equal(selfUpdate.load().phase, "idle");
  fs.writeFileSync(selfUpdate.UPDATE_FILE, "{ rotto");
  assert.equal(selfUpdate.load().phase, "idle");
});

test("le transizioni ammesse sono solo quelle della tabella", () => {
  const pending = state({ phase: "pending", from: "a", commit: "b" });
  assert.equal(selfUpdate.restarting(pending).phase, "restarting");
  assert.equal(selfUpdate.testsFailed(pending, "suite failed").phase, "tests_failed");
  assert.match(selfUpdate.testsFailed(pending, "suite failed").reason, /suite failed/);
  const restarted = state({ phase: "restarting", from: "a", commit: "b", attempts: 0 });
  const good = selfUpdate.done(restarted, "ddd4444");
  assert.equal(good.phase, "idle");
  assert.equal(good.lastGood.commit, "ddd4444");
  assert.equal(selfUpdate.broken(restarted, "health ko").phase, "broken");
  // retry solo da tests_failed o broken
  assert.equal(selfUpdate.retry(selfUpdate.testsFailed(pending, "x")).phase, "pending");
  assert.equal(selfUpdate.retry(state({ phase: "broken" })).phase, "pending");
  assert.equal(selfUpdate.retry(state({ phase: "broken" })).attempts, 0);
  for (const phase of ["idle", "pending", "restarting"]) assert.throws(() => selfUpdate.retry(state({ phase })), /nessun aggiornamento da riprovare/, phase);
});

test("guardie del rollback: tutte obbligatorie, altrimenti nessun comando git", () => {
  const clean = newRepo("pulito");
  const from = git(clean, "rev-parse", "HEAD");
  const ok = state({ phase: "restarting", from, commit: "bbb2222", attempts: 0, lastGood: { commit: from, at: new Date().toISOString() } });
  assert.equal(selfUpdate.rollbackAllowed(ok, { root: clean }), true);

  // tree sporco
  fs.writeFileSync(path.join(clean, "a.txt"), "modificato\n");
  assert.equal(selfUpdate.rollbackAllowed(ok, { root: clean }), false);
  fs.writeFileSync(path.join(clean, "nuovo.txt"), "x\n");
  assert.equal(selfUpdate.rollbackAllowed(ok, { root: clean }), false, "anche un file non tracciato blocca il reset");
  git(clean, "checkout", "--", "a.txt");
  fs.rmSync(path.join(clean, "nuovo.txt"));
  assert.equal(selfUpdate.rollbackAllowed(ok, { root: clean }), true);

  assert.equal(selfUpdate.rollbackAllowed({ ...ok, lastGood: { commit: "altro", at: ok.at } }, { root: clean }), false, "from diverso dall'ultima versione sana");
  assert.equal(selfUpdate.rollbackAllowed({ ...ok, lastGood: null }, { root: clean }), false);
  assert.equal(selfUpdate.rollbackAllowed({ ...ok, from: null }, { root: clean }), false);
  assert.equal(selfUpdate.rollbackAllowed({ ...ok, attempts: 1 }, { root: clean }), false, "un solo rollback");
  assert.equal(selfUpdate.rollbackAllowed(ok, { root: path.join(tmp, "non-un-repo") }), false);
});

test("suite verde: restarting e avviso; poi health ok lo riporta a idle", async () => {
  const repo = newRepo("aggiornamento");
  const events = [];
  const pending = state({ phase: "pending", taskId: "t5", from: git(repo, "rev-parse", "HEAD"), commit: "bbb2222", files: ["src/x.mjs"] });
  const after = await selfUpdate.execute(pending, { root: repo, suite: () => ({ status: "passed" }), images: async () => {}, restart: async () => {}, notify: (s, text) => events.push([s.phase, text]) });
  assert.equal(after.phase, "restarting");
  assert.equal(events.length, 0, "si avvisa a esito del riavvio, non prima");

  const settled = await selfUpdate.settle(after, { root: repo, health: async () => [{ name: "herdr", ok: true }], restart: async () => {}, waitMs: 0, notify: (s, text) => events.push([s.phase, text]) });
  assert.equal(settled.phase, "idle");
  assert.equal(settled.lastGood.commit, git(repo, "rev-parse", "HEAD"));
  assert.equal(events.at(-1)[0], "idle");
});

test("suite rossa o non eseguita: tests_failed, nessun riavvio", async () => {
  for (const status of ["failed", "timeout", "not_run"]) {
    const repo = newRepo(`rossa-${status}`);
    fs.rmSync(selfUpdate.UPDATE_FILE, { force: true });
    let restarted = false;
    const events = [];
    const next = await selfUpdate.execute(state({ phase: "pending", taskId: "t6", from: "aaa", commit: "bbb", files: ["src/x.mjs"] }), { root: repo, suite: () => ({ status }), restart: async () => { restarted = true; }, notify: (s, text) => events.push([s.phase, text]) });
    assert.equal(next.phase, "tests_failed", status);
    assert.equal(restarted, false);
    assert.match(next.reason, new RegExp(status));
    assert.deepEqual(events.map((e) => e[0]), ["tests_failed"]);
    assert.match(events[0][1], /yano update retry/);
    assert.equal(selfUpdate.blocks(selfUpdate.load()), true, "la coda resta ferma");
  }
});

// Repo del motore finto con una suite vera (`npm test`): contatore dei giri, esito deciso da un
// flag fuori dal repo, messaggio d'errore rileggibile. Niente ~/.yano vero, niente processi del motore.
const engineWithSuite = (name) => {
  const dir = newRepo(name);
  const counter = path.join(tmp, `${name}-runs`);
  const passFlag = path.join(tmp, `${name}-pass`);
  const message = path.join(tmp, `${name}-msg`);
  fs.writeFileSync(message, "primo: atteso 1, ricevuto 2\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "motore-finto", version: "0.0.0", type: "module", scripts: { test: "node suite.mjs" } }));
  fs.writeFileSync(
    path.join(dir, "suite.mjs"),
    `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(counter)}, "x");
const pass = fs.existsSync(${JSON.stringify(passFlag)});
const why = fs.readFileSync(${JSON.stringify(message)}, "utf8").trim();
console.log(\`# pass \${pass ? 1 : 0}\\n# fail \${pass ? 0 : 1}\\n\${why}\`);
process.exit(pass ? 0 : 1);
`,
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "suite del motore finto");
  const runs = () => (fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : "");
  const report = () => JSON.parse(fs.readFileSync(path.join(dir, ".yano", "tests", `${git(dir, "rev-parse", "HEAD")}.json`), "utf8"));
  return { dir, counter, passFlag, message, runs, report };
};

// Il difetto che teneva fermo il self-update: il rapporto rosso in cache impediva al retry sullo
// stesso commit di rieseguire la suite. Qui gira il percorso vero (`suite` non iniettata).
test("retry sullo stesso commit: la suite riesegue e con esito verde si esce da tests_failed", { timeout: 120_000 }, async () => {
  const m = engineWithSuite("retry-verde");
  fs.rmSync(selfUpdate.UPDATE_FILE, { force: true });
  const pending = state({ phase: "pending", taskId: "t9", from: "aaa", commit: "bbb", files: ["src/x.mjs"] });
  const deps = async () => {};
  const restart = async () => {};
  const first = await selfUpdate.execute(pending, { root: m.dir, deps, restart, notify: () => {} });
  assert.equal(first.phase, "tests_failed");
  assert.match(first.reason, /non passa \(failed\)/);
  assert.equal(m.runs(), "x", "la suite è partita una volta");
  assert.match(m.report().errors, /primo: atteso 1, ricevuto 2/);

  // Corretto l'ambiente, nessun commit nuovo: il retry deve rieseguire la suite davvero.
  fs.writeFileSync(m.passFlag, "");
  const retried = await selfUpdate.execute(selfUpdate.retry(selfUpdate.load()), { root: m.dir, deps, restart, notify: () => {} });
  assert.equal(m.runs(), "xx", "la suite è stata rieseguita sullo stesso commit");
  assert.equal(retried.phase, "restarting", "con il nuovo esito verde si esce da tests_failed");
  assert.equal(m.report().status, "passed");
});

test("retry sullo stesso commit con nuovo esito rosso: vale il verdetto nuovo, nessun finto successo", { timeout: 120_000 }, async () => {
  const m = engineWithSuite("retry-rosso");
  fs.rmSync(selfUpdate.UPDATE_FILE, { force: true });
  const pending = state({ phase: "pending", taskId: "t10", from: "aaa", commit: "bbb", files: ["src/x.mjs"] });
  const deps = async () => {};
  let restarted = false;
  const first = await selfUpdate.execute(pending, { root: m.dir, deps, restart: async () => { restarted = true; }, notify: () => {} });
  assert.equal(first.phase, "tests_failed");

  fs.writeFileSync(m.message, "secondo: atteso 3, ricevuto 4\n");
  const retried = await selfUpdate.execute(selfUpdate.retry(selfUpdate.load()), { root: m.dir, deps, restart: async () => { restarted = true; }, notify: () => {} });
  assert.equal(m.runs(), "xx", "la suite è stata rieseguita");
  assert.equal(retried.phase, "tests_failed", "un nuovo rosso non diventa verde da solo");
  assert.equal(restarted, false, "senza suite verde non si riavvia niente");
  assert.match(m.report().errors, /secondo: atteso 3, ricevuto 4/, "nel rapporto c'è il verdetto nuovo, non quello vecchio");
  assert.doesNotMatch(m.report().errors, /primo: atteso/);
});

test("immagini non costruite: tests_failed", async () => {
  const repo = newRepo("immagini");
  const next = await selfUpdate.execute(state({ phase: "pending", from: "aaa", commit: "bbb", files: ["teams/dev/team.json"], images: true }), { root: repo, suite: () => ({ status: "passed" }), images: async () => { throw new Error("docker non risponde"); }, restart: async () => {} });
  assert.equal(next.phase, "tests_failed");
  assert.match(next.reason, /docker non risponde/);
});

test("health rosso: un solo rollback (reset --hard from), poi broken senza altri comandi git", async () => {
  const repo = newRepo("rollback");
  const from = git(repo, "rev-parse", "HEAD");
  // Il commit nuovo esiste: main è "avanti" rispetto all'ultima versione sana.
  fs.writeFileSync(path.join(repo, "a.txt"), "nuovo\n");
  git(repo, "commit", "-am", "nuovo");
  const commit = git(repo, "rev-parse", "HEAD");
  const restarting = state({ phase: "restarting", taskId: "t7", from, commit, attempts: 0, lastGood: { commit: from, at: new Date().toISOString() } });
  selfUpdate.save(restarting);

  const events = [];
  const ko = async () => [{ name: "herdr", ok: false, detail: "non risponde" }];
  let restarts = 0;
  const rolled = await selfUpdate.settle(restarting, { root: repo, health: ko, restart: async () => { restarts++; }, waitMs: 0, notify: (s, text) => events.push([s.phase, text]) });
  assert.equal(git(repo, "rev-parse", "HEAD"), from, "tornati al commit sano");
  assert.equal(rolled.phase, "restarting");
  assert.equal(rolled.attempts, 1);
  assert.equal(restarts, 1);
  assert.match(events.at(-1)[1], /rollback|annullato/);

  // Il secondo tentativo (processo nuovo sul codice vecchio) fallisce ancora: broken, nessun git.
  const broken = await selfUpdate.settle(rolled, { root: repo, health: ko, restart: async () => { restarts++; }, waitMs: 0, notify: (s, text) => events.push([s.phase, text]) });
  assert.equal(broken.phase, "broken");
  assert.equal(restarts, 1, "nessun secondo riavvio");
  assert.equal(git(repo, "rev-parse", "HEAD"), from);
  assert.match(broken.reason, /herdr/);
  assert.equal(events.at(-1)[0], "broken");
  assert.match(events.at(-1)[1], /yano update retry/);
});

test("health rosso con tree sporco: niente reset, si va a broken", async () => {
  const repo = newRepo("sporco");
  const from = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "a.txt"), "sporco\n");
  const restarting = state({ phase: "restarting", from, commit: "bbb", attempts: 0, lastGood: { commit: from, at: new Date().toISOString() } });
  const next = await selfUpdate.settle(restarting, { root: repo, health: async () => [{ name: "mqtt", ok: false, detail: "giù" }], restart: async () => {}, waitMs: 0 });
  assert.equal(next.phase, "broken");
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "sporco\n", "il tree non viene toccato");
});

test("status: fase, commit, file e HEAD attuale; idle senza dati", () => {
  const repo = newRepo("stato");
  const pending = state({ phase: "pending", taskId: "t8", from: "aaa", commit: "bbb", files: ["src/x.mjs"], images: true, reason: null });
  const s = selfUpdate.status(pending, { root: repo });
  assert.equal(s.phase, "pending");
  assert.equal(s.taskId, "t8");
  assert.equal(s.head, git(repo, "rev-parse", "HEAD"));
  assert.equal(s.root, repo);
  assert.equal(s.pid, process.pid);
  const idle = selfUpdate.status(selfUpdate.idle(), { root: repo });
  assert.equal(idle.phase, "idle");
  assert.equal(idle.taskId, null);
  assert.equal(idle.commit, null);
  assert.equal(idle.head, git(repo, "rev-parse", "HEAD"));
});

test("attesa del health dopo il riavvio: default 2 minuti, minimo 5 secondi", () => {
  assert.equal(selfUpdate.healthWaitMs({}), 120_000);
  assert.equal(selfUpdate.healthWaitMs({ YANO_UPDATE_HEALTH_WAIT_MS: "9000" }), 9000);
  assert.equal(selfUpdate.healthWaitMs({ YANO_UPDATE_HEALTH_WAIT_MS: "100" }), 5000);
  assert.equal(selfUpdate.healthWaitMs({ YANO_UPDATE_HEALTH_WAIT_MS: "abc" }), 120_000);
  assert.equal(selfUpdate.healthWaitMs({ YANO_UPDATE_HEALTH_WAIT_MS: "-1" }), 120_000);
});

test("health lento: si riprova finché non passa", async () => {
  const repo = newRepo("health-lento");
  const restarting = state({ phase: "restarting", from: git(repo, "rev-parse", "HEAD"), commit: "bbb" });
  let calls = 0;
  const slow = async () => [{ name: "herdr", ok: ++calls > 2, detail: "non ancora" }];
  const next = await selfUpdate.settle(restarting, { root: repo, health: slow, restart: async () => {}, waitMs: 120_000, pollMs: 1 });
  assert.equal(next.phase, "idle");
  assert.equal(calls, 3);
});

test("riavvio che non parte: broken, non una coda ferma per sempre", async () => {
  const repo = newRepo("riavvio-ko");
  const next = await selfUpdate.execute(state({ phase: "pending", from: "a", commit: "b", files: ["src/x.mjs"] }), {
    root: repo,
    suite: () => ({ status: "passed" }),
    restart: async () => { throw new Error("spawn fallito"); },
  });
  assert.equal(next.phase, "broken");
  assert.match(next.reason, /spawn fallito/);
  assert.equal(selfUpdate.blocks(next), true);
});

// --- Difetti trovati in review: niente eccezioni che lasciano la coda appesa (v14, B/C) ---

test("suite che lancia: tests_failed, non un'eccezione che ferma il motore", async () => {
  const repo = newRepo("suite-lancia");
  const next = await selfUpdate.execute(state({ phase: "pending", from: "a", commit: "b", files: ["src/x.mjs"] }), {
    root: repo,
    suite: () => { throw new Error("npm non parte"); },
    restart: async () => { throw new Error("non deve riavviare"); },
  });
  assert.equal(next.phase, "tests_failed");
  assert.match(next.reason, /npm non parte/);
  assert.equal(selfUpdate.blocks(selfUpdate.load()), true, "la coda resta ferma e lo dice");
});

test("root che non è un repository: tests_failed, senza suite e senza riavvio", async () => {
  let ran = false;
  let restarted = false;
  const next = await selfUpdate.execute(state({ phase: "pending", from: "a", commit: "b", files: ["src/x.mjs"] }), {
    root: path.join(tmp, "non-un-repo"),
    suite: () => { ran = true; return { status: "passed" }; },
    restart: async () => { restarted = true; },
  });
  assert.equal(next.phase, "tests_failed");
  assert.equal(ran, false, "senza repository la suite non ha senso");
  assert.equal(restarted, false);
  assert.match(next.reason, /repository/);
});

test("health che lancia: broken, la coda non resta appesa su restarting", async () => {
  const repo = newRepo("health-lancia");
  const head0 = git(repo, "rev-parse", "HEAD");
  const restarting = state({ phase: "restarting", from: head0, commit: "bbb", attempts: 0, lastGood: { commit: head0, at: new Date().toISOString() } });
  const next = await selfUpdate.settle(restarting, {
    root: repo,
    health: async () => { throw new Error("docker non risponde"); },
    restart: async () => { throw new Error("non deve riavviare"); },
    waitMs: 0,
  });
  assert.equal(next.phase, "broken");
  assert.match(next.reason, /docker non risponde/);
  assert.equal(git(repo, "rev-parse", "HEAD"), head0, "nessun comando git");
});

test("rollback che non riesce: broken, non un restarting infinito", async () => {
  const repo = newRepo("reset-ko");
  // Le guardie passano (tree pulito, from = lastGood) ma il commit non esiste più.
  const missing = "0123456789abcdef0123456789abcdef01234567";
  const head0 = git(repo, "rev-parse", "HEAD");
  const restarting = state({ phase: "restarting", from: missing, commit: "bbb", attempts: 0, lastGood: { commit: missing, at: new Date().toISOString() } });
  let restarted = false;
  const next = await selfUpdate.settle(restarting, {
    root: repo,
    health: async () => [{ name: "herdr", ok: false, detail: "giù" }],
    restart: async () => { restarted = true; },
    waitMs: 0,
  });
  assert.equal(next.phase, "broken");
  assert.equal(restarted, false, "senza rollback non si riavvia");
  assert.match(next.reason, /rollback/);
  assert.equal(git(repo, "rev-parse", "HEAD"), head0, "il tree è rimasto dov'era");
});

// --- Ordine, dipendenze e servizi (contratto v24, D/E) ---

test("ordine dell'aggiornamento: dipendenze, suite, immagini, servizi, riavvio", async () => {
  const repo = newRepo("ordine");
  const order = [];
  const pending = state({ phase: "pending", taskId: "t9", from: "aaa", commit: "bbb", files: ["broker/package.json"], images: true });
  const after = await selfUpdate.execute(pending, {
    root: repo,
    deps: (files) => order.push(["deps", files]),
    suite: () => (order.push("suite"), { status: "passed" }),
    images: async () => order.push("images"),
    services: async () => order.push("services"),
    restart: async () => order.push("restart"),
  });
  assert.deepEqual(order, [["deps", ["broker/package.json"]], "suite", "images", "services", "restart"]);
  assert.equal(after.phase, "restarting");
});

test("senza manifesti cambiati le dipendenze non si toccano, ma il passo c'è", async () => {
  const repo = newRepo("senza-deps");
  const order = [];
  await selfUpdate.execute(state({ phase: "pending", from: "a", commit: "b", files: ["src/x.mjs"] }), {
    root: repo,
    suite: () => ({ status: "passed" }),
    services: async () => order.push("services"),
    restart: async () => order.push("restart"),
  });
  assert.deepEqual(order, ["services", "restart"]);
});

test("dipendenze non installate: tests_failed, né servizi né riavvio", async () => {
  const repo = newRepo("deps-ko");
  const order = [];
  const events = [];
  const next = await selfUpdate.execute(state({ phase: "pending", taskId: "t10", from: "a", commit: "b", files: ["package.json"] }), {
    root: repo,
    deps: () => { throw new Error("dipendenze non installate: npm ci in /x: EACCES"); },
    suite: () => { order.push("suite"); return { status: "passed" }; },
    services: async () => order.push("services"),
    restart: async () => order.push("restart"),
    notify: (s, text) => events.push([s.phase, text]),
  });
  assert.equal(next.phase, "tests_failed");
  assert.match(next.reason, /dipendenze non installate/);
  assert.deepEqual(order, [], "la suite non gira e non si riavvia niente");
  assert.equal(events[0][0], "tests_failed");
  assert.equal(selfUpdate.blocks(selfUpdate.load()), true);
});

test("servizi non riavviati: tests_failed, il motore non riparte", async () => {
  const repo = newRepo("servizi-ko");
  const order = [];
  const next = await selfUpdate.execute(state({ phase: "pending", from: "a", commit: "b", files: ["src/x.mjs"] }), {
    root: repo,
    suite: () => (order.push("suite"), { status: "passed" }),
    services: async () => { throw new Error("il gestore segreti non ha risposto su http://127.0.0.1:3200"); },
    restart: async () => order.push("restart"),
  });
  assert.equal(next.phase, "tests_failed");
  assert.match(next.reason, /servizi non riavviati/);
  assert.match(next.reason, /gestore segreti/);
  assert.deepEqual(order, ["suite"], "restart non chiamato");
});

test("dopo il rollback le dipendenze si rifanno prima del nuovo riavvio", async () => {
  const repo = newRepo("deps-rollback");
  const from = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "a.txt"), "nuovo\n");
  git(repo, "commit", "-am", "nuovo");
  const restarting = state({ phase: "restarting", from, commit: git(repo, "rev-parse", "HEAD"), attempts: 0, files: ["package-lock.json"], lastGood: { commit: from, at: new Date().toISOString() } });
  const order = [];
  const next = await selfUpdate.settle(restarting, {
    root: repo,
    health: async () => [{ name: "herdr", ok: false, detail: "non risponde" }],
    deps: (files) => order.push(["deps", files]),
    restart: async () => order.push("restart"),
    waitMs: 0,
  });
  assert.equal(next.phase, "restarting");
  assert.equal(next.attempts, 1);
  assert.deepEqual(order, [["deps", ["package-lock.json"]], "restart"], "reset --hard non tocca node_modules");
  assert.equal(git(repo, "rev-parse", "HEAD"), from);
});

test("dipendenze rotte dopo il rollback: broken, nessun riavvio", async () => {
  const repo = newRepo("deps-rollback-ko");
  const from = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "a.txt"), "nuovo\n");
  git(repo, "commit", "-am", "nuovo");
  const restarting = state({ phase: "restarting", from, commit: git(repo, "rev-parse", "HEAD"), attempts: 0, files: ["package.json"], lastGood: { commit: from, at: new Date().toISOString() } });
  let restarted = false;
  const next = await selfUpdate.settle(restarting, {
    root: repo,
    health: async () => [{ name: "herdr", ok: false, detail: "non risponde" }],
    deps: () => { throw new Error("dipendenze non installate: npm ci in /x: ENOSPC"); },
    restart: async () => { restarted = true; },
    waitMs: 0,
  });
  assert.equal(next.phase, "broken");
  assert.match(next.reason, /dipendenze/);
  assert.equal(restarted, false);
  assert.equal(git(repo, "rev-parse", "HEAD"), from, "il codice è comunque tornato indietro");
});

// --- Drift della suite dopo l'update: si committa solo ciò che l'update ha dichiarato ---

test("suite verde che modifica un file dell'update: un commit selettivo, main pulita, merge non bloccato", async () => {
  const repo = newRepo("drift-selettivo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "x.mjs"), "export const x = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "motore");
  const base = git(repo, "rev-parse", "HEAD");
  const pending = state({ phase: "pending", taskId: "t11", from: base, commit: base, files: ["src/x.mjs"], attempts: 0 });
  const after = await selfUpdate.execute(pending, {
    root: repo,
    suite: () => {
      fs.writeFileSync(path.join(repo, "src", "x.mjs"), "export const x = 2;\n");
      return { status: "passed" };
    },
    restart: async () => {},
  });
  assert.equal(after.phase, "restarting");
  assert.equal(git(repo, "status", "--porcelain"), "", "main è pulita dopo il self-update");
  assert.notEqual(after.commit, base);
  assert.equal(after.commit, git(repo, "rev-parse", "HEAD"), "lo stato punta al commit davvero avviato");
  assert.equal(git(repo, "rev-list", "--count", `${base}..HEAD`), "1", "un solo commit nuovo");
  assert.deepEqual(git(repo, "show", "--name-only", "--pretty=format:", "HEAD").split("\n").filter(Boolean), ["src/x.mjs"]);

  // Il merge successivo in coda trova main pulita e riesce davvero.
  const wt = createWorktree(repo, "tmerge");
  fs.writeFileSync(path.join(wt.worktree, "lavoro.txt"), "fatto\n");
  git(wt.worktree, "add", "-A");
  git(wt.worktree, "commit", "-m", "lavoro del task");
  const merged = await mergeTask({ id: "tmerge", root: repo, base: wt.base, worktree: wt.worktree, branch: wt.branch, title: "prova merge" });
  assert.deepEqual(merged, { ok: true });
});

test("drift fuori dai file dell'update: non entra nel commit e non viene toccato", async () => {
  const repo = newRepo("drift-estraneo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "x.mjs"), "export const x = 1;\n");
  fs.writeFileSync(path.join(repo, "note.txt"), "originale\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  const pending = state({ phase: "pending", taskId: "t12", from: base, commit: base, files: ["src/x.mjs"], attempts: 0 });
  const after = await selfUpdate.execute(pending, {
    root: repo,
    suite: () => {
      fs.writeFileSync(path.join(repo, "src", "x.mjs"), "export const x = 2;\n");
      fs.writeFileSync(path.join(repo, "note.txt"), "modificato\n");
      return { status: "passed" };
    },
    restart: async () => {},
  });
  assert.equal(after.phase, "restarting");
  assert.equal(fs.readFileSync(path.join(repo, "note.txt"), "utf8"), "modificato\n", "il file estraneo resta intatto");
  const dirty = git(repo, "status", "--porcelain");
  assert.match(dirty, /note\.txt/);
  assert.doesNotMatch(dirty, /src\/x\.mjs/, "il file dell'update è committato");
  assert.deepEqual(git(repo, "show", "--name-only", "--pretty=format:", "HEAD").split("\n").filter(Boolean), ["src/x.mjs"]);
});

test("commit del drift rifiutato dall'hook: tests_failed, nessun riavvio, contenuto pronto per il retry", async () => {
  const repo = newRepo("drift-hook");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "x.mjs"), "export const x = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  const hook = path.join(repo, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, "#!/bin/sh\necho 'hook rifiuta' >&2\nexit 1\n");
  fs.chmodSync(hook, 0o755);
  let restarted = false;
  const events = [];
  const pending = state({ phase: "pending", taskId: "t13", from: base, commit: base, files: ["src/x.mjs"], attempts: 0 });
  const next = await selfUpdate.execute(pending, {
    root: repo,
    suite: () => {
      fs.writeFileSync(path.join(repo, "src", "x.mjs"), "export const x = 2;\n");
      return { status: "passed" };
    },
    restart: async () => { restarted = true; },
    notify: (s, text) => events.push([s.phase, text]),
  });
  assert.equal(next.phase, "tests_failed");
  assert.match(next.reason, /commit/);
  assert.equal(restarted, false, "nessun riavvio senza commit del drift");
  assert.equal(events.at(-1)[0], "tests_failed");
  assert.match(events.at(-1)[1], /yano update retry/);
  assert.equal(git(repo, "rev-parse", "HEAD"), base, "nessun commit creato");
  assert.equal(fs.readFileSync(path.join(repo, "src", "x.mjs"), "utf8"), "export const x = 2;\n", "il contenuto resta per il retry");

  // Rimosso l'hook, il retry committa lo stesso contenuto e prosegue.
  fs.rmSync(hook, { force: true });
  const retried = await selfUpdate.execute(selfUpdate.retry(selfUpdate.load()), { root: repo, suite: () => ({ status: "passed" }), restart: async () => {} });
  assert.equal(retried.phase, "restarting");
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.notEqual(git(repo, "rev-parse", "HEAD"), base);
});

test("un controllo stale dopo il riavvio vale come guasto: rollback, non idle", async () => {
  const repo = newRepo("stale");
  const from = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "a.txt"), "nuovo\n");
  git(repo, "commit", "-am", "nuovo");
  const restarting = state({ phase: "restarting", from, commit: git(repo, "rev-parse", "HEAD"), attempts: 0, lastGood: { commit: from, at: new Date().toISOString() } });
  // Il gateway risponde ma sul commit vecchio: i vitali sono verdi, il servizio è stale.
  const health = async () => [{ name: "herdr", ok: true }, { name: "gateway", ok: false, stale: true, detail: "gira 1111111, atteso 2222222" }];
  const next = await selfUpdate.settle(restarting, { root: repo, health, restart: async () => {}, waitMs: 0 });
  assert.equal(next.phase, "restarting");
  assert.equal(next.attempts, 1);
  assert.match(next.reason, /gateway.*gira 1111111/);
  assert.equal(git(repo, "rev-parse", "HEAD"), from, "tornato al commit sano");
});

test("suite dell'aggiornamento: i test caduti si rieseguono da soli; se passano è verde con i nomi instabili", async () => {
  const { failedNames, filesFor, retryFlaky } = await import("../src/selfupdate.mjs");
  const { default: fs } = await import("node:fs");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flaky-"));
  fs.mkdirSync(path.join(root, "test"));
  fs.writeFileSync(path.join(root, "test", "a.test.mjs"), 'test("ripresa rifiutata se occupato", () => {});\n');
  const errors = "✔ altro (1ms)\n✖ failing tests:\n\ntest at test/a.test.mjs:1:1\n✖ ripresa rifiutata se occupato (51855.2ms)\n";
  assert.deepEqual(failedNames(errors), ["ripresa rifiutata se occupato"]);
  assert.deepEqual(filesFor(root, ["ripresa rifiutata se occupato"]), ["test/a.test.mjs"]);
  const red = { status: "failed", errors };
  let ran = null;
  const ok = await retryFlaky(root, red, { run: async (dir, files) => { ran = files; return { status: "passed", durationMs: 5 }; } });
  assert.equal(ok.status, "passed");
  assert.deepEqual(ok.flaky, ["ripresa rifiutata se occupato"]);
  assert.ok(ran.includes("test/a.test.mjs"));
  const still = await retryFlaky(root, red, { run: async () => ({ status: "failed" }) });
  assert.equal(still.status, "failed");
  assert.equal((await retryFlaky(root, { status: "failed", errors: "✖ failing tests:\n✖ check:git-senza-segreti\n" }, { run: async () => ({ status: "passed" }) })).status, "failed", "i controlli non si riprovano");
  assert.equal((await retryFlaky(root, { status: "failed", errors: "✖ failing tests:\n✖ test mai visto (1ms)\n" }, { run: async () => ({ status: "passed" }) })).status, "failed", "nome non trovato: resta rosso");
});
