// Il limite di tempo dei comandi: logica pura, senza pi e senza processi veri.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createToolGuard, timeoutText, isTestCommand } from "../src/toolguard.mjs";
import { killTree } from "../src/procs.mjs";

const make = (limitMs = 600_000, extra = {}) => {
  let t = 1_000;
  const timers = [];
  const killed = [];
  let cleared = 0;
  const guard = createToolGuard({
    limitMs,
    ...extra,
    now: () => t,
    setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length - 1),
    clearTimer: () => (cleared += 1),
    kill: (why) => killed.push(why),
  });
  return { guard, timers, killed, at: (ms) => (t += ms), fire: (i = 0) => timers[i]?.fn(), cleared: () => cleared };
};

test("tetto a pi: min(chiesto, limite + 60 secondi)", () => {
  const { guard } = make();
  assert.equal(guard.cap(undefined), 660);
  assert.equal(guard.cap(30), 30, "un timeout più basso chiesto dall'agente si rispetta");
  assert.equal(guard.cap(9999), 660);
});

test("al limite il comando viene chiuso, una volta sola", () => {
  const { guard, timers, killed, fire } = make();
  guard.start("c1", "bash");
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 600_000);
  fire();
  fire();
  assert.deepEqual(killed, ["limite di tempo"]);
  assert.equal(guard.killed("c1"), true);
});

test("solo bash ha il limite: gli altri strumenti no", () => {
  const { guard, timers } = make();
  guard.start("c1", "read");
  assert.equal(timers.length, 0);
  assert.equal(guard.killed("c1"), false);
});

test("comando finito prima del limite: nessun kill", () => {
  const { guard, killed, fire, cleared } = make();
  guard.start("c1", "bash");
  guard.end("c1");
  // Un timer che scatta dopo la fine del comando non deve fare più niente.
  fire();
  assert.equal(cleared(), 1);
  assert.deepEqual(killed, []);
});

test("unstick: chiude solo la chiamata indicata", () => {
  const { guard, killed } = make();
  guard.start("c1", "bash");
  assert.equal(guard.killNow("altro", "unstick"), false);
  assert.deepEqual(killed, []);
  assert.equal(guard.killNow("c1", "unstick"), true);
  assert.equal(guard.killNow("c1", "unstick"), false, "non si chiude due volte");
  assert.deepEqual(killed, ["unstick"]);
});

test("reap: chiude il comando in corso e i processi lasciati aperti", () => {
  const { guard, killed, cleared } = make();
  guard.start("c1", "bash");
  assert.equal(guard.reap("fine passo"), 1);
  assert.deepEqual(killed, ["fine passo"]);
  assert.equal(guard.current(), null);
  assert.equal(cleared(), 1, "il timer non resta appeso: pi deve poter uscire subito");
  assert.equal(guard.reap("fine passo"), 0);
});

test("il comando più vecchio ancora in corso è quello che il motore vede", () => {
  const { guard, at } = make();
  guard.start("c1", "bash");
  at(500);
  guard.start("c2", "bash");
  assert.deepEqual(guard.current(), { callId: "c1", name: "bash", since: 1_000 });
  guard.end("c1");
  assert.deepEqual(guard.current(), { callId: "c2", name: "bash", since: 1_500 });
});

test("reap chiude senza messaggio, unstick e timeout sì: l'agente deve sapere solo di quelli", () => {
  const { guard } = make();
  guard.start("c1", "bash");
  guard.reap("fine passo");
  assert.equal(guard.killed("c1"), true);
  assert.equal(guard.shouldTell("c1"), false, "a fine passo nessun messaggio d'errore da leggere");

  const second = make();
  second.guard.start("c2", "bash");
  second.guard.killNow("c2", "unstick");
  assert.equal(second.guard.shouldTell("c2"), true);

  const third = make();
  third.guard.start("c3", "bash");
  third.fire();
  assert.equal(third.guard.shouldTell("c3"), true);
});

test("isTestCommand: chi lancia test", () => {
  for (const c of [
    "node --test test/*.test.mjs",
    "npm test",
    "npm run test",
    "npm run test:unit",
    "npm run tests",
    "vitest run",
    "npx vitest run",
    "jest src",
    "npx playwright test e2e",
    "pytest -q",
    "python3 -m pytest -q",
    "cargo test",
    "go test ./...",
    "sleep 1 && npm test",
    "cd app && ./node_modules/.bin/vitest run",
    "YANO_X=1 npm test",
  ]) assert.equal(isTestCommand(c), true, c);
});

test("isTestCommand: chi parla di test non è un test", () => {
  for (const c of [
    'echo "npm test"',
    'git log --grep="npm test"',
    "cat package.json",
    "npm install",
    "npm run build",
    "node script.mjs",
    "npm run lint",
    "git log --oneline",
  ]) assert.equal(isTestCommand(c), false, c);
});

test("limite per chiamata: breve per i test, lungo per il resto", () => {
  const { guard, timers } = make();
  guard.start("c1", "bash", "npm test");
  guard.start("c2", "bash", "sleep 5");
  assert.equal(timers[0].ms, 180_000, "comando di test: 3 minuti");
  assert.equal(timers[1].ms, 600_000, "comando normale: 10 minuti");
});

