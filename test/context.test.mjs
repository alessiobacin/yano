// Soglia di compattazione (50k) e impostazioni pi che la applicano, dentro e fuori i container.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-ctx-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Anche la home dell'utente è finta: sul Mac ~/.pi/agent/models.json cambierebbe le impostazioni attese.
process.env.HOME = path.join(tmp, "utente");

const { DEFAULT_TOKENS, compactTokens, compactionFor, agentSettings, readModels, effectiveThreshold } = await import("../src/context.mjs");

const withEnv = (value, run) => {
  const old = process.env.YANO_CONTEXT_TOKENS;
  if (value === undefined) delete process.env.YANO_CONTEXT_TOKENS;
  else process.env.YANO_CONTEXT_TOKENS = value;
  try { return run(); } finally {
    if (old === undefined) delete process.env.YANO_CONTEXT_TOKENS;
    else process.env.YANO_CONTEXT_TOKENS = old;
  }
};

test("soglia: default 50000, si cambia da YANO_CONTEXT_TOKENS, valori senza senso tornano al default", () => {
  assert.equal(DEFAULT_TOKENS, 50000);
  withEnv(undefined, () => assert.equal(compactTokens(), 50000));
  withEnv("90000", () => assert.equal(compactTokens(), 90000));
  withEnv("120000", () => assert.equal(compactTokens(), 120000));
  for (const bad of ["0", "-1", "abc", "", "12000.5", "1e3", " "]) withEnv(bad, () => assert.equal(compactTokens(), 50000, bad));
  // Un valore passato a mano vale più dell'ambiente: così i test non dipendono dal Mac.
  withEnv("90000", () => assert.equal(compactTokens("45000"), 45000));
});

test("pi compatta sopra la soglia anche con finestre enormi; le finestre piccole restano sotto", () => {
  const models = [{ id: "grande", contextWindow: 1_000_000 }, { id: "medio", contextWindow: 200_000 }, { id: "piccolo", contextWindow: 128_000 }];
  const c = compactionFor(models);
  // reserveTokens non è solo una soglia: pi compatta sopra min(finestra - reserve, finestra * 90%).
  assert.deepEqual(c.modelOverrides, { "llmproxy/grande": { reserveTokens: 950000 }, "llmproxy/medio": { reserveTokens: 150000 }, "llmproxy/piccolo": { reserveTokens: 78000 } });
  assert.equal(effectiveThreshold(1_000_000, c.modelOverrides["llmproxy/grande"]), 50000);
  assert.equal(effectiveThreshold(200_000, c.modelOverrides["llmproxy/medio"]), 50000);
  // 128k con una soglia di 120000: lascerebbe meno di 16k di risposta, quindi si tiene il default di pi (111616).
  assert.equal(effectiveThreshold(128_000), 111616);
  assert.equal(compactionFor([{ id: "piccolo", contextWindow: 128_000 }], 120000).modelOverrides, undefined);
  assert.equal(c.enabled, true);
  assert.equal(c.keepRecentTokens, 20000);
  assert.equal(c.summaryMaxTokens, 8000);
});

test("modelli senza finestra nota non hanno override; soglia più bassa sposta tutti gli override", () => {
  const models = [{ id: "senza" }, { id: "storta", contextWindow: "molto" }, null, { contextWindow: 1_000_000 }, { id: "grande", contextWindow: 1_000_000 }];
  assert.deepEqual(compactionFor(models).modelOverrides, { "llmproxy/grande": { reserveTokens: 950000 } });
  assert.deepEqual(compactionFor(models, 300000).modelOverrides, { "llmproxy/grande": { reserveTokens: 700000 } });
  // Soglia più alta della finestra: nessun override, ci pensa pi col suo default.
  assert.equal(compactionFor([{ id: "grande", contextWindow: 1_000_000 }], 1_500_000).modelOverrides, undefined);
});

test("le impostazioni dell'agente conservano il resto del file e si riscrivono uguali", () => {
  const base = { defaultProvider: "llmproxy", defaultModel: "llmproxy", quietStartup: true };
  const models = [{ id: "grande", contextWindow: 1_000_000 }];
  const once = agentSettings(base, models);
  const twice = agentSettings(once, models);
  assert.deepEqual(twice, once);
  assert.deepEqual(JSON.parse(JSON.stringify(twice)), once);
  assert.deepEqual({ ...once, compaction: undefined }, { ...base, compaction: undefined });
  assert.equal(once.compaction.modelOverrides["llmproxy/grande"].reserveTokens, 950000);
  // Un blocco compaction vecchio (soglia diversa) viene sostituito, non duplicato.
  const stale = agentSettings({ ...base, compaction: { modelOverrides: { "llmproxy/vecchio": { reserveTokens: 1 } } } }, models);
  assert.deepEqual(Object.keys(stale.compaction.modelOverrides), ["llmproxy/grande"]);
  // Senza modelli si scrive comunque il blocco: la soglia vale anche per i modelli aggiunti dopo.
  assert.equal(agentSettings(base, []).compaction.enabled, true);
});

