// Sicurezza limits.json: niente path arbitrari, chiavi pericolose, permessi 0600, scrittura atomica con rollback.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-limits-sec-"));
process.env.TMPDIR = path.join(tmp, "tmp");
process.env.HOME = path.join(tmp, "user-home");
process.env.YANO_HOME = path.join(tmp, "home-default");
fs.mkdirSync(process.env.TMPDIR, { recursive: true });
fs.mkdirSync(process.env.HOME, { recursive: true });

const templateFile = fileURLToPath(new URL("../config/limits.json", import.meta.url));
const moduleFile = fileURLToPath(new URL("../src/limits.mjs", import.meta.url));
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
const runNode = (code, { timeoutMs = 0, env = {} } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, timeoutMs)
      : null;
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, out, err, timedOut });
    });
  });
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

test("scritture concorrenti: sei processi su campi diversi non perdono aggiornamenti", async () => {
  const home = freshHome();
  limitsConfig();
  const updates = [
    ["compactions", 101],
    ["stepInferences", 102],
    ["taskTokens", 103],
    ["planInferences", 104],
    ["contextTokens", 105],
    ["stepTokens", 106],
  ];
  const results = await Promise.all(
    updates.map(([field, value]) =>
      runNode(
        `process.env.YANO_HOME = ${JSON.stringify(home)};\n` +
          `const { setLimit } = await import(${JSON.stringify(moduleFile)});\n` +
          `setLimit(${JSON.stringify(field)}, ${value}, { level: "L1" });\n`,
        { env: { YANO_HOME: home } },
      ),
    ),
  );
  for (const [i, r] of results.entries()) {
    assert.equal(r.timedOut, false, `processo ${i} non deve restare appeso`);
    assert.equal(r.code, 0, `processo ${i} fallito: ${r.err}`);
  }
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  const active = readActive();
  for (const [field, value] of updates) {
    assert.equal(active.fields[field].levels.L1, value, `aggiornamento perso su ${field}`);
  }
  assert.deepEqual(entries(home), ["limits.json"], "nessun lock o tmp residuo");
});

test("FIFO al posto di limits.json: errore chiaro e nessun blocco", async () => {
  const home = freshHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const fifo = spawnSync("mkfifo", [activeFile()], { encoding: "utf8" });
  assert.equal(fifo.status, 0, `mkfifo fallito: ${fifo.stderr}`);
  const r = await runNode(
    `process.env.YANO_HOME = ${JSON.stringify(home)};\n` +
      `const { limitsConfig } = await import(${JSON.stringify(moduleFile)});\n` +
      `const t0 = Date.now();\n` +
      `try { limitsConfig(); process.exit(0); } catch (err) { console.log(JSON.stringify({ ms: Date.now() - t0, msg: err.message })); process.exit(1); }\n`,
    { timeoutMs: 3000, env: { YANO_HOME: home } },
  );
  assert.equal(r.timedOut, false, "limitsConfig bloccato sulla FIFO");
  assert.equal(r.code, 1, `uscita inattesa: ${r.out} ${r.err}`);
  const info = JSON.parse(r.out.trim());
  assert.match(info.msg, /file regolare/i);
  assert.ok(info.ms < 1000, `errore troppo lento: ${info.ms}ms`);
  assert.deepEqual(entries(home), ["limits.json"]);
});

test("lettura riafferma i permessi: cartella 0700 e copia attiva 0600", () => {
  const home = freshHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o755 });
  fs.chmodSync(home, 0o755);
  writeActive(structuredClone(template));
  fs.chmodSync(home, 0o755);
  fs.chmodSync(activeFile(), 0o644);
  const cfg = limitsConfig();
  assert.equal(cfg.version, 1);
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.deepEqual(entries(home), ["limits.json"]);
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
