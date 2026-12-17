// Semaforo delle prove pesanti a livello daemon: motore e MQTT veri, suite del self-update
// iniettata, lock su HOME temporanea. Nessun agente, browser, Docker o porta fissa.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const waitFor = async (fn, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const found = fn();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condizione non raggiunta in tempo");
};

test("self-update: un lock vivo blocca la suite, il log segnala l'attesa, poi riprende", { timeout: 40_000 }, async () => {
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-heavy-"));
  const home = path.join(tmp, "home");
  process.env.YANO_HOME = home;
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
  // L'agente che lancia i test ha il root di un team: qui serve il root standard.
  delete process.env.YANO_TOPICS;
  process.env.YANO_SCAN_TOOLS = fileURLToPath(new URL("fixtures/scan/tools.json", import.meta.url));
  process.env.YANO_SCAN_FAKE = fileURLToPath(new URL("fixtures/scan/cases/clean", import.meta.url));

  const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  const engineRoot = fs.mkdtempSync(path.join(tmp, "engine-"));
  git(engineRoot, "init", "-b", "main");
  git(engineRoot, "config", "user.email", "t@t");
  git(engineRoot, "config", "user.name", "t");
  fs.writeFileSync(path.join(engineRoot, "a.txt"), "a\n");
  git(engineRoot, "add", "-A");
  git(engineRoot, "commit", "-m", "init");

  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  const selfUpdate = await import("../src/selfupdate.mjs");
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const fake = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: "w:1" }), closeTab: () => {}, alert: () => {} };
  const logs = [];
  const lockFile = path.join(home, "run", "heavy.lock");
  let suiteCalls = 0;
  let releaseSuite;
  const suiteStarted = new Promise((r) => { releaseSuite = r; });
  const daemon = startDaemon({
    tests: { sandbox: false },
    boxed: () => false,
    herdr: fake,
    health,
    log: (m) => logs.push(String(m)),
    graceMs: 0,
    tickMs: 0,
    watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 },
    update: {
      root: engineRoot,
      deps: async () => {},
      suite: async () => { suiteCalls++; releaseSuite(); await new Promise((r) => setTimeout(r, 30)); return { status: "passed", commit: git(engineRoot, "rev-parse", "HEAD"), errors: "" }; },
      images: async () => {},
      services: async () => {},
      health: async () => [],
      waitMs: 0,
    },
  });
  const client = connect();
  await new Promise((r) => client.once("connect", r));
  try {
    // Lock di un processo vivo (noi): la suite non parte e il motore lo dice nel log.
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const owner = { version: 1, pid: process.pid, token: "esterno", taskId: "esterno", step: null, kind: "suite", at: new Date().toISOString() };
    fs.writeFileSync(lockFile, JSON.stringify(owner) + "\n", { mode: 0o600 });
    selfUpdate.save({ ...selfUpdate.idle(), phase: "pending", from: git(engineRoot, "rev-parse", "HEAD"), commit: "abc1234", files: ["src/engine.mjs"], images: false, attempts: 0, at: new Date().toISOString() });
    const update = daemon.promote();
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(suiteCalls, 0, "lock vivo: nessuna suite avviata");
    assert.equal(fs.readFileSync(lockFile, "utf8"), JSON.stringify(owner) + "\n", "lock del proprietario vivo non rubato");
    assert.ok(logs.some((l) => /aggiornamento in attesa del turno: suite/.test(l)), "attesa scritta nel log del motore");
    // Il proprietario rilascia: la coda riprende da sola e il lock sparisce a prova finita.
    fs.unlinkSync(lockFile);
    await suiteStarted;
    await update;
    assert.equal(suiteCalls, 1, "la suite riparte da sola");
    assert.equal(fs.existsSync(lockFile), false, "lock rilasciato a prova finita");
  } finally {
    client.end(true);
    selfUpdate.save(selfUpdate.idle());
    await daemon.stop();
    aedes.close();
    server.close();
  }
});
