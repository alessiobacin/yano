// Scala delle soglie (t116a): template unica sorgente, lettura senza cache, precedenza env > team > ruolo > livello.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// HOME e TMPDIR finti, decisi prima dell'import: mai toccare ~/.yano o ~/.ssh veri.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-limits-"));
process.env.TMPDIR = path.join(tmp, "tmp");
process.env.HOME = path.join(tmp, "user-home");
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
const entries = (dir) => fs.readdirSync(dir, { withFileTypes: true }).map((e) => e.name).sort();

const { limitsConfig, effectiveLimits, fieldSchema, setLimit, envOverride, parallelLimits, parallelConfigured, parallelSchema, setParallelLimit, limitsShow } = await import("../src/limits.mjs");

test("template: versione, nove soglie complete, metadati, livelli, round e override ruoli", () => {
  assert.equal(template.version, 1);
  assert.deepEqual(Object.keys(template.fields).sort(), ["compactions", "contextTokens", "maxParallelGlobal", "maxParallelOverlapping", "maxParallelSameProject", "planInferences", "stepInferences", "stepTokens", "taskTokens"]);
  const defaults = { contextTokens: 50000, compactions: 6, stepInferences: 150, stepTokens: 8000000, taskTokens: 30000000, planInferences: 80, maxParallelGlobal: 8, maxParallelSameProject: 4, maxParallelOverlapping: 1 };
  const levels = {
    contextTokens: [50000, 75000, 100000, 150000],
    compactions: [6, 9, 12, 15],
    stepInferences: [150, 225, 300, 375],
    stepTokens: [8000000, 12000000, 16000000, 20000000],
    taskTokens: [30000000, 45000000, 60000000, 75000000],
    planInferences: [80, 120, 160, 200],
    maxParallelGlobal: [8, 16, 24, 32],
    maxParallelSameProject: [4, 8, 16, 32],
    maxParallelOverlapping: [1, 2, 4, 8],
  };
  for (const [name, field] of Object.entries(template.fields)) {
    assert.equal(typeof field.description, "string");
    assert.ok(field.description.length > 10, `${name}: descrizione GUI presente`);
    assert.ok(field.unit.length > 0);
    assert.ok(field.effect.length > 10);
    assert.match(field.env, /^[A-Z][A-Z0-9_]*$/);
    assert.equal(field.default, defaults[name]);
    assert.deepEqual(["L0", "L1", "L2", "L3"].map((l) => field.levels[l]), levels[name]);
    assert.deepEqual(field.rounds, { 0: "L0", 1: "L1", 2: "L2", 3: "L3" });
    assert.ok(field.roles && typeof field.roles === "object" && !Array.isArray(field.roles));
    assert.ok(field.teams && typeof field.teams === "object" && !Array.isArray(field.teams));
  }
  assert.equal(template.fields.compactions.env, "YANO_HARD_COMPACTIONS");
  const sp = template.fields.stepTokens;
  for (const role of ["researcher", "architect", "designer"]) {
    for (const [i, l] of ["L0", "L1", "L2", "L3"].entries()) assert.equal(sp.roles[role][l], levels.stepTokens[i] * 2);
  }
});

test("nessun default di soglia cablato in src/limits.mjs", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/limits.mjs", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /\bDEFAULTS?\b/, "nessuna costante DEFAULT/DEFAULTS");
  const numbers = new Set();
  for (const field of Object.values(template.fields)) {
    numbers.add(String(field.default));
    for (const v of Object.values(field.levels)) numbers.add(String(v));
  }
  for (const n of numbers) {
    if (n.length < 3) continue; // 6, 9, 12, 15, 80 troppo corti: collidono con permessi e indici
    assert.doesNotMatch(source, new RegExp(`\\b${n}\\b`), `valore ${n} non deve stare nel modulo`);
  }
});

test("semina: la copia attiva nasce dal template, identica, 0600, cartella 0700, nessun tmp", () => {
  const home = freshHome();
  const cfg = limitsConfig();
  assert.deepEqual(cfg, template);
  assert.equal(fs.readFileSync(activeFile(), "utf8"), fs.readFileSync(templateFile, "utf8"));
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.deepEqual(entries(home), ["limits.json"]);
});

test("lettura senza cache: cambiare il file cambia config e valori effettivi", () => {
  freshHome();
  limitsConfig();
  const cfg = readActive();
  cfg.fields.stepInferences.description = "Descrizione cambiata";
  cfg.fields.stepInferences.levels.L1 = 777;
  writeActive(cfg);
  assert.equal(limitsConfig().fields.stepInferences.description, "Descrizione cambiata");
  assert.equal(effectiveLimits({ level: "L1", env: {} }).stepInferences, 777);
  assert.equal(limitsConfig().fields.stepInferences.levels.L1, 777);
});

