// Celeris non cambia il motore in ombra e non entra nei controlli (contratto t34, A, H.6, H.8).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-celeris-uses-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Merge t175-91 (conflict): tenuta versione branch, più stretta di main (`directory = *`
// trusta qualsiasi repo). Determinismo git: nel gate la repo puo' avere owner diverso da
// chi esegue (dubious ownership -> git rev-parse --show-toplevel fallisce -> project_off).
// Fiducia solo nella HOME temporanea del test, mai su ~/.yano o ~/.ssh reali. ROOT va
// calcolata qui: src/config.mjs non e' ancora importato.
const TEST_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
process.env.HOME = path.join(tmp, "git-home");
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.GIT_CONFIG_GLOBAL = path.join(process.env.HOME, ".gitconfig");
for (const dir of [TEST_ROOT, fs.realpathSync(TEST_ROOT)]) {
  execFileSync("git", ["config", "--global", "--add", "safe.directory", dir], { env: { ...process.env, HOME: process.env.HOME } });
}
delete process.env.CELERIS_API_KEY;
// Chiave finta costruita a pezzi: nessuno scanner la confonde con un segreto vero.
const fakeKey = (tag) => ["celeris", "finta", tag].join("-");

const srv = await import("./fixtures/celeris-server.mjs");
const server = await srv.start(0);
process.env.CELERIS_BASE_URL = `http://127.0.0.1:${server.address().port}`;
const engine = await import("../src/engine.mjs");
const { planProofs, approveProofs } = await import("./fixtures/proofs.mjs");
const env = await import("../src/env.mjs");
const { ROOT, loadPlaybook } = await import("../src/config.mjs");
const toolout = await import("../src/toolout.mjs");
const celeris = await import("../src/celeris.mjs");

test.after(() => srv.stop());

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: ROOT, port: 3110 }).task;
const send = (t, role, verdict, extra = {}) => {
  const a = t.assignments[role];
  const models = [a?.kind === "review" || a?.kind === "gate" ? "controllore" : "autore"];
  const plan = a?.kind === "work" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip ? { paths: ["src/", "test/"], tests: planProofs(t, extra.skip) } : {};
  const r = engine.submit(t, role, { assignmentId: a?.id, verdict, summary: "s", models, ...plan, ...extra });
  assert.ok(r.ok, r.error);
  if (a?.kind === "work" && t.steps[a.step].status === "waiting_proof") approveProofs(engine, t, extra.skip);
  if (a?.kind === "review" && verdict === "approved" && t.playbook.steps.find((s) => s.id === a.step)?.allowSkip) engine.admit(t);
  return r;
};
// Due bocciature del passo backend: è il punto in cui il motore consulterebbe l'advisor.
const advisorRun = () => {
  const t = make();
  t.advisor = { model: "forte" };
  send(t, "backend", "done");
  send(t, "cto", "approved");
  engine.admit(t);
  const reject = () => { send(t, "backend", "done"); send(t, "reviewer", "changes_requested"); };
  reject();
  reject();
  return t;
};

test("in ombra il motore fa esattamente quello di oggi (stessi effetti, stesso testo)", async () => {
  srv.reset();
  srv.respond((b) => ({ status: 200, body: { model: b.model, answers: { advise: { type: "noul", noul: 0.95 } }, usage: { input_tokens: 100 } } }));
  const without = advisorRun();
  env.set("CELERIS_API_KEY", fakeKey("om--bra"));
  fs.rmSync(celeris.rowFile, { force: true });
  const withC = advisorRun();
  const rows = await waitRows(1);
  env.remove("CELERIS_API_KEY");
  assert.ok(rows >= 1, "la riga in ombra è stata scritta");
  // Gli id degli incarichi sono casuali: si confronta lo stato che conta, non gli id.
  const shape = (t) => ({
    advise: t.steps.backend.advise,
    round: t.steps.backend.round,
    status: t.steps.backend.status,
    feedback: t.steps.backend.feedback,
    history: t.history.map((h) => [h.type, h.role ?? null, h.step ?? null, h.text ?? null, h.summary ?? null]),
    effectsLength: t.steps.backend.status,
  });
  assert.deepEqual(shape(withC), shape(without));
  assert.match(withC.steps.backend.advise, /bocciato 2 volte/);
});

