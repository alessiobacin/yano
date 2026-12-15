// Il raggruppamento dei controlli DOM in un solo viaggio del browser è un requisito di velocità:
// Playwright costa più della logica. Se qualcuno rimette 6 `run-code` separati, questi test falliscono.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { code } from "../src/visual/dom.js";

test("dom.js espone una sonda unica con i cinque controlli", () => {
  assert.equal(typeof code.probe, "function", "code.probe deve esistere");
  const snippet = code.probe({ width: 1280, height: 800, label: "Salva", axe: "/tmp/axe.min.js" });
  for (const name of ["consoleErrors", "overflow", "labelRect", "hit", "axe"]) assert.ok(snippet.includes(name), `${name} deve stare nella stessa sonda`);
  assert.equal((snippet.match(/page\.evaluate/g) || []).length, 1, "un solo evaluate: un solo run-code");
  assert.match(snippet, /page\.addScriptTag/, "axe va caricato nel run-code, non dentro evaluate dove page non esiste");
  assert.equal(/await page\.addScriptTag/.test(snippet.slice(snippet.indexOf("page.evaluate"))), false, "nessun page.addScriptTag dentro evaluate");
});

test("createPage ha una sola sonda attiva, quella di dom.js", () => {
  const src = fs.readFileSync(new URL("../src/visual/checks.mjs", import.meta.url), "utf8");
  assert.match(src, /probe: \(opts\) => runCode\(pw, code\.probe\(opts\)\)/, "la sonda attiva deve usare code.probe");
  assert.equal((src.match(/^\s*(?:async )?probe(?:\(|:)/gm) || []).length, 1, "una sola definizione di probe: la seconda nasconde la prima");
});

test("visual-dom usa la sonda unica", () => {
  const src = fs.readFileSync(new URL("./visual-dom.test.mjs", import.meta.url), "utf8");
  assert.match(src, /page\.probe\(/);
  for (const name of ["consoleErrors", "overflow", "labelRect", "hitTest", "axe"]) {
    assert.equal(new RegExp(`page\\.${name}\\(`).test(src), false, `nessun controllo separato ${name}: sempre la sonda unica`);
  }
});
