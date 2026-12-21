// Riuse del rapporto di suite: deve parlare del commit corrente ed essere nato nel passo corrente.
// Progetti git finti in /tmp: nessun task o worktree reale.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ensureReport, readReport, reportPath, firstFailure } from "../src/tests.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-ensure-report-"));
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const project = (name) => {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"finto","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  return dir;
};
const withCmd = async (cmd, fn) => {
  const old = process.env.YANO_TESTS_CMD;
  process.env.YANO_TESTS_CMD = cmd;
  try { return await fn(); } finally { if (old === undefined) delete process.env.YANO_TESTS_CMD; else process.env.YANO_TESTS_CMD = old; }
};
const report = (commit, status = "failed") => ({ version: 1, commit, status, exitCode: status === "failed" ? 1 : 0, durationMs: 1, counts: null, errors: status === "failed" ? "not ok 1 - vecchio" : "", command: "node suite.mjs", truncated: false });

// Contatore reale: se il rapporto viene riusato il test lo vede, non basta guardare il verdetto.
test("merge: rapporto di un altro commit non si riusa; la suite riesegue e invalida", async () => {
  const dir = project("stale-sha");
  const counter = path.join(tmp, "stale-sha-runs");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(counter)}, "x");\nconsole.log("# pass 1\\n# fail 0");\n`);
  const sha = git(dir, "rev-parse", "HEAD");
  const file = reportPath(dir, sha);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report("c".repeat(40))) + "\n");
  await withCmd("node suite.mjs", async () => {
    const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, startedAt: Date.now() - 1000 });
    assert.equal(r.cached, false);
    assert.equal(r.invalidated.reason, "commit vecchio");
    assert.equal(r.invalidated.sha, "c".repeat(40));
    assert.equal(r.report.commit, sha);
    assert.equal(r.report.status, "passed");
    assert.equal(fs.readFileSync(counter, "utf8"), "x", "la suite è partita sul commit corrente");
    assert.equal(readReport(dir, sha).status, "passed");
  });
});

test("merge: rapporto del commit corrente ma più vecchio del passo non si riusa", async () => {
  const dir = project("stale-mtime");
  const counter = path.join(tmp, "stale-mtime-runs");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(counter)}, "x");\nconsole.log("# pass 1\\n# fail 0");\n`);
  const sha = git(dir, "rev-parse", "HEAD");
  const file = reportPath(dir, sha);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const past = Math.floor((Date.now() - 10_000) / 1000) * 1000; // secondi interi: certi filesystem montati perdono i millisecondi
  fs.writeFileSync(file, JSON.stringify(report(sha)) + "\n");
  fs.utimesSync(file, past / 1000, past / 1000);
  const startedAt = Date.now();
  await withCmd("node suite.mjs", async () => {
    const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, startedAt });
    assert.equal(r.cached, false);
    assert.equal(r.invalidated.reason, "file non successivo all'inizio del passo");
    assert.ok(r.invalidated.mtimeMs < startedAt && r.invalidated.mtimeMs >= past);
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
    const fresh = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, startedAt });
    assert.equal(fresh.cached, true, "il rapporto appena scritto nel passo si riusa");
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
  });
});

test("merge: rapporto con mtime uguale all'inizio non è dimostrabilmente nuovo", async () => {
  const dir = project("same-mtime");
  const counter = path.join(tmp, "same-mtime-runs");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(counter)}, "x");\nconsole.log("# pass 1\\n# fail 0");\n`);
  const sha = git(dir, "rev-parse", "HEAD");
  const file = reportPath(dir, sha);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report(sha)) + "\n");
  const startedAt = Math.floor(Date.now() / 1000) * 1000;
  fs.utimesSync(file, startedAt / 1000, startedAt / 1000);
  assert.equal(fs.statSync(file).mtimeMs, startedAt);
  await withCmd("node suite.mjs", async () => {
    const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, startedAt });
    assert.equal(r.cached, false, "lo stesso millisecondo non basta per riusare un rapporto vecchio");
    assert.equal(r.invalidated.mtimeMs, startedAt);
    assert.equal(r.report.status, "passed");
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
  });
});

test("dipendenze root mancanti: npm ci nella radice; non basta il broker", async () => {
  const dir = project("root-deps");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "finto", version: "1.0.0", dependencies: { leftpad: "1.0.0" }, devDependencies: { testtool: "1.0.0" } }));
  fs.mkdirSync(path.join(dir, "node_modules", "leftpad"), { recursive: true });
  const order = path.join(tmp, "root-deps-order");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(order)}, "suite\\n");\nconsole.log("# pass 1\\n# fail 0");\n`);
  const bin = path.join(tmp, "fake-root-npm-bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\nprintf 'root %s\\n' "$*" >> ${JSON.stringify(order)}\n`);
  fs.chmodSync(path.join(bin, "npm"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    await withCmd("node suite.mjs", async () => {
      const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
      assert.equal(r.report.status, "passed", r.report.errors);
    });
  } finally { process.env.PATH = oldPath; }
  const lines = fs.readFileSync(order, "utf8").trim().split("\n");
  assert.match(lines[0], /^root ci --legacy-peer-deps/);
  assert.match(lines[0], / --ignore-scripts$/);
  assert.equal(lines.at(-1), "suite");
});