test("cap: il tetto segue il limite del comando", () => {
  const { guard } = make();
  assert.equal(guard.cap(undefined, "npm test"), 240);
  assert.equal(guard.cap(undefined, "sleep 5"), 660);
  assert.equal(guard.cap(300, "npm test"), 240, "chiesto più alto del tetto: vale il tetto");
  assert.equal(guard.cap(300, "sleep 5"), 300, "v4: un timeout più basso chiesto dall'agente si rispetta");
  assert.equal(guard.cap(30, "npm test"), 30, "anche sui test");
});

test("detail: il limite vero della chiamata, per il messaggio", () => {
  const { guard } = make();
  guard.start("c1", "bash", "npm test");
  guard.start("c2", "bash", "sleep 5");
  assert.deepEqual(guard.detail("c1"), { limitMs: 180_000, command: "npm test" });
  assert.deepEqual(guard.detail("c2"), { limitMs: 600_000, command: "sleep 5" });
});

test("messaggio del test: minuti, variabile giusta, suggerimento solo senza --test-force-exit", () => {
  const said = timeoutText(180_000, "npm test");
  assert.match(said, /interrotto dopo 3 min/);
  assert.match(said, /YANO_TEST_TIMEOUT_MS/);
  assert.doesNotMatch(said, /--test-force-exit/);

  const stuck = timeoutText(180_000, "node --test test/*.test.mjs");
  assert.match(stuck, /interrotto dopo 3 min/);
  assert.match(stuck, /YANO_TEST_TIMEOUT_MS/);
  assert.match(stuck, /--test-force-exit/);
  assert.match(stuck, /--test-timeout=60000/);

  const fine = timeoutText(180_000, "node --test --test-force-exit test/*.test.mjs");
  assert.doesNotMatch(fine, /--test-force-exit/);

  const plain = timeoutText(600_000, "sleep 5");
  assert.match(plain, /YANO_BASH_TIMEOUT_MS/);
  assert.doesNotMatch(plain, /--test-force-exit/);
});

test("comando di test oltre il limite: albero morto, il processo che lancia il comando resta vivo", { timeout: 30_000 }, async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const alive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const guard = createToolGuard({ limitMs: 60_000, testLimitMs: 1_200, kill: () => killTree(process.pid, { graceMs: 200 }) });
  try {
    guard.start("c1", "bash", "npm test");
    await new Promise((r) => setTimeout(r, 1_600));
    assert.equal(guard.killed("c1"), true);
    assert.equal(alive(child.pid), false, "il comando di test è stato chiuso");
    assert.ok(alive(process.pid), "pi resta vivo: si chiude solo l'albero del comando");
    const d = guard.detail("c1");
    assert.match(timeoutText(d.limitMs, d.command), /YANO_TEST_TIMEOUT_MS/);
  } finally {
    child.kill("SIGKILL");
  }
});

test("script test dei package.json: il runner chiude da solo", () => {
  for (const file of ["../package.json", "../broker/package.json"]) {
    const pkg = JSON.parse(fs.readFileSync(new URL(file, import.meta.url), "utf8"));
    const scripts = Object.entries(pkg.scripts).filter(([name]) => /^test(:|$)/.test(name));
    assert.ok(scripts.length, `${file}: nessuno script test`);
    for (const [name, cmd] of scripts) {
      assert.match(cmd, /--test-force-exit/, `${file} ${name}`);
      const timeout = Number(cmd.match(/--test-timeout=(\d+)/)?.[1]);
      assert.ok(timeout, `${file} ${name}: manca --test-timeout`);
      // Suite unit: 60000. E2E reale (box-real, Docker vero) dichiara 900000 nel test: lo script non deve strozzarlo.
      if (cmd.includes("box-real.test.mjs")) assert.ok(timeout >= 900000, `${file} ${name}: timeout ${timeout} < 900000 per box-real`);
      else assert.equal(timeout, 60000, `${file} ${name}: timeout ${timeout} != 60000`);
    }
  }
});

test("messaggio all'agente: minuti e variabile da cambiare", () => {
  const said = timeoutText(600_000);
  assert.match(said, /interrotto dopo 10 min/);
  assert.match(said, /YANO_BASH_TIMEOUT_MS/);
  assert.match(timeoutText(30_000), /30 s/);
});

test("timer vero: il limite scatta e chiude, senza aspettare minuti", { timeout: 5000 }, async () => {
  const killed = [];
  const guard = createToolGuard({ limitMs: 120, kill: (why) => killed.push(why) });
  guard.start("c1", "bash");
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(killed, ["limite di tempo"]);

  const quiet = [];
  const early = createToolGuard({ limitMs: 120, kill: (why) => quiet.push(why) });
  early.start("c2", "bash");
  early.end("c2");
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(quiet, [], "finito prima del limite: niente da chiudere");
});

import { wasteReason } from "../src/toolguard.mjs";
test("find sul disco intero si rifiuta, quello nel progetto no", () => {
  assert.ok(wasteReason("find / -name x"));
  assert.ok(wasteReason("cd a && find ~ -type f"));
  assert.equal(wasteReason("find . -name x"), null);
  assert.equal(wasteReason("find src -name '*.mjs'"), null);
});
