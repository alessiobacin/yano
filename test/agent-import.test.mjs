// Un agente in un file (yano-agent/v1): si aggiunge a un team esistente senza toccare il resto.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-agent-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
const pack = await import("../src/pack.mjs");
const teams = await import("../src/teams.mjs");
const { ROOT, readJson } = await import("../src/config.mjs");

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const hash = (dir) => {
  const walk = (d, base = d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), base) : [path.relative(base, path.join(d, e.name))])).sort();
  const h = createHash("sha256");
  for (const f of walk(dir)) h.update(f).update(fs.readFileSync(path.join(dir, f)));
  return h.digest("hex");
};

// La sorgente di "yano agent pack": agent.json + prompts/ + skills/.
const source = path.join(tmp, "seo");
const agentJson = {
  role: "seo-auditor",
  description: "Controlla la SEO tecnica di un sito e scrive un rapporto",
  agent: { model: "opencode-go:deepseek-v4.1-flash", prompt: "seo-auditor.md", skills: ["seo-audit"], cli: { curl: "leggere pagine pubbliche" }, mcp: { serp: { command: "npx", args: ["-y", "serp-mcp@1.2.3"], env: { SERP_API_KEY: "${SERP_API_KEY}" }, exposure: "deferred" } } },
  variables: [{ name: "SERP_API_KEY", description: "serve al server MCP serp", secret: true }],
  dependencies: { apt: [], npm: ["serp-mcp@1.2.3"] },
  extensions: ["ponytail"],
};
write(path.join(source, "agent.json"), JSON.stringify(agentJson));
write(path.join(source, "prompts", "seo-auditor.md"), "Sei chi controlla la SEO tecnica.\n");
write(path.join(source, "skills", "seo-audit", "SKILL.md"), "---\nname: seo-audit\ndescription: come controllare\n---\nLeggi le pagine.\n");
write(path.join(source, "README.md"), "Aggiunge l'auditor SEO a un team.\n");

// Un team di destinazione con agenti, variabili, design e permessi già suoi.
const root = path.join(tmp, "yano");
const teamDir = path.join(root, "teams", "demo");
const demo = {
  name: "demo", label: "demo", description: "team di destinazione", playbook: "feature", workspace: "documents", onDemand: true,
  agents: {
    lead: { model: "opencode-go:muse-spark-1.3-contributor", prompt: "lead.md", skills: ["core"], cli: { git: "storia" }, mcp: {} },
    critic: { model: "group:kimi-k3.1-pro", prompt: "critic.md", skills: [], cli: {}, mcp: {} },
  },
  variables: [{ name: "OLD_KEY", description: "già sua", secret: true }],
  dependencies: { apt: ["jq"], npm: ["@acme/uno@1"] },
  extensions: ["caveman"],
  mcpAvailable: { old: { config: { command: "node" }, needs: [], roles: ["lead"] } },
  design: { types: { landing: "core" } },
  container: { cpus: 2, memory: "2g" },
};
write(path.join(teamDir, "team.json"), JSON.stringify(demo));
write(path.join(teamDir, "prompts", "lead.md"), "Sei il responsabile.\n");
write(path.join(teamDir, "prompts", "critic.md"), "Sei il critico.\n");
write(path.join(teamDir, "skills", "core", "SKILL.md"), "---\nname: core\ndescription: nucleo\n---\nFai.\n");

const pkgOf = (dir = source) => readJson(pack.packAgent(dir));

test("agent pack: da una cartella a un file yano-agent/v1 con i suoi file", () => {
  const file = pack.packAgent(source, path.join(tmp, "out", "seo.yano-agent.json"));
  assert.equal(file, path.join(tmp, "out", "seo.yano-agent.json"));
  const bundle = readJson(file);
  assert.equal(bundle.format, "yano-agent/v1");
  assert.equal(bundle.role, "seo-auditor");
  assert.deepEqual(Object.keys(bundle.files).sort(), ["README.md", "prompts/seo-auditor.md", "skills/seo-audit/SKILL.md"]);
  assert.equal(bundle.files["prompts/seo-auditor.md"], "Sei chi controlla la SEO tecnica.\n");
  assert.equal(pack.isAgentFile(file), true);
  assert.equal(pack.isPackFile(file), false);
  assert.deepEqual(pack.validateAgent(bundle), []);
  assert.throws(() => pack.packAgent(path.join(tmp, "vuota")), /agent.json is missing/);
});

