import test from "node:test";
import assert from "node:assert/strict";
import { planGc } from "../src/gc.mjs";

const H = 3_600_000;
const now = 1_000_000_000_000;
const tasks = [
  { id: "t1", status: "cancelled" }, { id: "t2", status: "done" }, { id: "t3", status: "running" },
  { id: "t4", status: "review_pending" }, { id: "t5", status: "cancelled" },
];
const dirs = (...x) => x.map(([name, ageH]) => ({ name, mtimeMs: now - ageH * H }));

test("si tolgono solo i task conclusi più vecchi della soglia", () => {
  const p = planGc({ tasks, dirs: dirs(["t1", 30], ["t2", 25], ["t3", 100], ["t4", 100], ["t5", 2]), now, keepHours: 24 });
  assert.deepEqual(p.remove.map((r) => r.name), ["t1", "t2"]);
  assert.deepEqual(p.keep.map((k) => k.name).sort(), ["t3", "t4", "t5"]);
});

test("cartelle sconosciute o con nome strano non si toccano mai", () => {
  const p = planGc({ tasks, dirs: dirs(["t99", 500], ["..", 500], ["t1/../x", 500], ["notes", 500]), now });
  assert.equal(p.remove.length, 0);
  assert.equal(p.keep.length, 4);
});

test("con soglia 0 si tolgono subito i conclusi, ma mai i vivi", () => {
  const p = planGc({ tasks, dirs: dirs(["t1", 0], ["t3", 0]), now, keepHours: 0 });
  assert.deepEqual(p.remove.map((r) => r.name), ["t1"]);
});
