import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPw, shotsWith, shots } from "../src/shots.mjs";
import { MEASURES } from "../src/visual/measures.mjs";

test("createPw prepara una sessione playwright-cli, touch solo se richiesto", () => {
  const p = createPw(os.tmpdir(), "http://127.0.0.1:1/");
  assert.equal(typeof p.pw, "function");
  assert.equal(typeof p.open, "function");
  assert.equal(typeof p.close, "function");
  const calls = [];
  const exec = (_cmd, args) => { calls.push(args); return ""; };
  createPw(os.tmpdir(), "http://127.0.0.1:1/", { exec }).open();
  createPw(os.tmpdir(), "http://127.0.0.1:1/", { mobile: true, exec }).open();
  assert.deepEqual(calls[0].slice(1), ["open", "http://127.0.0.1:1/"]);
  assert.deepEqual(calls[1].slice(1), ["open", "--mobile", "http://127.0.0.1:1/"]);
});

// Un errore di execFileSync con il codice dato: come node lo costruisce al timeout.
const fail = (code) => Object.assign(new Error(`exec ${code}`), { code });

test("createPw dà 120 s a ogni comando playwright-cli e un solo nuovo tentativo sul timeout", () => {
  const calls = [];
  const exec = (_cmd, args, opts) => { calls.push({ args, opts }); return "ok"; };
  const p = createPw(os.tmpdir(), "http://127.0.0.1:1/", { exec });
  assert.equal(p.open(), "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.timeout, 120_000);
  assert.deepEqual(calls[0].args.slice(1), ["open", "http://127.0.0.1:1/"]);
});

test("createPw passa a playwright-cli l'ambiente del browser anche con le variabili PLAYWRIGHT* assenti", () => {
  const saved = {};
  for (const k of ["PLAYWRIGHT_MCP_BROWSER", "PLAYWRIGHT_BROWSERS_PATH", "CHROME_PATH"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    let env;
    createPw(os.tmpdir(), "http://127.0.0.1:1/", { exec: (_cmd, _args, opts) => { env = opts.env; return ""; } }).open();
    assert.equal(env.PLAYWRIGHT_MCP_BROWSER, "chromium");
    assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, fs.existsSync("/opt/ms-playwright") ? "/opt/ms-playwright" : undefined);
    assert.equal(env.CHROME_PATH, fs.existsSync("/usr/local/bin/chrome") ? "/usr/local/bin/chrome" : undefined);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("createPw ritenta una volta dopo ETIMEDOUT e restituisce l'esito del secondo tentativo", () => {
  const calls = [];
  const exec = (_cmd, args) => {
    calls.push(args);
    if (calls.length === 1) throw fail("ETIMEDOUT");
    return "tardi ma buono";
  };
  assert.equal(createPw(os.tmpdir(), "http://127.0.0.1:1/", { exec }).open(), "tardi ma buono");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
});

test("createPw rilancia il secondo ETIMEDOUT: due tentativi, nessun falso successo", () => {
  let n = 0;
  const exec = () => { n += 1; throw fail("ETIMEDOUT"); };
  assert.throws(() => createPw(os.tmpdir(), "http://127.0.0.1:1/", { exec }).open(), { code: "ETIMEDOUT" });
  assert.equal(n, 2);
});

test("createPw non ritenta un errore vero: una chiamata, stesso errore", () => {
  const boom = Object.assign(new Error("exit 1"), { code: 1, status: 1 });
  let n = 0;
  const exec = () => { n += 1; throw boom; };
  assert.throws(() => createPw(os.tmpdir(), "http://127.0.0.1:1/", { exec }).open(), (e) => e === boom);
  assert.equal(n, 1);
});

test("shotsWith fa uno screenshot per misura e tema, ridimensionando la finestra", () => {
  const calls = [];
  const pw = (action, ...args) => { calls.push([action, ...args]); return ""; };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-shots-"));
  const names = shotsWith(pw, dir, { measures: MEASURES.filter((m) => m.phase === "desktop"), schemes: ["light"] });
  assert.deepEqual(names, ["desktop-1280x800-light.png", "desktop-1440x900-light.png", "desktop-1920x1080-light.png"]);
  assert.deepEqual(calls.filter(([a]) => a === "resize").map((c) => c.slice(1)), [["1280", "800"], ["1440", "900"], ["1920", "1080"]]);
  assert.equal(calls.filter(([a]) => a === "screenshot").length, 3);
  // Un solo reload per tema, prima delle misure.
  assert.equal(calls.filter(([a]) => a === "run-code").length, 1);
  assert.ok(calls.some(([a, c]) => a === "run-code" && /colorScheme: 'light'/.test(c)));
});

test("shots apre due sessioni: desktop normale e poi touch --mobile; undici file in ordine", () => {
  const opened = [];
  const create = (_cwd, _url, { mobile = false } = {}) => {
    const rec = { mobile, closed: false, calls: [] };
    opened.push(rec);
    return { pw: (a, ...args) => { rec.calls.push([a, ...args]); return ""; }, open: () => rec.calls.push(["open"]), close: () => { rec.closed = true; } };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-shots-"));
  const files = shots("http://127.0.0.1:1/", dir, { createPw: create });
  assert.deepEqual(files.map((f) => path.basename(f)), [
    "desktop-1280x800-light.png", "desktop-1440x900-light.png", "desktop-1920x1080-light.png", "desktop-1280x800-dark.png",
    "phone-360x740-light.png", "phone-390x844-light.png", "phone-430x932-light.png", "phone-844x390-light.png",
    "tablet-820x1180-light.png", "tablet-1180x820-light.png", "phone-390x844-dark.png",
  ]);
  assert.equal(files.length, 11);
  assert.ok(files.every((f) => path.dirname(f) === path.resolve(dir)));
  // Desktop prima, touch dopo: due sessioni, aperte e chiuse, la seconda in emulazione mobile.
  assert.deepEqual(opened.map((o) => o.mobile), [false, true]);
  assert.ok(opened.every((o) => o.closed && o.calls.some(([a]) => a === "open")));
});

test("shots rifiuta un url non http", () => {
  assert.throws(() => shots("ftp://x"), /uso: yano shots/);
});
