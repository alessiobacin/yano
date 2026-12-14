// Albero dei processi, chiusura di un comando appeso, processi lasciati aperti da un passo.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { toolTimeoutMs, testTimeoutMs, descendants, readTree, killTree, findByEnv, killMarked, psEnviron } from "../src/procs.mjs";

// Il figlio sceglie una porta effimera e la stampa: nessun test tocca host esterni.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const treeOf = (rows) => new Map(rows.map(([pid, ppid, pgid]) => [pid, { ppid, pgid: pgid ?? ppid }]));
const portOpen = (port) => new Promise((done) => {
  const socket = net.connect(port, "127.0.0.1");
  socket.once("connect", () => (socket.destroy(), done(true)));
  socket.once("error", () => done(false));
});

test("limite dei comandi: 10 minuti di default, configurabile, valori assurdi ignorati", () => {
  const old = process.env.YANO_BASH_TIMEOUT_MS;
  try {
    delete process.env.YANO_BASH_TIMEOUT_MS;
    assert.equal(toolTimeoutMs(), 600_000);
    process.env.YANO_BASH_TIMEOUT_MS = "30000";
    assert.equal(toolTimeoutMs(), 30_000);
    for (const bad of ["0", "-5", "abc", ""]) {
      process.env.YANO_BASH_TIMEOUT_MS = bad;
      assert.equal(toolTimeoutMs(), 600_000, `"${bad}" non è un limite: si torna al default`);
    }
  } finally {
    if (old === undefined) delete process.env.YANO_BASH_TIMEOUT_MS;
    else process.env.YANO_BASH_TIMEOUT_MS = old;
  }
});

test("limite dei test: 3 minuti di default, configurabile, mai oltre il limite bash", () => {
  const oldTest = process.env.YANO_TEST_TIMEOUT_MS;
  const oldBash = process.env.YANO_BASH_TIMEOUT_MS;
  try {
    delete process.env.YANO_TEST_TIMEOUT_MS;
    delete process.env.YANO_BASH_TIMEOUT_MS;
    assert.equal(testTimeoutMs(), 180_000);
    process.env.YANO_TEST_TIMEOUT_MS = "20000";
    assert.equal(testTimeoutMs(), 20_000);
    for (const bad of ["0", "-5", "abc", ""]) {
      process.env.YANO_TEST_TIMEOUT_MS = bad;
      assert.equal(testTimeoutMs(), 180_000, `"${bad}" non è un limite: si torna al default`);
    }
    process.env.YANO_TEST_TIMEOUT_MS = "900000";
    process.env.YANO_BASH_TIMEOUT_MS = "600000";
    assert.equal(testTimeoutMs(), 600_000, "il limite breve non allunga la vita di un comando");
    process.env.YANO_BASH_TIMEOUT_MS = "30000";
    assert.equal(testTimeoutMs(), 30_000);
  } finally {
    for (const [key, old] of [["YANO_TEST_TIMEOUT_MS", oldTest], ["YANO_BASH_TIMEOUT_MS", oldBash]]) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  }
});

test("discendenti: figli e nipoti, mai il capostipite", () => {
  const tree = treeOf([[100, 1], [200, 100], [300, 200], [400, 1]]);
  assert.deepEqual(descendants(100, tree).sort(), [200, 300]);
  assert.deepEqual(descendants(300, tree), []);
});

test("killTree: SIGTERM ai discendenti, SIGKILL ai superstiti, il padre e il gruppo di pi non si toccano", async () => {
  const tree = treeOf([[1, 0, 1], [100, 1, 1], [200, 100, 1], [300, 200, 500]]);
  const sent = [];
  const sleeps = [];
  await killTree(100, { tree: () => tree, signal: (pid, sig) => sent.push(`${pid}:${sig}`), sleep: async (ms) => sleeps.push(ms), graceMs: 3000 });
  const pids = (sig) => sent.filter((s) => s.endsWith(sig) && !s.startsWith("-")).sort();
  assert.deepEqual(pids("SIGTERM"), ["200:SIGTERM", "300:SIGTERM"]);
  assert.deepEqual(pids("SIGKILL"), ["200:SIGKILL", "300:SIGKILL"]);
  // Il gruppo proprio del discendente si chiude; il gruppo di pi no.
  assert.ok(sent.includes("-500:SIGKILL"));
  assert.ok(!sent.some((s) => s.startsWith("-1:")), "mai il gruppo del processo pi");
  assert.ok(!sent.some((s) => s.startsWith("100:")), "il capostipite resta vivo");
  assert.deepEqual(sleeps, [3000]);
});

