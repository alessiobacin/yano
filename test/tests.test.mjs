// La suite la esegue il motore una volta per commit: comando, esito, conteggi e cache.
// Progetti finti in cartelle temporanee: mai ~/.yano né ~/.ssh reali.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-tests-"));
const { suiteCommand, runSuite, ensureReport, reportPath, readReport, timeoutMs } = await import("../src/tests.mjs");

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
const head = (dir) => git(dir, "rev-parse", "HEAD").trim();

const project = (name, script) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", ...(script ? { scripts: { test: script } } : {}) }));
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  return dir;
};

// Comando della suite: YANO_TESTS_CMD vince, l'ambiente vero si ripristina sempre.
const withCmd = async (cmd, fn) => {
  const old = process.env.YANO_TESTS_CMD;
  if (cmd) process.env.YANO_TESTS_CMD = cmd;
  else delete process.env.YANO_TESTS_CMD;
  try {
    return await fn();
  } finally {
    if (old === undefined) delete process.env.YANO_TESTS_CMD;
    else process.env.YANO_TESTS_CMD = old;
  }
};

// Suite finta: contatore delle esecuzioni e uscita scelta dal test.
const suite = (dir, { counter } = {}) => {
  const counterLine = counter ? `fs.appendFileSync(${JSON.stringify(counter)}, "x");\n` : "";
  fs.writeFileSync(
    path.join(dir, "suite.mjs"),
    `import fs from "node:fs";
${counterLine}const mode = process.argv[2] ?? "ok";
if (mode === "slow") setTimeout(() => process.exit(0), 15000);
else if (mode === "fail") {
  console.log("# pass 2\\n# fail 1\\nerrore completo: atteso 1, ricevuto 2");
  process.exit(1);
} else if (mode === "quiet") console.log("fatto");
else console.log("# pass 3\\n# fail 0");
`,
  );
  return path.join(dir, "suite.mjs");
};

test("comando: YANO_TESTS_CMD vince, altrimenti lo script test di package.json", async () => {
  const dir = project("cmd", "node -e 0");
  await withCmd(null, () => assert.deepEqual(suiteCommand(dir), ["npm", "test", "--silent"]));
  await withCmd("node suite.mjs --x", () => assert.deepEqual(suiteCommand(dir), ["node", "suite.mjs", "--x"]));
  const none = project("noscript", null);
  await withCmd(null, () => assert.equal(suiteCommand(none), null));
});

test("limite di tempo: 10 minuti di default, YANO_TESTS_TIMEOUT_MS lo cambia", async () => {
  const old = process.env.YANO_TESTS_TIMEOUT_MS;
  delete process.env.YANO_TESTS_TIMEOUT_MS;
  assert.equal(timeoutMs(), 600_000);
  process.env.YANO_TESTS_TIMEOUT_MS = "1234";
  assert.equal(timeoutMs(), 1234);
  if (old === undefined) delete process.env.YANO_TESTS_TIMEOUT_MS;
  else process.env.YANO_TESTS_TIMEOUT_MS = old;
});

test("verde: passed, conteggi dall'uscita, rapporto per commit dentro .yano", async () => {
  const dir = project("green", "node suite.mjs ok");
  suite(dir);
  await withCmd("node suite.mjs ok", async () => {
    const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(r.cached, false);
    assert.equal(r.report.commit, head(dir));
    assert.equal(r.report.status, "passed");
    assert.equal(r.report.exitCode, 0);
    assert.deepEqual(r.report.counts, { pass: 3, fail: 0 });
    assert.equal(r.report.command, "node suite.mjs ok");
    assert.ok(r.report.durationMs >= 0);
    assert.equal(r.file, reportPath(dir, head(dir)));
    assert.equal(fs.existsSync(r.file), true);
    assert.deepEqual(readReport(dir, head(dir)), r.report);
  });
});

test("rosso: failed con gli errori completi e counts.fail", async () => {
  const dir = project("red", "node suite.mjs fail");
  suite(dir);
  await withCmd("node suite.mjs fail", async () => {
    const { report } = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(report.status, "failed");
    assert.equal(report.exitCode, 1);
    assert.ok(report.counts.fail > 0);
    assert.match(report.errors, /errore completo: atteso 1, ricevuto 2/);
  });
});