test("JSON rotto e schema non valido: errori chiari, niente ripiego", () => {
  freshHome();
  fs.mkdirSync(process.env.YANO_HOME, { recursive: true });
  fs.writeFileSync(activeFile(), "{ rotto", { mode: 0o600 });
  assert.throws(() => limitsConfig(), /JSON/);

  const good = structuredClone(template);
  good.version = 2;
  writeActive(good);
  assert.throws(() => limitsConfig(), /version/i);

  const extraTop = { ...structuredClone(template), extra: true };
  writeActive(extraTop);
  assert.throws(() => limitsConfig(), /chiave sconosciuta|sconosciut/i);

  const extraField = structuredClone(template);
  extraField.fields.altraSoglia = structuredClone(template.fields.contextTokens);
  writeActive(extraField);
  assert.throws(() => limitsConfig(), /sconosciut/i);

  const missingField = structuredClone(template);
  delete missingField.fields.taskTokens;
  writeActive(missingField);
  assert.throws(() => limitsConfig(), /taskTokens|manca/i);

  const extraMeta = structuredClone(template);
  extraMeta.fields.contextTokens.boh = 1;
  writeActive(extraMeta);
  assert.throws(() => limitsConfig(), /chiave sconosciuta/i);

  const badValue = structuredClone(template);
  badValue.fields.contextTokens.levels.L1 = 0;
  writeActive(badValue);
  assert.throws(() => limitsConfig(), /L1|intero/i);

  const badRound = structuredClone(template);
  badRound.fields.contextTokens.rounds["2"] = "L9";
  writeActive(badRound);
  assert.throws(() => limitsConfig(), /round|L9/i);
});

test("fieldSchema deriva dallo stesso oggetto letto, nessuna copia divergente", () => {
  freshHome();
  limitsConfig();
  const schema = fieldSchema();
  assert.deepEqual(Object.keys(schema).sort(), Object.keys(template.fields).sort());
  assert.equal(schema.contextTokens.description, template.fields.contextTokens.description);
  assert.equal(schema.compactions.unit, template.fields.compactions.unit);
  assert.equal(schema.taskTokens.default, template.fields.taskTokens.default);
  const cfg = readActive();
  cfg.fields.contextTokens.description = "Testo nuovo dalla GUI";
  writeActive(cfg);
  assert.equal(fieldSchema().contextTokens.description, "Testo nuovo dalla GUI");
  assert.equal(fieldSchema(limitsConfig()).contextTokens.description, "Testo nuovo dalla GUI");
});

test("effectiveLimits: livelli L0-L3, round, ruolo, team e catena di precedenza", () => {
  freshHome();
  limitsConfig();
  const keys = ["contextTokens", "compactions", "stepInferences", "stepTokens", "taskTokens", "planInferences", "maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping"];
  assert.deepEqual(Object.keys(effectiveLimits({ env: {} })), keys);
  assert.equal(effectiveLimits({ env: {} }).contextTokens, 50000);
  assert.equal(effectiveLimits({ level: "L2", env: {} }).contextTokens, 100000);
  assert.equal(effectiveLimits({ round: 3, env: {} }).planInferences, 200);
  assert.equal(effectiveLimits({ level: "L1", env: {} }).compactions, 9);
  // ruoli: researcher ha il doppio su stepTokens, un ruolo senza override resta sul livello.
  assert.equal(effectiveLimits({ level: "L0", role: "researcher", env: {} }).stepTokens, 16000000);
  assert.equal(effectiveLimits({ round: 2, role: "architect", env: {} }).stepTokens, 32000000);
  assert.equal(effectiveLimits({ level: "L1", role: "designer", env: {} }).stepTokens, 24000000);
  assert.equal(effectiveLimits({ level: "L1", role: "backend", env: {} }).stepTokens, 12000000);
  // team: override per livello, vince sul ruolo.
  const cfg = readActive();
  cfg.fields.stepTokens.teams.alfa = { L0: 21000000, L1: 22000000, L2: 23000000, L3: 24000000 };
  writeActive(cfg);
  assert.equal(effectiveLimits({ level: "L1", team: "alfa", env: {} }).stepTokens, 22000000);
  assert.equal(effectiveLimits({ level: "L1", role: "researcher", team: "alfa", env: {} }).stepTokens, 22000000);
  assert.equal(effectiveLimits({ level: "L1", role: "researcher", team: "sconosciuto", env: {} }).stepTokens, 24000000);
  // env: vince su tutto, solo per il campo dichiarato.
  const env = { YANO_LIMIT_STEP_TOKENS: "1234567" };
  const lim = effectiveLimits({ level: "L1", role: "researcher", team: "alfa", env });
  assert.equal(lim.stepTokens, 1234567);
  assert.equal(lim.stepInferences, 225);
});