test("killTree: chi è morto con SIGTERM non riceve SIGKILL", async () => {
  let killed = false;
  const tree = () => treeOf(killed ? [[100, 1]] : [[100, 1], [200, 100]]);
  const sent = [];
  await killTree(100, { tree, signal: (pid, sig) => { sent.push(`${pid}:${sig}`); if (sig === "SIGTERM") killed = true; }, sleep: async () => {} });
  assert.deepEqual(sent.filter((s) => !s.startsWith("-")), ["200:SIGTERM"]);
});

test("un comando appeso: albero tutto morto (server e figlio), il padre resta vivo", { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-procs-"));
  const server = path.join(dir, "server.mjs");
  fs.writeFileSync(server, `import net from "node:net";\nconst s = net.createServer(() => {});\ns.listen(0, "127.0.0.1", () => console.log(s.address().port));\nsetInterval(() => {}, 1000);\n`);
  const rootScript = path.join(dir, "root.mjs");
  fs.writeFileSync(rootScript, `
import { spawn } from "node:child_process";
const server = spawn(process.execPath, [${JSON.stringify(server)}], { stdio: ["ignore", "pipe", "ignore"] });
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
let buf = "";
server.stdout.on("data", (d) => {
  buf += d;
  if (buf.includes("\\n")) console.log(\`\${server.pid} \${child.pid} \${buf.split("\\n")[0].trim()}\`);
});
setInterval(() => {}, 1000);
`);
  const root = spawn(process.execPath, [rootScript], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const [serverPid, childPid, port] = await new Promise((r) => root.stdout.once("data", (d) => r(String(d).trim().split(/\s+/).map(Number))));
    const pids = [serverPid, childPid];
    assert.ok(port > 0, `porta effimera non letta: ${port}`);
    // Il server deve essere davvero in ascolto prima di chiudere l'albero.
    for (let i = 0; i < 50 && !(await portOpen(port)); i++) await wait(100);
    assert.ok(await portOpen(port), `il server non ha aperto la porta ${port}`);
    assert.deepEqual(descendants(root.pid, readTree()).sort(), pids.slice().sort());

    await killTree(root.pid, { graceMs: 500 });
    await wait(300);
    assert.equal(await portOpen(port), false, "la porta resta chiusa: il server è morto");
    for (const pid of pids) assert.equal(alive(pid), false, `pid ${pid} ancora vivo`);
    assert.ok(alive(root.pid), "il processo che ha lanciato il comando non viene toccato");
  } finally {
    root.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ps eww: l'ambiente sta in coda, gli argomenti non diventano variabili", () => {
  const text = [
    "  100 node server.js YANO_AGENT=t13.backend PATH=/usr/bin HOME=/root",
    "  200 grep YANO_AGENT=t13.backend",
    "  300 sh -c YANO_AGENT=t13.backend node app.js",
    "  400 sshd",
  ].join("\n");
  const all = psEnviron(text);
  assert.equal(all.get(100)?.get("YANO_AGENT"), "t13.backend");
  assert.equal(all.has(200), false, "un argomento non è l'ambiente");
  assert.equal(all.has(300), false, "argomenti dentro sh -c non sono l'ambiente");
  assert.equal(all.has(400), false);
});

test("un argomento che sembra YANO_AGENT non fa chiudere il processo", { timeout: 20_000 }, async () => {
  const me = `t13.arg.${process.pid}`;
  // Il marcatore è solo un argomento, non una variabile: la pulizia non deve toccarlo.
  const arg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", `YANO_AGENT=${me}`], { stdio: "ignore" });
  try {
    await wait(500);
    assert.ok(!findByEnv("YANO_AGENT", me).includes(arg.pid), `argomento scambiato per ambiente: ${arg.pid}`);
  } finally {
    arg.kill("SIGKILL");
  }
});

test("processi marcati YANO_AGENT: si chiudono solo quelli dell'id chiesto", { timeout: 20_000 }, async (t) => {
  const me = `t13.proc.${process.pid}`;
  const mine = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { ...process.env, YANO_AGENT: me }, stdio: "ignore" });
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { ...process.env, YANO_AGENT: `${me}.altro` }, stdio: "ignore" });
  try {
    await wait(500);
    const found = findByEnv("YANO_AGENT", me).filter((pid) => pid !== process.pid);
    if (!found.length) return t.skip("ambiente senza /proc né ps eww leggibili: pulizia saltata");
    assert.deepEqual(found, [mine.pid]);
    // Il processo dei test non è marcato: non deve mai finire nell'elenco da chiudere.
    process.env.YANO_AGENT = me;
    try { assert.ok(!findByEnv("YANO_AGENT", me).includes(process.pid)); } finally { delete process.env.YANO_AGENT; }

    await killMarked(me, { graceMs: 200 });
    await wait(200);
    assert.equal(alive(mine.pid), false);
    assert.ok(alive(other.pid), "un id diverso non viene toccato");
  } finally {
    mine.kill("SIGKILL");
    other.kill("SIGKILL");
  }
});
