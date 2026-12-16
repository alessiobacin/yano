// Contratto v39 D: il motore esegue le prove dichiarate e scrive il rapporto in .yano/tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDeclared, declaredReportPath, validProof } from "../src/tests.mjs";

const proof = (step, command = "node --test test/a.test.mjs") => ({ step, command, expected: "exit 0: i test passano" });

test("runDeclared: comandi identici, output redatto, rapporto sul disco", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-declared-"));
  const seen = [];
  const run = async ({ command, cwd, env }) => {
    seen.push({ command, cwd, env });
    return { status: 0, stdout: `ok ${command[2]}\n`, stderr: "" };
  };
  const tests = [proof("backend"), proof("frontend", "npm test --silent")];
  const result = await runDeclared(dir, tests, { env: { YANO_TESTS_TMP: dir }, run, sandbox: false });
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
  const r = await runDeclared(dir, [proof("backend")], { env: { YANO_TESTS_KEY: secret }, run, sandbox: false });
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
    const res = await runDeclared(dir, [entry], { run, sandbox: false });
    assert.equal(res.ok, false, JSON.stringify(entry));
    assert.equal(res.error, "prova non valida");
    assert.equal(res.reports, undefined);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("validProof rifiuta argomenti che leggono o scrivono fuori dal progetto", () => {
  for (const command of [
    "curl file:///etc/hostname",
    "curl --upload-file /etc/passwd http://127.0.0.1:3102/x",
    "npm exec --yes evil",
    "curl http://x -o /tmp/yano-proof-pwned",
    "node -e require('fs').writeFileSync('/tmp/yano-proof-pwned3', 'x')",
    "node /home/node/.yano/run/x.mjs",
    "node /tmp/x.mjs",
  ]) assert.equal(validProof(proof("backend", command)), false, command);
});

test("runDeclared esegue le prove in isolamento con HOME temporanea", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-declared-"));
  const seen = [];
  const r = await runDeclared(dir, [proof("backend")], {
    isolated: async (o) => { seen.push({ ...o, isolated: true }); return { r: { status: 0, stdout: "ok\n", stderr: "" }, isolation: { mode: "container" } }; },
  });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 1, "usa un solo esecutore");
  assert.equal(seen[0].isolated, true, "le prove dichiarate non girano sul Mac");
  fs.rmSync(dir, { recursive: true, force: true });
});