test("script assente: not_run, mai passed", async () => {
  const dir = project("none", null);
  await withCmd(null, async () => {
    const { report } = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(report.status, "not_run");
    assert.equal(report.exitCode, null);
    assert.equal(report.counts, null);
  });
});

test("oltre il limite: timeout, processo ucciso", async () => {
  const dir = project("slow", "node suite.mjs slow");
  suite(dir);
  await withCmd("node suite.mjs slow", async () => {
    const report = await runSuite(dir, { timeoutMs: 300, sandbox: false });
    assert.equal(report.status, "timeout");
    assert.equal(report.exitCode, null);
  });
});

test("conteggi solo quando l'uscita li dice: altrimenti null", async () => {
  const dir = project("quiet", "node suite.mjs quiet");
  suite(dir);
  await withCmd("node suite.mjs quiet", async () => {
    const report = await runSuite(dir, { sandbox: false });
    assert.equal(report.status, "passed");
    assert.equal(report.counts, null);
  });
});

test("stesso commit: stesso rapporto, la suite parte una volta; commit nuovo = nuovo rapporto", async () => {
  const dir = project("cache", "node suite.mjs ok");
  const counter = path.join(tmp, "cache-runs");
  suite(dir, { counter });
  await withCmd("node suite.mjs ok", async () => {
    const first = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(first.cached, false);
    const again = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(again.cached, true);
    assert.deepEqual(again.report, first.report);
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
    fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "fix");
    const third = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(third.cached, false);
    assert.equal(third.report.commit, head(dir));
    assert.notEqual(third.report.commit, first.report.commit);
    assert.equal(fs.readFileSync(counter, "utf8"), "xx");
    assert.equal(fs.readdirSync(path.join(dir, ".yano", "tests")).length, 2);
  });
});

test("retry esplicito: un rapporto rosso in cache non si riusa, le altre chiamate sì", async () => {
  const dir = project("cache-retry", "node suite.mjs fail");
  const counter = path.join(tmp, "cache-retry-runs");
  suite(dir, { counter });
  await withCmd("node suite.mjs fail", async () => {
    const first = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(first.report.status, "failed");
    assert.equal(first.cached, false);
    // Le altre chiamate non cambiano: il rapporto resta in cache com'era prima di questa correzione.
    assert.equal((await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false })).cached, true);
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
    // Retry esplicito sullo stesso commit: la suite riesegue e il verdetto è quello nuovo.
    const retried = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, reuseFailed: false });
    assert.equal(retried.cached, false, "il verdetto rosso non si riusa: la suite è rieseguita");
    assert.equal(retried.report.status, "failed");
    assert.equal(fs.readFileSync(counter, "utf8"), "xx", "la suite è partita due volte");
  });
  // Stesso commit, esito nuovo verde (l'ambiente o le dipendenze sono state corrette): si esce dal rosso.
  await withCmd("node suite.mjs ok", async () => {
    const green = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, reuseFailed: false });
    assert.equal(green.cached, false);
    assert.equal(green.report.status, "passed");
    assert.equal(fs.readFileSync(counter, "utf8"), "xxx");
    // Il verde invece si riusa, anche al tentativo successivo.
    assert.equal((await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, reuseFailed: false })).cached, true);
    assert.equal(fs.readFileSync(counter, "utf8"), "xxx");
  });
});

