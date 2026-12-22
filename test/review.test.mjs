import test from "node:test";
import assert from "node:assert/strict";
import { modelFamily, selectReviewer } from "../src/review.mjs";

test("famiglia: provider, alias e versioni non cambiano l'identità", () => {
  assert.equal(modelFamily("openai:gpt-5.2-2026-01-01"), "openai");
  assert.equal(modelFamily("azure/openai/o3-mini@2"), "openai");
  assert.equal(modelFamily("opencode-go:deepseek-v4.1-flash"), "deepseek");
  assert.equal(modelFamily("group:kimi-k3.1-pro"), "moonshot");
  assert.equal(modelFamily("anthropic:claude-sonnet-4-5"), "anthropic");
  assert.equal(modelFamily("custom:muse-spark-1.3"), "muse-spark");
  assert.equal(modelFamily("custom:muse-spark-1.3"), modelFamily("custom:muse-spark-1.4"));
  assert.equal(modelFamily("custom:muse-spark-1.3-contributor"), modelFamily("custom:muse-spark-1.4-contributor"));
  assert.equal(modelFamily("autore"), modelFamily("fornitore:autore"));
  assert.notEqual(modelFamily("m/arch"), modelFamily("m/cto"));
  assert.equal(modelFamily(""), "unknown");
});

test("stessa famiglia ignota a versioni diverse: il revisore configurato non è indipendente e si ruota", async () => {
  const selected = await selectReviewer({
    configured: "custom:muse-spark-1.4",
    authorModels: ["custom:muse-spark-1.3"],
    served: ["custom:muse-spark-1.4", "openai:gpt-5.2"],
    isHealthy: async () => true,
  });
  assert.equal(selected.model, "openai:gpt-5.2");
  assert.equal(selected.reason, "selected-different-family");
  assert.equal(selected.fallback, false);
});

test("nessun candidato coincide con il modello dell'advisor del passo", async () => {
  const selected = await selectReviewer({
    configured: "openai:gpt-5.2-mini",
    authorModels: ["openai:gpt-5.2"],
    advisorModels: ["anthropic:claude-sonnet-4-5"],
    served: ["anthropic:claude-sonnet-4-5", "google:gemini-3-pro"],
    isHealthy: async () => true,
  });
  assert.equal(selected.model, "google:gemini-3-pro");
  assert.equal(selected.fallback, false);
});

test("il capo del team può coincidere con l'advisor: la selezione non lo esclude", async () => {
  const selected = await selectReviewer({
    configured: "openai:gpt-5.2-mini",
    authorModels: ["openai:gpt-5.2"],
    advisorModels: ["anthropic:claude-sonnet-4-5"],
    lead: true,
    served: ["anthropic:claude-sonnet-4-5"],
    isHealthy: async () => true,
  });
  assert.equal(selected.model, "anthropic:claude-sonnet-4-5");
  assert.equal(selected.reason, "selected-different-family");
});

test("reviewer già di altra famiglia: nessuna sonda e nessun cambio", async () => {
  let probes = 0;
  const selected = await selectReviewer({
    configured: "anthropic:claude-sonnet-4-5",
    authorModels: ["openai:gpt-5.2"],
    served: ["openai:gpt-5.2", "google:gemini-3-pro"],
    isHealthy: async () => { probes += 1; return true; },
  });
  assert.equal(selected.model, "anthropic:claude-sonnet-4-5");
  assert.equal(selected.family, "anthropic");
  assert.equal(selected.fallback, false);
  assert.equal(selected.reason, "configured-different-family");
  assert.equal(probes, 0);
});

test("reviewer stessa famiglia: sceglie in ordine deterministico solo un candidato sano di altra famiglia", async () => {
  const tried = [];
  const selected = await selectReviewer({
    configured: "openai:gpt-5.2-mini",
    authorModels: ["openai:gpt-5.2", "openai:o3-mini"],
    served: ["google:gemini-3-pro", "openai:gpt-5.3", "anthropic:claude-sonnet-4-5"],
    isHealthy: async (model) => {
      tried.push(model);
      return !model.includes("claude");
    },
  });
  assert.deepEqual(tried, ["anthropic:claude-sonnet-4-5", "google:gemini-3-pro"]);
  assert.equal(selected.model, "google:gemini-3-pro");
  assert.equal(selected.family, "google");
  assert.equal(selected.fallback, false);
  assert.equal(selected.reason, "selected-different-family");
  assert.deepEqual(selected.authorFamilies, ["openai"]);
});

test("senza alternativa sana conserva il configurato e dichiara il fallback", async () => {
  const selected = await selectReviewer({
    configured: "openai:gpt-5.2-mini",
    authorModels: ["openai:gpt-5.2"],
    served: ["openai:gpt-5.3", "anthropic:claude-sonnet-4-5"],
    isHealthy: async () => false,
  });
  assert.equal(selected.model, "openai:gpt-5.2-mini");
  assert.equal(selected.family, "openai");
  assert.equal(selected.fallback, true);
  assert.equal(selected.reason, "no-healthy-different-family");
});

test("revisore: i modelli gratuiti (:free) non si scelgono, hanno tetti giornalieri", async () => {
  const { selectReviewer } = await import("../src/review.mjs");
  const r = await selectReviewer({ configured: "group:muse-ember-1.1", authorModels: ["group:muse-ember-1.1"], served: ["group:nvidia/nemotron-3.5-super-vl:free"], isHealthy: async () => true });
  assert.notEqual(r.model, "group:nvidia/nemotron-3.5-super-vl:free");
  assert.equal(r.reason, "no-healthy-different-family");
});

test("revisore: l'instradamento automatico llmproxy non è un modello da scegliere", async () => {
  const { selectReviewer } = await import("../src/review.mjs");
  const r = await selectReviewer({ configured: "group:muse-ember-1.1", authorModels: ["group:muse-ember-1.1"], served: ["llmproxy"], isHealthy: async () => true });
  assert.notEqual(r.model, "llmproxy");
});

test("revisore: il router gratuito orcarouter/free@… non si sceglie (quota 402 esaurita)", async () => {
  const r = await selectReviewer({ configured: "group:muse-ember-1.1", authorModels: ["group:muse-ember-1.1"], served: ["orcarouter/free@orcarouter-free", "kimi-k3.1-pro"], isHealthy: async () => true });
  assert.notEqual(r.model, "orcarouter/free@orcarouter-free");
});
