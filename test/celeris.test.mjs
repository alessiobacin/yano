// Client Celeris: ripiego, scrub, limiti, registro (contratto t34, B–F). Servizio finto su una porta effimera.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-celeris-"));
process.env.YANO_HOME = path.join(tmp, "home");
delete process.env.CELERIS_API_KEY;

const srv = await import("./fixtures/celeris-server.mjs");
const server = await srv.start(0);
process.env.CELERIS_BASE_URL = `http://127.0.0.1:${server.address().port}`;
const env = await import("../src/env.mjs");
const { ROOT } = await import("../src/config.mjs");
const celeris = await import("../src/celeris.mjs");

test.after(() => srv.stop());

// Chiave finta costruita a pezzi: nessuno scanner la confonde con un segreto vero.
const fakeKey = (tag) => ["celeris", "finta", tag].join("-");
const KEY = fakeKey("0000");
const withKey = () => env.set("CELERIS_API_KEY", KEY);
const noKey = () => { if (env.read().CELERIS_API_KEY) env.remove("CELERIS_API_KEY"); };
const reset = () => { srv.reset(); noKey(); celeris.save(structuredClone(DEFAULTS)); fs.rmSync(celeris.rowFile, { force: true }); fs.rmSync(celeris.outcomeFile, { force: true }); };
const DEFAULTS = celeris.config();
const ask = (use, state, opts = {}) => celeris.ask(use, state, { project: ROOT, ...opts });

test("senza chiave non parte nessuna richiesta e il ripiego è no_key", async () => {
  reset();
  const r = await ask("advisor", "passo bocciato due volte");
  assert.equal(r.fallback, "no_key");
  assert.equal(srv.bodies().length, 0);
});

test("il corpo è quello del contratto e il registro non contiene il testo", async () => {
  reset();
  withKey();
  const state = "errore per mario.rossi@example.com in /Users/mario/privato/progetto, carta 4111111111111111, ip 192.168.1.20";
  const r = await ask("advisor", state);
  assert.equal(r.fallback, null);
  assert.equal(r.id.length > 0, true);
  const sent = srv.bodies()[0];
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, "/v1/systemone");
  assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
  assert.equal(sent.body.model, "celeris-1.1-decision");
  assert.equal(typeof sent.body.state, "string");
  assert.doesNotMatch(sent.body.state, /mario\.rossi@example\.com/);
  assert.doesNotMatch(sent.body.state, /\/Users\/mario/);
  assert.doesNotMatch(sent.body.state, /4111111111111111/);
  assert.doesNotMatch(sent.body.state, /192\.168\.1\.20/);
  assert.match(sent.body.state, /\[email\]/);
  assert.match(sent.body.state, /\[numero\]/);
  assert.equal(sent.body.questions.advise.type, "noul");
  assert.equal(sent.body.questions.advise.x_celeris.explain, false);
  assert.equal(r.inputTokens, 120);
  const row = JSON.parse(fs.readFileSync(celeris.rowFile, "utf8").trim().split("\n").at(-1));
  assert.match(row.stateHash, /^[0-9a-f]{12}$/);
  assert.equal(row.state, undefined, "nel registro non entra il testo");
  assert.equal(row.price.usdPerMillionInputTokens, 0.004);
  assert.ok(row.price.source);
  assert.equal(row.costUsd, 120 * 0.004 / 1e6);
  assert.equal(row.mode, "shadow");
  assert.equal(fs.statSync(celeris.rowFile).mode & 0o777, 0o600);
});

test("testo troppo lungo: non parte, too_big", async () => {
  reset();
  withKey();
  const r = await ask("advisor", "x".repeat(20_000));
  assert.equal(r.fallback, "too_big");
  assert.equal(srv.bodies().length, 0);
});

test("timeout: si torna al comportamento di oggi, unavailable", async () => {
  reset();
  withKey();
  srv.respond(() => ({ status: 200, delayMs: 400, body: { model: "celeris-1.1-decision", answers: { advise: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 10 } } }));
  const r = await ask("advisor", "stato lungo abbastanza", { timeoutMs: 40 });
  assert.equal(r.fallback, "unavailable");
  assert.equal(r.decision, null);
});