test("envOverride: solo interi decimali positivi e sicuri, assente o invalido non è override", () => {
  freshHome();
  const cfg = limitsConfig();
  assert.equal(envOverride("stepTokens", { env: { YANO_LIMIT_STEP_TOKENS: "1234" }, config: cfg }), 1234);
  assert.equal(envOverride("compactions", { env: { YANO_HARD_COMPACTIONS: "7" }, config: cfg }), 7);
  for (const bad of ["", "0", "-3", "12.5", "1e3", "abc", " 12", "12 ", "0x10", "007x", "99999999999999999999"]) {
    assert.equal(envOverride("stepTokens", { env: { YANO_LIMIT_STEP_TOKENS: bad }, config: cfg }), null, `invalido: ${bad}`);
  }
  assert.equal(envOverride("stepTokens", { env: {}, config: cfg }), null);
  assert.equal(envOverride("planInferences", { env: { ALTRA: "99" }, config: cfg }), null);
  assert.throws(() => envOverride("boh", { env: {}, config: cfg }), /sconosciut|non noto/i);
  assert.throws(() => envOverride("stepTokens", { env: {}, config: cfg, file: "/tmp/x" }), /opzione|sconosciut/i);
});

test("setLimit: livello, round, ruolo e team, conservando schema e altri campi", () => {
  freshHome();
  limitsConfig();
  setLimit("stepInferences", 999, { level: "L2" });
  let cfg = limitsConfig();
  assert.equal(cfg.fields.stepInferences.levels.L2, 999);
  assert.equal(cfg.fields.stepInferences.levels.L1, 225);
  assert.equal(cfg.fields.stepInferences.default, 150);
  assert.equal(cfg.fields.stepInferences.description, template.fields.stepInferences.description);
  assert.deepEqual(cfg.fields.taskTokens, template.fields.taskTokens);
  assert.equal(fs.statSync(activeFile()).mode & 0o777, 0o600);
  assert.deepEqual(entries(process.env.YANO_HOME), ["limits.json"]);

  setLimit("compactions", 11, { round: 1 });
  assert.equal(limitsConfig().fields.compactions.levels.L1, 11);

  setLimit("stepTokens", 1234, { level: "L1", role: "researcher" });
  cfg = limitsConfig();
  assert.equal(cfg.fields.stepTokens.roles.researcher.L1, 1234);
  assert.equal(cfg.fields.stepTokens.roles.researcher.L0, 16000000);
  assert.equal(cfg.fields.stepTokens.levels.L1, 12000000);
  assert.equal(effectiveLimits({ level: "L1", role: "researcher", env: {} }).stepTokens, 1234);

  // Nuovo team: l'override nasce dai valori del livello, così la scala resta intera.
  setLimit("taskTokens", 555, { level: "L2", team: "beta" });
  cfg = limitsConfig();
  assert.deepEqual(cfg.fields.taskTokens.teams.beta, { L0: 30000000, L1: 45000000, L2: 555, L3: 75000000 });
  assert.equal(effectiveLimits({ level: "L2", team: "beta", env: {} }).taskTokens, 555);
  assert.equal(effectiveLimits({ level: "L3", team: "beta", env: {} }).taskTokens, 75000000);

  // Modificare il livello predefinito aggiorna anche il default.
  setLimit("contextTokens", 60000, { level: "L0" });
  cfg = limitsConfig();
  assert.equal(cfg.fields.contextTokens.levels.L0, 60000);
  assert.equal(cfg.fields.contextTokens.default, 60000);
});

