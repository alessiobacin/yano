// Sicurezza limits.json: niente path arbitrari, chiavi pericolose, permessi 0600, scrittura atomica con rollback.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-limits-sec-"));
process.env.TMPDIR = path.join(tmp, "tmp");
process.env.HOME = path.join(tmp, "user-home");
process.env.YANO_HOME = path.join(tmp, "home-default");
fs.mkdirSync(process.env.TMPDIR, { recursive: true });
fs.mkdirSync(process.env.HOME, { recursive: true });

const templateFile = fileURLToPath(new URL("../config/limits.json", import.meta.url));
const template = JSON.parse(fs.readFileSync(templateFile, "utf8"));
let homeSeq = 0;
const freshHome = () => {
  const home = path.join(tmp, `home-${++homeSeq}`);
  process.env.YANO_HOME = home;
  return home;
};
const activeFile = () => path.join(process.env.YANO_HOME, "limits.json");
const readActive = () => JSON.parse(fs.readFileSync(activeFile(), "utf8"));
const writeActive = (cfg) => {
  fs.mkdirSync(process.env.YANO_HOME, { recursive: true, mode: 0o700 });
  fs.writeFileSync(activeFile(), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
};
const entries = (dir) => fs.readdirSync(dir).sort();
const isInside = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

const { limitsConfig, effectiveLimits, setLimit } = await import("../src/limits.mjs");

test("HOME/TMPDIR isolati: nessun test tocca la home vera", () => {
  assert.ok(isInside(tmp, process.env.HOME));
  assert.ok(isInside(tmp, process.env.TMPDIR));
  assert.ok(isInside(tmp, process.env.YANO_HOME));
});

test("path arbitrari rifiutati: nessuna scrittura fuori dalla home finta", () => {
  const home = freshHome();
  limitsConfig();
  const victim = path.join(tmp, "vittima.json");
  const victimBody = '{"intatto":true}\n';
  fs.writeFileSync(victim, victimBody, { mode: 0o600 });
  const before = fs.readFileSync(activeFile(), "utf8");

  for (const opts of [
    { level: "L1", file: victim },
    { level: "L1", path: victim },
    { level: "L1", home: path.dirname(victim) },
    { level: "L1", target: victim },
    { level: "L1", dir: tmp },
  ]) {
    assert.throws(() => setLimit("stepTokens", 42, opts), /opzione|sconosciut/i);
  }
  assert.equal(fs.readFileSync(victim, "utf8"), victimBody);
  assert.equal(fs.readFileSync(activeFile(), "utf8"), before);
  assert.deepEqual(entries(home), ["limits.json"]);
});

test("chiavi pericolose, prototype pollution e identificatori con traversal rifiutati", () => {
  freshHome();
  limitsConfig();

  for (const field of ["__proto__", "constructor", "prototype", "stepTokens.__proto__", "../x"]) {
    assert.throws(() => setLimit(field, 10, { level: "L1" }), /sconosciut|non noto/i);
  }
  for (const role of ["__proto__", "constructor", "prototype", "../x", "a/b", "a\\b", "a.b", "..", "", "con spazio"]) {
    assert.throws(() => setLimit("stepTokens", 10, { level: "L1", role }), /ruolo|identificatore/i);
  }
  for (const team of ["__proto__", "constructor", "prototype", "../x", "a/b", "a\\b", "a.b", "..", "", "con spazio"]) {
    assert.throws(() => setLimit("stepTokens", 10, { level: "L1", team }), /team|identificatore/i);
  }
  assert.throws(() => effectiveLimits({ role: "__proto__" }), /ruolo|identificatore/i);
  assert.throws(() => effectiveLimits({ team: "constructor" }), /team|identificatore/i);
  assert.throws(() => effectiveLimits({ level: "L1", role: "../x" }), /ruolo|identificatore/i);
  assert.throws(() => effectiveLimits({ level: "L1", team: "a/b" }), /team|identificatore/i);

  // File manomesso con chiavi pericolose o campi extra: lettura rifiutata, prototipo intatto.
  const raw = JSON.stringify(template);
  const evilField = raw.replace(
    '"description":"Token di contesto prima della compattazione automatica"',
    '"description":"Token di contesto prima della compattazione automatica","__proto__":{"polluted":true}',
  );
  fs.writeFileSync(activeFile(), evilField, { mode: 0o600 });
  assert.throws(() => limitsConfig(), /chiave sconosciuta|pericolos|sconosciut/i);
  assert.equal({}.polluted, undefined);

  const rawTop = raw.replace('"version":1', '"version":1,"__proto__":{"polluted":true}');
  fs.writeFileSync(activeFile(), rawTop, { mode: 0o600 });
  assert.throws(() => limitsConfig(), /chiave sconosciuta|pericolos|sconosciut/i);
  assert.equal({}.polluted, undefined);

  const evilRole = raw.replace('"researcher":{', '"__proto__":{"L0":1,"L1":1,"L2":1,"L3":1},"researcher":{');
  fs.writeFileSync(activeFile(), evilRole, { mode: 0o600 });
  assert.throws(() => limitsConfig(), /chiave sconosciuta|pericolos|sconosciut/i);
  assert.equal({}.polluted, undefined);
  writeActive(structuredClone(template));

  const inherited = Object.create({ YANO_LIMIT_STEP_TOKENS: "999999" });
  assert.equal(effectiveLimits({ level: "L1", env: inherited }).stepTokens, 12000000);
});

test("permessi 0600 riaffermati a ogni scrittura e nessun file temporaneo residuo", () => {
  const home = freshHome();
  limitsConfig();
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  fs.chmodSync(activeFile(), 0o644);
  setLimit("compactions", 10, { level: "L1" });
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  fs.chmodSync(activeFile(), 0o666);
  setLimit("stepTokens", 1000, { level: "L2", role: "designer" });
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  fs.chmodSync(activeFile(), 0o640);
  setLimit("taskTokens", 2000, { level: "L0", team: "alfa" });
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  assert.deepEqual(entries(home), ["limits.json"]);
});

test("errore simulato a metà scrittura: tmp rimosso, vecchio file intatto e 0600", () => {
  const home = freshHome();
  limitsConfig();
  setLimit("stepInferences", 456, { level: "L1" });
  const oldBytes = fs.readFileSync(activeFile());
  const oldMode = fs.statSync(activeFile()).mode & 0o777;
  assert.equal(oldMode, 0o600);

  for (const method of ["fsyncSync", "renameSync"]) {
    const original = fs[method];
    let calls = 0;
    const m = mock.method(fs, method, (...args) => {
      calls += 1;
      // fsyncSync fallisce sulla scrittura del tmp; renameSync fallisce sul rename finale.
      if (method === "fsyncSync" || method === "renameSync") throw new Error(`guasto simulato ${method}`);
      return original.apply(fs, args);
    });
    try {
      assert.throws(() => setLimit("stepInferences", 999, { level: "L2" }), new RegExp(`guasto simulato ${method}`));
    } finally {
      m.mock.restore();
    }
    assert.ok(calls >= 1);
    assert.deepEqual(fs.readFileSync(activeFile()), oldBytes, `vecchio file intatto dopo ${method}`);
    assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
    assert.deepEqual(entries(home), ["limits.json"], `nessun tmp residuo dopo ${method}`);
    assert.equal(readActive().fields.stepInferences.levels.L2, template.fields.stepInferences.levels.L2);
  }
});

test("errore su fchmod: tmp rimosso e file precedente intatto", () => {
  const home = freshHome();
  limitsConfig();
  const oldBytes = fs.readFileSync(activeFile());
  let calls = 0;
  const m = mock.method(fs, "fchmodSync", () => {
    calls += 1;
    throw new Error("chmod simulato fallito");
  });
  try {
    assert.throws(() => setLimit("planInferences", 321, { level: "L3" }), /chmod simulato fallito/);
  } finally {
    m.mock.restore();
  }
  assert.ok(calls >= 1);
  assert.deepEqual(fs.readFileSync(activeFile()), oldBytes);
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  assert.deepEqual(entries(home), ["limits.json"]);
});
