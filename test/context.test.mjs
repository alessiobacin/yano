// Soglia di compattazione dalle soglie configurate (config/limits.json) e impostazioni pi che la applicano.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// HOME, YANO_HOME e TMPDIR finti, decisi prima dell'import: mai toccare ~/.yano o ~/.ssh veri.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-ctx-"));
process.env.TMPDIR = path.join(tmp, "tmp");
process.env.HOME = path.join(tmp, "utente");
process.env.YANO_HOME = path.join(tmp, "home");
for (const dir of [process.env.TMPDIR, process.env.HOME, process.env.YANO_HOME]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const templateFile = fileURLToPath(new URL("../config/limits.json", import.meta.url));
const template = JSON.parse(fs.readFileSync(templateFile, "utf8"));
const activeFile = () => path.join(process.env.YANO_HOME, "limits.json");
const writeActive = (cfg, home = process.env.YANO_HOME) => {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "limits.json"), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
};
// Copia del template nel file attivo temporaneo; `mutate(fields)` la modifica per il singolo test.
const withConfig = (mutate = () => {}) => {
  const cfg = structuredClone(template);
  mutate(cfg.fields);
  writeActive(cfg);
  return cfg;
};

const { compactTokens, compactionFor, agentSettings, readModels, effectiveThreshold, mustForceCompaction } = await import("../src/context.mjs");

beforeEach(() => withConfig());

const withEnv = (value, run) => {
  const old = process.env.YANO_CONTEXT_TOKENS;
  if (value === undefined) delete process.env.YANO_CONTEXT_TOKENS;
  else process.env.YANO_CONTEXT_TOKENS = value;
  try { return run(); } finally {
    if (old === undefined) delete process.env.YANO_CONTEXT_TOKENS;
    else process.env.YANO_CONTEXT_TOKENS = old;
  }
};

test("nessun DEFAULT_TOKENS: la soglia arriva dal file attivo, non da un numero nel codice", async () => {
  const context = await import("../src/context.mjs");
  assert.equal("DEFAULT_TOKENS" in context, false, "DEFAULT_TOKENS non deve esistere più");
  const src = fs.readFileSync(fileURLToPath(new URL("../src/context.mjs", import.meta.url)), "utf8");
  assert.doesNotMatch(src, /DEFAULT_TOKENS/);
  assert.doesNotMatch(src, /50000|80000/, "nessuna soglia di fallback scritta nel codice");
  withEnv(undefined, () => assert.equal(compactTokens(), template.fields.contextTokens.default));
  // Il valore del file attivo si vede subito.
  withConfig((f) => { f.contextTokens.levels.L0 = 42000; f.contextTokens.default = 42000; });
  withEnv(undefined, () => assert.equal(compactTokens(), 42000));
  // Il default segue il livello segnato come default, non solo L0.
  withConfig((f) => { f.contextTokens.levels.L2 = 62000; f.contextTokens.default = 62000; });
  withEnv(undefined, () => assert.equal(compactTokens(), 62000));
});

test("soglia: esplicito valido vince; env validi vincono sul configurato; valori senza senso tornano al configurato", () => {
  withConfig((f) => { f.contextTokens.levels.L0 = 42000; f.contextTokens.default = 42000; });
  // Esplicito valido: vince su env e config e non legge né crea il file attivo.
  const missingHome = path.join(tmp, "home-senza-file");
  const oldHome = process.env.YANO_HOME;
  process.env.YANO_HOME = missingHome;
  try {
    withEnv("90000", () => {
      assert.equal(compactTokens("45000"), 45000);
      assert.equal(compactTokens(45000), 45000);
    });
    assert.equal(fs.existsSync(path.join(missingHome, "limits.json")), false, "nessun file creato per un valore esplicito");
  } finally { process.env.YANO_HOME = oldHome; }
  // Env validi: vincono sul configurato.
  withEnv("90000", () => assert.equal(compactTokens(), 90000));
  withEnv("120000", () => assert.equal(compactTokens(), 120000));
  // Espliciti non validi: tornano al configurato (non a un numero nel codice).
  withEnv(undefined, () => {
    for (const bad of ["0", "-1", "abc", "", "12000.5", "1e3", " ", 0, -5, 1.5, null]) assert.equal(compactTokens(bad), 42000, String(bad));
  });
  // Env non validi: tornano al configurato.
  for (const bad of ["0", "-1", "abc", "", "12000.5", "1e3", " ", "1000001", "999999999999999999999999"]) withEnv(bad, () => assert.equal(compactTokens(), 42000, bad));
  // Espliciti o env enormi (oltre la finestra o non interi sicuri): configurato, mai un numero senza senso.
  withEnv(undefined, () => {
    for (const huge of ["1000001", "999999999999999999999999", 1000001, 1e24, Number.MAX_SAFE_INTEGER + 1]) assert.equal(compactTokens(huge), 42000, String(huge));
    assert.equal(compactTokens("1000000"), 1_000_000, "il bordo della finestra resta valido");
  });
  // Env valida ma oltre il tetto: si degrada al configurato; la compattazione resta accesa.
  withEnv("1000001", () => {
    assert.equal(compactTokens(), 42000);
    assert.equal(compactionFor([{ id: "grande", contextWindow: 1_000_000 }]).reserveTokens, 1_000_000 - 42000);
    assert.equal(mustForceCompaction({ tokens: 900_000, threshold: compactTokens(), last: 0, now: 120_000 }), true);
  });
  // Esplicito invalido con env valida: vince l'env, non il configurato né il codice.
  withEnv("91000", () => {
    assert.equal(compactTokens("abc"), 91000);
    assert.equal(compactTokens("abc", { role: "backend", round: 2 }), 91000, "env batte anche il selettore");
  });
});