test("ogni errore del servizio mappa il suo ripiego, nessun retry", async () => {
  const cases = [
    [400, "bad_request"], [422, "bad_request"], [401, "auth"], [403, "auth"], [402, "no_credit"], [429, "rate_limit"], [500, "unavailable"], [503, "unavailable"],
  ];
  for (const [status, expected] of cases) {
    reset();
    withKey();
    srv.respond(() => ({ status, body: { error: "no" } }));
    const r = await ask("advisor", "stato");
    assert.equal(r.fallback, expected, `HTTP ${status}`);
    assert.equal(srv.bodies().length, 1, "un solo tentativo");
  }
  reset();
  withKey();
  srv.respond(() => ({ status: 200, body: "non-json" }));
  assert.equal((await ask("advisor", "stato")).fallback, "unavailable");
  reset();
  withKey();
  srv.respond((b) => ({ status: 200, body: { model: "altro-modello", answers: { advise: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 5 } } }));
  assert.equal((await ask("advisor", "stato")).fallback, "wrong_model");
});

test("probabilità o confidenza sotto soglia: below_threshold", async () => {
  reset();
  withKey();
  // Un "sì" poco convinto resta un'astensione: sotto soglia non si agisce.
  srv.respond((b) => ({ status: 200, body: { model: b.model, answers: { advise: { type: "noul", noul: 0.6 } }, usage: { input_tokens: 9 } } }));
  const r = await ask("advisor", "stato");
  assert.equal(r.fallback, "below_threshold");
  assert.equal(r.prob, 0.6);
  // Un "no" a bassa probabilità è invece una decisione: niente ripiego, e si può misurare.
  reset();
  withKey();
  srv.respond((b) => ({ status: 200, body: { model: b.model, answers: { advise: { type: "noul", noul: 0.3 } }, usage: { input_tokens: 9 } } }));
  const no = await ask("advisor", "stato");
  assert.equal(no.fallback, null);
  assert.equal(no.decision, false);
  reset();
  withKey();
  srv.respond((b) => ({ status: 200, body: { model: b.model, answers: { state: { type: "choice", choice: "stuck", probabilities: {}, confidence: 0.5 } }, usage: { input_tokens: 9 } } }));
  assert.equal((await ask("watchdog", "stato")).fallback, "below_threshold");
});

test("tetto giornaliero su chiamate, token e dollari; riparte il giorno dopo", async () => {
  reset();
  withKey();
  celeris.save({ ...celeris.config(), caps: { callsPerDay: 1, inputTokensPerDay: 1_000_000, usdPerDay: 1 } });
  const day1 = new Date("2026-11-30T10:00:00");
  assert.equal((await ask("advisor", "primo", { now: day1 })).fallback, null);
  assert.equal((await ask("advisor", "secondo", { now: day1 })).fallback, "cap");
  assert.equal(srv.bodies().length, 1);
  const day2 = new Date("2026-12-01T10:00:00");
  assert.equal((await ask("advisor", "terzo", { now: day2 })).fallback, null, "il conteggio riparte il giorno dopo");
  reset();
  withKey();
  celeris.save({ ...celeris.config(), caps: { callsPerDay: 100, inputTokensPerDay: 100, usdPerDay: 1 } });
  assert.equal((await ask("advisor", "primo", { now: day1 })).fallback, null);
  assert.equal((await ask("advisor", "secondo", { now: day1 })).fallback, "cap", "tetto sui token in ingresso");
});

test("progetto diverso da yano: project_off finché non lo si abilita", async () => {
  reset();
  withKey();
  const other = path.join(tmp, "progetto-altro");
  fs.mkdirSync(other, { recursive: true });
  assert.equal((await ask("advisor", "stato", { project: other })).fallback, "project_off");
  assert.equal(srv.bodies().length, 0);
  celeris.allow(other);
  assert.equal((await ask("advisor", "stato", { project: other })).fallback, null);
});

test("l'esito si aggiunge senza riscrivere il registro", async () => {
  reset();
  withKey();
  const r = await ask("advisor", "stato");
  const before = fs.readFileSync(celeris.rowFile, "utf8");
  celeris.outcome(r.id, true, { savedTokens: 4000 });
  assert.equal(fs.readFileSync(celeris.rowFile, "utf8"), before);
  const out = JSON.parse(fs.readFileSync(celeris.outcomeFile, "utf8").trim());
  assert.equal(out.id, r.id);
  assert.equal(out.label, true);
  assert.equal(out.savedTokens, 4000);
  assert.equal(fs.statSync(celeris.outcomeFile).mode & 0o777, 0o600);
});

test("shadow: senza chiave è un no-op; con servizio giù non lancia", async () => {
  reset();
  assert.equal(celeris.shadow("advisor", "stato"), null);
  withKey();
  srv.respond(() => ({ status: 500, body: {} }));
  await celeris.shadow("advisor", "stato", { project: ROOT });
  assert.equal(srv.bodies().length, 1);
});

