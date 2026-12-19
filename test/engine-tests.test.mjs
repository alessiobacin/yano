// Il pacchetto di revisione nel brief: ordine fisso, troncamento con percorso, esiti mai falsati.
// Nessun I/O: il motore resta puro, il daemon passa il pacchetto già letto.
import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "../src/engine.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadPlaybook } from "../src/config.mjs";
import { runSuite, reportPath } from "../src/tests.mjs";
import { head } from "../src/git.mjs";

const make = () => engine.createTask(loadPlaybook("feature"), { id: "t1", title: "x", description: "y", worktree: "/w", root: "/p", base: "main", port: 3330 }).task;
const assign = (t, role, step, kind) => ({ id: `${t.id}-9`, role, step, kind });
const SHA = "a".repeat(40);
const tests = (over = {}) => ({ commit: SHA, status: "passed", command: "npm test --silent", durationMs: 1234, counts: { pass: 12, fail: 0 }, errors: "", file: `/p/.yano/tests/${SHA}.json`, ...over });
const pkg = (over = {}) => ({ commit: SHA, files: "M\tsrc/a.js\nA\tsrc/b.js", diff: "diff --git a/src/a.js b/src/a.js\n+export const a = 1;", diffFile: "/p/.yano/review/qa.diff", tests: tests(), ...over });
const line = (brief, start) => brief.split("\n").find((l) => l.startsWith(start));

test("pacchetto: file, diff, test, scansione, divieto di rilanciare — in quest'ordine", () => {
  const t = make();
  const a = assign(t, "qa", "qa", "gate");
  const brief = engine.brief(t, a, pkg());
  const at = ["File toccati", "Diff:", "Test:", "Scansione:", "Non rilanciare la suite"].map((s) => brief.indexOf(s));
  assert.ok(
    at.every((i) => i > -1),
    brief,
  );
  assert.deepEqual(at, [...at].sort((x, y) => x - y));
  assert.match(brief, /src\/a\.js/);
  assert.match(brief, /\+export const a = 1;/);
  assert.match(brief, /Test: passed/);
  assert.match(brief, /12 pass \/ 0 fail/);
  assert.match(brief, /Scansione: non eseguita/);
  assert.equal(engine.brief(t, a, pkg()), brief, "stesso pacchetto, stesso brief");
});

test("diff oltre 20000 caratteri: si tronca e si dice dove sta quello completo", () => {
  const t = make();
  const diff = Array.from({ length: 900 }, (_, i) => `+riga ${i} ${"x".repeat(24)}`).join("\n");
  assert.ok(diff.length > 20000);
  const brief = engine.brief(t, assign(t, "reviewer", "backend", "review"), pkg({ diff, diffFile: "/p/.yano/review/backend.diff" }));
  assert.ok(brief.includes(diff.slice(0, 20000)));
  assert.match(brief, /Diff troncato: il diff completo è in \/p\/\.yano\/review\/backend\.diff/);
  assert.equal(brief.includes("riga 899"), false, "la coda del diff non entra nel brief");
});

test("saltati e isolamento: il controllore sa quanti test non sono girati e dove", () => {
  const t = make();
  const a = assign(t, "reviewer", "backend", "review");
  const inContainer = engine.brief(t, a, pkg({ tests: tests({ counts: { pass: 10, fail: 0, skipped: 2 }, isolation: { mode: "container", image: null, network: "none", warning: null } }) }));
  assert.match(inContainer, /10 pass \/ 0 fail \/ 2 saltati \(saltato non è superato\)/);
  assert.equal(inContainer.includes("Isolamento:"), false, "in container non serve un avviso");
  const local = engine.brief(t, a, pkg({ tests: tests({ isolation: { mode: "local", image: null, network: "host", warning: "docker non disponibile: HOME temporanea" } }) }));
  assert.match(local, /Isolamento: docker non disponibile: HOME temporanea/);
});

