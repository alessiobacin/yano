import test from "node:test";
import assert from "node:assert/strict";
import { fitMessage, MAX_PACKET_BYTES } from "../src/bus.mjs";

test("un messaggio piccolo passa intatto", () => {
  const msg = { type: "assign", text: "ciao" };
  const r = fitMessage(msg);
  assert.equal(r.cut, 0);
  assert.deepEqual(JSON.parse(r.json), msg);
});

test("un brief da 3 MB scende sotto il limite del broker e resta un messaggio valido", () => {
  const msg = { type: "assign", taskId: "t1", text: "a".repeat(3_000_000), context: { note: "ok", big: "b\n".repeat(10_000) } };
  const r = fitMessage(msg);
  assert.ok(Buffer.byteLength(r.json) <= MAX_PACKET_BYTES);
  const out = JSON.parse(r.json);
  assert.equal(out.type, "assign");
  assert.equal(out.context.note, "ok");
  assert.match(out.text, /accorciato/);
  assert.ok(r.cut > 2_000_000);
});

test("più campi grandi: si accorcia anche quello annidato", () => {
  const msg = { type: "x", a: "1".repeat(700_000), b: { c: "2".repeat(700_000) } };
  const r = fitMessage(msg);
  assert.ok(Buffer.byteLength(r.json) <= MAX_PACKET_BYTES);
  assert.equal(JSON.parse(r.json).type, "x");
});

test("caratteri da escapare non sforano il limite", () => {
  const r = fitMessage({ type: "y", text: '"\n\\'.repeat(600_000) });
  assert.ok(Buffer.byteLength(r.json) <= MAX_PACKET_BYTES);
});
