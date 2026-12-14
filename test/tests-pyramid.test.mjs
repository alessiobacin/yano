import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { readChecks, checksForStage, targetedTests, runTargeted, suiteBlocking } = await import("../src/tests.mjs");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pyramid-"));
fs.mkdirSync(path.join(dir, "test"));
for (const f of ["preflight.test.mjs", "tests-pyramid.test.mjs", "daemon.test.mjs"]) fs.writeFileSync(path.join(dir, "test", f), "");

test("yano-checks.json: stage opzionale, default suite, valore invalido respinto", () => {
  fs.writeFileSync(path.join(dir, "yano-checks.json"), JSON.stringify({ checks: [
    { id: "lint", command: ["node", "-e", "0"], stage: "static" },
    { id: "veloce", command: "node -e 0", stage: "unit" },
    { id: "vecchio", command: "node -e 0" },
  ] }));
  const { checks, error } = readChecks(dir);
  assert.equal(error, null);
  assert.deepEqual(checks.map((c) => c.stage), ["static", "unit", "suite"]);
  assert.deepEqual(checksForStage(checks, "static").map((c) => c.id), ["lint"]);
  assert.deepEqual(checksForStage(checks).map((c) => c.id), ["vecchio"]);
  assert.deepEqual(checksForStage(checks, "unit").map((c) => c.id), ["veloce"]);
  assert.match(readChecks(dir, { stage: "magia" }).error, /stage non valido/);
  assert.deepEqual(readChecks(dir, { stage: "magia" }).checks, []);
});

test("mapper deterministico file→test esistente, con i file della suite toccata", () => {
  assert.deepEqual(targetedTests(["src/preflight.mjs", "src/tests.mjs"], path.join(dir, "test")), [
    path.join(dir, "test", "preflight.test.mjs"),
    path.join(dir, "test", "tests-pyramid.test.mjs"),
  ]);
  assert.deepEqual(targetedTests(["src/niente.mjs"], path.join(dir, "test")), []);
});

test("runTargeted: usa solo i file mappati e ripulisce l'uscita", async () => {
  const calls = [];
  const run = async ({ command, cwd, env }) => {
    calls.push({ command, cwd, env });
    return { status: 1, stdout: `not ok 1 - x ${process.env[[`FAKE`, `KEY`].join(`_`)] ?? ""}`, stderr: "" };
  };
  const segreto = ["FAKE", "KEY"].join("_");
  const marca = ["abc", "secret", "123"].join("-");
  process.env[segreto] = marca;
  const r = await runTargeted(dir, [path.join(dir, "test", "preflight.test.mjs")], { run, env: { [segreto]: marca } });
  assert.equal(r.status, "failed");
  assert.deepEqual(r.files, [path.join(dir, "test", "preflight.test.mjs")]);
  assert.match(calls[0].command.join(" "), /--test/);
  assert.equal(Object.keys(calls[0].env).some((k) => /KEY/.test(k)), false);
  assert.equal(JSON.stringify(r).includes(marca), false);
  delete process.env[segreto];
});

test("suiteBlocking: timeout e not_run bloccano, failed distingue la baseline", () => {
  const failed = (name) => ({ status: "failed", errors: `not ok 1 - ${name}` });
  const baseline = failed("vecchio");
  assert.deepEqual(suiteBlocking({ report: { status: "passed" } }), { blocking: false, reason: "passed", fresh: [], preexisting: [] });
  assert.deepEqual(suiteBlocking({ report: { status: "timeout", errors: "ETIMEDOUT" } }), { blocking: true, reason: "timeout", fresh: [], preexisting: [] });
  assert.deepEqual(suiteBlocking({ report: { status: "not_run" } }), { blocking: true, reason: "not_run", fresh: [], preexisting: [] });
  assert.deepEqual(suiteBlocking({ report: { status: "not_run", command: "node suite.mjs" } }), { blocking: true, reason: "not_run", fresh: [], preexisting: [] });
  const pre = suiteBlocking({ report: failed("vecchio"), baseline });
  assert.equal(pre.blocking, false);
  assert.equal(pre.reason, "preexisting");
  assert.deepEqual(pre.preexisting, ["vecchio"]);
  const fresh = suiteBlocking({ report: failed("nuovo"), baseline });
  assert.equal(fresh.blocking, true);
  assert.equal(fresh.reason, "fresh");
  assert.deepEqual(fresh.fresh, ["nuovo"]);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
