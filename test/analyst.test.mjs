// L'analista giornaliero: numeri dal codice, parole dal modello, proposte mai applicate da solo.
// Tutto su YANO_HOME temporanea: mai ~/.yano vero (contratto v20, H).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-analyst-"));
process.env.YANO_HOME = path.join(tmp, "home");

const analyst = await import("../src/analyst.mjs");
const run = await import("../src/analystrun.mjs");
const expResult = (id) => path.join(process.env.YANO_HOME, "experiments", id, "result.json");

const day = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min);
const iso = (y, m, d, h = 0, min = 0) => day(y, m, d, h, min).toISOString();

const fixture = () => ({
  id: "t1",
  title: "le note non si salvano",
  status: "done",
  createdAt: iso(2026, 11, 28, 8, 0),
  playbook: { steps: [{ id: "plan", limitMin: 10, role: "backend" }, { id: "backend", limitMin: 20, role: "backend" }] },
  steps: {
    plan: { status: "done", round: 1, usage: { input: 1000, output: 200, cacheRead: 50 } },
    backend: { status: "done", round: 2, usage: { input: 2000, output: 400, cacheRead: 100 } },
  },
  consults: [{ id: 1, step: "backend", at: iso(2026, 11, 28, 9, 30) }],
  history: [
    { type: "assign", step: "plan", role: "backend", at: iso(2026, 11, 28, 8, 0) },
    { type: "deliver", step: "plan", kind: "work", verdict: "done", since: iso(2026, 11, 28, 8, 0), at: iso(2026, 11, 28, 8, 5) },
    { type: "deliver", step: "backend", kind: "work", verdict: "changes_requested", since: iso(2026, 11, 28, 8, 10), at: iso(2026, 11, 28, 8, 40), errors: "TypeError: cannot read y at 0x9f (line 42)" },
    { type: "blocked", step: "backend", at: iso(2026, 11, 28, 8, 40) },
    { type: "watchdog", text: "task lungo", at: iso(2026, 11, 28, 8, 50) },
    { type: "assign", step: "backend", role: "backend", at: iso(2026, 11, 28, 9, 0) },
    { type: "deliver", step: "backend", kind: "work", verdict: "passed", since: iso(2026, 11, 28, 9, 0), at: iso(2026, 11, 28, 9, 20), errors: "TypeError: cannot read y at 0x1a (line 7)" },
  ],
});

test("stats: durate per task e passo, attese, token, giri, bocciature, advisor, watchdog, comandi falliti, oltre limite", () => {
  const s = analyst.stats([fixture()], { from: iso(2026, 11, 28), to: iso(2026, 11, 29), day: "2026-11-28" });
  assert.equal(s.day, "2026-11-28");
  assert.equal(s.runs.length, 1);
  const run = s.runs[0];
  assert.equal(run.ms, 80 * 60_000, "durata del task: dalla creazione all'ultima attività");
  assert.deepEqual(run.steps.map((x) => x.id), ["plan", "backend"]);
  assert.equal(run.steps[0].ms, 5 * 60_000);
  assert.equal(run.steps[1].ms, 50 * 60_000);
  assert.deepEqual(run.steps[1].tokens, { input: 2000, output: 400, cache: 100 });
  assert.equal(run.steps[1].rounds, 2);
  assert.deepEqual(run.waits, { question: 0, blocked: 20 * 60_000, queue: 0 }, "bloccato fino all'incarico successivo");
  assert.deepEqual(run.tokens, { input: 3000, output: 600, cache: 150 });
  assert.equal(run.rounds, 3);
  assert.equal(run.rejections, 1);
  assert.equal(run.consults, 1);
  assert.equal(run.watchdog, 1);
  assert.equal(run.failedCommands, 2);
  assert.equal(run.slow, 1, "backend: 50 min oltre limitMin 20");
  assert.equal(run.steps[1].overLimit, true);
  assert.deepEqual(s.totals.tokens, { input: 3000, output: 600, cache: 150 });
  assert.equal(s.totals.errors.length, 1, "stesso errore normalizzato: una riga");
  assert.equal(s.totals.errors[0].count, 2);
  assert.match(s.totals.errors[0].text, /cannot read/);
});

