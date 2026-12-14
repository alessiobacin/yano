import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { runSuite, readChecks, failingTests, newFailures } from "../src/tests.mjs";

const repo = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-checks-"));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q"); g("add", "-A"); g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x");
  return dir;
};
const pkg = JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } });

test("yano-checks.json: un controllo rosso rende rossa la suite, con un nome riconoscibile", async () => {
  const dir = repo({
    "package.json": pkg,
    "yano-checks.json": JSON.stringify({ checks: [
      { id: "totale-sconto", command: ["node", "-e", "process.exit(1)"], reason: "il totale non si aggiornava con lo sconto" },
      { id: "sempre-verde", command: "node -e 0" },
    ] }),
  });
  try {
    const r = await runSuite(dir, { sandbox: false });
    assert.equal(r.status, "failed");
    assert.deepEqual(r.checks, [{ id: "totale-sconto", ok: false }, { id: "sempre-verde", ok: true }]);
    assert.deepEqual(failingTests(r.errors), ["check:totale-sconto"]);
    // Lo stesso controllo già rosso sulla base non ferma il merge; uno nuovo sì.
    assert.equal(newFailures(r, r).blocking, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("senza yano-checks.json nulla cambia; un file rotto è un fallimento chiaro", async () => {
  const ok = repo({ "package.json": pkg });
  const bad = repo({ "package.json": pkg, "yano-checks.json": "{ non json" });
  try {
    const r = await runSuite(ok, { sandbox: false });
    assert.equal(r.status, "passed");
    assert.equal(r.checks, undefined);
    const b = await runSuite(bad, { sandbox: false });
    assert.equal(b.status, "failed");
    assert.match(b.errors, /yano-checks\.json non leggibile/);
    assert.match(readChecks(bad).error, /non leggibile/);
    assert.match(readChecks(repo({ "yano-checks.json": JSON.stringify({ checks: [{ id: "x" }] }) })).error, /servono id e command/);
  } finally { fs.rmSync(ok, { recursive: true, force: true }); fs.rmSync(bad, { recursive: true, force: true }); }
});
