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
const withCmd = (cmd, fn) => {
  const old = process.env.YANO_TESTS_CMD;
  if (cmd) process.env.YANO_TESTS_CMD = cmd;
  else delete process.env.YANO_TESTS_CMD;
  try {
    return fn();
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

test("comando: YANO_TESTS_CMD vince, altrimenti lo script test di package.json", () => {
  const dir = project("cmd", "node -e 0");
  withCmd(null, () => assert.deepEqual(suiteCommand(dir), ["npm", "test", "--silent"]));
  withCmd("node suite.mjs --x", () => assert.deepEqual(suiteCommand(dir), ["node", "suite.mjs", "--x"]));
  const none = project("noscript", null);
  withCmd(null, () => assert.equal(suiteCommand(none), null));
});

test("limite di tempo: 10 minuti di default, YANO_TESTS_TIMEOUT_MS lo cambia", () => {
  const old = process.env.YANO_TESTS_TIMEOUT_MS;
  delete process.env.YANO_TESTS_TIMEOUT_MS;
  assert.equal(timeoutMs(), 600_000);
  process.env.YANO_TESTS_TIMEOUT_MS = "1234";
  assert.equal(timeoutMs(), 1234);
  if (old === undefined) delete process.env.YANO_TESTS_TIMEOUT_MS;
  else process.env.YANO_TESTS_TIMEOUT_MS = old;
});

test("verde: passed, conteggi dall'uscita, rapporto per commit dentro .yano", () => {
  const dir = project("green", "node suite.mjs ok");
  suite(dir);
  withCmd("node suite.mjs ok", () => {
    const r = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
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

test("rosso: failed con gli errori completi e counts.fail", () => {
  const dir = project("red", "node suite.mjs fail");
  suite(dir);
  withCmd("node suite.mjs fail", () => {
    const { report } = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(report.status, "failed");
    assert.equal(report.exitCode, 1);
    assert.ok(report.counts.fail > 0);
    assert.match(report.errors, /errore completo: atteso 1, ricevuto 2/);
  });
});

test("script assente: not_run, mai passed", () => {
  const dir = project("none", null);
  withCmd(null, () => {
    const { report } = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(report.status, "not_run");
    assert.equal(report.exitCode, null);
    assert.equal(report.counts, null);
  });
});

test("oltre il limite: timeout, processo ucciso", () => {
  const dir = project("slow", "node suite.mjs slow");
  suite(dir);
  withCmd("node suite.mjs slow", () => {
    const report = runSuite(dir, { timeoutMs: 300, sandbox: false });
    assert.equal(report.status, "timeout");
    assert.equal(report.exitCode, null);
  });
});

test("conteggi solo quando l'uscita li dice: altrimenti null", () => {
  const dir = project("quiet", "node suite.mjs quiet");
  suite(dir);
  withCmd("node suite.mjs quiet", () => {
    const report = runSuite(dir, { sandbox: false });
    assert.equal(report.status, "passed");
    assert.equal(report.counts, null);
  });
});

test("stesso commit: stesso rapporto, la suite parte una volta; commit nuovo = nuovo rapporto", () => {
  const dir = project("cache", "node suite.mjs ok");
  const counter = path.join(tmp, "cache-runs");
  suite(dir, { counter });
  withCmd("node suite.mjs ok", () => {
    const first = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(first.cached, false);
    const again = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(again.cached, true);
    assert.deepEqual(again.report, first.report);
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
    fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "fix");
    const third = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(third.cached, false);
    assert.equal(third.report.commit, head(dir));
    assert.notEqual(third.report.commit, first.report.commit);
    assert.equal(fs.readFileSync(counter, "utf8"), "xx");
    assert.equal(fs.readdirSync(path.join(dir, ".yano", "tests")).length, 2);
  });
});

test("retry esplicito: un rapporto rosso in cache non si riusa, le altre chiamate sì", () => {
  const dir = project("cache-retry", "node suite.mjs fail");
  const counter = path.join(tmp, "cache-retry-runs");
  suite(dir, { counter });
  withCmd("node suite.mjs fail", () => {
    const first = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(first.report.status, "failed");
    assert.equal(first.cached, false);
    // Le altre chiamate non cambiano: il rapporto resta in cache com'era prima di questa correzione.
    assert.equal(ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false }).cached, true);
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
    // Retry esplicito sullo stesso commit: la suite riesegue e il verdetto è quello nuovo.
    const retried = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, reuseFailed: false });
    assert.equal(retried.cached, false, "il verdetto rosso non si riusa: la suite è rieseguita");
    assert.equal(retried.report.status, "failed");
    assert.equal(fs.readFileSync(counter, "utf8"), "xx", "la suite è partita due volte");
  });
  // Stesso commit, esito nuovo verde (l'ambiente o le dipendenze sono state corrette): si esce dal rosso.
  withCmd("node suite.mjs ok", () => {
    const green = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, reuseFailed: false });
    assert.equal(green.cached, false);
    assert.equal(green.report.status, "passed");
    assert.equal(fs.readFileSync(counter, "utf8"), "xxx");
    // Il verde invece si riusa, anche al tentativo successivo.
    assert.equal(ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, reuseFailed: false }).cached, true);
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

test("ucciso da un segnale (non dal limite) è failed, non timeout", () => {
  const dir = project("signal", "node suite.mjs signal");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `process.kill(process.pid, "SIGTERM");\n`);
  withCmd("node suite.mjs signal", () => {
    const report = runSuite(dir, { timeoutMs: 5000, sandbox: false });
    assert.equal(report.status, "failed", "solo il limite di tempo produce timeout");
    assert.equal(report.exitCode, null);
  });
});