test("stats: attesa in coda tra l'aggiunta e la creazione del task", () => {
  const task = { ...fixture(), queueId: "q1" };
  const s = analyst.stats([task], {
    from: iso(2026, 11, 28), to: iso(2026, 11, 29), day: "2026-11-28",
    queue: [{ id: "q1", createdAt: iso(2026, 11, 28, 7, 50) }],
  });
  assert.equal(s.runs[0].waits.queue, 10 * 60_000);
  assert.equal(s.totals.waits.queue, 10 * 60_000);
});

test("stats: finestra e giorno vuoto", () => {
  const s = analyst.stats([fixture()], { from: iso(2026, 11, 27), to: iso(2026, 11, 28), day: "2026-11-27" });
  assert.deepEqual(s.runs, []);
  assert.equal(s.totals.runs, 0);
  assert.equal(s.totals.ms, 0);
  assert.deepEqual(s.totals.tokens, { input: 0, output: 0, cache: 0 });
});

test("nextAt/due: 06:30, non alle 06:29, recupero dopo il sonno, una volta al giorno, spento", () => {
  const cfg = { enabled: true, at: "06:30", lastRun: null };
  assert.equal(analyst.due(cfg, day(2026, 11, 29, 6, 29)), false);
  assert.equal(analyst.due(cfg, day(2026, 11, 29, 6, 30)), true);
  // Il Mac dormiva: il motore riparte alle 10:00 del giorno dopo l'ultima analisi.
  const slept = { ...cfg, lastRun: iso(2026, 11, 28, 6, 30) };
  assert.equal(analyst.due(slept, day(2026, 11, 29, 10, 0)), true);
  assert.equal(analyst.nextAt(slept, day(2026, 11, 29, 10, 0)), iso(2026, 11, 29, 6, 30));
  // Una sola analisi al giorno: dopo il giro di oggi la prossima è domani.
  const ran = { ...cfg, lastRun: iso(2026, 11, 29, 10, 0) };
  assert.equal(analyst.due(ran, day(2026, 11, 29, 18, 0)), false);
  assert.equal(analyst.nextAt(ran, day(2026, 11, 29, 18, 0)), iso(2026, 11, 30, 6, 30));
  assert.equal(analyst.due({ ...cfg, enabled: false }, day(2026, 11, 29, 12, 0)), false);
  assert.equal(analyst.nextAt({ ...cfg, enabled: false }, day(2026, 11, 29, 12, 0)), null);
});

test("spend e tetto di token: la spesa si azzera a cambio giorno, budget validato", () => {
  const now = day(2026, 11, 29, 7, 0);
  const cfg = { caps: { tokensPerDay: 120_000 }, spend: { day: analyst.localDay(now), input: 1000, output: 2000, runs: 1 } };
  assert.equal(analyst.left(cfg, now), 117_000);
  analyst.addSpend(cfg, { input: 10, output: 5 }, now);
  assert.deepEqual(cfg.spend, { day: analyst.localDay(now), input: 1010, output: 2005, runs: 2 });
  const spent = analyst.left({ caps: { tokensPerDay: 1000 }, spend: cfg.spend }, now);
  assert.equal(spent, 0, "raggiunto il tetto: niente analisi");
  // Giorno nuovo: il contatore riparte.
  assert.equal(analyst.left(cfg, day(2026, 11, 30, 7, 0)), 120_000);
  assert.equal(analyst.setBudget({ caps: {} }, 50_000).tokensPerDay, 50_000);
  assert.throws(() => analyst.setBudget({}, 10), /invalid token cap/);
  assert.throws(() => analyst.setBudget({}, 99_000_000), /invalid token cap/);
});