test("pacchetto per il container: il diff si legge dove sta il worktree (CLI --pack)", () => {
  const dir = project("pack", "node suite.mjs ok");
  suite(dir);
  fs.writeFileSync(path.join(dir, "nuovo.js"), "export const nuovo = 1;\n");
  const bin = fileURLToPath(new URL("../src/tests.mjs", import.meta.url));
  const r = spawnSync(process.execPath, [bin, dir, "main", "--pack"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const pack = JSON.parse(r.stdout);
  assert.equal(pack.commit, head(dir));
  assert.match(pack.files, /nuovo\.js/);
  assert.match(pack.diff, /\+export const nuovo = 1;/);
});

test("ucciso da un segnale (non dal limite) è failed, non timeout", async () => {
  const dir = project("signal", "node suite.mjs signal");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `process.kill(process.pid, "SIGTERM");\n`);
  await withCmd("node suite.mjs signal", async () => {
    const report = await runSuite(dir, { timeoutMs: 5000, sandbox: false });
    assert.equal(report.status, "failed", "solo il limite di tempo produce timeout");
    assert.equal(report.exitCode, null);
  });
});

// La suite del progetto è codice non fidato: non deve poter leggere i segreti del motore.
const withEnv = async (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

// Nomi e valori finti costruiti a runtime: nei sorgenti non resta nessuna stringa che somigli a
// una credenziale, quindi nessuna credenziale vera e nessun falso positivo dello scanner.
const NOME = (...p) => p.join("_");
const VALORE = (...p) => p.join("-");
const MARKER_NAME = NOME("POC", "SECRET", "MARKER");
const MARKER = VALORE("segreto", "motore", "123");
const SEGRETI = {
  [NOME("LLMPROXY", "API", "KEY")]: VALORE("chiave", "finta", "123"),
  [NOME("YANO", "MQTT", "PASSWORD")]: VALORE("password", "finta", "123"),
  [NOME("YANO", "TEAM", "TOKEN")]: VALORE("token", "finto", "123"),
  [MARKER_NAME]: MARKER,
};

test("la suite non eredita l'ambiente del motore, ma ha PATH/HOME e le YANO_TESTS_*", async () => {
  const dir = project("env", "node suite.mjs env");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log(JSON.stringify(process.env));\n`);
  const prova = NOME("YANO", "TESTS", "PROVA");
  await withEnv({ ...SEGRETI, [prova]: "passa" }, async () => {
    await withCmd("node suite.mjs env", async () => {
      const report = await runSuite(dir, { sandbox: false });
      assert.equal(report.status, "passed");
      const seen = JSON.parse(report.errors.trim());
      for (const [nome, valore] of Object.entries(SEGRETI)) {
        assert.equal(seen[nome], undefined, `${nome} non deve arrivare alla suite`);
        assert.equal(report.errors.includes(valore), false, `il valore di ${nome} non deve finire nel rapporto`);
      }
      assert.ok(seen.PATH, "PATH resta disponibile");
      assert.ok(seen.HOME, "HOME resta disponibile");
      assert.equal(seen[prova], "passa");
    });
  });
});

test("un valore sensibile noto viene redatto anche se la suite lo stampa", async () => {
  const dir = project("redact", "node suite.mjs stampa");
  // Il valore è scritto nel codice, non letto dall'ambiente: prova la seconda barriera.
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log("prima ${MARKER} dopo");\nprocess.exit(1);\n`);
  await withEnv({ [MARKER_NAME]: MARKER }, async () => {
    await withCmd("node suite.mjs stampa", async () => {
      const { report, file } = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
      assert.equal(report.status, "failed");
      assert.equal(report.errors.includes(MARKER), false);
      assert.match(report.errors, /prima \[REDACTED\] dopo/);
      assert.equal(fs.readFileSync(file, "utf8").includes(MARKER), false);
    });
  });
});

test("anche un rapporto vecchio in cache viene ripulito prima di riusarlo", async () => {
  const dir = project("cache-redact", "node suite.mjs ok");
  suite(dir);
  await withCmd("node suite.mjs ok", async () => {
    const file = reportPath(dir, head(dir));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, commit: head(dir), command: "node suite.mjs ok", status: "failed", exitCode: 1, durationMs: 1, counts: null, errors: `vecchio ${MARKER}`, truncated: false }));
    await withEnv({ [MARKER_NAME]: MARKER }, async () => {
      const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
      assert.equal(r.cached, true);
      assert.equal(r.report.errors.includes(MARKER), false);
      assert.match(r.report.errors, /\[REDACTED\]/);
    });
  });
});

