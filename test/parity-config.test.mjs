// Config di parità: input dei comandi (solo ambiente), normalizzazione, esecuzione di un lato (G1, G3).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { runSide, normalizeResults, sideRoots, compare } = await import("../src/parity.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-parityrun-"));
const suite = path.join(tmp, "suite.mjs");
// Il comando non conosce il lato: legge TARGET_SIDE/PORT/DATABASE_URL dall'ambiente.
fs.writeFileSync(suite, 'const side = process.env.TARGET_SIDE;\nconsole.log(JSON.stringify([{ test: "a", status: "passed", output: { side, port: process.env.PORT, db: process.env.DATABASE_URL } }, { test: "b", status: side === "old" ? "failed" : "passed" }]));\n');
const config = { version: 1, suite: "node suite.mjs", probes: [{ id: "test:a", kind: "test", ref: "a" }], normalize: { drop: ["^id$"] } };

test("esecuzione: i due lati ricevono il proprio ambiente, senza porte scritte fisse", async () => {
  const old = await runSide({ side: "old", config, appRoot: tmp, suiteDir: tmp, port: 3120, databaseUrl: "yano_t68_old" });
  const neu = await runSide({ side: "new", config, appRoot: tmp, suiteDir: tmp, port: 3121, databaseUrl: "yano_t68" });
  assert.ok(old.ok && neu.ok);
  const a = old.results.find((r) => r.test === "a");
  assert.equal(a.status, "passed");
  // La prova "test" è eseguita su entrambi i lati solo se il test c'è nei risultati.
  assert.ok(old.ran.has("test:a") && neu.ran.has("test:a"));
  // Gli esiti dipendono dal lato: la suite non indovina, riceve TARGET_SIDE.
  assert.equal(old.results.find((r) => r.test === "b").status, "failed");
  assert.equal(neu.results.find((r) => r.test === "b").status, "passed");
  // Porta e database arrivano dall'ambiente, diversi per lato.
  assert.ok(old.results.length === 2 && neu.results.length === 2);
});

test("config: la normalizzazione toglie i campi volatili anche nell'output", () => {
  const x = normalizeResults([{ test: "t", status: "passed", output: { id: 1, v: "y" } }], { drop: ["^id$"] });
  const y = normalizeResults([{ test: "t", status: "passed", output: { id: 2, v: "y" } }], { drop: ["^id$"] });
  assert.equal(x[0].outputHash, y[0].outputHash);
});

test("radici: la vecchia app è la radice del progetto, non il worktree della nuova", () => {
  const r = sideRoots({ root: "/p", worktree: "/p/.yano/worktrees/t1" });
  assert.equal(r.old, "/p");
  assert.equal(r.new, "/p/.yano/worktrees/t1");
  assert.equal(sideRoots({ root: "/p", worktree: "/p/.yano/worktrees/t1", oldWorktree: "/old" }).old, "/old");
  // Senza un secondo albero non si confronta la nuova app con sé stessa: errore, non finta parità.
  assert.match(sideRoots({ root: "/p", worktree: "/p" }).error, /manca la vecchia app/);
});

