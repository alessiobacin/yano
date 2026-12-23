// Interruttore del servizio memoria (O7): dopo 3 errori di rete di fila si smette di attendere i timeout.
import test from "node:test";
import assert from "node:assert/strict";
import * as mem from "../src/memory.mjs";

test("dopo 3 errori di rete di fila il servizio si considera fermo e le chiamate rispondono subito", async () => {
  process.env.YANO_MEMORY_URL = "http://127.0.0.1:1";
  mem.breakerReset();
  for (let i = 0; i < mem.BREAKER_FAILS; i++) await mem.search("utente", "x", { timeoutMs: 500 });
  assert.equal(mem.breakerState().open, true);
  const t0 = Date.now();
  await mem.search("utente", "x");
  assert.ok(Date.now() - t0 < 100);
  mem.breakerReset();
  assert.equal(mem.breakerState().open, false);
});

test("om giù: le voci restano nel buffer locale senza consumare tentativi e non diventano mai failed", async () => {
  process.env.YANO_MEMORY_URL = "http://127.0.0.1:1";
  mem.breakerReset();
  const task = { id: "t1", root: "/tmp/x", memory: { enabled: true, written: [], queue: [] } };
  mem.remember(task, [{ ns: "utente", kind: "decisione", text: "[decisione] ricordo da non perdere" }]);
  for (let i = 0; i < 6; i++) await mem.flush(task);
  assert.equal(task.memory.queue.length, 1);
  assert.equal(task.memory.queue[0].status, "pending");
  assert.equal(task.memory.queue[0].attempts, 0);
  assert.match(task.memory.queue[0].error, /network/);
  mem.breakerReset();
});