test("gli errori della suite entrano completi nel brief (fino a ERRORS_LIMIT)", () => {
  const t = make();
  const errors = `# fail 3\n${"dettaglio\n".repeat(900)}ULTIMO ERRORE`;
  const brief = engine.brief(t, assign(t, "reviewer", "backend", "review"), pkg({ tests: tests({ status: "failed", counts: { pass: 1, fail: 3 }, errors }) }));
  assert.match(brief, /Test: failed/);
  assert.ok(brief.includes(errors));
});

test("un test non eseguito, fallito o vecchio non è mai contato come superato", () => {
  const t = make();
  const a = assign(t, "reviewer", "backend", "review");
  const notRun = engine.brief(t, a, pkg({ tests: tests({ status: "not_run", exitCode: null, counts: null }) }));
  assert.match(notRun, /Test: non eseguiti/);
  assert.equal(notRun.includes("superata"), false);
  const failed = engine.brief(t, a, pkg({ tests: tests({ status: "failed", counts: { pass: 1, fail: 2 }, errors: "x" }) }));
  assert.match(failed, /Test: failed/);
  assert.equal(failed.includes("superata"), false);
  const stale = engine.brief(t, a, pkg({ commit: "b".repeat(40) }));
  assert.match(stale, /Test: NON eseguiti per il commit corrente: nessun test conta come superato\./);
  assert.equal(stale.includes("Test: passed"), false);
});

test("brief review: solo richiesta, criteri, diff, prove e rilievi precedenti", () => {
  const t = make();
  t.title = "RICHIESTA_UTENTE";
  t.description = "CRITERIO_RICHIESTO";
  t.steps.plan.summary = "SUMMARY_PIANO_AUTORE";
  t.steps.plan.tests = [{ step: "backend", command: "node --test test/a.mjs", expected: "PROVA_VERDE" }];
  t.steps.backend.summary = "SUMMARY_AUTORE_SEGRETO";
  t.steps.backend.reviewFindings = [{ text: "RILIEVO_PRECEDENTE", blocking: true }];
  t.credentials = [{ name: "CREDENZIALE_DA_NON_MOSTRARE", value: "valore" }];
  const a = assign(t, "reviewer", "backend", "review");
  const brief = engine.brief(t, a, pkg(), [{ kind: "lesson", text: "MEMORIA_DA_ESCLUDERE" }]);
  for (const wanted of ["RICHIESTA_UTENTE", "CRITERIO_RICHIESTO", "node --test test/a.mjs", "PROVA_VERDE", "RILIEVO_PRECEDENTE", pkg().diff]) assert.ok(brief.includes(wanted), brief);
  for (const excluded of ["SUMMARY_PIANO_AUTORE", "SUMMARY_AUTORE_SEGRETO", "MEMORIA_DA_ESCLUDERE", "CREDENZIALE_DA_NON_MOSTRARE", "# Memoria", "Esito passo precedente"]) assert.ok(!brief.includes(excluded), brief);
});

test("review follow-up: rilievi strutturati, non summary o feedback liberi", () => {
  const t = make();
  t.steps.backend.reviewFindings = [{ text: "difetto mirato", blocking: false }];
  t.steps.backend.feedback = ["SUMMARY_LIBERO_DA_ESCLUDERE"];
  const brief = engine.brief(t, assign(t, "reviewer", "backend", "review"), pkg());
  assert.ok(brief.includes("difetto mirato"));
  assert.ok(!brief.includes("SUMMARY_LIBERO_DA_ESCLUDERE"));
});

test("in sviluppo si eseguono solo i test dei file toccati", () => {
  const t = make();
  const brief = engine.brief(t, assign(t, "backend", "backend", "work"), pkg());
  assert.match(brief, /Esegui solo i test dei file che tocchi: la suite intera la esegue il motore\./);
  assert.equal(brief.includes("Non rilanciare la suite"), false);
});

test("QA senza interfaccia: prova con script o API, senza browser né screenshot", () => {
  const t = make();
  t.steps.frontend.skipped = true;
  const a = assign(t, "qa", "qa", "gate");
  const brief = engine.brief(t, a, pkg());
  assert.match(brief, /Questo task non ha interfaccia: prova i criteri di accettazione con script, comandi o chiamate API, senza browser né screenshot\./);
  t.steps.backend.files = ["app/page.tsx"];
  assert.equal(engine.brief(t, a, pkg()).includes("Questo task non ha interfaccia"), false);
});

