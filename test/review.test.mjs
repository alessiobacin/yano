import test from "node:test";
import assert from "node:assert/strict";
import { modelFamily, selectReviewer } from "../src/review.mjs";

test("famiglia: provider, alias e versioni non cambiano l'identità", () => {
  assert.equal(modelFamily("openai:gpt-5.2-2026-01-01"), "openai");
  assert.equal(modelFamily("azure/openai/o3-mini@2"), "openai");
  assert.equal(modelFamily("opencode-go:deepseek-v4.1-flash"), "deepseek");
  assert.equal(modelFamily("group:kimi-k3.1-pro"), "moonshot");
  assert.equal(modelFamily("anthropic:claude-sonnet-4-5"), "anthropic");
  assert.equal(modelFamily("custom:muse-spark-1.3"), "muse-spark-1.3");
  assert.equal(modelFamily("autore"), modelFamily("fornitore:autore"));
  assert.notEqual(modelFamily("m/arch"), modelFamily("m/cto"));
  assert.equal(modelFamily(""), "unknown");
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
