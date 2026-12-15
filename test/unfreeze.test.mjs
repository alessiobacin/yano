import test from "node:test";
import assert from "node:assert/strict";
import { decideStuck, STUCK, decide, DRIFT_MS, RETRY_AFTER_MS, FORCE_AFTER_MS } from "../src/unfreeze.mjs";

test("codice a mano: si marca l'aggiornamento solo dopo la scadenza", () => {
  assert.deepEqual(decide({ phase: "idle", driftMs: DRIFT_MS - 1 }), []);
  assert.equal(decide({ phase: "idle", driftMs: DRIFT_MS })[0].type, "mark");
  assert.deepEqual(decide({ phase: "idle", driftMs: 0 }), []);
});

test("aggiornamento fermo: due tentativi automatici, poi riavvio forzato con la verifica di salute", () => {
  const now = 10_000_000;
  assert.deepEqual(decide({ phase: "tests_failed", phaseAtMs: now - 1000, now }), []);
  assert.equal(decide({ phase: "tests_failed", phaseAtMs: now - RETRY_AFTER_MS, retries: 0, now })[0].type, "retry");
  assert.deepEqual(decide({ phase: "tests_failed", phaseAtMs: now - RETRY_AFTER_MS, retries: 1, now }), []);
  assert.equal(decide({ phase: "tests_failed", phaseAtMs: now - 2 * RETRY_AFTER_MS, retries: 1, now })[0].type, "retry");
  assert.deepEqual(decide({ phase: "tests_failed", phaseAtMs: now - FORCE_AFTER_MS + 1, retries: 2, now }), []);
  assert.equal(decide({ phase: "tests_failed", phaseAtMs: now - FORCE_AFTER_MS, retries: 2, now })[0].type, "force");
});

test("le altre fasi non si toccano", () => {
  for (const phase of ["restarting", "broken"]) assert.deepEqual(decide({ phase, phaseAtMs: 0, now: 99_999_999, driftMs: 99_999_999 }), []);
});

test("passo bloccato: due riprese, poi orchestratore, poi proprietario, ogni scalino una volta", () => {
  assert.equal(decideStuck({ blockedMs: STUCK.retry1 - 1 }), null);
  assert.equal(decideStuck({ blockedMs: STUCK.retry1 }).type, "retry");
  assert.equal(decideStuck({ blockedMs: STUCK.retry1 + 1000, retries: 1 }), null);
  assert.equal(decideStuck({ blockedMs: STUCK.retry2, retries: 1 }).type, "retry");
  assert.equal(decideStuck({ blockedMs: STUCK.orchestrator, retries: 2 }).type, "orchestrator");
  assert.equal(decideStuck({ blockedMs: STUCK.orchestrator, retries: 2, orchestratorNotified: true }), null);
  assert.equal(decideStuck({ blockedMs: STUCK.owner, retries: 2, orchestratorNotified: true }).type, "owner");
  assert.equal(decideStuck({ blockedMs: STUCK.owner * 2, retries: 2, orchestratorNotified: true, ownerNotified: true }), null);
});

test("aggiornamento pending che aspetta una pausa che non arriva: parte dopo 10 minuti", () => {
  const now = 50_000_000;
  assert.deepEqual(decide({ phase: "pending", phaseAtMs: now - 60_000, now }), []);
  assert.equal(decide({ phase: "pending", phaseAtMs: now - 10 * 60_000, now })[0].type, "apply");
});
