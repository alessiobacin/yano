import test from "node:test";
import assert from "node:assert/strict";
import { createReadGuard, shortenGrep, READ_MAX_LINES } from "../src/readguard.mjs";

test("read: la stessa lettura su un file invariato è bloccata, cambiando il file o l'intervallo no", () => {
  let mtime = 1;
  const g = createReadGuard({ cwd: "/w", stat: () => ({ mtimeMs: mtime }), lines: () => 10 });
  assert.equal(g.beforeRead({ path: "a.mjs" }).block, undefined);
  assert.equal(g.beforeRead({ path: "a.mjs" }).block, true);
  assert.equal(g.beforeRead({ path: "a.mjs", offset: 5, limit: 3 }).block, undefined);
  mtime = 2;
  assert.equal(g.beforeRead({ path: "a.mjs" }).block, undefined);
  g.reset();
  assert.equal(g.beforeRead({ path: "a.mjs" }).block, undefined);
});

test("read: file lungo senza limite → limite impostato e nota", () => {
  const g = createReadGuard({ cwd: "/w", stat: () => ({ mtimeMs: 1 }), lines: () => 3000 });
  const input = { path: "big.mjs" };
  const r = g.beforeRead(input);
  assert.equal(input.limit, READ_MAX_LINES);
  assert.match(r.note, /3000 righe/);
  const small = { path: "big.mjs", offset: 100, limit: 50 };
  assert.equal(g.beforeRead(small).note, undefined);
});

test("read: file inesistente → nessun intervento (decide lo strumento)", () => {
  const g = createReadGuard({ stat: () => { throw new Error("ENOENT"); } });
  assert.deepEqual(g.beforeRead({ path: "x" }), {});
});

test("grep: oltre 60 righe si tagliano, sotto no", () => {
  assert.equal(shortenGrep("a\nb"), null);
  const out = shortenGrep(Array.from({ length: 200 }, (_, i) => `f:${i}`).join("\n"));
  assert.equal(out.split("\n").length, 56);
  assert.match(out, /145 righe omesse/);
});
