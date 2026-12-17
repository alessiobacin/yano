import test from "node:test";
import assert from "node:assert/strict";
import { outline, codeMap } from "../src/codemap.mjs";

const src = `import x from "y";
export function alpha(a, b) {
  return a + b;
}
const beta = async (q) => q;
export class Gamma {
  method(z) {
    return z;
  }
}
test("fa una cosa", () => {});
`;

test("outline: funzioni, frecce, classi, metodi e test con il numero di riga", () => {
  const o = outline(src);
  assert.equal(o.lines, 12);
  assert.deepEqual(o.decls.map((d) => d.line), [2, 5, 6, 7, 11]);
  assert.equal(o.decls[0].text, "export function alpha(a, b)");
});

test("codeMap: solo file di codice, budget rispettato, priorità alle parole dell'obiettivo", () => {
  const big = Array.from({ length: 400 }, (_, i) => `export function f${i}() {}`).join("\n") + "\nexport function salvaPagamento() {}\n";
  const files = { "a.mjs": src, "b.mjs": big, "README.md": "# no" };
  const out = codeMap(Object.keys(files), (f) => files[f], { budgetTokens: 400, query: "salvaPagamento del cliente" });
  const text = out.join("\n");
  assert.ok(Math.ceil(text.length / 4) <= 420, `troppo lungo: ${text.length}`);
  assert.match(text, /a\.mjs \(12 righe\)/);
  assert.match(text, /salvaPagamento/);
  assert.match(text, /altre \d+ dichiarazioni/);
  assert.doesNotMatch(text, /README/);
});

test("codeMap: file illeggibili o nessun file di codice → niente blocco", () => {
  assert.deepEqual(codeMap(["x.md"], () => "a"), []);
  assert.deepEqual(codeMap(["x.mjs"], () => { throw new Error("no"); }), []);
});

test("outline: if, for e simili non sono dichiarazioni", () => {
  assert.deepEqual(outline("  if (a) {\n  for (x of y) {\n  ok(a) {\n").decls.map((d) => d.line), [3]);
});