test("ogni riga porta il motivo del ripiego una volta sola", async () => {
  reset();
  noKey();
  await ask("advisor", "a");
  await ask("advisor", "b");
  const rows = fs.readFileSync(celeris.rowFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.fallback), ["no_key", "no_key"]);
  assert.deepEqual(rows.map((r) => r.allowed), [false, false]);
});

test("senza progetto non parte niente: fail-closed", async () => {
  reset();
  withKey();
  const r = await celeris.ask("advisor", "stato");
  assert.equal(r.fallback, "project_off");
  assert.equal(srv.bodies().length, 0);
});

test("il tetto conta solo le chiamate, non le righe di evento", async () => {
  reset();
  withKey();
  celeris.save({ ...celeris.config(), caps: { callsPerDay: 1, inputTokensPerDay: 1e6, usdPerDay: 1 } });
  // Righe di evento (force) del giorno: non sono chiamate e non devono consumare il tetto.
  for (let i = 0; i < 3; i++) fs.appendFileSync(celeris.rowFile, JSON.stringify({ at: new Date().toISOString(), use: "toolout", event: "force", reason: "x" }) + "\n");
  assert.equal((await ask("advisor", "stato")).fallback, null);
});

test("eval: l'etichetta manuale arriva solo alle decisioni vere (non ai ripieghi)", async () => {
  reset();
  withKey();
  // Una riga utile (probabile causa), una rumorosa (probabile non causa), una che fa cadere il servizio.
  srv.respond((b) => (String(b.state).includes("caduta")
    ? { status: 500, body: {} }
    : { status: 200, body: { model: b.model, answers: { cause: { type: "noul", noul: String(b.state).includes("inutile") ? 0.3 : 0.92 } }, usage: { input_tokens: 40 } } }));
  const samples = [
    { state: "riga utile: AssertionError al passo 3", label: true, source: "manuale" },
    { state: "riga inutile: npm notice", label: false, source: "manuale" },
    { state: "caduta di rete", label: true, source: "manuale" },
  ];
  const r = await celeris.evaluate("toolout", samples, { project: ROOT });
  assert.equal(r.length, 3);
  assert.equal(r[2].fallback, "unavailable");
  const out = fs.readFileSync(celeris.outcomeFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(out.map((o) => o.label), [true, false], "niente esito per la riga di ripiego");
  assert.ok(out.every((o) => o.source === "manuale"), "la provenienza dell'etichetta è scritta");
  const rep = celeris.report();
  assert.equal(rep.uses.toolout.cases, 2, "i casi sono le decisioni etichettate");
  assert.equal(rep.uses.toolout.precision, 1);
  assert.equal(rep.uses.toolout.gate.pass, false, "2 casi non bastano: la soglia resta chiusa");
  assert.match(rep.uses.toolout.gate.reasons.join(" "), /casi 2 < 200/);
});

test("il registro ruota oltre il tetto, e l'hash non è calcolato su un segreto in chiaro", async () => {
  reset();
  // Rotazione: oltre il tetto il file diventa .1 e si riparte pulito (contratto §F).
  fs.mkdirSync(process.env.YANO_HOME, { recursive: true });
  fs.writeFileSync(celeris.rowFile, "x".repeat(200));
  assert.equal(celeris.rotateIfBig(celeris.rowFile, 100), true);
  assert.ok(!fs.existsSync(celeris.rowFile));
  assert.equal(fs.readFileSync(`${celeris.rowFile}.1`, "utf8").length, 200);
  assert.equal(celeris.rotateIfBig(celeris.rowFile, 100), false, "niente da ruotare");
  // L'hash è dello stato oscurato: noto il secreto, il suo sha256 non deve combaciare con la riga.
  withKey();
  const crypto = await import("node:crypto");
  const secret = fakeKey("hash-00");
  env.set("ALTRA_API_KEY_FINTA", secret);
  await ask("advisor", `errore con ${secret} nel testo`);
  const row = JSON.parse(fs.readFileSync(celeris.rowFile, "utf8").trim().split("\n").at(-1));
  const raw = crypto.createHash("sha256").update(`errore con ${secret} nel testo`).digest("hex").slice(0, 12);
  const redacted = crypto.createHash("sha256").update(`errore con *** nel testo`).digest("hex").slice(0, 12);
  assert.notEqual(row.stateHash, raw, "l'hash non è del testo con il segreto");
  assert.equal(row.stateHash, redacted);
  env.remove("ALTRA_API_KEY_FINTA");
});
