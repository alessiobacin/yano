// Il limite di tempo dei comandi: logica pura, senza pi e senza processi veri.
import test from "node:test";
import assert from "node:assert/strict";
import { createToolGuard, timeoutText } from "../src/toolguard.mjs";

const make = (limitMs = 600_000) => {
  let t = 1_000;
  const timers = [];
  const killed = [];
  let cleared = 0;
  const guard = createToolGuard({
    limitMs,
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