// Le scritture in ombra sono fire-and-forget: si aspetta che arrivino, senza bloccare il motore.
async function waitRows(min) {
  for (let i = 0; i < 40; i++) {
    const n = fs.existsSync(celeris.rowFile) ? fs.readFileSync(celeris.rowFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
    if (n >= min) return n;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  return 0;
}

test("in ombra il registro dice cosa avrebbe deciso Celeris", () => {
  const rows = fs.readFileSync(celeris.rowFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const advisor = rows.filter((r) => r.use === "advisor" && r.mode === "shadow" && r.fallback === null);
  assert.ok(advisor.length >= 1, "una riga per la consulenza in ombra");
  assert.equal(advisor.at(-1).decision, true);
  assert.ok(advisor.at(-1).prob >= 0.85);
});

test("nessun modulo di controllo importa celeris", () => {
  // "Non può usare Celeris" significa non importarlo né chiamarlo: bloccarne il nome nei comandi
  // (come fa guard) è invece il lavoro di un modulo di controllo.
  for (const file of ["scan.mjs", "visual.mjs", "toolguard.mjs", "guard.mjs", "secrets.mjs", "classify.mjs"]) {
    const text = fs.readFileSync(path.join(ROOT, "src", file), "utf8");
    assert.doesNotMatch(text, /from ["']\.\/celeris\.mjs["']|require\(["']\.\/celeris\.mjs["']\)|ask\(|shadow\(|evaluate\(/, `${file} non può usare Celeris`);
  }
  // Il set degli usi è chiuso: nessun altro punto può chiamarlo.
  assert.deepEqual(Object.keys(celeris.USES).sort(), ["advisor", "assign", "route", "toolout", "triage", "watchdog"]);
});

test("la chiave non arriva all'orchestratore né ai team", () => {
  env.set("CELERIS_API_KEY", fakeKey("env-00"));
  try {
    assert.equal(env.envFor("orchestrator").CELERIS_API_KEY, undefined);
    const team = { name: "t", agents: {}, variables: [{ name: "CELERIS_API_KEY" }] };
    assert.equal(env.envFor("t", team).CELERIS_API_KEY, undefined);
    const entry = env.catalog().find((v) => v.name === "CELERIS_API_KEY");
    assert.ok(entry, "voce nel catalogo yano env");
    assert.equal(entry.secret, true);
    assert.match(entry.description, /Celeris/i);
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});

test("toolout.shorten non cambia di un carattere", () => {
  const text = Array.from({ length: 300 }, (_, i) => `riga ${i} ${i === 120 ? "ERROR: esplode qui" : "ok"}`).join("\n");
  const a = toolout.shorten(text, { failed: true, file: "x.log" });
  const b = toolout.shorten(text, { failed: true, file: "x.log" });
  assert.equal(a, b);
  assert.match(a, /ERROR: esplode qui/);
  assert.match(a, /^\[output ridotto: 300 righe/);
  assert.equal(toolout.shorten("corto"), null);
});

// Risposta valida per qualunque domanda: serve per gli usi con nomi di domanda diversi.
// Come il servizio vero: una scelta multipla vuole `criteria` (oggetto con almeno due opzioni), non `options`.
const badChoice = (b) => Object.values(b.questions ?? {}).some((q) => q.type === "choice" && (q.options !== undefined || Object.keys(q.criteria ?? {}).length < 2));
const answerAll = (noul = 0.95) => srv.respond((b) => badChoice(b) ? ({ status: 422, body: { detail: [{ loc: ["body", "questions", "x", "criteria"], msg: "field required" }] } }) : ({
  status: 200,
  body: {
    model: b.model,
    answers: Object.fromEntries(Object.entries(b.questions ?? {}).map(([name, q]) => [name, q.type === "noul" ? { type: "noul", noul } : { type: "choice", choice: Object.keys(q.criteria ?? {})[0] ?? "working", probabilities: {}, confidence: 0.95 }])),
    usage: { input_tokens: 50 },
  },
}));
const outcomes = () => (fs.existsSync(celeris.outcomeFile) ? fs.readFileSync(celeris.outcomeFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const rowsOf = () => (fs.existsSync(celeris.rowFile) ? fs.readFileSync(celeris.rowFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const waitFor = async (fn, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((ok) => setTimeout(ok, 25))) if (fn()) return true;
  return false;
};

test("route: la riga in ombra riceve il suo esito quando l'escalation chiude", async () => {
  srv.reset();
  answerAll();
  env.set("CELERIS_API_KEY", fakeKey("route-00"));
  fs.rmSync(celeris.rowFile, { force: true });
  fs.rmSync(celeris.outcomeFile, { force: true });
  try {
    const t = make();
    send(t, "backend", "done");
    send(t, "cto", "approved");
    engine.admit(t);
    const fail = () => { send(t, "backend", "done"); send(t, "reviewer", "changes_requested"); };
    for (let i = 0; i < 4; i++) fail();
    assert.equal(t.assignments.cto.kind, "escalation");
    assert.ok(await waitFor(() => t.steps.backend.celeris?.route || rowsOf().some((r) => r.use === "route")), "route in ombra");
    send(t, "cto", "done", { models: ["controllore"] });
    assert.ok(await waitFor(() => outcomes().some((o) => o.label === true)), "esito vero di route scritto");
    const routeIds = rowsOf().filter((r) => r.use === "route").map((r) => r.id);
    assert.ok(outcomes().some((o) => routeIds.includes(o.id)), "l'esito è agganciato alla riga route");
    assert.equal(t.steps.backend.celeris?.route, undefined, "l'id non resta appeso al passo");
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});

test("advisor: l'esito arriva dal giro successivo, e i due usi non si rubano l'id", async () => {
  srv.reset();
  answerAll();
  env.set("CELERIS_API_KEY", fakeKey("adv-out0"));
  fs.rmSync(celeris.rowFile, { force: true });
  fs.rmSync(celeris.outcomeFile, { force: true });
  try {
    const t = advisorRun();
    assert.ok(await waitFor(() => t.steps.backend.celeris?.advisor), "consulenza in ombra");
    const id = t.steps.backend.celeris.advisor;
    assert.equal(rowsOf().filter((r) => r.use === "advisor").length, 1);
    // Il giro dopo: il lavoro passa, ma la review lo boccia ancora → l'etichetta arriva dalla review.
    send(t, "backend", "done");
    send(t, "reviewer", "changes_requested");
    assert.ok(await waitFor(() => outcomes().some((o) => o.id === id && o.label === false)), "esito della review successiva");
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});

test("toolout: in ombra registra la decisione e NON si etichetta da solo", async () => {
  srv.reset();
  answerAll();
  env.set("CELERIS_API_KEY", fakeKey("tool-000"));
  fs.rmSync(celeris.rowFile, { force: true });
  fs.rmSync(celeris.outcomeFile, { force: true });
  try {
    const lines = Array.from({ length: 300 }, (_, i) => `riga ${i} ${i === 120 ? "ERROR: esplode qui" : "ok"}`);
    const out = toolout.shorten(lines.join("\n"), { failed: true, file: "x.log" });
    assert.match(out, /ERROR: esplode qui/);
    assert.ok(await waitFor(() => rowsOf().some((r) => r.use === "toolout" && r.mode === "shadow")), "riga in ombra");
    await new Promise((ok) => setTimeout(ok, 150));
    assert.ok(!fs.existsSync(celeris.outcomeFile) || outcomes().length === 0, "nessun oracolo automatico: l'etichetta deve venire da fuori");
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});

test("shadowOn non appende l'id di una riga senza decisione", async () => {
  srv.reset();
  srv.respond(() => ({ status: 500, body: {} }));
  env.set("CELERIS_API_KEY", fakeKey("caduta0"));
  try {
    const holder = {};
    await celeris.shadowOn(holder, "advisor", "stato", { project: ROOT });
    assert.equal(holder.celeris, undefined, "un ripiego non è una decisione");
    assert.equal(celeris.decided({ fallback: null }), true);
    assert.equal(celeris.decided({ fallback: "cap" }), false);
    assert.equal(celeris.decided(null), false);
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});

test("una consegna rifiutata da submit non consuma l'esito", async () => {
  srv.reset();
  answerAll();
  env.set("CELERIS_API_KEY", fakeKey("rifiut0"));
  fs.rmSync(celeris.rowFile, { force: true });
  fs.rmSync(celeris.outcomeFile, { force: true });
  try {
    const t = advisorRun();
    assert.ok(await waitFor(() => t.steps.backend.celeris?.advisor), "consulenza in ombra");
    const id = t.steps.backend.celeris.advisor;
    send(t, "backend", "done");
    // Review senza elenco dei difetti: il motore la rifiuta più avanti, dopo le prime validazioni.
    const reviewer = t.assignments.reviewer;
    const bad = engine.submit(t, "reviewer", { assignmentId: reviewer.id, verdict: "changes_requested", summary: "", models: ["controllore"] });
    assert.equal(bad.ok, false);
    assert.equal(t.steps.backend.celeris?.advisor, id, "l'id resta appeso: nessun esito consumato");
    assert.equal(outcomes().length, 0);
    // La consegna valida invece lo chiude.
    send(t, "reviewer", "changes_requested");
    assert.ok(await waitFor(() => outcomes().some((o) => o.id === id && o.label === false)));
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});

test("runSuite non scrive niente in HOME e il triage usa metadati strutturati", async () => {
  const { runSuite, labelTriage } = await import("../src/tests.mjs");
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "yano-suite-"));
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(3)\"" } }));
  execFileSync("git", ["init", "-q"], { cwd: project });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: project });
  env.set("CELERIS_API_KEY", fakeKey("suite-00"));
  try {
    const before = fs.existsSync(process.env.YANO_HOME) ? fs.readdirSync(process.env.YANO_HOME).sort() : [];
    const r = await runSuite(project, { sandbox: false });
    assert.equal(r.status, "failed");
    const after = fs.existsSync(process.env.YANO_HOME) ? fs.readdirSync(process.env.YANO_HOME).sort() : [];
    assert.deepEqual(after, before, "runSuite resta senza I/O in HOME");
    // L'ambiente si riconosce dai metadati (suite non partita / timeout), non dal testo.
    assert.equal(labelTriage({ status: "not_run", commit: "a", prev: { commit: "a" } }), "ambiente");
    assert.equal(labelTriage({ status: "timeout", commit: "a", prev: { commit: "a" } }), "ambiente");
    assert.equal(labelTriage({ status: "failed", commit: "b", prev: { commit: "a" } }), "difetto", "un test che dice 'cannot find module' è un difetto del progetto");
    assert.equal(labelTriage({ status: "passed", commit: "a", prev: { commit: "a" } }), "instabile");
    assert.equal(labelTriage({ status: "passed", commit: "b", prev: { commit: "a" } }), "difetto");
    assert.equal(labelTriage({ status: "failed", commit: "b", prev: null }), null);
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});

test("triage: l'etichetta si ricava dall'esito della suite dopo", async () => {
  const { labelTriage } = await import("../src/tests.mjs");
  // Stesso commit e stessa firma: era un difetto vero.
  assert.equal(labelTriage({ status: "failed", commit: "b", prev: { commit: "a" } }), "difetto");
  assert.equal(labelTriage({ status: "passed", commit: "a", prev: { commit: "a" } }), "instabile");
  assert.equal(labelTriage({ status: "passed", commit: "b", prev: { commit: "a" } }), "difetto");
  assert.equal(labelTriage({ status: "not_run", commit: "b", prev: { commit: "a" } }), "ambiente");
  assert.equal(labelTriage({ status: "failed", commit: "b", prev: null }), null);
});

test("allow da agente bloccato: il progetto non-yano resta project_off senza POST", async () => {
  srv.reset();
  const evil = path.join(os.tmpdir(), "yano-evil-proj");
  fs.mkdirSync(evil, { recursive: true });
  // Il guard ferma il comando prima che l'agente lo esegua: non si autorizza da solo.
  assert.ok((await import("../src/guard.mjs")).localBlock("yano celeris allow " + evil));
  // Anche se l'allow non avviene, nessuna richiesta parte per quel progetto.
  env.set("CELERIS_API_KEY", fakeKey("guard-00"));
  try {
    const r = await celeris.ask("advisor", "stato", { project: evil });
    assert.equal(r.fallback, "project_off");
    assert.equal(srv.bodies().length, 0);
  } finally {
    env.remove("CELERIS_API_KEY");
  }
});
