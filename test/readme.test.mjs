// Il README dice quello che il motore fa sugli ambienti (contratto t67, criterio 22).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const readme = fs.readFileSync(path.join(import.meta.dirname, "..", "README.md"), "utf8");

test("README: i tre ambienti sono obbligatori e spiegati", () => {
  for (const needle of ["sviluppo", "staging", "production"]) assert.match(readme, new RegExp(needle), `manca ${needle}`);
  assert.match(readme, /dati finti/i);
  assert.match(readme, /anonim/i);
});

test("README: chi approva, backup e rollback, limiti", () => {
  assert.match(readme, /nessun agente può approvare|agente approva o salta/i);
  assert.match(readme, /yano release approve/);
  assert.match(readme, /rollback/);
  assert.match(readme, /Postgres/);
  assert.match(readme, /\/health\/environments/);
  assert.match(readme, /stesso commit/);
});
