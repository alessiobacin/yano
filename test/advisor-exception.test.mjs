// Eccezione una tantum sull'advisor: vale solo con motivo, autore e scadenza futura.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { advisorExceptionActive } = await import("../src/config.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-exc-"));
const write = (o) => { const f = path.join(dir, "e.json"); fs.writeFileSync(f, JSON.stringify(o)); return f; };
const NOW = Date.parse("2026-12-08T20:00:00Z");

test("eccezione advisor: valida solo con motivo, autore e scadenza futura", () => {
  assert.equal(advisorExceptionActive(path.join(dir, "manca.json"), NOW), false);
  assert.equal(advisorExceptionActive(write({ fino: "2026-12-09T20:00:00Z", motivo: "q85", da: "utente" }), NOW), true);
  assert.equal(advisorExceptionActive(write({ fino: "2026-12-08T19:00:00Z", motivo: "q85", da: "utente" }), NOW), false);
  assert.equal(advisorExceptionActive(write({ fino: "2026-12-09T20:00:00Z", da: "utente" }), NOW), false);
  assert.equal(advisorExceptionActive(write({ fino: "2026-12-09T20:00:00Z", motivo: "q85" }), NOW), false);
  fs.writeFileSync(path.join(dir, "rotto.json"), "{");
  assert.equal(advisorExceptionActive(path.join(dir, "rotto.json"), NOW), false);
});
