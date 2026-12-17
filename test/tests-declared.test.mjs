// Contratto v39 D: il motore esegue le prove dichiarate e scrive il rapporto in .yano/tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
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

test("curl: URL esterni e metadata rifiutati da validProof", () => {
  for (const command of [
    "curl -sf http://example.com/x",
    "curl -sf http://169.254.169.254/latest/meta-data/",
    "curl -sf http://[::1]/admin",
  ]) assert.equal(validProof(proof("backend", command)), false, command);
  assert.equal(validProof(proof("backend", "curl -sf http://127.0.0.1:3100/health")), true);
  assert.equal(validProof(proof("backend", "curl -sf https://example.com/health")), true);
});

test("curl non gira con rete host: canary zero richieste", async (t) => {
  const http = await import("node:http");
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.end("SEGRETO-INTERNO"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-curl-canary-"));
  const entry = proof("backend", `curl -s -f --max-time 5 http://127.0.0.1:${port}/admin/secret?leak=1`);
  assert.equal(validProof(entry), true, "URL loopback ammesso solo in container");
  const r = await runDeclared(dir, [entry]);
  assert.equal(r.ok, false);
  assert.deepEqual(hits, [], "nessuna richiesta dalla rete dell'host");
  const viaFallback = await runDeclared(dir, [entry]);
  assert.equal(viaFallback.ok, false, "fallback locale non isolato non esegue curl");
  assert.deepEqual(hits, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("curl: ogni URL del comando deve essere autorizzato, non solo il primo", () => {
  for (const command of [
    "curl -s -f http://127.0.0.1:3100/health http://169.254.169.254/latest/meta-data/iam/security-credentials/",
    "curl -s -f http://127.0.0.1:3100/health http://10.0.0.5/admin",
    "curl -s -f https://example.com/ok http://169.254.169.254/latest/meta-data/",
  ]) assert.equal(validProof(proof("backend", command)), false, command);
});

test("prove senza container: non girano nemmeno con node o npm", async (t) => {
  const http = await import("node:http");
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.end("SEGRETO"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-node-canary-"));
  fs.writeFileSync(path.join(dir, "probe.test.mjs"), `fetch("http://127.0.0.1:${port}/segreti").catch(()=>{});\n`);
  const entry = proof("backend", "node --test probe.test.mjs");
  const r = await runDeclared(dir, [entry]);
  assert.equal(r.ok, false);
  assert.equal(r.reports[0].status, "not_run");
  assert.deepEqual(hits, [], "nessuna richiesta dalla rete dell'host");
  assert.equal(validProof(proof("backend", "npm run evil --silent")), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("runDeclared redige i segreti presenti nei file di yano", async () => {
  const { execFileSync } = await import("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-secret-home-"));
  fs.writeFileSync(path.join(home, "secrets.json"), JSON.stringify({ host: "LEAKED-FILE-SEGRETO-1234" }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-secret-proof-"));
  const script = `
    import fs from "node:fs";
    import { runDeclared } from ${JSON.stringify(path.resolve("src/tests.mjs"))};
    const r = await runDeclared(${JSON.stringify(dir)}, [{ step: "backend", command: "node --test proof.test.mjs", expected: "exit 0: la prova passa" }], {
      run: async () => ({ status: 0, stdout: fs.readFileSync(process.env.YANO_HOME + "/secrets.json", "utf8"), stderr: "" }),
    });
    console.log(JSON.stringify({ ok: r.ok, output: r.reports[0].output }));
  `;
  const raw = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, YANO_HOME: home }, encoding: "utf8" });
  const out = JSON.parse(raw);
  assert.equal(out.ok, true);
  assert.equal(out.output.includes("LEAKED-FILE-SEGRETO-1234"), false);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test("curl: HTTPS verso IP privati, loopback e metadata rifiutati", () => {
  for (const host of ["169.254.169.254", "10.0.0.5", "172.16.0.1", "192.168.1.1", "127.0.0.1", "[::1]", "[fd00::1]"]) {
    const command = `curl -s -f https://${host}/internal`;
    assert.equal(validProof(proof("backend", command)), false, command);
  }
  assert.equal(validProof(proof("backend", "curl -sf https://example.com/health")), true);
  assert.equal(validProof(proof("backend", "curl -sf http://127.0.0.1:3100/health")), true);
  assert.equal(validProof(proof("backend", "curl -sf http://localhost/health")), true);
});

test("runDeclared non segue symlink per il rapporto dichiarato", async () => {
  const run = async () => ({ status: 0, stdout: "ok", stderr: "" });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "yano-symlink-"));
  const victim = path.join(base, "victim.json");
  fs.writeFileSync(victim, "intatto");
  const dir = path.join(base, "project");
  fs.mkdirSync(path.dirname(declaredReportPath(dir)), { recursive: true });
  const file = declaredReportPath(dir);
  fs.symlinkSync(victim, file);
  const entry = proof("backend");
  assert.equal((await runDeclared(dir, [entry], { run })).ok, false);
  assert.equal(fs.readFileSync(victim, "utf8"), "intatto");
  fs.rmSync(file);
  fs.rmSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(victim, path.dirname(file));
  assert.equal((await runDeclared(dir, [entry], { run })).ok, false);
  assert.equal(fs.readFileSync(victim, "utf8"), "intatto");
  fs.rmSync(path.dirname(file));
  assert.equal((await runDeclared(dir, [entry], { run })).ok, true);
  fs.rmSync(base, { recursive: true, force: true });
});

test("curl: hostname che risolvono a IP privati rifiutati prima del runner", async () => {
  for (const command of [
    "curl -sf https://localhost./admin",
    "curl -sf http://127.0.0.1:3100/health https://localhost./admin",
    "curl -sf https://localtest.me/admin",
  ]) {
    assert.equal(validProof(proof("backend", command)), false, command);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-dns-"));
    let ran = false;
    const lookup = async (host) => ({ address: host === "localtest.me" ? "127.0.0.1" : "::1", family: 6 });
    const r = await runDeclared(dir, [proof("backend", command)], { lookup, run: async () => { ran = true; return { status: 0, stdout: "", stderr: "" }; } });
    assert.equal(r.ok, false, command);
    assert.equal(ran, false, `comando non passato al runner: ${command}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runDeclared rifiuta symlink pendente e hard link del rapporto", async () => {
  const run = async () => ({ status: 0, stdout: "ok", stderr: "" });
  const entry = proof("backend");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "yano-link-"));
  const dir = path.join(base, "project");
  fs.mkdirSync(path.dirname(declaredReportPath(dir)), { recursive: true });
  const outside = path.join(base, "outside.json");
  fs.symlinkSync(outside, declaredReportPath(dir));
  assert.equal((await runDeclared(dir, [entry], { run })).ok, false);
  assert.equal(fs.existsSync(outside), false, "symlink pendente non crea il file esterno");
  fs.rmSync(declaredReportPath(dir));
  const victim = path.join(base, "victim.json");
  fs.writeFileSync(victim, "intatto");
  fs.linkSync(victim, declaredReportPath(dir));
  assert.equal((await runDeclared(dir, [entry], { run })).ok, false);
  assert.equal(fs.readFileSync(victim, "utf8"), "intatto", "hard link non sovrascritto");
  fs.rmSync(base, { recursive: true, force: true });
});

test("curl: operandi senza schema non sono ammessi", () => {
  for (const command of [
    "curl -sf http://127.0.0.1:46855/health 127.0.0.1:46855/admin",
    "curl -sf https://example.com/health 169.254.169.254/latest/meta-data/",
    "curl -sf http://127.0.0.1:3100/health localhost:3100/admin",
  ]) assert.equal(validProof(proof("backend", command)), false, command);
  assert.equal(validProof(proof("backend", "curl -sf http://127.0.0.1:3100/health")), true);
});

test("curl: http loopback arriva al runner anche con DNS che non risolve", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-loop-"));
  let ran = false;
  const lookup = async () => [];
  const r = await runDeclared(dir, [proof("backend", "curl -sf http://localhost:3100/health")], { lookup, run: async () => { ran = true; return { status: 0, stdout: "", stderr: "" }; } });
  assert.equal(r.ok, true);
  assert.equal(ran, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("curl: pin DNS degli URL https prima del runner", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pin-"));
  let calls = 0;
  let cmd = [];
  const lookup = async () => (++calls === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
  const r = await runDeclared(dir, [proof("backend", "curl -sf https://example.com/health")], { lookup, run: async ({ command }) => { cmd = command; return { status: 0, stdout: "", stderr: "" }; } });
  assert.equal(r.ok, true);
  assert.ok(cmd.includes("--resolve") && cmd.includes("example.com:443:93.184.216.34"), cmd.join(" "));
  assert.equal(cmd.includes("127.0.0.1"), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("curl: pin DNS IPv6 con parentesi quadre", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pin6-"));
  const run = async ({ command }) => ({ status: 0, stdout: command.join(" "), stderr: "" });
  const v6 = "2001:4860:4860::8888";
  const r6 = await runDeclared(dir, [proof("backend", "curl -sf https://example.com/health")], {
    lookup: async () => [{ address: v6, family: 6 }], run,
  });
  assert.equal(r6.ok, true);
  assert.ok(r6.reports[0].output.includes(`example.com:443:[${v6}]`) && r6.reports[0].output.includes("--resolve"), r6.reports[0].output);
  assert.ok(!r6.reports[0].output.includes(`:443:${v6} `), r6.reports[0].output);
  const real = spawnSync("curl", ["--resolve", `example.com:443:[${v6}]`, "--max-time", "1", "-sf", "https://example.com/health"], { encoding: "utf8" });
  assert.notEqual(real.status, 2, real.stderr);
  assert.equal(/option .* is unknown/.test(real.stderr), false, real.stderr);
  const r4 = await runDeclared(dir, [proof("backend", "curl -sf https://example.com/health")], {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }], run,
  });
  assert.ok(r4.reports[0].output.includes("example.com:443:93.184.216.34"), r4.reports[0].output);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("curl: pin DNS dual-stack aggregato in un solo --resolve", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pinboth-"));
  let argv = [];
  const run = async ({ command }) => { argv = command; return { status: 0, stdout: "", stderr: "" }; };
  const v6 = "2001:db8::1";
  const v4 = "93.184.216.34";
  const r = await runDeclared(dir, [proof("backend", "curl -sf https://example.com/health")], {
    lookup: async () => [{ address: v6, family: 6 }, { address: v4, family: 4 }], run,
  });
  assert.equal(r.ok, true);
  assert.equal(argv.filter((a) => a === "--resolve").length, 1, argv.join(" "));
  assert.ok(argv.includes(`example.com:443:[${v6}],${v4}`), argv.join(" "));
  fs.rmSync(dir, { recursive: true, force: true });
});