test("validate: senza numeri misurati si scarta, tetti rispettati, novità separate", () => {
  const caps = { proposalsPerRun: 2, newsPerRun: 2 };
  const good = { title: "a", hypothesis: "b", numbers: { baseline: { value: 10 }, variant: { value: 5 }, measured: [expResult("e1")] } };
  const out = analyst.validate({ proposals: [good, { title: "senza numeri" }], news: [{ title: "n1" }, { title: "n2" }, { title: "n3" }] }, caps, { readMeasure: () => ({ passed: true }) });
  assert.deepEqual(out.proposals.map((p) => p.title), ["a"]);
  assert.equal(out.dropped.length, 1);
  assert.match(out.dropped[0].reason, /measured result.json/);
  assert.deepEqual(out.news.map((n) => n.title), ["n1", "n2"]);
  // Il file che non si legge non vale come prova.
  const bad = analyst.validate({ proposals: [good] }, caps, { readMeasure: () => null });
  assert.deepEqual(bad.proposals, []);
  assert.equal(bad.dropped.length, 1);
  // Troppe proposte: le prime del tetto, il resto annotato.
  const many = analyst.validate({ proposals: [1, 2, 3].map((n) => ({ ...good, title: `p${n}` })) }, caps, { readMeasure: () => ({ passed: true }) });
  assert.deepEqual(many.proposals.map((p) => p.title), ["p1", "p2"]);
  assert.match(many.dropped[0].reason, /oltre 2 proposte/);
  // Silenzio: niente da dire, nessun messaggio.
  assert.equal(analyst.renderMessage({ day: "2026-11-28", cost: {}, proposals: [], news: [] }), null);
});

test("validate: la prova che non supera la soglia non è una proposta, si annota con i numeri", () => {
  const caps = { proposalsPerRun: 2, newsPerRun: 2 };
  const good = { title: "buona", hypothesis: "b", numbers: { measured: [expResult("e1")] } };
  const below = { title: "sotto soglia", hypothesis: "c", numbers: { measured: [expResult("e2")], baseline: { value: 12000 }, variant: { value: 9000 } } };
  const measure = (f) => (f.includes(`${path.sep}e2${path.sep}`)
    ? { passed: false, experiment: "e2", baseline: { value: 12000, unit: "token", runs: 3, defects: 0, rounds: 1 }, variant: { value: 9000, unit: "token", runs: 3, defects: 2, rounds: 3 } }
    : { passed: true, experiment: "e1" });
  const out = analyst.validate({ proposals: [good, below] }, caps, { readMeasure: measure });
  assert.deepEqual(out.proposals.map((p) => p.title), ["buona"], "sotto soglia non arriva all'utente");
  assert.deepEqual(out.failed.map((p) => p.title), ["sotto soglia"]);
  assert.equal(out.failed[0].numbers.variant.defects, 2, "il registro porta i numeri misurati, anche se scartata");
  assert.match(out.failed[0].reason, /threshold/);
  const text = String(analyst.renderMessage({ day: "2026-11-28", cost: {}, proposals: out.proposals, news: [] }));
  assert.doesNotMatch(text, /sotto soglia/, "niente Telegram per la prova sotto soglia");
});

test("nessun segreto nel materiale dell'analista: sample, stats e rapporto oscurano", () => {
  const secret = "password=hunter2 token=sk-abc123";
  const task = {
    ...fixture(),
    history: [
      { type: "assign", step: "backend", role: "backend", at: iso(2026, 11, 28, 8, 0) },
      { type: "deliver", step: "backend", kind: "work", verdict: "failed", since: iso(2026, 11, 28, 8, 0), at: iso(2026, 11, 28, 8, 10), errors: `avvio fallito: ${secret}`, text: `log: ${secret}` },
    ],
  };
  const s = analyst.stats([task], { from: iso(2026, 11, 28), to: iso(2026, 11, 29), day: "2026-11-28" });
  assert.doesNotMatch(JSON.stringify(s.totals.errors), /hunter2|sk-abc123/, "stats non porta il valore");
  assert.match(s.totals.errors[0].text, /\*\*\*/);
  const sampled = run.sample([task]);
  assert.doesNotMatch(sampled, /hunter2|sk-abc123/, "il campione va all'LLM esterno, senza segreti");
  assert.match(sampled, /\*\*\*/);
  const report = analyst.renderReport({ day: "2026-11-28", stats: s, sample: sampled, output: { proposals: [{ title: `chiave ${secret}` }] }, cost: {}, web: {}, proposals: [] });
  assert.doesNotMatch(report, /hunter2|sk-abc123/, "il rapporto su file non porta il valore");
  assert.match(report, /\*\*\*/, "ma si vede che qualcosa è stato oscurato");
});

