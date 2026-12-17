// Sonda QA indipendente (t95): verifica i criteri di accettazione del piano fuori dai test del team.
// Nessuna scrittura nel worktree, nessun browser: il task non ha interfaccia.
import assert from "node:assert/strict";
import * as review from "../../src/review.mjs";
import * as herdr from "../../src/herdr.mjs";
import * as engine from "../../src/engine.mjs";
import { loadPlaybook } from "../../src/config.mjs";

const out = [];
const check = (name, fn) => {
  try { fn(); out.push(`ok   ${name}`); }
  catch (err) { out.push(`FAIL ${name}: ${err.message}`); process.exitCode = 1; }
};

// --- Criterio: normalizzazione famiglia (provider/alias/versione non cambiano l'identità) ---
check("modelFamily normalizza provider, alias e versione", () => {
  assert.equal(review.modelFamily("openai:gpt-5.2-2026-01-01"), "openai");
  assert.equal(review.modelFamily("azure/openai/o3-mini@2"), "openai");
  assert.equal(review.modelFamily("opencode-go:deepseek-v4.1-flash"), "deepseek");
  assert.equal(review.modelFamily("group:kimi-k3.1-pro"), "moonshot");
  assert.equal(review.modelFamily("anthropic:claude-sonnet-4-5"), "anthropic");
  assert.equal(review.modelFamily(""), "unknown");
  assert.equal(review.modelFamily(undefined), "unknown");
});

// --- Criterio: una famiglia ignota NON si presume indipendente ---
const unknownNotIndependent = await (async () => {
  const selected = await review.selectReviewer({
    configured: "custom:modello-ignoto-9",
    authorModels: ["custom:modello-ignoto-9"],
    served: [],
    isHealthy: async () => true,
  });
  return selected;
})();
check("famiglia ignota non è presunta indipendente (fallback dichiarato)", () => {
  assert.equal(unknownNotIndependent.reason, "no-healthy-different-family");
  assert.equal(unknownNotIndependent.fallback, true);
  assert.equal(unknownNotIndependent.model, "custom:modello-ignoto-9");
});

// --- Criterio 1: con alternativa sana di famiglia diversa il revisore usa quella famiglia ---
const picked = await review.selectReviewer({
  configured: "openai:gpt-5.2-mini",
  authorModels: ["openai:gpt-5.2", "openai:o3-mini"],
  served: ["google:gemini-3-pro", "openai:gpt-5.3", "anthropic:claude-sonnet-4-5"],
  isHealthy: async (m) => !m.includes("claude"),
});
check("criterio 1: alternativa sana di altra famiglia viene scelta", () => {
  assert.equal(picked.family, "google");
  assert.equal(picked.model, "google:gemini-3-pro");
  assert.equal(picked.fallback, false);
  assert.ok(!picked.authorFamilies.includes("google"));
});

const kept = await review.selectReviewer({
  configured: "anthropic:claude-sonnet-4-5",
  authorModels: ["openai:gpt-5.2"],
  served: ["google:gemini-3-pro"],
  isHealthy: async () => true,
});
check("criterio 1b: revisore configurato già di altra famiglia resta invariato", () => {
  assert.equal(kept.model, "anthropic:claude-sonnet-4-5");
  assert.equal(kept.reason, "configured-different-family");
  assert.equal(kept.fallback, false);
});

// --- Criterio 2: assignment distinti non condividono contesto (id sessione diverso, retry stabile) ---
const cmd = (session) => herdr.agentCommand({ id: "t1.reviewer", role: "reviewer", cwd: "/w", team: "dev", spec: { model: "group:kimi-k3.1-pro" }, promptFile: "/w/p.md", step: "backend", session });
const sid = (c) => c.args[c.args.indexOf("--session-id") + 1];
check("criterio 2: assignment diversi => sessioni diverse, retry stesso assignment => stessa sessione", () => {
  const a = sid(cmd("t1-7"));
  const b = sid(cmd("t1-7"));
  const c = sid(cmd("t1-8"));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /t1-7/);
});
check("criterio 2b: senza session il revisore usa la sessione del passo (comportamento vecchio)", () => {
  const c = herdr.agentCommand({ id: "t1.reviewer", role: "reviewer", cwd: "/w", team: "dev", spec: { model: "group:kimi-k3.1-pro" }, promptFile: "/w/p.md", step: "backend" });
  assert.equal(sid(c), "yano-t1-reviewer-backend");
});

// --- Criterio 3: il payload review non contiene memoria né output autore ---
const t = engine.createTask(loadPlaybook("feature"), { id: "t1", title: "RICHIESTA", description: "CRITERIO", worktree: "/w", root: "/p", base: "main", port: 3330 }).task;
t.steps.plan.summary = "SUMMARY_PIANO";
t.steps.backend.summary = "SUMMARY_BACKEND";
t.steps.backend.reviewFindings = [{ text: "RILIEVO_PRECEDENTE", blocking: true }];
t.credentials = [{ name: "CREDENZIALE_SEGRETA", value: "v" }];
const pkg = { commit: "a".repeat(40), files: "M\tsrc/a.js", diff: "diff --git a/src/a.js b/src/a.js\n+export const a = 1;", diffFile: "/p/.yano/review/backend.diff", tests: { commit: "a".repeat(40), status: "passed", command: "npm test", durationMs: 10, counts: { pass: 3, fail: 0 }, errors: "", file: "/p/.yano/tests/x.json" } };
const brief = engine.brief(t, { id: "t1-9", role: "reviewer", step: "backend", kind: "review" }, pkg, [{ kind: "lesson", text: "MEMORIA_SEGRETA" }]);
check("criterio 3: il brief review contiene richiesta, criteri, diff, prove e rilievi", () => {
  for (const w of ["RICHIESTA", "CRITERIO", pkg.diff, "npm test", "RILIEVO_PRECEDENTE"]) assert.ok(brief.includes(w), `manca ${w}`);
});
check("criterio 3b: il brief review esclude memoria, summary autore e credenziali", () => {
  for (const x of ["MEMORIA_SEGRETA", "SUMMARY_PIANO", "SUMMARY_BACKEND", "CREDENZIALE_SEGRETA", "# Memoria", "Risultato di \""]) assert.ok(!brief.includes(x), `presente ${x}`);
});

// --- Criterio 5: ruoli non review invariati (memoria, needs, feedback restano) ---
const briefWork = engine.brief(t, { id: "t1-10", role: "backend", step: "backend", kind: "work" }, pkg, [{ kind: "lesson", text: "MEMORIA_SEGRETA" }]);
check("criterio 5: il brief di lavoro conserva memoria e summary del passo precedente", () => {
  assert.ok(briefWork.includes("MEMORIA_SEGRETA"));
  assert.ok(briefWork.includes("SUMMARY_PIANO"));
});
const cNonReview = herdr.agentCommand({ id: "t1.backend", role: "backend", cwd: "/w", team: "dev", spec: { model: "openai:gpt-5.2" }, promptFile: "/w/p.md", step: "backend", session: "t1-99" });
check("criterio 5b: la session review non tocca i ruoli non review", () => {
  assert.equal(sid(cNonReview), "yano-t1-backend-backend");
});

console.log(out.join("\n"));
console.log(process.exitCode ? "ESITO: FAIL" : "ESITO: PASS");