test("il riepilogo della scansione fra le dipendenze entra nel pacchetto", () => {
  const t = make();
  t.steps.scan.summary = "Scansione pulita: 0 segnalazioni";
  const brief = engine.brief(t, assign(t, "security", "security", "gate"), pkg());
  assert.match(brief, /Scansione: Scansione pulita: 0 segnalazioni/);
});

test("chi lavora non riceve il pacchetto: lo ricevono solo i controllori", () => {
  const t = make();
  for (const [role, step, kind] of [
    ["reviewer", "backend", "review"],
    ["qa", "qa", "gate"],
    ["security", "security", "gate"],
  ]) {
    assert.match(engine.brief(t, assign(t, role, step, kind), pkg()), /Non rilanciare la suite/);
  }
  assert.equal(engine.brief(t, assign(t, "backend", "backend", "work"), pkg()).includes("File toccati"), false);
});

test("rapporto senza commit verificabile: non si può dire che valga per il commit corrente", () => {
  const t = make();
  const a = assign(t, "reviewer", "backend", "review");
  const brief = engine.brief(t, a, pkg({ commit: null }));
  assert.match(brief, /Test: NON eseguiti per il commit corrente: nessun test conta come superato\./);
  assert.equal(brief.includes("Test: passed"), false);
});

test("un segreto del motore non arriva al controllore nemmeno passando dal rapporto", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-brief-segreti-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", version: "0.0.0" }));
  // Nome e valore finti costruiti a runtime: nessuna stringa da credenziale nei sorgenti.
  const nome = ["POC", "SECRET", "MARKER"].join("_");
  const marca = ["segreto", "motore", "123"].join("-");
  // La suite stampa sia l'ambiente sia una stringa fissa uguale al segreto.
  fs.writeFileSync(path.join(dir, "suite.mjs"), `console.log(JSON.stringify(process.env));\nconsole.log("piantina ${marca}");\nprocess.exit(1);\n`);
  git("add", "-A");
  git("commit", "-m", "init");
  const old = process.env[nome];
  const oldCmd = process.env.YANO_TESTS_CMD;
  process.env[nome] = marca;
  process.env.YANO_TESTS_CMD = "node suite.mjs";
  try {
    const report = await runSuite(dir, { sandbox: false });
    assert.equal(report.status, "failed");
    const t = make();
    const pkg = { commit: head(dir), files: "", diff: "", diffFile: "/p/.yano/review/backend.diff", tests: { ...report, command: "node suite.mjs", file: reportPath(dir, report.commit) } };
    const brief = engine.brief(t, assign(t, "reviewer", "backend", "review"), pkg);
    assert.equal(brief.includes(marca), false, "il pacchetto al controllore non porta segreti del motore");
  } finally {
    if (old === undefined) delete process.env[nome];
    else process.env[nome] = old;
    if (oldCmd === undefined) delete process.env.YANO_TESTS_CMD;
    else process.env.YANO_TESTS_CMD = oldCmd;
  }
});

test("errori della suite molto lunghi: inizio e coda nel brief, il resto nel rapporto", () => {
  const t = make();
  const a = assign(t, "reviewer", "backend", "review");
  const errors = "INIZIO\n" + "riga di errore\n".repeat(8000) + "FINE-RIEPILOGO";
  const text = engine.brief(t, a, pkg({ testsFile: "/p/.yano/tests/abc.json", tests: tests({ status: "failed", counts: { pass: 1, fail: 2 }, errors }) }));
  assert.match(text, /INIZIO/);
  assert.match(text, /FINE-RIEPILOGO/);
  assert.match(text, /Errori troncati: il rapporto completo è in \/p\/\.yano\/tests\/abc\.json/);
  assert.ok(text.length < errors.length / 4);
  const short = engine.brief(t, a, pkg({ tests: tests({ status: "failed", counts: { pass: 1, fail: 2 }, errors: "breve" }) }));
  assert.equal(short.includes("troncati"), false);
});
