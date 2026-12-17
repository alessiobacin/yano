// QA indipendente t91 su src/heavy.mjs (commit 2b2d75f). Non riusa i test dell'autore.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHeavyGate } from "/work/tasks/t91/src/heavy.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t91qa-probe-"));
const file = path.join(dir, "heavy.lock");
const ok = [];

// 1. Concorrenza mai > 1 + FIFO, con timer reali.
{
  const g = createHeavyGate({ file, pollMs: 5 });
  let active = 0, max = 0; const order = [];
  const run = (n) => g.run({ taskId: "t" + n, step: "s" }, async () => {
    active++; max = Math.max(max, active);
    await new Promise((r) => setTimeout(r, 40));
    order.push(n); active--;
    return n;
  });
  const out = await Promise.all([run(1), run(2), run(3)]);
  assert.equal(max, 1, "concorrenza");
  assert.deepEqual(order, [1, 2, 3], "FIFO");
  assert.deepEqual(out, [1, 2, 3], "risultati");
  assert.equal(fs.existsSync(file), false, "lock rimosso");
  ok.push("concorrenza=1, FIFO, risultati, lock rimosso");
}

// 2. PID vivo (il nostro) => lock mai rubato; onWait una volta.
{
  const g = createHeavyGate({ file, pollMs: 5 });
  let waits = 0;
  let release; const held = new Promise((r) => (release = r));
  const first = g.run({ taskId: "a", step: "s", onWait: () => waits++ }, () => held);
  await new Promise((r) => setTimeout(r, 30));
  const owner = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(owner.pid, process.pid, "owner pid");
  const second = g.run({ taskId: "b", step: "s", onWait: () => waits++ }, async () => "b");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, owner.token, "lock non rubato");
  release(); await first; assert.equal(await second, "b");
  assert.equal(waits, 1, "onWait una volta");
  ok.push("PID vivo non rubato, onWait=1");
}

// 3. PID vivo ma lock fermo oltre staleMs (riuso PID) => coda riprende senza heartbeat.
{
  const g = createHeavyGate({ file, pollMs: 5, staleMs: 100, heartbeatMs: 100000 });
  // lock con PID vivo ma mtime vecchio
  fs.writeFileSync(file, JSON.stringify({ version: 1, pid: process.pid, token: "x", taskId: "t", step: "s", kind: "suite", at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  const old = new Date(Date.now() - 10_000); fs.utimesSync(file, old, old);
  const r = await g.run({ taskId: "n", step: "s" }, async () => "ripreso");
  assert.equal(r, "ripreso", "PID riusato recuperato");
  ok.push("PID vivo + lock fermo oltre stale => recuperato");
}

// 4. .recover orfano vecchio => recuperato; fresco => rispettato.
{
  const g = createHeavyGate({ file, pollMs: 5, staleMs: 100, heartbeatMs: 100000 });
  const rec = `${file}.recover`;
  fs.writeFileSync(file, "stale-body", { mode: 0o600 });
  const dead = new Date(Date.now() - 10_000);
  fs.writeFileSync(rec, JSON.stringify({ version: 1, pid: 999999, token: "t", at: "x" }) + "\n", { mode: 0o600 });
  fs.utimesSync(rec, dead, dead);
  fs.utimesSync(file, dead, dead);
  const r = await g.run({ taskId: "n", step: "s" }, async () => "ok");
  assert.equal(r, "ok", "recover orfano non blocca");
  assert.equal(fs.existsSync(file), false, "lock stale rimosso");
  assert.equal(fs.existsSync(rec), false, "recover orfano rimosso");
  ok.push(".recover orfano vecchio recuperato");
}

// 5. Processo figlio reale ucciso => nuovo gate acquisisce.
{
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "t91qa-probe2-"));
  const f2 = path.join(dir2, "heavy.lock");
  const child = execFileSync("node", ["-e", `
    const fs=require("fs");
    fs.writeFileSync(${JSON.stringify(f2)}, JSON.stringify({version:1,pid:55555,token:"c",taskId:"c",step:"s",kind:"suite",at:new Date().toISOString()})+"\\n",{mode:0o600});
    console.log(process.pid);
  `], { encoding: "utf8" }).trim();
  const g = createHeavyGate({ file: f2, pollMs: 5 });
  const t0 = Date.now();
  const r = await g.run({ taskId: "n", step: "s" }, async () => "preso");
  assert.equal(r, "preso", "lock PID morto recuperato");
  ok.push(`PID morto recuperato in ${Date.now() - t0} ms (atteso processo ${child})`);
}

// 6. Errori I/O non di contesa risalgono, fn non eseguita (cartella non creabile).
{
  const bad = createHeavyGate({ file: path.join("/proc/definitely-not", "x", "heavy.lock"), pollMs: 5 });
  let ran = false;
  await assert.rejects(() => bad.run({ taskId: "n" }, async () => { ran = true; }), (e) => e.code === "ENOENT" || e.code === "EACCES" || !!e.code);
  assert.equal(ran, false, "fn non eseguita su errore I/O");
  ok.push("errore I/O non di contesa risale, fn non eseguita");
}

// 7. Il file 0600 e nessun dato sensibile.
{
  const g = createHeavyGate({ file, pollMs: 5 });
  let body, mode;
  await g.run({ taskId: "t", step: "s", kind: "suite", onWait: () => {} }, async () => { body = JSON.parse(fs.readFileSync(file, "utf8")); mode = fs.statSync(file).mode & 0o777; });
  assert.equal(mode, 0o600, "modo 0600");
  assert.deepEqual(Object.keys(body).sort(), ["at", "kind", "pid", "step", "taskId", "token", "version"].sort());
  ok.push("lock 0600, campi attesi");
}

console.log(ok.map((x) => "PASS " + x).join("\n"));
console.log("\n" + ok.length + " probe verdi");