// La suite del progetto è codice non fidato: non deve poter leggere i segreti del motore.
const withEnv = (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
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

test("la suite non eredita l'ambiente del motore, ma ha PATH/HOME e le YANO_TESTS_*", () => {
  const dir = project("env", "node suite.mjs env");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log(JSON.stringify(process.env));\n`);
  const prova = NOME("YANO", "TESTS", "PROVA");
  withEnv({ ...SEGRETI, [prova]: "passa" }, () => {
    withCmd("node suite.mjs env", () => {
      const report = runSuite(dir, { sandbox: false });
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

test("un valore sensibile noto viene redatto anche se la suite lo stampa", () => {
  const dir = project("redact", "node suite.mjs stampa");
  // Il valore è scritto nel codice, non letto dall'ambiente: prova la seconda barriera.
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log("prima ${MARKER} dopo");\nprocess.exit(1);\n`);
  withEnv({ [MARKER_NAME]: MARKER }, () => {
    withCmd("node suite.mjs stampa", () => {
      const { report, file } = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
      assert.equal(report.status, "failed");
      assert.equal(report.errors.includes(MARKER), false);
      assert.match(report.errors, /prima \[REDACTED\] dopo/);
      assert.equal(fs.readFileSync(file, "utf8").includes(MARKER), false);
    });
  });
});

test("anche un rapporto vecchio in cache viene ripulito prima di riusarlo", () => {
  const dir = project("cache-redact", "node suite.mjs ok");
  suite(dir);
  withCmd("node suite.mjs ok", () => {
    const file = reportPath(dir, head(dir));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, commit: head(dir), command: "node suite.mjs ok", status: "failed", exitCode: 1, durationMs: 1, counts: null, errors: `vecchio ${MARKER}`, truncated: false }));
    withEnv({ [MARKER_NAME]: MARKER }, () => {
      const r = ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
      assert.equal(r.cached, true);
      assert.equal(r.report.errors.includes(MARKER), false);
      assert.match(r.report.errors, /\[REDACTED\]/);
    });
  });
});

test("la suite eredita il TMPDIR che le passa il motore, e nient'altro di segreto", () => {
  const dir = project("tmpdir", "node suite.mjs env");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log(JSON.stringify({ tmp: process.env.TMPDIR }));\n`);
  const taskTmp = fs.mkdtempSync(path.join(tmp, "task-tmp-"));
  withCmd("node suite.mjs env", () => {
    const report = runSuite(dir, { env: { TMPDIR: taskTmp }, sandbox: false });
    assert.equal(report.status, "passed");
    assert.equal(JSON.parse(report.errors.trim()).tmp, taskTmp, "TMPDIR è quello del task");
  });
});