test("setLimit rifiuta input non validi prima di qualunque I/O", () => {
  const home = freshHome();
  const oops = (fn, re) => assert.throws(fn, re);
  oops(() => setLimit("boh", 10, { level: "L1" }), /sconosciut|non noto/i);
  oops(() => setLimit("stepTokens", 10, { level: "L9" }), /livello/i);
  oops(() => setLimit("stepTokens", 10, { round: 4 }), /round/i);
  oops(() => setLimit("stepTokens", 10, { level: "L1", round: 1 }), /incompatibil/i);
  oops(() => setLimit("stepTokens", 10, { level: "L1", role: "researcher", team: "beta" }), /incompatibil/i);
  oops(() => setLimit("stepTokens", 10, {}), /livello|round/i);
  oops(() => setLimit("stepTokens", 10, { level: "L1", file: "/tmp/altro.json" }), /opzione|sconosciut/i);
  oops(() => setLimit("stepTokens", 10, { level: "L1", home: "/tmp" }), /opzione|sconosciut/i);
  oops(() => setLimit("stepTokens", 10, { level: "L1", path: "/tmp/x.json" }), /opzione|sconosciut/i);
  for (const bad of [0, -1, 1.5, NaN, Infinity, "5", null, undefined, Number.MAX_SAFE_INTEGER + 2]) {
    oops(() => setLimit("stepTokens", bad, { level: "L1" }), /intero|valore/i);
  }
  oops(() => setLimit("stepTokens", 10, null), /opzioni|oggetto/i);
  oops(() => setLimit("stepTokens", 10, { level: "L1", role: "../x" }), /ruolo|identificatore/i);
  oops(() => setLimit("stepTokens", 10, { level: "L1", team: "a/b" }), /team|identificatore/i);
  assert.equal(fs.existsSync(home), false, "nessuna directory creata dagli input rifiutati");
});

test("livelli duplicati: default sul primo livello, setLimit sincronizza solo quello", () => {
  freshHome();
  const cfg0 = limitsConfig();
  cfg0.fields.contextTokens.default = cfg0.fields.contextTokens.levels.L1;
  cfg0.fields.contextTokens.levels.L0 = cfg0.fields.contextTokens.levels.L1;
  writeActive(cfg0);
  const dup = limitsConfig().fields.contextTokens.levels.L0;
  assert.equal(effectiveLimits({ env: {} }).contextTokens, dup);
  setLimit("contextTokens", dup + 1, { level: "L1" });
  assert.equal(limitsConfig().fields.contextTokens.default, dup);
  assert.equal(effectiveLimits({ env: {} }).contextTokens, dup);
  setLimit("contextTokens", dup + 2, { level: "L0" });
  assert.equal(limitsConfig().fields.contextTokens.default, dup + 2);
  assert.equal(effectiveLimits({ env: {} }).contextTokens, dup + 2);
});

test("effectiveLimits: opzioni sconosciute, selettori non validi e config malformata rifiutati", () => {
  freshHome();
  limitsConfig();
  assert.throws(() => effectiveLimits({ level: "L1", file: "/tmp/x" }), /opzione|sconosciut/i);
  assert.throws(() => effectiveLimits({ level: "L9" }), /livello/i);
  assert.throws(() => effectiveLimits({ round: 9 }), /round/i);
  assert.throws(() => effectiveLimits({ level: "L1", role: "a/b" }), /ruolo|identificatore/i);
  assert.throws(() => effectiveLimits({ level: "L1", team: "__proto__" }), /team|identificatore/i);
  assert.throws(() => effectiveLimits({ level: "L1", config: { version: 1, fields: {} } }), /manca|sconosciut|soglia|campo/i);
});

test("parallelo: template con descrizione per campo, politica di default wait e limiti effettivi", () => {
  freshHome();
  assert.equal(template.parallel.overlapPolicy.default, "wait");
  assert.deepEqual(template.parallel.overlapPolicy.values, ["wait", "start-and-review", "ask"]);
  for (const name of ["maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping"]) {
    assert.ok(template.fields[name].description.length > 10, `${name}: descrizione`);
    assert.ok(template.fields[name].effect.length > 10, `${name}: effetto`);
    assert.ok(template.parallel[name].description.length > 10, `${name}: descrizione sezione parallel`);
  }
  assert.ok(template.parallel.overlapPolicy.description.length > 10);
  const p = parallelLimits();
  assert.deepEqual(p, { maxParallelGlobal: 8, maxParallelSameProject: 4, maxParallelOverlapping: 1, overlapPolicy: "wait" });
  const schema = parallelSchema();
  assert.equal(schema.overlapPolicy.default, "wait");
  assert.deepEqual(schema.overlapPolicy.values.map((v) => v.id), ["wait", "start-and-review", "ask"]);
  for (const v of schema.overlapPolicy.values) assert.ok(v.description.length > 10, `policy ${v.id}: descrizione`);
});