test("npm ci non esegue script del progetto prima della sandbox", async () => {
  const dir = project("npm-scripts");
  const home = fs.mkdtempSync(path.join(tmp, "npm-home-"));
  const marker = ["finto", "home", "marker"].join("-");
  fs.writeFileSync(path.join(home, "marcatore"), marker);
  fs.mkdirSync(path.join(dir, "vendor", "finto-locale"), { recursive: true });
  fs.writeFileSync(path.join(dir, "vendor", "finto-locale", "package.json"), '{"name":"finto-locale","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "finto-isolato", version: "1.0.0", private: true, type: "module",
    scripts: { preinstall: "node preinstall.mjs" },
    dependencies: { "finto-locale": "file:vendor/finto-locale" },
  }));
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({
    name: "finto-isolato", version: "1.0.0", lockfileVersion: 3, requires: true,
    packages: {
      "": { name: "finto-isolato", version: "1.0.0", dependencies: { "finto-locale": "file:vendor/finto-locale" } },
      "node_modules/finto-locale": { resolved: "vendor/finto-locale", link: true },
      "vendor/finto-locale": { name: "finto-locale", version: "1.0.0" },
    },
  }));
  fs.writeFileSync(path.join(dir, "preinstall.mjs"), `import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
fs.writeFileSync(path.join(here, "preinstall-ran"), fs.readFileSync(path.join(process.env.HOME, "marcatore"), "utf8"));
`);
  fs.writeFileSync(path.join(dir, "suite.mjs"), 'console.log("# pass 1\\n# fail 0");\n');
  await withCmd("node suite.mjs", async () => {
    const r = await ensureReport({ projectRoot: dir, suiteDir: dir, env: { HOME: home }, sandbox: false });
    assert.equal(r.report.status, "passed", r.report.errors);
  });
  assert.equal(fs.existsSync(path.join(dir, "node_modules", "finto-locale")), true, "la dipendenza locale è installata");
  assert.equal(fs.existsSync(path.join(dir, "preinstall-ran")), false, "preinstall non deve leggere HOME prima della sandbox");
});

test("dipendenze broker mancanti: npm ci parte in broker/ prima della suite", async () => {
  const dir = project("broker-deps");
  fs.mkdirSync(path.join(dir, "broker"), { recursive: true });
  fs.writeFileSync(path.join(dir, "broker", "package.json"), '{"name":"broker","version":"1.0.0"}\n');
  const order = path.join(tmp, "broker-deps-order");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(order)}, "suite\\n");\nconsole.log("# pass 1\\n# fail 0");\n`);
  const bin = path.join(tmp, "fake-npm-bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\nprintf 'ci %s\\n' "$*" >> ${JSON.stringify(order)}\n`);
  fs.chmodSync(path.join(bin, "npm"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    await withCmd("node suite.mjs", async () => {
      const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
      assert.equal(r.report.status, "passed", r.report.errors);
    });
  } finally { process.env.PATH = oldPath; }
  const lines = fs.readFileSync(order, "utf8").trim().split("\n");
  assert.match(lines[0], /^ci ci(?: |$)/, "npm ci deve precedere la suite");
  assert.match(lines[0], / --ignore-scripts$/);
  assert.equal(lines.at(-1), "suite");
});

test("dipendenze broker già presenti: niente npm ci; installazione rossa non esegue la suite", async () => {
  const dir = project("broker-ready");
  for (const dep of ["aedes", "ssh2", "mqtt"]) fs.mkdirSync(path.join(dir, "broker", "node_modules", dep), { recursive: true });
  fs.writeFileSync(path.join(dir, "broker", "package.json"), '{"name":"broker","version":"1.0.0"}\n');
  const order = path.join(tmp, "broker-ready-order");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(order)}, "suite\\n");\nconsole.log("# pass 1\\n# fail 0");\n`);
  const bin = path.join(tmp, "fake-npm-ready-bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\nprintf 'ci\\n' >> ${JSON.stringify(order)}\nexit 17\n`);
  fs.chmodSync(path.join(bin, "npm"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    await withCmd("node suite.mjs", async () => {
      const ready = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
      assert.equal(ready.report.status, "passed", ready.report.errors);
      assert.equal(fs.readFileSync(order, "utf8"), "suite\n", "con aedes/ssh2/mqtt presenti non si reinstalla");
      fs.rmSync(path.join(dir, "broker", "node_modules", "mqtt"), { recursive: true });
      const failed = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false, startedAt: Date.now() + 3000 }); // oltre l'arrotondamento dei secondi del filesystem
      assert.equal(failed.report.status, "failed");
      assert.equal(failed.report.exitCode, 17);
      assert.match(failed.report.errors, /npm ci/);
      assert.equal(fs.readFileSync(order, "utf8"), "suite\nci\n", "suite non rieseguita dopo npm ci rosso");
    });
  } finally { process.env.PATH = oldPath; }
});

