import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const doc = fs.readFileSync(path.join(root, "docs", "api-contract.md"), "utf8");
const flat = doc.replace(/\s+/g, " ");
const checks = JSON.parse(fs.readFileSync(path.join(root, "yano-checks.json"), "utf8"));
const GRANT_KEYS = ["id", "at", "level", "by", "role", "field", "from", "to", "amount", "why", "round"];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "limits-cli-"));
const home = path.join(tmp, "home");
const yanoHome = path.join(tmp, "yano-home");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(yanoHome, "tasks"), { recursive: true });

function run(args) {
  const r = spawnSync(process.execPath, [path.join(root, "bin", "yano.mjs"), "scheda", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, YANO_HOME: yanoHome, YANO_WORK: path.join(tmp, "work") },
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

const day = 86400_000;
const ms = (d) => new Date(Date.now() - d * day).toISOString();
const grant = { id: "g1", at: "2026-12-17T04:00:00Z", level: 2, by: "manager", role: "worker", field: "taskTokens", from: 1000, to: 5000, amount: 4000, why: "serve piu margine per chiudere il giro", round: 2 };
const baseTask = { title: "Prova", status: "done", activeMs: 3.6e6, touched: ["a"], development: { type: "veloce" }, steps: {} };
fs.writeFileSync(path.join(yanoHome, "tasks", "t1.json"), JSON.stringify({ ...baseTask, id: "t1", createdAt: ms(1), grants: [grant, { ...grant, id: "g2", at: "2026-12-17T02:00:00Z" }] }));
fs.writeFileSync(path.join(yanoHome, "tasks", "t2.json"), JSON.stringify({ ...baseTask, id: "t2", title: "Legacy", createdAt: ms(2) }));
fs.writeFileSync(path.join(yanoHome, "tasks", "t3.json"), JSON.stringify({ ...baseTask, id: "t3", title: "Vecchio", createdAt: ms(20) }));
fs.writeFileSync(path.join(yanoHome, "tasks", "t4.json"), JSON.stringify({ ...baseTask, id: "t4", title: "Annullato", status: "cancelled", createdAt: ms(1) }));

test("docs: sezione scheda/grants presente, limits non duplicato", () => {
  assert.ok(flat.includes("Scheda `yano scheda` e grants (t116d)"), "manca la sezione scheda");
  for (const key of GRANT_KEYS) assert.ok(flat.includes(key), `contratto scheda senza chiave ${key}`);
  for (const text of ["`grants`, **sempre array**", "legacy", "--days N", "testo", "JSON", "nessun task negli ultimi giorni", "`[]`", "exit code `0`"]) {
    assert.ok(flat.toLowerCase().includes(text.toLowerCase()), `contratto scheda incompleto: ${text}`);
  }
  assert.equal(doc.split("### `limitsGrant`").length - 1, 1, "sezione limitsGrant duplicata");
  assert.equal(doc.split("### `limitsAnswer`").length - 1, 1, "sezione limitsAnswer duplicata");
  assert.equal(doc.split("## Scheda `yano scheda` e grants (t116d)").length - 1, 1, "sezione scheda duplicata");
});

test("yano-checks: id t116d-cli-limiti-eseguibile unico e file referenziati esistenti", () => {
  const matches = checks.checks.filter((c) => c.id === "t116d-cli-limiti-eseguibile");
  assert.equal(matches.length, 1);
  const cmd = matches[0].command.join(" ");
  assert.ok(cmd.includes("test/limits-cli.test.mjs"));
  assert.ok(cmd.includes("test/limits-contract.test.mjs"));
  assert.ok(typeof matches[0].reason === "string" && matches[0].reason.length > 0, "reason mancante");
  assert.match(matches[0].reason, /non copre la cli limits/i, "reason non dichiara il perimetro reale");
  for (const c of checks.checks) {
    for (const arg of c.command.filter((a) => /^test\/.*\.test\.mjs$/.test(a))) {
      assert.ok(fs.existsSync(path.join(root, arg)), `${c.id}: file inesistente ${arg}`);
    }
  }
});

test("CLI scheda: testo con grant completi, legacy ok, vecchi e annullati esclusi", () => {
  const r = run([]);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes("t1") && r.out.includes("t2") && !r.out.includes("t3") && !r.out.includes("t4"));
  const grantRow = r.out.split("\n").find((l) => l.includes("grant id=g1"));
  assert.ok(grantRow, "riga grant g1 mancante");
  for (const key of GRANT_KEYS) assert.ok(grantRow.includes(`${key}=`), `riga grant senza ${key}`);
  assert.ok(grantRow.includes(grant.why), "why troncato");
  assert.ok(grantRow.includes(String(grant.to)) && grantRow.includes(String(grant.amount)));
});

test("CLI scheda --json: grants sempre array, 11 chiavi, ordinati, legacy []", () => {
  const r = run(["--json"]);
  assert.equal(r.code, 0, r.err);
  const cards = JSON.parse(r.out);
  assert.deepEqual(cards.map((c) => c.id), ["t2", "t1"]);
  const legacy = cards.find((c) => c.id === "t2");
  assert.deepEqual(legacy.grants, []);
  const withGrants = cards.find((c) => c.id === "t1");
  assert.deepEqual(withGrants.grants.map((g) => g.id), ["g2", "g1"], "ordinati per at");
  for (const g of withGrants.grants) assert.deepEqual(Object.keys(g).sort(), [...GRANT_KEYS].sort());
});

test("CLI scheda --days invariato: 30 giorni include il vecchio, annullato resta fuori", () => {
  const r = run(["--days", "30", "--json"]);
  assert.equal(r.code, 0, r.err);
  const cards = JSON.parse(r.out);
  assert.deepEqual(cards.map((c) => c.id), ["t3", "t2", "t1"]);
});

test("CLI scheda lista vuota: messaggio testo e [] JSON, exit 0", () => {
  const empty = path.join(tmp, "vuoto");
  const env = { ...process.env, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, YANO_HOME: empty, YANO_WORK: path.join(tmp, "work") };
  const text = spawnSync(process.execPath, [path.join(root, "bin", "yano.mjs"), "scheda"], { cwd: root, encoding: "utf8", timeout: 30000, env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /nessun task negli ultimi giorni/);
  const json = spawnSync(process.execPath, [path.join(root, "bin", "yano.mjs"), "scheda", "--json"], { cwd: root, encoding: "utf8", timeout: 30000, env });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), []);
});