test("parallelo: setParallelLimit scrive sul file attivo, range per campo (global/same 1-32, overlapping 1-8)", () => {
  freshHome();
  limitsConfig();
  setParallelLimit("maxParallelGlobal", 4);
  assert.equal(parallelLimits().maxParallelGlobal, 4);
  assert.equal(limitsConfig().fields.maxParallelGlobal.default, 4);
  setParallelLimit("maxParallelGlobal", 32);
  assert.equal(parallelLimits().maxParallelGlobal, 32);
  setParallelLimit("overlapPolicy", "ask");
  assert.equal(parallelLimits().overlapPolicy, "ask");
  assert.equal(limitsConfig().parallel.overlapPolicy.default, "ask");
  for (const bad of [0, 33, 2.5, "3"]) assert.throws(() => setParallelLimit("maxParallelGlobal", bad), /1 e 32|intero/i);
  for (const bad of [0, 9, 2.5]) assert.throws(() => setParallelLimit("maxParallelOverlapping", bad), /1 e 8|intero/i);
  // t165: env fuori scala parallela clampato entro PARALLEL_RANGES, non accettato tal quale; env Override segue stessa strada.
  assert.equal(parallelLimits({ env: { YANO_MAX_PARALLEL_GLOBAL: "999999" } }).maxParallelGlobal, 32, "env global fuori scala clamp 32");
  assert.equal(parallelLimits({ env: { YANO_MAX_PARALLEL_SAME_PROJECT: "999" } }).maxParallelSameProject, 32, "env same fuori scala clamp 32");
  assert.equal(parallelLimits({ env: { YANO_MAX_PARALLEL_OVERLAPPING: "9999" } }).maxParallelOverlapping, 8, "env overlapping fuori scala clamp 8");
  assert.equal(parallelLimits({ env: { YANO_MAX_PARALLEL_GLOBAL: "7" } }).maxParallelGlobal, 7, "env dentro scala invariato");
  assert.equal(envOverride("maxParallelGlobal", { env: { YANO_MAX_PARALLEL_GLOBAL: "999999" } }), 32, "envOverride parallelo clampato");
  assert.equal(envOverride("maxParallelOverlapping", { env: { YANO_MAX_PARALLEL_OVERLAPPING: "9999" } }), 8, "envOverride overlapping clampato");
  assert.equal(effectiveLimits({ env: { YANO_LIMIT_STEP_TOKENS: "999999999" } }).stepTokens, 999999999, "campi non paralleli: env resta libero");
  assert.throws(() => setParallelLimit("contextTokens", 3), /parallelo|sconosciut/i);
  assert.throws(() => setParallelLimit("overlapPolicy", "forza"), /wait|start-and-review|ask/);
  // env vince sul file per i tre limiti numerici.
  assert.equal(parallelLimits({ env: { YANO_MAX_PARALLEL_GLOBAL: "7" } }).maxParallelGlobal, 7);
});

test("parallelo D2 regressione: senza configurazione esplicita vale lo storico; il solo globale configurato conta (review t146)", () => {
  freshHome();
  assert.equal(parallelConfigured(), false, "nessun file: non configurato");
  limitsConfig();
  assert.equal(parallelConfigured(), false, "template seminato coi default: non configurato");
  setParallelLimit("maxParallelGlobal", 3);
  assert.equal(parallelConfigured(), true, "solo il globale diverso dal default: configurato, il tetto va applicato");
  assert.equal(parallelLimits().maxParallelGlobal, 3);
});

test("parallelo: limitsShow copre soglie e campi paralleli con descrizioni", () => {
  freshHome();
  limitsConfig();
  const shown = limitsShow();
  assert.equal(shown.fields.contextTokens.description, template.fields.contextTokens.description);
  assert.equal(shown.parallel.maxParallelGlobal.value, 8);
  assert.equal(shown.parallel.maxParallelSameProject.value, 4);
  assert.equal(shown.parallel.overlapPolicy.value, "wait");
  assert.ok(shown.parallel.maxParallelOverlapping.description.length > 10);
  setParallelLimit("maxParallelOverlapping", 3);
  assert.equal(limitsShow().parallel.maxParallelOverlapping.value, 3);
});

test("file utente precedente a parallel: i campi mancanti vengono dal template, il file non si riscrive", () => {
  freshHome();
  const old = structuredClone(template);
  delete old.parallel;
  for (const n of ["maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping"]) delete old.fields[n];
  writeActive(old);
  const before = fs.readFileSync(activeFile(), "utf8");
  const cfg = limitsConfig();
  assert.deepEqual(cfg.parallel, template.parallel);
  assert.equal(cfg.fields.maxParallelGlobal.default, template.fields.maxParallelGlobal.default);
  assert.equal(fs.readFileSync(activeFile(), "utf8"), before);
});