test("agent pack: modello llmproxy, prompt mancante, ruolo o percorso invalidi: elenco di errori", () => {
  const dir = path.join(tmp, "rotto");
  write(path.join(dir, "agent.json"), JSON.stringify({ ...agentJson, role: "SEO/Pazzo", agent: { ...agentJson.agent, model: "llmproxy", prompt: "assente.md" } }));
  assert.throws(() => pack.packAgent(dir), /invalid role: SEO\/Pazzo[\s\S]*prompts\/assente\.md is missing[\s\S]*llmproxy/);
  const traversal = { ...pkgOf(), files: { ...pkgOf().files, "../fuori.md": "x" } };
  assert.ok(pack.validateAgent(traversal).some((e) => /file not allowed in the package: \.\.\/fuori\.md/.test(e)));
  const value = { ...pkgOf(), variables: [{ name: "SERP_API_KEY", description: "x", value: "abc" }] };
  assert.ok(pack.validateAgent(value).some((e) => /SERP_API_KEY: values do not go in the file/.test(e)));
  const mcp = pkgOf();
  mcp.agent.mcp.serp.env.SERP_API_KEY = "valore-vero";
  assert.ok(pack.validateAgent(mcp).some((e) => /seo-auditor\/serp: SERP_API_KEY must reference a variable/.test(e)));
});

test("import in un team: aggiunge solo il ruolo e i file, il resto resta identico", () => {
  const before = readJson(path.join(teamDir, "team.json"));
  const r = teams.importAgent(pkgOf(), { into: "demo", root });
  const after = readJson(path.join(teamDir, "team.json"));
  assert.equal(r.role, "seo-auditor");
  assert.deepEqual(r.files.sort(), ["README.md", "prompts/seo-auditor.md", "skills/seo-audit/SKILL.md"]);
  assert.deepEqual(r.variables, ["SERP_API_KEY"]);
  assert.deepEqual(after.agents["seo-auditor"], agentJson.agent);
  // gli altri agenti, i permessi, il design e i playbook non si toccano
  assert.deepEqual(after.agents.lead, before.agents.lead);
  assert.deepEqual(after.agents.critic, before.agents.critic);
  assert.deepEqual(after.mcpAvailable, before.mcpAvailable);
  assert.deepEqual(after.design, before.design);
  assert.equal(after.playbook, before.playbook);
  assert.deepEqual(after.container, before.container);
  // variabili: solo nomi nuovi, le sue restano com'erano
  assert.deepEqual(after.variables, [{ name: "OLD_KEY", description: "già sua", secret: true }, { name: "SERP_API_KEY", description: "serve al server MCP serp", secret: true }]);
  // dipendenze ed estensioni: unione
  assert.deepEqual(after.dependencies, { apt: ["jq"], npm: ["@acme/uno@1", "serp-mcp@1.2.3"] });
  assert.deepEqual(after.extensions, ["caveman", "ponytail"]);
  assert.equal(fs.readFileSync(path.join(teamDir, "prompts", "seo-auditor.md"), "utf8"), "Sei chi controlla la SEO tecnica.\n");
  assert.ok(fs.existsSync(path.join(teamDir, "skills", "seo-audit", "SKILL.md")));
  // un secondo import dello stesso agente non scrive niente
  assert.throws(() => teams.importAgent(pkgOf(), { into: "demo", root }), /already has the role seo-auditor \(no file written\)/);
});

test("ruolo o file già presente: errore e cartella identica", () => {
  const bad = pkgOf();
  bad.role = "lead";
  bad.agent = { ...bad.agent, prompt: "lead.md" };
  bad.files = { ...bad.files, "prompts/lead.md": "x" };
  delete bad.files["prompts/seo-auditor.md"];
  const before = hash(teamDir);
  assert.throws(() => teams.importAgent(bad, { into: "demo", root }), /already has the role lead \(no file written\)/);
  assert.equal(hash(teamDir), before);

  const clash = pkgOf();
  clash.role = "seo-copy";
  clash.agent = { ...clash.agent, skills: [], prompt: "lead.md" };
  clash.files = { "prompts/lead.md": "sovrascrivo il prompt del lead" };
  assert.throws(() => teams.importAgent(clash, { into: "demo", root }), /prompts\/lead\.md already exists in team demo \(no file written\)/);
  assert.equal(hash(teamDir), before);
  assert.throws(() => teams.importAgent(pkgOf(), { into: "non-esiste", root }), /unknown team: non-esiste/);
});

