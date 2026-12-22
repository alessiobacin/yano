import test from "node:test";
import assert from "node:assert/strict";
import { backendOnlyOf } from "../src/development.mjs";
import { visualApplicable } from "../src/engine.mjs";

const scriptsOnly = { scripts: { test: "node --test" } };

test("html/css senza script dev/start né dipendenze UI: solo backend, anche se il brief dice «pagina»", () => {
  const r = backendOnlyOf(["src/statuspage/page.html", "src/statuspage/page.css", "src/vault.mjs"], scriptsOnly, { brief: "prove sulla pagina di stato e sulla dashboard" });
  assert.equal(r.backendOnly, true);
});

test("senza package.json e con file html: solo backend (nessun modo di avviarlo)", () => {
  assert.equal(backendOnlyOf(["index.html", "a.mjs"], undefined, { brief: "" }).backendOnly, true);
});

test("con script dev e file di interfaccia la QA visuale resta", () => {
  const r = backendOnlyOf(["src/page.html"], { scripts: { dev: "node server.mjs" } }, { brief: "" });
  assert.equal(r.backendOnly, false);
});

test("con una dipendenza UI la QA visuale resta", () => {
  assert.equal(backendOnlyOf(["src/App.tsx"], { dependencies: { react: "18" } }, {}).backendOnly, false);
});

test("progetto nuovo con brief di interfaccia: resta con interfaccia", () => {
  assert.equal(backendOnlyOf([], undefined, { brief: "una dashboard nuova" }).backendOnly, false);
});

test("un task backendOnly non fa mai QA visuale, qualunque file tocchi", () => {
  const task = { development: { backendOnly: true }, steps: { frontend: { skipped: false }, backend: { files: ["a/page.html"] } }, playbook: { steps: [{ id: "backend" }] } };
  assert.equal(visualApplicable(task), false);
});
