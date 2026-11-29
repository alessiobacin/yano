import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPw, shotsWith, shots } from "../src/shots.mjs";

test("createPw prepara una sessione playwright-cli", () => {
  const p = createPw(os.tmpdir(), "http://127.0.0.1:1/");
  assert.equal(typeof p.pw, "function");
  assert.equal(typeof p.open, "function");
  assert.equal(typeof p.close, "function");
});

test("shotsWith fa quattro screenshot desktop/mobile × chiaro/scuro sulla stessa sessione", () => {
  const calls = [];
  const pw = (action, ...args) => { calls.push([action, ...args]); return ""; };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-shots-"));
  const names = shotsWith(pw, dir);
  assert.deepEqual(names, ["desktop-light.png", "mobile-light.png", "desktop-dark.png", "mobile-dark.png"]);
  // Per ogni tema: reload, poi resize+screenshot per desktop e mobile.
  assert.equal(calls.filter(([a]) => a === "screenshot").length, 4);
  assert.equal(calls.filter(([a]) => a === "resize").length, 4);
  assert.deepEqual(calls.filter(([a]) => a === "resize").map((c) => c.slice(1)), [["1280", "800"], ["390", "844"], ["1280", "800"], ["390", "844"]]);
  assert.ok(calls.some(([a, code]) => a === "run-code" && /colorScheme: 'dark'/.test(code)));
});

test("shots rifiuta un url non http", () => {
  assert.throws(() => shots("ftp://x"), /uso: yano shots/);
});