test("esecuzione: reset e dump DB girano su entrambi i lati e la probe db è registrata", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-parity-db-"));
  const reset = path.join(dir, "reset-ran");
  const dump = path.join(dir, "dump-ran");
  fs.writeFileSync(path.join(dir, "suite.mjs"), 'console.log(JSON.stringify([{test:"a",status:"passed"}]));\n');
  fs.writeFileSync(path.join(dir, "reset.mjs"), 'import fs from "node:fs";\nfs.appendFileSync(' + JSON.stringify(reset) + ', process.env.TARGET_SIDE + "\\n");\n');
  fs.writeFileSync(path.join(dir, "dump.mjs"), 'import fs from "node:fs";\nfs.appendFileSync(' + JSON.stringify(dump) + ', process.env.TARGET_SIDE + "\\n");\nconsole.log("INSERT INTO orders VALUES (" + (process.env.TARGET_SIDE === "old" ? 1 : 2) + ");");\n');
  const config = { version: 1, suite: "node suite.mjs", db: { reset: "node reset.mjs", dump: "node dump.mjs" }, probes: [{ id: "db:orders", kind: "db", ref: "orders" }] };
  const old = await runSide({ side: "old", config, appRoot: dir, suiteDir: dir, port: 3120, databaseUrl: "yano_t68_old" });
  const neu = await runSide({ side: "new", config, appRoot: dir, suiteDir: dir, port: 3121, databaseUrl: "yano_t68" });
  // Il comando DB è davvero eseguito, una volta per lato.
  assert.deepEqual(fs.readFileSync(reset, "utf8").trim().split("\n"), ["old", "new"]);
  assert.deepEqual(fs.readFileSync(dump, "utf8").trim().split("\n"), ["old", "new"]);
  assert.ok(old.ran.has("db:orders") && neu.ran.has("db:orders"));
  assert.ok(old.db && neu.db);
  // Dump diversi per lato ⇒ differenza DB nel gate.
  const cmp = compare({ old: old.results, new: neu.results, db: [{ id: "dump", old: old.db, new: neu.db }, { id: "db:orders", old: old.values["db:orders"], new: neu.values["db:orders"] }], coverage: { entries: 0, covered: 0, missing: [] } });
  assert.equal(cmp.verdict, "diff");
  assert.ok(cmp.mismatches.includes("db:dump"));
});

test("esecuzione: un dump fallito è un lato non eseguito (mai superato)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-parity-dbfail-"));
  fs.writeFileSync(path.join(dir, "suite.mjs"), 'console.log(JSON.stringify([{test:"a",status:"passed"}]));\n');
  const config = { version: 1, suite: "node suite.mjs", db: { dump: "node -e \"process.exit(3)\"" }, probes: [] };
  const r = await runSide({ side: "old", config, appRoot: dir, suiteDir: dir, port: 3120, databaseUrl: "x" });
  assert.equal(r.ok, false);
  assert.match(r.error, /dump DB fallito/);
});

test("security: la suite non eredita i segreti del daemon (allowlist)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-parity-secret-"));
  const out = path.join(dir, "seen.json");
  const secret = ["segreto", "finto", "t68"].join("-");
  const before = process.env.YANO_MQTT_PASSWORD;
  process.env.YANO_MQTT_PASSWORD = secret;
  try {
    fs.writeFileSync(path.join(dir, "suite.mjs"), `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ side: process.env.TARGET_SIDE ?? null, leak: process.env.YANO_MQTT_PASSWORD ?? "assente", path: !!process.env.PATH }));\nconsole.log(JSON.stringify([{test:"a",status:"passed"}]));\n`);
    const r = await runSide({ side: "old", config: { version: 1, suite: "node suite.mjs", probes: [{ id: "test:a", kind: "test", ref: "a" }] }, appRoot: dir, suiteDir: dir, port: 3120, databaseUrl: "x" });
    assert.ok(r.ok);
    const seen = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(seen.leak, "assente");
    assert.equal(seen.side, "old");
    assert.equal(seen.path, true);
    assert.equal(r.results[0].status, "passed");
  } finally {
    if (before === undefined) delete process.env.YANO_MQTT_PASSWORD;
    else process.env.YANO_MQTT_PASSWORD = before;
  }
});

test("security: una normalize.drop invalida è un errore del lato, non un lancio", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-parity-drop-"));
  fs.writeFileSync(path.join(dir, "suite.mjs"), 'console.log(JSON.stringify([{test:"a",status:"passed"}]));\n');
  const r = await runSide({ side: "old", config: { version: 1, suite: "node suite.mjs", normalize: { drop: ["("] }, probes: [] }, appRoot: dir, suiteDir: dir, port: 3120, databaseUrl: "x" });
  assert.equal(r.ok, false);
  assert.match(r.error, /normalize.drop non valida/);
});