test("i modelli si leggono da models.json, anche quando il file non c'è", () => {
  const file = path.join(tmp, "models.json");
  assert.deepEqual(readModels(file), []);
  fs.writeFileSync(file, JSON.stringify({ providers: { llmproxy: { models: [{ id: "a", contextWindow: 1000000 }] }, altro: { models: [{ id: "b" }] } } }));
  assert.deepEqual(readModels(file), [{ id: "a", contextWindow: 1000000 }]);
  fs.writeFileSync(file, "non json");
  assert.deepEqual(readModels(file), []);
});

test("la soglia finisce nelle impostazioni degli agenti sull'host, una volta sola e senza perdere il resto", async () => {
  const herdr = await import("../src/herdr.mjs");
  const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
  herdr.prepareAgentDirs();
  for (const dir of [herdr.AGENT_DIR, herdr.ORCHESTRATOR_DIR]) {
    const s = read(dir);
    assert.equal(s.defaultProvider, "llmproxy");
    assert.equal(s.quietStartup, true);
    assert.equal(s.compaction.enabled, true);
    assert.equal(s.compaction.keepRecentTokens, 20000);
    assert.equal(fs.existsSync(path.join(dir, "caveman.json")), true);
  }
  const before = fs.readFileSync(path.join(herdr.AGENT_DIR, "settings.json"), "utf8");
  herdr.prepareAgentDirs();
  assert.equal(fs.readFileSync(path.join(herdr.AGENT_DIR, "settings.json"), "utf8"), before, "riscritto diverso");
  // Un settings che c'era già tiene le sue chiavi.
  fs.writeFileSync(path.join(herdr.AGENT_DIR, "settings.json"), JSON.stringify({ defaultProvider: "altro", mia: 1 }));
  herdr.prepareAgentDirs();
  const s = read(herdr.AGENT_DIR);
  assert.equal(s.defaultProvider, "altro");
  assert.equal(s.mia, 1);
  assert.ok(s.compaction);
  // Con la soglia dall'ambiente cambia ciò che si scrive, senza toccare altro.
  withEnv("90000", () => herdr.prepareAgentDirs());
  assert.deepEqual(read(herdr.AGENT_DIR).compaction, { enabled: true, reserveTokens: 910000, keepRecentTokens: 20000, summaryMaxTokens: 8000 });
});

test("la soglia finisce nelle impostazioni degli agenti nel container", async () => {
  const box = await import("../src/box.mjs");
  const models = [{ id: "grande", contextWindow: 1_000_000 }];
  const host = JSON.parse(box.piSettings(models));
  assert.deepEqual(host.providers, undefined);
  assert.equal(host.defaultProvider, "llmproxy");
  assert.equal(host.quietStartup, true);
  assert.equal(host.compaction.modelOverrides["llmproxy/grande"].reserveTokens, 950000);
  // Senza modelli non si inventa nessun override per modello, ma la soglia globale c'è lo stesso.
  assert.equal(JSON.parse(box.piSettings([])).compaction.modelOverrides, undefined);
  assert.equal(JSON.parse(box.piSettings([])).compaction.reserveTokens, 950000);
});

test("l'id di sessione verso la cache: solo caratteri ammessi, lunghezza limitata, altrimenti niente", async () => {
  const { cacheSessionId } = await import("../src/context.mjs");
  assert.equal(cacheSessionId("yano-t15-backend-plan"), "yano-t15-backend-plan");
  assert.equal(cacheSessionId("yano-advisor"), "yano-advisor");
  assert.equal(cacheSessionId("yano-probe"), "yano-probe");
  assert.equal(cacheSessionId("a".repeat(128)), "a".repeat(128));
  for (const bad of ["", "a b", "../x", "a".repeat(129), "yano\nx", "yano/x", undefined, null, 42, {}, "yano; rm -rf /"]) {
    assert.equal(cacheSessionId(bad), null, String(bad));
  }
});

test("REGRESSIONE: gli agenti partono col nome vero del modello, la soglia vale anche per loro", () => {
  // pi non conosce "z-ai/glm-5.3-flash-free": ne costruisce uno con la finestra del provider (1M) e,
  // senza reserveTokens globale, compatta solo a ~984k. I dati reali: contesti fino a 900k, 3 compattazioni.
  const models = [{ id: "llmproxy", contextWindow: 1_000_000 }];
  const c = compactionFor(models);
  assert.equal(c.reserveTokens, 950000);
  // Senza il globale pi userebbe il suo default (finestra - 16384 ≈ 984k): il bug osservato.
  assert.equal(effectiveThreshold(1_000_000), 900000);
  assert.equal(1_000_000 - c.reserveTokens, DEFAULT_TOKENS);
  // Senza models.json si assume la finestra di llmproxy: il globale c'è comunque.
  assert.equal(compactionFor([]).reserveTokens, 1_000_000 - DEFAULT_TOKENS);
  // Soglia impossibile (non lascia spazio alla risposta): nessun globale, vale il default di pi.
  assert.equal(compactionFor([], 990_000).reserveTokens, undefined);
  assert.equal(agentSettings({}, []).compaction.reserveTokens, 950000);
});
