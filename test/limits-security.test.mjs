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

// --- Processo reale bin/yano.mjs limits (t141-CLI-3): HOME/YANO_HOME/TMPDIR solo nel tmp del file.
const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const binFile = path.join(rootDir, "bin", "yano.mjs");
let cliSeq = 0;
const listRecursive = (base) => {
  if (!fs.existsSync(base)) return [];
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      out.push(path.relative(base, full));
      if (fs.statSync(full).isDirectory()) walk(full);
    }
  };
  walk(base);
  return out;
};
const freshCliHome = () => {
  const base = fs.mkdtempSync(path.join(tmp, `cli-${++cliSeq}-`));
  const home = path.join(base, "home");
  const tmpDir = path.join(base, "tmp");
  const yanoHome = path.join(base, "yano-home");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(yanoHome, { recursive: true, mode: 0o700 });
  fs.chmodSync(yanoHome, 0o700);
  fs.writeFileSync(path.join(yanoHome, "limits.json"), JSON.stringify(structuredClone(template), null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(path.join(yanoHome, "limits.json"), 0o600);
  const victim = path.join(base, "vittima.json");
  const victimBody = '{"intatto":true}\n';
  fs.writeFileSync(victim, victimBody, { mode: 0o600 });
  return { base, home, tmpDir, yanoHome, victim, victimBody };
};
const runCli = (ctx, args) => {
  const r = spawnSync(process.execPath, [binFile, "limits", ...args], {
    cwd: rootDir,
    encoding: "utf8",
    timeout: 30000,
    env: {
      ...process.env,
      HOME: ctx.home,
      TMPDIR: ctx.tmpDir,
      TMP: ctx.tmpDir,
      TEMP: ctx.tmpDir,
      YANO_HOME: ctx.yanoHome,
      YANO_WORK: path.join(ctx.base, "work"),
    },
  });
  assert.equal(r.error, undefined, `spawn CLI fallito per ${args.join(" ")}: ${r.error}`);
  const out = r.stdout ?? "";
  const err = r.stderr ?? "";
  // Dipendenze bin/yano.mjs (broker/ ssh2 via src/vault.mjs) installate dal runner suite
  // (src/tests.mjs): se mancano, import muore prima del parsing — fallimento forte, mai skip.
  assert.doesNotMatch(err, /ERR_MODULE_NOT_FOUND/, `dipendenze CLI non installate per ${args.join(" ")}: ${err.split("\n")[0]}`);
  return { code: r.status, out, err };
};
const fileState = (file) => (fs.existsSync(file) ? { bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 } : null);
const snapshot = (ctx) => ({
  ctx,
  victim: fileState(ctx.victim),
  templateFile: fileState(templateFile),
  active: fileState(path.join(ctx.yanoHome, "limits.json")),
  outside: listRecursive(ctx.base).filter((rel) => !rel.startsWith("yano-home") && rel !== "yano-home"),
});
const assertUnchangedExceptLimits = (snap) => {
  const { ctx } = snap;
  assert.deepEqual(fileState(ctx.victim), snap.victim, "file esterno vittima modificato da CLI");
  assert.deepEqual(fileState(templateFile), snap.templateFile, "template config/limits.json modificato da CLI");
  assert.deepEqual(listRecursive(ctx.base).filter((rel) => !rel.startsWith("yano-home") && rel !== "yano-home"), snap.outside, "file creati fuori da YANO_HOME");
  if (fs.existsSync(ctx.yanoHome)) assert.deepEqual(entries(ctx.yanoHome), fs.existsSync(path.join(ctx.yanoHome, "limits.json")) ? ["limits.json"] : [], "residui in YANO_HOME");
};
const assertLimitUnchanged = (snap) => assert.deepEqual(fileState(path.join(snap.ctx.yanoHome, "limits.json")), snap.active, "limits.json scritto dopo errore di parsing");
const assertParseError = (r, args) => {
  assert.equal(r.code, 1, `atteso exit 1 per ${args.join(" ")}: out=${r.out} err=${r.err}`);
  assert.equal(r.out, "", `stdout non vuoto su errore per ${args.join(" ")}`);
  assert.notEqual(r.err.trim(), "", `stderr vuoto su errore per ${args.join(" ")}`);
  assert.doesNotMatch(r.out, /taskTokens:/);
};
const FAKE_WHY = ["why-", "finto", "-motivo"];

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

test("CLI: flag path-like --path/--config/--home/--file e alias rifiutati su show/set/grant/answer", () => {
    const ctx = freshCliHome();
    const flags = ["--path", "--config", "--home", "--file", "--out", "--dir", "--target"];
    const builds = [
      (f, v) => ["show", f, v],
      (f, v) => ["show", `${f}=${v}`],
      (f, v) => ["set", "taskTokens", "2000000", f, v],
      (f, v) => ["set", "taskTokens", "2000000", `${f}=${v}`],
      (f, v) => ["grant", "t1", "taskTokens", "--amount", "100", "--why", FAKE_WHY.join(""), f, v],
      (f, v) => ["answer", "t1", "cancel", f, v],
    ];
    for (const build of builds) {
      for (const flag of flags) {
        const snap = snapshot(ctx);
        const args = build(flag, ctx.victim);
        const r = runCli(ctx, args);
        assertParseError(r, args);
        assert.match(r.err, /flag sconosciut|non pertinente/i, `${args.join(" ")}: ${r.err}`);
        assertUnchangedExceptLimits(snap);
        assertLimitUnchanged(snap);
      }
    }
});

test("CLI: posizionali path-like rifiutati senza scritture", () => {
    const ctx = freshCliHome();
    const cases = [
      ["set", "../x", "100"],
      ["set", "/abs/path", "100"],
      ["set", "a/b", "100"],
      ["set", "taskTokens", "a/b"],
      ["grant", "../t1", "taskTokens", "--amount", "100", "--why", "x"],
      ["grant", "/abs/path", "taskTokens", "--amount", "100", "--why", "x"],
      ["answer", "/abs/path", "cancel"],
      ["answer", "t1", "grant", "../x"],
      ["show", ctx.victim],
    ];
    for (const args of cases) {
      const snap = snapshot(ctx);
      const r = runCli(ctx, args);
      assertParseError(r, args);
      assertUnchangedExceptLimits(snap);
      assertLimitUnchanged(snap);
    }
});

test("CLI: errori di parsing non scrivono nulla e nessuna conferma falsa", () => {
    const ctx = freshCliHome();
    const cases = [
      ["set", "maxParallelGlobal", "999"],
      ["set", "taskTokens", "0"],
      ["set", "taskTokens", "3000000", "--level", "L1", "--round", "1"],
      ["set", "taskTokens", "3000000", "--level=L9"],
      ["set", "taskTokens", "3000000", "--strano", ctx.victim],
    ];
    for (const args of cases) {
      const snap = snapshot(ctx);
      const r = runCli(ctx, args);
      assertParseError(r, args);
      assert.doesNotMatch(r.out, /"field"/);
      assertUnchangedExceptLimits(snap);
      assertLimitUnchanged(snap);
    }
});

test("CLI set valido: YANO_HOME 0700, limits.json 0600, nessun residuo", () => {
    const ctx = freshCliHome();
    const snap = snapshot(ctx);
    let r = runCli(ctx, ["set", "taskTokens", "2000000"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /taskTokens:\s*2000000/);
    assert.equal(fs.statSync(ctx.yanoHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(ctx.yanoHome, "limits.json")).mode & 0o777, 0o600);
    assert.deepEqual(entries(ctx.yanoHome), ["limits.json"]);
    const active = JSON.parse(fs.readFileSync(path.join(ctx.yanoHome, "limits.json"), "utf8"));
    assert.equal(active.fields.taskTokens.levels.L0, 2000000);
    r = runCli(ctx, ["set", "maxParallelGlobal", "2"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.statSync(ctx.yanoHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(ctx.yanoHome, "limits.json")).mode & 0o777, 0o600);
    assert.deepEqual(entries(ctx.yanoHome), ["limits.json"]);
    assertUnchangedExceptLimits(snap);
});

test("CLI show: nessun effetto collaterale fuori limits.json, permessi riaffermati", () => {
    const ctx = freshCliHome();
    let snap = snapshot(ctx);
    let r = runCli(ctx, ["show"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /contextTokens:/);
    assertUnchangedExceptLimits(snap);
    assert.equal(fs.statSync(ctx.yanoHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(ctx.yanoHome, "limits.json")).mode & 0o777, 0o600);
    snap = snapshot(ctx);
    r = runCli(ctx, ["show", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(JSON.parse(r.out).fields);
    assertUnchangedExceptLimits(snap);
    const bare = fs.mkdtempSync(path.join(tmp, `cli-show-${++cliSeq}-`));
    const bareCtx = { base: bare, home: path.join(bare, "home"), tmpDir: path.join(bare, "tmp"), yanoHome: path.join(bare, "yano-home"), victim: path.join(bare, "vittima.json"), victimBody: '{"intatto":true}\n' };
    fs.mkdirSync(bareCtx.home, { recursive: true });
    fs.mkdirSync(bareCtx.tmpDir, { recursive: true });
    fs.writeFileSync(bareCtx.victim, bareCtx.victimBody, { mode: 0o600 });
    const bareSnap = snapshot(bareCtx);
    r = runCli(bareCtx, ["show"]);
    assert.equal(r.code, 0, r.err);
    assertUnchangedExceptLimits(bareSnap);
    if (fs.existsSync(path.join(bareCtx.yanoHome, "limits.json"))) {
      assert.equal(fs.statSync(bareCtx.yanoHome).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(bareCtx.yanoHome, "limits.json")).mode & 0o777, 0o600);
    }
});

test("CLI grant/answer con input estranei o payload valido: nessuna scrittura fuori limits.json", () => {
    const ctx = freshCliHome();
    const parseCases = [
      ["grant", "t1", "taskTokens", "--amount", "100"],
      ["grant", "t1", "taskTokens", "--to", "100", "--amount", "50", "--why", "x"],
      ["grant", "t1", "maxParallelGlobal", "--amount", "100", "--why", "x"],
      ["answer", "t1", "bogus"],
      ["answer", "t1", "resume", "--why", "x"],
      ["answer", "t1", "resume", "taskTokens"],
    ];
    for (const args of parseCases) {
      const snap = snapshot(ctx);
      const r = runCli(ctx, args);
      assertParseError(r, args);
      assertUnchangedExceptLimits(snap);
      assertLimitUnchanged(snap);
    }
    // Payload sintatticamente valido: in env isolato il motore non c'e (operazione sconosciuta);
    // si asseriscono solo invarianti di sicurezza, mai un successo inventato.
    for (const args of [
      ["grant", "t1", "taskTokens", "--amount", "100", "--why", FAKE_WHY.join("")],
      ["answer", "t1", "grant", "taskTokens", "--amount", "100", "--why", FAKE_WHY.join("")],
      ["answer", "t1", "cancel"],
    ]) {
      const snap = snapshot(ctx);
      const r = runCli(ctx, args);
      assert.notEqual(r.code, 0, `payload valido senza motore non deve confermare: ${args.join(" ")} out=${r.out}`);
      assert.equal(r.out, "", `stdout non vuoto senza motore: ${args.join(" ")}`);
      assertUnchangedExceptLimits(snap);
      assertLimitUnchanged(snap);
      assert.deepEqual(entries(ctx.yanoHome), ["limits.json"]);
    }
});

test("CLI: diagnostica solo su stderr, stdout vuoto su ogni errore di parsing", () => {
    const ctx = freshCliHome();
    const cases = [
      ["show", "--path", ctx.victim],
      ["set", "taskTokens", "2000000", "--config", ctx.victim],
      ["set", "../x", "100"],
      ["grant", "t1", "taskTokens", "--amount", "100"],
      ["answer", "t1", "bogus"],
    ];
    for (const args of cases) {
      const r = runCli(ctx, args);
      assert.equal(r.code, 1, `${args.join(" ")}: ${r.err}`);
      assert.equal(r.out, "", `${args.join(" ")} ha stampato su stdout`);
      assert.notEqual(r.err.trim(), "");
      assert.match(r.err, /^yano: /);
    }
});