test("analystrun: la cartella temporanea nasce dentro $YANO_HOME anche senza la cartella analyst", async () => {
  const run = await import("../src/analystrun.mjs");
  const base = path.join(process.env.YANO_HOME, "analyst");
  fs.rmSync(base, { recursive: true, force: true });
  const dir = run.tempDir();
  assert.ok(dir.startsWith(base), "mai fuori da $YANO_HOME");
  assert.ok(fs.existsSync(dir));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("validate: solo una prova registrata sotto experiments/ vale, e deve essere la sua", () => {
  const caps = { proposalsPerRun: 2, newsPerRun: 2 };
  const own = expResult("e1");
  const other = expResult("e2");
  const outside = path.join(tmp, "result.json");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(own, JSON.stringify({ experiment: "e1", hypothesis: "sciame piccolo", baseline: { value: 100 }, variant: { value: 10 }, passed: true }));
  fs.writeFileSync(other, JSON.stringify({ experiment: "e3", hypothesis: "sciame piccolo", baseline: { value: 100 }, variant: { value: 10 }, passed: true }));
  fs.writeFileSync(outside, JSON.stringify({ experiment: "e1", hypothesis: "sciame piccolo", baseline: { value: 100 }, variant: { value: 10 }, passed: true }));
  const p = (measured) => ({ title: "t", hypothesis: "sciame piccolo", numbers: { measured } });
  // Fuori da experiments/: un result.json altrui non è una prova.
  const out = analyst.validate({ proposals: [p([outside])] }, caps);
  assert.deepEqual(out.proposals, []);
  assert.match(out.dropped[0].reason, /outside experiments/);
  // Il file è sotto experiments/ ma dichiara un altro esperimento: non si prende in prestito.
  const borrowed = analyst.validate({ proposals: [p([other])] }, caps);
  assert.deepEqual(borrowed.proposals, []);
  assert.match(borrowed.dropped[0].reason, /another experiment/);
  // La prova propria passa e porta il percorso canonico.
  const ok = analyst.validate({ proposals: [p([own])] }, caps);
  assert.deepEqual(ok.proposals.map((x) => x.title), ["t"]);
});

test("esperimenti: id controllato, niente traversal fuori da experiments/", () => {
  assert.throws(() => run.experimentDir("../../poc-evil"), /invalid experiment: \.\.\/\.\.\/poc-evil/);
  assert.throws(() => run.resultFile("../x"), /invalid experiment: \.\.\/x/);
  assert.throws(() => run.resultFile("e1/../../x"), /invalid experiment/);
  assert.ok(run.resultFile("e1").startsWith(path.join(process.env.YANO_HOME, "experiments") + path.sep));
  // Il campo `experiment` non si accetta in ingresso: lo assegna il codice.
  const reg = analyst.emptyRegistry();
  const item = analyst.addItem(reg, { kind: "hypothesis", title: "x", hypothesis: "y", status: "hypothesis", experiment: "../../poc-evil" });
  assert.equal(item.experiment, null);
});

test("parseOutput: JSON anche dentro i blocchi di codice, JSON rotto è un errore", () => {
  assert.deepEqual(analyst.parseOutput('```json\n{"proposals":[]}\n```').proposals, []);
  assert.throws(() => analyst.parseOutput("nessun json qui"), /invalid answer of the analyst/);
  assert.throws(() => analyst.parseOutput('{"proposals": [}'), /invalid answer of the analyst/);
});

test("measured: result.json valido, mancante, passed:false", () => {
  const dir = path.join(tmp, "esperimenti");
  fs.mkdirSync(dir, { recursive: true });
  const ok = path.join(dir, "ok.json");
  fs.writeFileSync(ok, JSON.stringify({ experiment: "e1", metric: "token", baseline: { value: 10 }, variant: { value: 5 }, passed: true }));
  assert.equal(analyst.measured(ok).passed, true);
  const no = path.join(dir, "no.json");
  fs.writeFileSync(no, JSON.stringify({ experiment: "e1", baseline: { value: 10 }, variant: { value: 11 }, passed: false }));
  assert.equal(analyst.measured(no).passed, false);
  assert.equal(analyst.measured(path.join(dir, "manca.json")), null);
  fs.writeFileSync(path.join(dir, "rotto.json"), "{ non json");
  assert.equal(analyst.measured(path.join(dir, "rotto.json")), null);
});

test("fingerprint, dedupe e novità: la stessa idea non si ripresenta", () => {
  const reg = analyst.emptyRegistry();
  const first = analyst.addItem(reg, { title: "Compattazione a 80k", hypothesis: "meno contesto costa meno", status: "proposed" });
  assert.equal(analyst.fingerprint(first.title, first.hypothesis), first.fingerprint);
  const again = { title: "compattazione a 80k", hypothesis: "MENO contesto costa meno!" };
  assert.equal(analyst.dedupe(reg, again)?.id, first.id, "stesso fingerprint: si riconosce");
  assert.equal(analyst.dedupe(reg, { ...again, novelty: "uscita una versione nuova" }), null, "con novità concreta si ripresenta");
  assert.notEqual(analyst.fingerprint("a", "b"), analyst.fingerprint("a", "c"));
});

test("parseAnswer: accetta/rifiuta/rimanda, maiuscole, nota, testo normale", () => {
  assert.deepEqual(analyst.parseAnswer("accetta p3"), { action: "accept", id: "p3", note: "" });
  assert.deepEqual(analyst.parseAnswer("  RIFIUTA p12 perché costa troppo "), { action: "reject", id: "p12", note: "perché costa troppo" });
  assert.deepEqual(analyst.parseAnswer("Rimanda p7"), { action: "postpone", id: "p7", note: "" });
  assert.equal(analyst.parseAnswer("ciao, come va?"), null);
  assert.equal(analyst.parseAnswer("accetta p"), null);
});

test("applyAnswer: id sconosciuto, già risposta, accetta/rifiuta/rimanda", () => {
  const reg = analyst.emptyRegistry();
  const item = analyst.addItem(reg, { title: "x", hypothesis: "y", status: "proposed" });
  assert.throws(() => analyst.applyAnswer(reg, { id: "p9", action: "accept" }), /no proposal p9: open p1/);
  const accepted = analyst.applyAnswer(reg, { id: item.id, action: "accept" });
  assert.equal(accepted.item.status, "accepted");
  assert.throws(() => analyst.applyAnswer(reg, { id: item.id, action: "accept" }), /proposal p1 is already accepted/);
  const second = analyst.addItem(reg, { title: "z", hypothesis: "w", status: "proposed" });
  assert.equal(analyst.applyAnswer(reg, { id: second.id, action: "reject", note: "no" }).item.answer.note, "no");
  const third = analyst.addItem(reg, { title: "k", hypothesis: "j", status: "proposed" });
  assert.equal(analyst.applyAnswer(reg, { id: third.id, action: "postpone" }).item.status, "postponed");
  assert.throws(() => analyst.transition(item, "proposed"), /transition not allowed: p1 accepted -> proposed/);
});

test("applyAnswer: una novità non è una proposta, non si accetta e il registro non cambia", () => {
  const reg = analyst.emptyRegistry();
  const news = analyst.addItem(reg, { kind: "news", title: "un modello nuovo", status: "proposed" });
  const before = JSON.stringify(reg);
  assert.throws(() => analyst.applyAnswer(reg, { id: news.id, action: "accept" }), /a novelty is not a proposal that can be accepted/);
  assert.equal(JSON.stringify(reg), before, "niente transizione, niente answeredAt, niente answer");
  assert.equal(news.status, "proposed");
  assert.equal(news.queueId, null);
  assert.equal(analyst.queueAllowed(news), false);
  // Rifiutarla o rimandarla resta possibile: è solo la coda che non si tocca.
  analyst.applyAnswer(reg, { id: news.id, action: "reject", note: "non mi interessa" });
  assert.equal(news.status, "rejected");
});

test("renderMessage/renderReport: costo, riga Rispondi, permesso richiesto, ricerca web assente", () => {
  const item = analyst.addItem(analyst.emptyRegistry(), {
    title: "Compattazione a 80k", hypothesis: "h", metric: "token", baseline: "110k", threshold: "meno token",
    numbers: { baseline: { value: 12000, unit: "token", runs: 3, defects: 0, rounds: 1 }, variant: { value: 5200, unit: "token", runs: 3, defects: 1, rounds: 1 }, delta: { value: -56.7 }, measured: [] },
    saving: "14k token per task", risk: "basso", limits: "campione di 3 run", status: "proposed",
  });
  const text = analyst.renderMessage({ day: "2026-11-28", cost: { input: 9800, output: 2400 }, proposals: [item], news: [{ title: "nuovo modello" }] });
  assert.match(text, /analisi del 28\/11/);
  assert.match(text, /costo: 9 800 token in \/ 2 400 out/);
  assert.match(text, /^p1\. Compattazione a 80k/m);
  assert.match(text, /Risparmio: 14k token per task · Rischio: basso · Limiti: campione di 3 run/);
  assert.match(text, /Rispondi: accetta p1 · rifiuta p1 \[nota\] · rimanda p1/);
  assert.match(text, /Novità \(non provate\):\n- nuovo modello/);
  // Un permesso richiesto compare nel messaggio e non si salta.
  const blockedItem = { ...item, id: "p2", needsApproval: ["download"], blocker: "servono i pesi del modello" };
  const withAsk = analyst.renderMessage({ day: "2026-11-28", cost: {}, proposals: [blockedItem] });
  assert.match(withAsk, /Serve il tuo ok: download \(servono i pesi del modello\)/);
  // Rapporto: costo e limiti dichiarati; senza web lo scrive.
  const report = analyst.renderReport({
    day: "2026-11-28",
    stats: analyst.stats([fixture()], { from: iso(2026, 11, 28), to: iso(2026, 11, 29), day: "2026-11-28" }),
    sample: "- un campione", output: { proposals: [] }, cost: { input: 9800, output: 2400 }, web: {}, proposals: [item],
  });
  assert.match(report, /Costo dell'analisi: 9 800 token in/);
  assert.match(report, /ricerca web non configurata/);
  assert.match(report, /Rispondi: accetta p1/);
});

test("hypothesisSeed: una volta sola, seme in codice, brief con il vincolo pubblico/finto", () => {
  const reg = analyst.emptyRegistry();
  const seed = analyst.hypothesisSeed(reg);
  assert.equal(seed.id, "p1");
  assert.equal(seed.fingerprint, "swarm-free-models");
  assert.equal(seed.status, "hypothesis", "non manda messaggi finché non ha numeri");
  assert.equal(analyst.renderMessage({ day: "2026-11-28", cost: {}, proposals: [seed], news: [] }), null);
  assert.equal(analyst.hypothesisSeed(reg), null, "una volta sola");
  const brief = analyst.briefOf(seed, { result: "/home/experiments/e1/result.json" }).toLowerCase();
  assert.match(brief, /solo codice pubblico o inventato/);
  assert.match(brief, /registrare/);
  assert.match(brief, /\/home\/experiments\/e1\/result\.json/);
  assert.match(brief, /-50%/, "la soglia è fissata prima della prova");
});

test("hypothesisSeed: sotto soglia -> discarded con i numeri, sopra -> proposed", () => {
  const dir = path.join(tmp, "esperimenti-e1");
  fs.mkdirSync(dir, { recursive: true });
  const resultFor = (passed) => {
    const file = path.join(dir, `result-${passed}.json`);
    fs.writeFileSync(file, JSON.stringify({
      experiment: "e1", hypothesis: "sciame", metric: "token a pagamento per funzione",
      baseline: { value: 12000, unit: "token", runs: 3, defects: 0, rounds: 1 },
      variant: { value: 5200, unit: "token", runs: 3, defects: passed ? 0 : 1, rounds: 1 },
      threshold: "variant ≤ 50% di baseline a parità di difetti", passed,
    }));
    return file;
  };
  const run = (passed) => {
    const reg = analyst.emptyRegistry();
    const seed = analyst.hypothesisSeed(reg);
    seed.queueId = "q1";
    analyst.applyAnswer(reg, { id: seed.id, action: "accept" });
    assert.equal(analyst.refresh(reg, { taskOf: () => ({ status: "done" }), resultOf: () => resultFor(passed) }), true);
    return seed;
  };
  const below = run(false);
  assert.equal(below.status, "discarded");
  assert.equal(below.numbers.baseline.defects, 0);
  assert.equal(below.numbers.variant.defects, 1, "difetti con e senza, misurati");
  assert.equal(below.numbers.variant.value, 5200);
  assert.match(below.numbers.measured[0], /result-false\.json$/);
  const above = run(true);
  assert.equal(above.status, "proposed");
});

test("refresh: una proposta accettata diventa done quando il task è finito", () => {
  const reg = analyst.emptyRegistry();
  const item = analyst.addItem(reg, { title: "x", hypothesis: "y", status: "proposed" });
  analyst.applyAnswer(reg, { id: item.id, action: "accept" });
  item.queueId = "q1";
  assert.equal(analyst.refresh(reg, { taskOf: () => ({ status: "running" }) }), false, "in corso: aspetta");
  assert.equal(analyst.refresh(reg, { taskOf: () => ({ status: "done" }) }), true);
  assert.equal(item.status, "done");
});

test("needsApproval: blocca voce di coda ed esperimento, il tuo accetta è l'unico modo", () => {
  const reg = analyst.emptyRegistry();
  const item = analyst.addItem(reg, { title: "pesi locali", hypothesis: "un modello locale è gratis", status: "proposed", needsApproval: ["download"], blocker: "3 GB di pesi" });
  assert.equal(analyst.blocked(item), true);
  assert.equal(analyst.queueAllowed(item), false, "senza ok niente coda e niente esperimento");
  const accepted = analyst.applyAnswer(reg, { id: item.id, action: "accept" }).item;
  assert.deepEqual(accepted.needsApproval, []);
  assert.equal(analyst.queueAllowed(accepted), true);
  // Rimandata resta ferma.
  const other = analyst.addItem(reg, { title: "servizio", hypothesis: "h", status: "proposed", needsApproval: ["service"] });
  analyst.applyAnswer(reg, { id: other.id, action: "postpone" });
  assert.equal(analyst.queueAllowed(other), false);
  assert.equal(analyst.blocked(other), true);
});

test("addItem: l'id lo genera il codice, mai il chiamante; niente duplicati", () => {
  const reg = analyst.emptyRegistry();
  const a = analyst.addItem(reg, { id: "p1", title: "a", hypothesis: "b", status: "proposed" });
  assert.equal(a.id, "p1", "il primo id libero");
  const b = analyst.addItem(reg, { id: "p1", title: "c", hypothesis: "d", status: "proposed" });
  assert.equal(b.id, "p2", "un id ripetuto non crea doppioni");
  const c = analyst.addItem(reg, { id: "p99", title: "e", hypothesis: "f", status: "proposed" });
  assert.equal(c.id, "p3", "l'id in ingresso si ignora");
  assert.equal(new Set(reg.items.map((i) => i.id)).size, 3, "il lookup resta univoco");
  // Un registro scritto a mano con duplicati: il prossimo id è il primo libero.
  assert.equal(analyst.nextId([{ id: "p1" }, { id: "p1" }, { id: "p2" }]), "p3");
  assert.equal(analyst.nextId([{ id: "p2" }]), "p1", "un buco si riempie");
  assert.equal(reg.items.find((i) => i.id === "p2").title, "c");
});

test("registro su file: id mai riusati, chmod 600, segreti mai scritti", () => {
  const reg = analyst.emptyRegistry();
  analyst.addItem(reg, { title: "a", hypothesis: "b", status: "proposed" });
  analyst.addItem(reg, { title: "c", hypothesis: "d", status: "proposed" });
  assert.deepEqual(reg.items.map((i) => i.id), ["p1", "p2"]);
  analyst.saveProposals(reg);
  assert.deepEqual(analyst.loadProposals().items.map((i) => i.id), ["p1", "p2"]);
  // Anche un registro scritto a mano non riporta un percorso di esperimento: si scarta.
  fs.writeFileSync(analyst.PROPOSALS_FILE, JSON.stringify({ version: 1, items: [{ id: "p1", title: "t", hypothesis: "h", experiment: "../../poc-evil" }] }));
  assert.equal(analyst.loadProposals().items[0].experiment, null);
  analyst.saveProposals(reg);
  const mode = fs.statSync(analyst.PROPOSALS_FILE).mode & 0o777;
  assert.equal(mode, 0o600);
});