test("pacchetto invalido: elenco di errori e nessuna scrittura; --check non scrive mai", () => {
  const before = hash(teamDir);
  const invalid = { ...pkgOf(), role: "Seo", files: {} };
  assert.throws(() => teams.importAgent(invalid, { into: "demo", root }), /invalid package:[\s\S]*invalid role: Seo[\s\S]*prompts\/seo-auditor\.md is missing/);
  assert.equal(hash(teamDir), before);

  const fresh = { format: "yano-agent/v1", role: "seo-report", description: "scrive il rapporto", agent: { model: "opencode-go:deepseek-v4.1-flash", prompt: "seo-report.md", skills: [], cli: {}, mcp: {} }, variables: [{ name: "REPORT_DIR", description: "dove scrivere" }], files: { "prompts/seo-report.md": "Sei chi scrive il rapporto.\n" } };
  const plan = teams.importAgent(fresh, { into: "demo", root, check: true });
  assert.match(plan.plan, /^piano: \+ruolo seo-report, \+1 file, \+variabili REPORT_DIR \(niente scritto\)$/);
  assert.equal(hash(teamDir), before, "--check non scrive");
  assert.equal(readJson(path.join(teamDir, "team.json")).agents["seo-report"], undefined);
});

test("yano team import di un agente: mostra cosa installa e senza --yes non scrive", () => {
  // team di destinazione fuori dalla repo, creato qui: la CLI lo trova da sola
  const cliTeam = path.join(process.env.YANO_WORK, "teams", "cli");
  write(path.join(cliTeam, "team.json"), JSON.stringify({ name: "cli", description: "destinazione", playbook: "feature", agents: { lead: { model: "opencode-go:muse-spark-1.3-contributor", prompt: "lead.md", skills: [], cli: {}, mcp: {} } } }));
  write(path.join(cliTeam, "prompts", "lead.md"), "Sei il lead.\n");
  const file = path.join(tmp, "cli.yano-agent.json");
  write(file, JSON.stringify({
    format: "yano-agent/v1", role: "seo-cli", description: "controlla la SEO",
    agent: { model: "opencode-go:deepseek-v4.1-flash", prompt: "seo-cli.md", skills: [], cli: { curl: "leggere" }, mcp: { serp: { command: "npx", args: ["-y", "serp-mcp@1.2.3"], env: { SERP_API_KEY: "${SERP_API_KEY}" } } } },
    variables: [{ name: "SERP_API_KEY", description: "serve a serp" }],
    dependencies: { apt: ["jq"], npm: ["serp-mcp@1.2.3"] },
    files: { "prompts/seo-cli.md": "Sei l'auditor SEO.\n" },
  }));
  const bin = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));
  const run = (args) => spawnSync(process.execPath, [bin, "team", "import", file, ...args], { input: "", encoding: "utf8", env: { ...process.env, YANO_HOME: path.join(tmp, "cli-home"), YANO_WORK: process.env.YANO_WORK } });

  const blocked = run(["--into", "cli", "--no-build"]);
  assert.match(blocked.stdout, /MCP servers: serp → npx -y serp-mcp@1\.2\.3/);
  assert.match(blocked.stdout, /packages in the container: apt jq, npm serp-mcp@1\.2\.3/);
  assert.match(blocked.stdout + blocked.stderr, /conferma necessaria/);
  assert.ok(!fs.existsSync(path.join(cliTeam, "prompts", "seo-cli.md")), "senza --yes non scrive");

  const check = run(["--into", "cli", "--check"]);
  assert.match(check.stdout, /seo-cli: controlla la SEO/);
  assert.match(check.stdout, /piano: \+ruolo seo-cli/);
  assert.ok(!fs.existsSync(path.join(cliTeam, "prompts", "seo-cli.md")));

  const ok = run(["--into", "cli", "--yes", "--no-build"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /seo-cli: controlla la SEO/);
  assert.ok(fs.existsSync(path.join(cliTeam, "prompts", "seo-cli.md")));
  const after = readJson(path.join(cliTeam, "team.json"));
  assert.deepEqual(after.agents["seo-cli"].mcp.serp.env, { SERP_API_KEY: "${SERP_API_KEY}" });
  assert.deepEqual(after.dependencies, { apt: ["jq"], npm: ["serp-mcp@1.2.3"] });
});

test("il motore non conosce nomi di team: l'origine del pacchetto non nomina il team", () => {
  assert.doesNotMatch(fs.readFileSync(new URL("../src/pack.mjs", import.meta.url), "utf8"), /remediation|team-builder|\bdev\b/);
  assert.ok(ROOT);
});
