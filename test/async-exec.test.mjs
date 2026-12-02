// Esecuzione asincrona: le chiamate lunghe non fermano il loop. `run` restituisce risultati
// (anche un'uscita ≠ 0 è un risultato), `runOrThrow` alza con gli stessi campi di execFileSync.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { run, runOrThrow } from "../src/child.mjs";

const node = (code) => [process.execPath, ["-e", code]];

test("run: stdout e stderr separati, uscita 0", async () => {
  const r = await run(...node("process.stdout.write('fuori'); process.stderr.write('dentro')"));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "fuori");
  assert.equal(r.stderr, "dentro");
  assert.equal(r.error, null);
});

test("run: uscita ≠ 0 è un risultato, non un'eccezione", async () => {
  const r = await run(...node("process.stdout.write('rosso'); process.exit(1)"));
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "rosso");
  assert.equal(r.error, null);
});

test("run: ENOENT arriva come error.code", async () => {
  const r = await run("yano-comando-inesistente", []);
  assert.equal(r.error?.code, "ENOENT");
  assert.notEqual(r.status, 0);
});

test("run: timeout uccide e segnala ETIMEDOUT", async () => {
  const r = await run(...node("setTimeout(() => {}, 5000)"), { timeout: 200, killSignal: "SIGTERM" });
  assert.equal(r.error?.code, "ETIMEDOUT");
  assert.equal(r.status, null);
});

test("runOrThrow: eccezione con status, stdout e stderr", async () => {
  await assert.rejects(
    runOrThrow(...node("process.stdout.write('parziale'); process.stderr.write('errore'); process.exit(3)")),
    (err) => {
      assert.equal(err.status, 3);
      assert.equal(err.stdout, "parziale");
      assert.equal(err.stderr, "errore");
      return true;
    },
  );
  assert.equal(await runOrThrow(...node("process.stdout.write('ok')")), "ok");
});

test("run: input scrive stdin, anche binario", async () => {
  const r = await run(...node("process.stdin.pipe(process.stdout)"), { input: "ciao" });
  assert.equal(r.stdout, "ciao");
  const raw = await run(...node("process.stdin.pipe(process.stdout)"), { input: Buffer.from([0, 1, 2]), encoding: null });
  assert.deepEqual([...raw.stdout], [0, 1, 2]);
});

test("run: stdio inherit non raccoglie l'uscita ma riporta l'esito", async () => {
  const r = await run(...node("process.stdout.write('nascosto')"), { stdio: "inherit" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("run: maxBuffer tronca e lo dichiara", async () => {
  const r = await run(...node("process.stdout.write('x'.repeat(4096))"), { maxBuffer: 100 });
  assert.equal(r.stdout.length, 0);
  assert.equal(r.truncated, true);
});

test("il loop resta libero mentre un figlio lento lavora", async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 25);
  try {
    const r = await run(...node("setTimeout(() => process.stdout.write('fatto'), 600)"));
    assert.equal(r.stdout, "fatto");
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 10, `tick durante l'attesa: ${ticks}`);
});

test("ensureReport aspetta la suite senza bloccare il loop e la suite rossa resta un risultato", async () => {
  const { ensureReport } = await import("../src/tests.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-async-"));
  const dir = path.join(tmp, "progetto");
  fs.mkdirSync(dir);
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "p", version: "0.0.0", scripts: { test: "node suite.mjs" } }));
  fs.writeFileSync(path.join(dir, "suite.mjs"), "setTimeout(() => { console.log('# pass 1\\n# fail 0'); }, 600);\n");
  git("add", "-A");
  git("commit", "-m", "init");

  let ticks = 0;
  const timer = setInterval(() => ticks++, 25);
  let out;
  try {
    out = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
  } finally {
    clearInterval(timer);
  }
  assert.equal(out.report.status, "passed");
  assert.ok(fs.existsSync(out.file), "il rapporto è scritto su file");
  assert.ok(ticks >= 10, `tick durante la suite: ${ticks}`);

  // Suite rossa: esce 1, il rapporto dice failed senza eccezioni.
  fs.rmSync(path.join(dir, ".yano"), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, "suite.mjs"), "console.log('# pass 0\\n# fail 1'); process.exit(1);\n");
  git("add", "-A");
  git("commit", "-m", "rossa");
  const red = await ensureReport({ projectRoot: dir, suiteDir: dir, sandbox: false });
  assert.equal(red.report.status, "failed");
  assert.equal(red.report.exitCode, 1);
});
