import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../src/config.mjs";

// Guardia del contratto v10: l'insieme rilevante per il giro di scansione comprende anche i
// finding deterministici non gravi dello scanner locale (`tool === "yano"`).
const doc = fs.readFileSync(path.join(ROOT, "docs/api-contract.md"), "utf8");

test("contratto: l'insieme rilevante della scansione comprende i finding yano non gravi", () => {
  assert.match(doc, /tool === "yano"/);
  assert.match(doc, /ascolto-0\.0\.0\.0/);
  assert.match(doc, /cors-aperto/);
  assert.match(doc, /f\.grave === true \|\| \(f\.tool === "yano"/);
  assert.match(doc, /anche con `report\.grave`? ?`?false`?|anche con `grave: false`|anche con `report\.grave: ?false`/);
});

test("contratto: nessuna formulazione vecchia («solo gravi» per graveKeys/findings.filter)", () => {
  assert.equal(/`graveKeys`: le chiavi \(ordinate\) delle segnalazioni \*\*gravi\*\*/.test(doc), false);
  assert.equal(/findings\.filter\(f => f\.grave\)/.test(doc), false);
  assert.equal(/prima\*\* scansione grave/.test(doc), false);
});
