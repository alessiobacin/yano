import assert from "node:assert/strict";
import test from "node:test";
import { stopIdle } from "../src/box.mjs";

const fake = (running = true) => {
  const calls = [];
  return { calls, run: async (args) => { calls.push(args[0]); return { status: 0, stdout: args[0] === "inspect" ? String(running) : "" }; } };
};

test("si ferma solo dopo il tempo di inattività e senza lavoro", async () => {
  const d = fake();
  const base = { teams: ["a-idle"], idleMs: 1000, run: d.run, busy: () => false };
  assert.deepEqual(await stopIdle({ ...base, now: 0 }), []);
  assert.deepEqual(await stopIdle({ ...base, now: 500 }), []);
  assert.deepEqual(await stopIdle({ ...base, now: 2000 }), ["a-idle"]);
  assert.deepEqual(d.calls, ["inspect", "stop"]);
});

test("il lavoro azzera il conto; un container già fermo non si tocca", async () => {
  const d = fake(false);
  const base = { teams: ["b-idle"], idleMs: 1000, run: d.run };
  await stopIdle({ ...base, now: 0, busy: () => true });
  assert.deepEqual(await stopIdle({ ...base, now: 900, busy: () => false }), []);
  assert.deepEqual(d.calls, []);
  assert.deepEqual(await stopIdle({ ...base, now: 5000, busy: () => false }), []);
  assert.deepEqual(d.calls, ["inspect"]);
});