test("la suite eredita il TMPDIR che le passa il motore, e nient'altro di segreto", async () => {
  const dir = project("tmpdir", "node suite.mjs env");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log(JSON.stringify({ tmp: process.env.TMPDIR }));\n`);
  const taskTmp = fs.mkdtempSync(path.join(tmp, "task-tmp-"));
  await withCmd("node suite.mjs env", async () => {
    const report = await runSuite(dir, { env: { TMPDIR: taskTmp }, sandbox: false });
    assert.equal(report.status, "passed");
    assert.equal(JSON.parse(report.errors.trim()).tmp, taskTmp, "TMPDIR è quello del task");
  });
});

test("senza yano-checks.json gli script typecheck e lint del progetto sono controlli della suite", async () => {
  const { readChecks } = await import("../src/tests.mjs");
  const fsx = await import("node:fs"); const osx = await import("node:os"); const px = await import("node:path");
  const dir = fsx.mkdtempSync(px.join(osx.tmpdir(), "yano-chk-"));
  fsx.writeFileSync(px.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test", typecheck: "tsc --noEmit", lint: "" } }));
  const r = readChecks(dir);
  assert.equal(r.error, null);
  assert.deepEqual(r.checks.map((c) => [c.id, c.command.join(" ")]), [["typecheck", "npm run --silent typecheck"]]);
  fsx.writeFileSync(px.join(dir, "yano-checks.json"), JSON.stringify({ checks: [{ id: "x", command: "node x.mjs" }] }));
  assert.deepEqual(readChecks(dir).checks.map((c) => c.id), ["x"], "il file del progetto prevale");
  fsx.rmSync(dir, { recursive: true, force: true });
});

test("prove dichiarate con run esterno e rapporto altrove: il worktree può non esistere sul Mac (task in container)", async () => {
  const { runDeclared } = await import("../src/tests.mjs");
  const fsx = await import("node:fs"); const osx = await import("node:os"); const px = await import("node:path");
  const out = fsx.mkdtempSync(px.join(osx.tmpdir(), "yano-proof-"));
  const seen = [];
  const r = await runDeclared("/work/tasks/t9", [{ step: "backend", command: "node --test test/a.test.mjs", expected: "tutti i test passano" }], {
    run: async (o) => { seen.push(o.cwd); return { status: 0, stdout: "ok", stderr: "" }; }, reportDir: out,
  });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(seen, ["/work/tasks/t9"]);
  assert.ok(fsx.existsSync(px.join(out, ".yano", "tests", "declared.json")));
  fsx.rmSync(out, { recursive: true, force: true });
});

test("withChecks: l'esito dei controlli fallito sopravvive anche se la suite riempie il tetto", async () => {
  const { withChecks } = await import("../src/tests.mjs");
  const big = "✔ ok\n".repeat(30000);
  const r = withChecks({ status: "passed", errors: big }, [{ id: "ok1", ok: true, output: "" }, { id: "rosso", ok: false, output: "perché è rosso: ENV" }]);
  assert.equal(r.status, "failed");
  assert.ok(r.errors.length <= 64 * 1024);
  assert.match(r.errors, /✖ check:rosso/);
  assert.match(r.errors, /perché è rosso: ENV/);
});

test("scrubbed: i controlli node --test usano il preload del progetto, una sola volta", async () => {
  const { scrubbed } = await import("../src/tests.mjs");
  const d = fs.mkdtempSync(path.join(tmp, "scrub-"));
  const cmd = ["env", "-u", "X", "node", "--test", "test/a.test.mjs"];
  assert.deepEqual(scrubbed(cmd, d), cmd, "senza preload nel progetto non cambia");
  fs.mkdirSync(path.join(d, "test"));
  fs.writeFileSync(path.join(d, "test", "scrub-env.mjs"), "");
  assert.deepEqual(scrubbed(cmd, d), ["env", "-u", "X", "node", "--import", "./test/scrub-env.mjs", "--test", "test/a.test.mjs"]);
  assert.deepEqual(scrubbed(scrubbed(cmd, d), d), scrubbed(cmd, d));
  assert.deepEqual(scrubbed(["npm", "run", "lint"], d), ["npm", "run", "lint"]);
});