test("selettore {role, team, round}: round sceglie il livello, team > ruolo > livello, env batte il selettore", () => {
  withConfig((f) => {
    f.contextTokens.roles = { backend: { L0: 33000, L1: 34000, L2: 35000, L3: 36000 } };
    f.contextTokens.teams = { dev: { L0: 41000, L1: 42000, L2: 43000, L3: 44000 } };
  });
  withEnv(undefined, () => {
    assert.equal(compactTokens(undefined, { round: 0 }), 50000);
    assert.equal(compactTokens(undefined, { round: 1 }), 75000);
    assert.equal(compactTokens(undefined, { role: "backend" }), 33000);
    assert.equal(compactTokens(undefined, { role: "backend", round: 2 }), 35000);
    assert.equal(compactTokens(undefined, { team: "dev", role: "backend", round: 1 }), 42000, "il team vince sul ruolo");
    assert.equal(compactTokens(undefined, { team: "ignoto", role: "backend", round: 3 }), 36000, "team senza override torna al ruolo");
    assert.equal(compactTokens(undefined, {}), 50000);
    assert.equal(compactTokens(), 50000);
    // Il giro reale cresce oltre i livelli configurati (maxRounds, escalation, merge): si ferma all'ultimo
    // livello, non lancia. Un throw qui spegnerebbe in silenzio la rete di sicurezza dell'estensione.
    assert.equal(compactTokens(undefined, { round: 4 }), 150000, "round oltre i livelli: resta al livello L3");
    assert.equal(compactTokens(undefined, { round: 7 }), 150000);
    assert.equal(compactTokens(undefined, { role: "backend", round: 9 }), 36000, "clamp del round dentro il ruolo");
    assert.equal(compactTokens(undefined, { round: -1 }), 50000, "round negativo: livello L0");
  });
  withEnv("91000", () => assert.equal(compactTokens(undefined, { team: "dev", role: "backend", round: 2 }), 91000));
  withEnv(undefined, () => {
    const bad = [{ role: "../x" }, { team: "a b" }, { role: "__proto__" }, { round: 1.5 }, { round: "x" }, { sconosciuto: 1 }, "x", [], 42];
    for (const sel of bad) assert.throws(() => compactTokens(undefined, sel), `selettore non valido accettato: ${JSON.stringify(sel)}`);
    // Nessuna chiave di potere dal selettore: env, level e config iniettati non cambiano la soglia.
    const injections = [{ env: { YANO_CONTEXT_TOKENS: "777000" } }, { level: "L3" }, { config: structuredClone(template) }, JSON.parse('{"__proto__":{"role":"backend"}}'), new Date()];
    for (const sel of injections) assert.throws(() => compactTokens(undefined, sel), `chiave iniettata accettata: ${JSON.stringify(sel)}`);
  });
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

test("file attivo con soglia oltre la finestra: ricade sul template, compattazione accesa", () => {
  withConfig((f) => { f.contextTokens.levels.L0 = 2000000; f.contextTokens.default = 2000000; });
  withEnv(undefined, () => {
    const d = template.fields.contextTokens.default;
    assert.equal(compactTokens(), d, "soglia oltre la finestra degrada sul template, mai oltre il tetto");
    assert.ok(compactTokens() <= 1000000);
    assert.equal(compactionFor([{ id: "grande", contextWindow: 1000000 }]).reserveTokens, 1000000 - d);
    assert.equal(mustForceCompaction({ tokens: 900000, threshold: compactTokens(), last: 0, now: 120000 }), true, "rete di sicurezza accesa");
    // Esplicito valido o env valida non interrogano il selettore: soglia restituita senza lancio.
    assert.equal(compactTokens(45000, { role: "../x" }), 45000);
    withEnv("91000", () => assert.equal(compactTokens(undefined, { role: "../x" }), 91000));
  });
});

test("file attivo corrotto o illeggibile: la soglia degrada sul template, la compattazione resta accesa", () => {
  withEnv(undefined, () => {
    fs.writeFileSync(activeFile(), "NON-JSON{", { mode: 0o600 });
    const d = template.fields.contextTokens.default;
    assert.equal(compactTokens(), d);
    assert.equal(compactTokens(undefined, { round: 3 }), template.fields.contextTokens.levels.L3);
    assert.equal(compactionFor([{ id: "grande", contextWindow: 1_000_000 }]).reserveTokens, 1_000_000 - d);
    assert.equal(agentSettings({}, []).compaction.reserveTokens, 1_000_000 - d);
    assert.equal(mustForceCompaction({ tokens: 900_000, threshold: compactTokens(), last: 0, now: 120_000 }), true);
    withEnv("91000", () => assert.equal(compactTokens(), 91000, "env valida vince anche col file corrotto"));
    // Il selettore malformato resta un errore anche col template, non una soglia inventata.
    assert.throws(() => compactTokens(undefined, { role: "../x" }));
  });
});

test("il team arriva agli agenti: YANO_TEAM in agentCommand, script del container e boxEnv", async () => {
  const herdr = await import("../src/herdr.mjs");
  const box = await import("../src/box.mjs");
  const base = { id: "t128.backend", role: "backend", step: "back", cwd: "/work", team: "dev", promptFile: "/work/p.md", spec: { model: "glm-test" } };
  const host = herdr.agentCommand(base);
  assert.equal(host.env.YANO_TEAM, "dev");
  const container = herdr.agentCommand({ ...base, box: { name: "yano-dev", agentDir: "/home/node/.pi", root: "/work" } });
  assert.equal(container.env.YANO_TEAM, "dev");
  const script = fs.readFileSync(herdr.launchScript({ id: "t128.team", env: container.env, cwd: "/work", args: [], container: "yano-dev", secrets: {}, runDir: path.join(tmp, "run-team") }), "utf8");
  assert.match(script, /YANO_TEAM=dev/);
  assert.equal(box.boxEnv("dev", { mqtt: { dev: "x" }, gateway: { dev: "y" } }).YANO_TEAM, "dev");
  // La soglia team si applica col selettore costruito come nell'estensione (ruolo/team dall'ambiente, giro dal passo).
  withConfig((f) => { f.contextTokens.teams = { dev: { L0: 41000, L1: 42000, L2: 43000, L3: 44000 } }; });
  withEnv(undefined, () => assert.equal(compactTokens(undefined, { team: host.env.YANO_TEAM, role: host.env.YANO_ROLE, round: 0 }), 41000));
});

test("compactionFor e agentSettings seguono il valore attivo; reserve, finestre e riassunto invariati", () => {
  const base = { defaultProvider: "llmproxy", defaultModel: "llmproxy", quietStartup: true };
  const models = [{ id: "grande", contextWindow: 1_000_000 }, { id: "piccolo", contextWindow: 128_000 }];
  withEnv(undefined, () => {
    const before = compactionFor(models);
    assert.equal(before.reserveTokens, 1_000_000 - template.fields.contextTokens.default);
    assert.deepEqual(before.modelOverrides, {
      "llmproxy/grande": { reserveTokens: 1_000_000 - template.fields.contextTokens.default },
      "llmproxy/piccolo": { reserveTokens: 128_000 - template.fields.contextTokens.default },
    });
    // Modifica del file attivo: reserveTokens segue, il resto del blocco resta com'era.
    withConfig((f) => { f.contextTokens.levels.L0 = 42000; f.contextTokens.default = 42000; });
    const after = compactionFor(models);
    assert.equal(after.reserveTokens, 1_000_000 - 42000);
    assert.deepEqual(after.modelOverrides, {
      "llmproxy/grande": { reserveTokens: 1_000_000 - 42000 },
      "llmproxy/piccolo": { reserveTokens: 128_000 - 42000 },
    });
    assert.equal(after.enabled, true);
    assert.equal(after.keepRecentTokens, 20000);
    assert.equal(after.summaryMaxTokens, 8000);
    const s = agentSettings(base, models);
    assert.deepEqual({ ...s, compaction: undefined }, { ...base, compaction: undefined });
    assert.equal(s.compaction.reserveTokens, 1_000_000 - 42000);
    assert.equal(s.compaction.modelOverrides["llmproxy/grande"].reserveTokens, 1_000_000 - 42000);
    // La soglia esplicita continua a vincere sul file attivo.
    assert.deepEqual(compactionFor(models, 300000).modelOverrides, { "llmproxy/grande": { reserveTokens: 700000 } });
    assert.equal(agentSettings(base, models, 300000).compaction.reserveTokens, 700000);
    // Finestra piccola: nessun override quando la soglia non lascia spazio alla risposta.
    assert.equal(compactionFor([{ id: "piccolo", contextWindow: 128_000 }], 120000).modelOverrides, undefined);
  });
});

test("le impostazioni dell'agente conservano il resto del file e si riscrivono uguali", () => {
  const base = { defaultProvider: "llmproxy", defaultModel: "llmproxy", quietStartup: true };
  const models = [{ id: "grande", contextWindow: 1_000_000 }];
  withEnv(undefined, () => {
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
  withEnv(undefined, () => {
    const host = JSON.parse(box.piSettings(models));
    assert.deepEqual(host.providers, undefined);
    assert.equal(host.defaultProvider, "llmproxy");
    assert.equal(host.quietStartup, true);
    assert.equal(host.compaction.modelOverrides["llmproxy/grande"].reserveTokens, 950000);
    // Senza modelli non si inventa nessun override per modello, ma la soglia globale c'è lo stesso.
    assert.equal(JSON.parse(box.piSettings([])).compaction.modelOverrides, undefined);
    assert.equal(JSON.parse(box.piSettings([])).compaction.reserveTokens, 950000);
  });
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
  const configured = template.fields.contextTokens.default;
  withEnv(undefined, () => {
    const c = compactionFor(models);
    assert.equal(c.reserveTokens, 1_000_000 - configured);
    // Senza il globale pi userebbe il suo default (finestra - 16384 ≈ 984k): il bug osservato.
    assert.equal(effectiveThreshold(1_000_000), 900000);
    assert.equal(1_000_000 - c.reserveTokens, configured);
    // Senza models.json si assume la finestra di llmproxy: il globale c'è comunque.
    assert.equal(compactionFor([]).reserveTokens, 1_000_000 - configured);
    // Soglia impossibile (non lascia spazio alla risposta): nessun globale, vale il default di pi.
    assert.equal(compactionFor([], 990_000).reserveTokens, undefined);
    assert.equal(agentSettings({}, []).compaction.reserveTokens, 1_000_000 - configured);
  });
});

test("extension/yano.ts: la rete di sicurezza usa ruolo/team dall'ambiente e giro, senza file di task o segreti", () => {
  const src = fs.readFileSync(fileURLToPath(new URL("../extension/yano.ts", import.meta.url)), "utf8");
  const start = src.indexOf("const forceCompaction");
  const end = src.indexOf('pi.on("turn_end"', start);
  assert.ok(start > 0 && end > start, "forceCompaction presente");
  const block = src.slice(start, end);
  assert.match(block, /process\.env\.YANO_ROLE/);
  assert.match(block, /process\.env\.YANO_TEAM/);
  assert.match(block, /stepContext\?\.round/);
  assert.match(block, /compactTokens\(undefined,\s*selector\)/);
  // Selettore malformato: errore loggato e fallback senza selettore, mai muta.
  assert.match(block, /catch \(err: any\)/);
  assert.match(block, /soglia non calcolata/);
  assert.match(block, /compactTokens\(undefined,\s*\{\}\)/);
  assert.match(block, /errore rete di sicurezza/);
  assert.doesNotMatch(block, /readFileSync|readdirSync|readFile\(|import\(|require\(|openSync/, "nessuna lettura di file dalla HOME reale");
  assert.doesNotMatch(block, /YANO_TEAM_TOKEN|YANO_VAULT_TOKEN|YANO_MQTT_PASSWORD|SECRET/, "nessun segreto letto");
  // Nessuna nuova dipendenza: import statici noti e solo moduli del progetto per quelli dinamici.
  const staticImports = [...src.matchAll(/^import\s+(?:type\s+)?[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]).sort();
  assert.deepEqual(staticImports, ["@earendil-works/pi-coding-agent", "node:fs", "node:os", "node:path", "node:url", "typebox"]);
  const dynamic = [...src.matchAll(/path\.join\(process\.env\.YANO_ROOT!, "([^"]+)", "([^"]+)"\)/g)].map((m) => `${m[1]}/${m[2]}`);
  assert.ok(dynamic.includes("src/context.mjs"));
  assert.ok(dynamic.every((p) => /^src\/[a-z0-9-]+\.mjs$/.test(p)), dynamic.join(","));
});
