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
    const r = ensureReport({ root: dir, dir });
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
    const { report } = ensureReport({ root: dir, dir });
    assert.equal(report.status, "failed");
    assert.equal(report.exitCode, 1);
    assert.ok(report.counts.fail > 0);
    assert.match(report.errors, /errore completo: atteso 1, ricevuto 2/);
  });
});

test("script assente: not_run, mai passed", () => {
  const dir = project("none", null);
  withCmd(null, () => {
    const { report } = ensureReport({ root: dir, dir });
    assert.equal(report.status, "not_run");
    assert.equal(report.exitCode, null);
    assert.equal(report.counts, null);
  });
});

test("oltre il limite: timeout, processo ucciso", () => {
  const dir = project("slow", "node suite.mjs slow");
  suite(dir);
  withCmd("node suite.mjs slow", () => {
    const report = runSuite(dir, { timeoutMs: 300 });
    assert.equal(report.status, "timeout");
    assert.equal(report.exitCode, null);
  });
});

test("conteggi solo quando l'uscita li dice: altrimenti null", () => {
  const dir = project("quiet", "node suite.mjs quiet");
  suite(dir);
  withCmd("node suite.mjs quiet", () => {
    const report = runSuite(dir);
    assert.equal(report.status, "passed");
    assert.equal(report.counts, null);
  });
});

test("stesso commit: stesso rapporto, la suite parte una volta; commit nuovo = nuovo rapporto", () => {
  const dir = project("cache", "node suite.mjs ok");
  const counter = path.join(tmp, "cache-runs");
  suite(dir, { counter });
  withCmd("node suite.mjs ok", () => {
    const first = ensureReport({ root: dir, dir });
    assert.equal(first.cached, false);
    const again = ensureReport({ root: dir, dir });
    assert.equal(again.cached, true);
    assert.deepEqual(again.report, first.report);
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
    fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "fix");
    const third = ensureReport({ root: dir, dir });
    assert.equal(third.cached, false);
    assert.equal(third.report.commit, head(dir));
    assert.notEqual(third.report.commit, first.report.commit);
    assert.equal(fs.readFileSync(counter, "utf8"), "xx");
    assert.equal(fs.readdirSync(path.join(dir, ".yano", "tests")).length, 2);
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
    const report = runSuite(dir, { timeoutMs: 5000 });
    assert.equal(report.status, "failed", "solo il limite di tempo produce timeout");
    assert.equal(report.exitCode, null);
  });
});