test("primo fallimento: la ricerca sul testo completo sopravvive al troncamento", async () => {
  const dir = project("truncated-failure");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log("x".repeat(70 * 1024));
console.log("not ok 3 - test/foo.test.mjs > nome rosso # duration_ms=123\\nEADDRINUSE");
console.log("x".repeat(70 * 1024));
console.log("riepilogo in coda: 1 fallimento");
// exitCode e non exit(): 140 KB su stdout in pipe non sono ancora scaricati e la coda si perde.
process.exitCode = 1;
`);
  await withCmd("node suite.mjs", async () => {
    const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
    assert.equal(r.report.truncated, true);
    assert.equal(r.report.errors.includes("nome rosso"), false);
    assert.match(r.report.errors, /riepilogo in coda/);
    assert.deepEqual(firstFailure(r.report), { file: "test/foo.test.mjs", name: "nome rosso", durationMs: 123, exitCode: 1, flags: ["EADDRINUSE"] });
    assert.deepEqual(firstFailure(readReport(dir, r.report.commit)), firstFailure(r.report));
  });
});

test("primo fallimento: file, nome, durata, uscita e soli segnali presenti", () => {
  const errors = `not ok 3 - test/foo.test.mjs > nome rosso # duration_ms=123
not ok 4 - test/bar.test.mjs > altro
ETIMEDOUT during connect EADDRINUSE`;
  const f = firstFailure({ errors, status: "failed", exitCode: 7 });
  assert.deepEqual(f, { file: "test/foo.test.mjs", name: "nome rosso", durationMs: 123, exitCode: 7, flags: ["ETIMEDOUT", "EADDRINUSE"] });
  assert.equal(firstFailure({ errors: "", status: "failed", exitCode: 1 }).name, null);
  const jest = firstFailure({ errors: "  ✖ test/baz.test.mjs > rosso (2.5s)", exitCode: 1 });
  assert.deepEqual(jest, { file: "test/baz.test.mjs", name: "rosso", durationMs: 2500, exitCode: 1, flags: [] });
  assert.equal(firstFailure({ errors: "✖ rosso (1s)", exitCode: null }).file, null);
  assert.deepEqual(firstFailure({ errors: "✖ rosso", exitCode: null, errorCode: "EADDRINUSE", signal: "SIGKILL" }).flags, ["EADDRINUSE", "SIGKILL"]);
  assert.deepEqual(firstFailure({ errors: "✖ rosso", status: "timeout", errorCode: "ETIMEDOUT" }).flags, ["ETIMEDOUT"]);
});

test("npm ci rosso per EACCES: node_modules altrui spostato da parte e reinstallazione una volta", async () => {
  const dir = project("broker-eacces");
  const nm = path.join(dir, "broker", "node_modules");
  fs.mkdirSync(path.join(nm, "ssh2"), { recursive: true });
  fs.writeFileSync(path.join(dir, "broker", "package.json"), '{"name":"broker","version":"1.0.0"}\n');
  const order = path.join(tmp, "broker-eacces-order");
  fs.writeFileSync(path.join(dir, "suite.mjs"), `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(order)}, "suite\\n");\nconsole.log("# pass 1\\n# fail 0");\n`);
  const bin = path.join(tmp, "fake-npm-eacces-bin");
  fs.mkdirSync(bin, { recursive: true });
  // Primo giro: node_modules presente -> EACCES. Dopo lo spostamento non c'è più e l'installazione riesce.
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\nprintf 'ci\\n' >> ${JSON.stringify(order)}\nif [ -d node_modules ]; then echo "npm error code EACCES" >&2; exit 243; fi\nmkdir -p node_modules/aedes node_modules/ssh2 node_modules/mqtt\n`);
  fs.chmodSync(path.join(bin, "npm"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    await withCmd("node suite.mjs", async () => {
      const r = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
      assert.equal(r.report.status, "passed", r.report.errors);
    });
  } finally { process.env.PATH = oldPath; }
  assert.equal(fs.readFileSync(order, "utf8"), "ci\nci\nsuite\n");
  assert.equal(fs.existsSync(path.join(nm, "mqtt")), true);
});
