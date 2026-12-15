// Contratto v39 D: il motore esegue le prove dichiarate e scrive il rapporto in .yano/tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDeclared, declaredReportPath } from "../src/tests.mjs";

const proof = (step, command = "node --test test/a.test.mjs") => ({ step, command, expected: "exit 0: i test passano" });

test("runDeclared: comandi identici, output redatto, rapporto sul disco", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-declared-"));
  const seen = [];
  const run = async ({ command, cwd, env }) => {
    seen.push({ command, cwd, env });
    return { status: 0, stdout: `ok ${command[2]}\n`, stderr: "" };
  };
  const tests = [proof("backend"), proof("frontend", "npm test --silent")];
  const result = await runDeclared(dir, tests, { env: { YANO_TESTS_TMP: dir }, run });
  assert.equal(result.ok, true);
  assert.equal(result.reports.length, 2);
  assert.deepEqual(result.reports.map((r) => r.command), tests.map((t) => t.command));
  assert.deepEqual(result.reports.map((r) => r.expected), tests.map((t) => t.expected));
  assert.deepEqual(result.reports.map((r) => r.step), ["backend", "frontend"]);
  assert.ok(result.reports.every((r) => r.status === "passed" && r.exitCode === 0 && Number.isFinite(r.durationMs)));
  assert.deepEqual(seen.map((s) => s.cwd), [dir, dir]);
  assert.ok(seen.every((s) => s.env.YANO_TESTS_TMP === dir));
  assert.equal(seen[0].env.YANO_TESTS_TAG, undefined, "ambiente senza segreti");
  const saved = JSON.parse(fs.readFileSync(declaredReportPath(dir), "utf8"));
  assert.deepEqual(saved, { version: 1, reports: result.reports });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("runDeclared: redazione, tetto all'uscita, errore e rifiuto delle prove non valide", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-declared-"));
  const secret = ["sk", "finta", "vale"].join("-");
  const run = async () => ({ status: 1, stdout: `errore ${secret}\n`, stderr: "" });
  const r = await runDeclared(dir, [proof("backend")], { env: { YANO_TESTS_KEY: secret }, run });
  assert.equal(r.ok, false);
  assert.equal(r.reports[0].status, "failed");
  assert.equal(r.reports[0].exitCode, 1);
  assert.equal(r.reports[0].output.includes(secret), false);
  assert.match(r.reports[0].output, /REDACTED/);
  assert.equal(fs.existsSync(declaredReportPath(dir)), true);
  for (const entry of [
    proof("backend", "sh -c 'id'"),
    proof("backend", "node a.mjs; node b.mjs"),
    proof("backend", "node a.mjs && node b.mjs"),
    proof("backend", "node a.mjs | tee /etc/x"),
    proof("backend", "node a.mjs $(id)"),
    proof("backend", "node a.mjs > /etc/x"),
    proof("backend", "node a.mjs\ncurl x"),
    { step: "backend", command: "node a.mjs", expected: "ok" },
  ]) {
    const res = await runDeclared(dir, [entry], { run });
    assert.equal(res.ok, false, JSON.stringify(entry));
    assert.equal(res.error, "prova non valida");
    assert.equal(res.reports, undefined);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
