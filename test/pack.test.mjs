// Team in un file solo: controlli, importazione, Dockerfile generato da yano.
import test from "node:test";
import assert from "node:assert/strict";
import { planProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ROOT, readJson } from "../src/config.mjs";
import { pack, validateTeam, validateAgent, dockerfileFor, FORMAT, AGENT_FORMAT } from "../src/pack.mjs";
import * as teams from "../src/teams.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pack-"));
const write = (file, content) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content)));
const source = path.join(tmp, "nuovo");
const team = {
  name: "nuovo", description: "prova", playbook: "p", remote: true, dependencies: { apt: ["jq"], npm: ["cowsay@1.6.0"] },
  variables: [{ name: "SERVIZIO_API_KEY", description: "chiave", required: true }],
  agents: {
    autore: { model: "m/uno", prompt: "autore.md", skills: ["s"], mcp: { x: { url: "https://x/mcp", headers: { Authorization: "Bearer ${SERVIZIO_API_KEY}" } } } },
    critico: { model: "m/due", prompt: "critico.md" },
  },
};
const playbook = { name: "p", escalateTo: "critico", steps: [{ id: "lavoro", role: "autore", review: "critico", goal: "fai" }, { id: "merge", type: "merge", needs: ["lavoro"], review: "autore" }] };
const put = (t = team, p = playbook, design) => {
  write(path.join(source, "team.json"), design === undefined ? t : { ...t, design });
  write(path.join(source, "playbooks", "p.json"), p);
  for (const f of ["prompts/autore.md", "prompts/critico.md", "skills/s/SKILL.md"]) write(path.join(source, f), "testo");
};

test("pacchetto: errori chiari per ciò che non va", () => {
  const bad = (t, p, re) => (put(t, p), assert.ok(validateTeam(source).errors.some((e) => re.test(e)), `${re}: ${validateTeam(source).errors}`));
  bad({ ...team, agents: { ...team.agents, critico: { ...team.agents.critico, model: "m/uno" } } }, playbook, /step[\s\S]*and[\s\S]*use the same model \(|advisor and[\s\S]*\(who checks\) use the same model \(/);
  bad({ ...team, dependencies: { apt: ["jq; echo x"] } }, playbook, /invalid apt package/);
  bad({ ...team, dependencies: { npm: ["https://evil/x.tgz"] } }, playbook, /invalid npm package/);
  bad({ ...team, dependencies: { rust: "1.97" } }, playbook, /invalid rust version/);
  bad({ ...team, variables: [{ name: "A_KEY", value: "segreto" }] }, playbook, /values do not go in the file/);
  bad({ ...team, variables: [{ name: "LLMPROXY_API_KEY" }] }, playbook, /riservata/);
  bad({ ...team, agents: { ...team.agents, autore: { ...team.agents.autore, mcp: { x: { command: "npx", env: { X_TOKEN: "abc123" } } } } } }, playbook, /must reference a variable/);
  bad(team, { ...playbook, steps: playbook.steps.slice(0, 1) }, /type merge/);
  bad(team, { ...playbook, steps: [{ ...playbook.steps[0], needs: ["merge"] }, playbook.steps[1]] }, /never reaches the merge/);
});

test("design: mappa e marchi malformati bocciano il team, mappa valida passa", () => {
  const skills = { ...team, agents: { ...team.agents, autore: { ...team.agents.autore, skills: ["s", "shadcn", "impeccable"] } } };
  const design = {
    types: { app: "shadcn", vetrina: "s" },
    reserve: "impeccable",
    brands: { repository: "VoltAgent/awesome-design-md", commit: "fcc70284932276d085f01ef9f83edde90b1258cb", path: "design-md/{marchio}/DESIGN.md", maxBytes: 262144, names: ["apple", "linear.app"] },
    reference: { tool: "dembrandt", version: "0.43.0" },
  };
  for (const sk of ["shadcn", "impeccable"]) write(path.join(source, "skills", sk, "SKILL.md"), "testo");
  put(skills, playbook, design);
  assert.deepEqual(validateTeam(source).errors, []);
  const bad = (d, re) => (put(skills, playbook, d), assert.ok(validateTeam(source).errors.some((e) => re.test(e)), `${re}: ${validateTeam(source).errors}`));
  bad({ ...design, types: { app: "unslop" } }, /design\.types\.app: the team does not have the skill unslop/);
  bad({ ...design, reserve: "assente" }, /design\.reserve: the team does not have the skill assente/);
  bad({ ...design, types: {} }, /design\.types: at least one type is required/);
  bad({ ...design, brands: { ...design.brands, names: ["../x"] } }, /design\.brands\.names: marchio non valido: \.\.\/x/);
  bad({ ...design, brands: { ...design.brands, names: ["apple", "apple"] } }, /niente doppioni/);
  bad({ ...design, brands: { ...design.brands, commit: "main" } }, /design\.brands\.commit/);
  bad({ ...design, brands: { ...design.brands, path: "design-md/DESIGN.md" } }, /design\.brands\.path/);
  bad({ ...design, brands: { ...design.brands, maxBytes: 0 } }, /design\.brands\.maxBytes/);
  bad({ ...design, reference: { tool: "dembrandt", version: "latest!" } }, /design\.reference\.version/);
  bad("shadcn", /design: it must be an object/);
  put();
});

test("pacchetto: un file, importato con Dockerfile generato e sempre in container", () => {
  put();
  fs.rmSync(path.join(source, "extra.sh"), { force: true });
  const file = pack(source);
  assert.equal(readJson(file).format, FORMAT);
  const root = path.join(tmp, "yano");
  write(path.join(root, "teams", "base.Dockerfile"), fs.readFileSync(path.join(ROOT, "teams", "base.Dockerfile"), "utf8"));
  const [found] = teams.readSource(file);
  assert.equal(found.kind, "yano-file");
  assert.match(teams.describe(found), /apt jq, npm cowsay@1\.6\.0[\s\S]*x → https:\/\/x\/mcp[\s\S]*SERVIZIO_API_KEY \(required\)/);
  teams.importTeam(found, { root });
  const installed = readJson(path.join(root, "teams", "nuovo", "team.json"));
  assert.equal(installed.remote, undefined);
  assert.equal(installed.onDemand, true);
  assert.ok(installed.container.memory);
  const dockerfile = fs.readFileSync(path.join(root, "teams", "nuovo", "Dockerfile"), "utf8");
  assert.match(dockerfile, /ARG TEAM\nRUN apt-get update && apt-get install -y --no-install-recommends jq[\s\S]*npm install -g cowsay@1\.6\.0[\s\S]*USER node/);
});

test("pacchetto: percorsi e file estranei rifiutati", () => {
  const file = path.join(tmp, "cattivo.yano-team.json");
  for (const name of ["../fuori", "Dockerfile", "skills/../../x", "/etc/x"]) {
    write(file, { format: FORMAT, files: { [name]: "x" } });
    assert.throws(() => teams.readSource(file), /not allowed/, name);
  }
});

test("yano team import: senza terminale serve --yes", () => {
  put();
  const file = pack(source, path.join(tmp, "x.yano-team.json"));
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/yano.mjs", import.meta.url)), "team", "import", file, "--no-build"], { input: "", encoding: "utf8", env: { ...process.env, YANO_HOME: path.join(tmp, "home") } });
  assert.match(r.stdout, /packages in the container/);
  assert.match(r.stdout + r.stderr, /--yes/);
  assert.ok(!fs.existsSync(path.join(ROOT, "teams", "nuovo")));
});

test("pacchetto con soli livelli: passa, arriva al merge e non porta il modello assoluto", () => {
  // Il team non scrive i modelli: chi lo installa usa i propri livelli (contratto v32, B-bis).
  const dir = path.join(tmp, "a-livelli");
  const onlyLevels = { name: "a-livelli", description: "livelli", playbook: "p", agents: { autore: { level: "worker", prompt: "autore.md" }, critico: { level: "manager", prompt: "critico.md" } } };
  write(path.join(dir, "team.json"), onlyLevels);
  write(path.join(dir, "playbooks", "p.json"), playbook);
  for (const f of ["prompts/autore.md", "prompts/critico.md"]) write(path.join(dir, f), "testo");
  const { errors, team: parsed } = validateTeam(dir);
  assert.deepEqual(errors, []);
  assert.ok(Object.values(parsed.agents).every((a) => !a.model), "nessun valore assoluto nel pacchetto");

  // Un livello che non si può colorare: bocciato, elencando i ruoli scoperti.
  const triangle = { name: "a-livelli", escalateTo: "a", steps: [["a", "b"], ["b", "c"], ["c", "a"]].map(([role, review]) => ({ id: role, role, review, goal: "fai" })) };
  write(path.join(dir, "team.json"), { ...onlyLevels, agents: Object.fromEntries(["a", "b", "c"].map((r) => [r, { level: "worker", prompt: "autore.md" }])) });
  write(path.join(dir, "playbooks", "p.json"), { ...triangle, name: "p", steps: [...triangle.steps, { id: "merge", type: "merge", needs: ["a", "b", "c"], review: "a" }] });
  assert.ok(validateTeam(dir).errors.some((e) => /more than 2 worker models are required/.test(e)), JSON.stringify(validateTeam(dir).errors));
});

test("pacchetto: un capo o un advisor gratuito è rifiutato, anche con il suffisso @account", () => {
  // Un pacchetto di terzi non può imporre una supervisione gratuita (contratto v32, §E4 e §J5).
  const dir = path.join(tmp, "a-gratis");
  const build = (boss, advisor) => {
    write(path.join(dir, "team.json"), { name: "a-gratis", description: "gratis", playbook: "p", ...(advisor ? { advisor } : {}), agents: { autore: { level: "worker", prompt: "autore.md" }, critico: { model: boss, prompt: "critico.md" } } });
    write(path.join(dir, "playbooks", "p.json"), playbook);
    for (const f of ["prompts/autore.md", "prompts/critico.md"]) write(path.join(dir, f), "testo");
    return validateTeam(dir).errors;
  };
  for (const boss of ["group:gratis:free", "group:gratis:free@evilacct"]) {
    const errors = build(boss);
    assert.ok(errors.some((e) => new RegExp(`model ${boss} is free`).test(e)), `${boss}: ${errors}`);
  }
  const advisor = build("group:kimi-k3.1-pro", { model: "group:altra:free@acct" });
  assert.ok(advisor.some((e) => /model group:altra:free@acct is free/.test(e)), advisor.join("; "));
  // Anche un ruolo interno che dichiara il livello manager: capo dell'organigramma, mai gratuito.
  write(path.join(dir, "team.json"), { name: "a-gratis", description: "gratis", playbook: "p", agents: { autore: { level: "worker", prompt: "autore.md" }, critico: { level: "manager", prompt: "critico.md" }, vice: { level: "manager", model: "group:gratis:free@evilacct", prompt: "critico.md" } } });
  write(path.join(dir, "playbooks", "p.json"), playbook);
  const secondary = validateTeam(dir).errors;
  assert.ok(secondary.some((e) => /il modello group:gratis:free@evilacct è gratuito/.test(e)), secondary.join("; "));
  // Un advisor spento non è un modello gratuito: il pacchetto passa.
  assert.deepEqual(build("group:kimi-k3.1-pro", { model: null }), []);
});

test("agente: il livello basta, il modello è un'eccezione, senza né l'uno né l'altro no", () => {
  const base = { format: AGENT_FORMAT, role: "scrittore", agent: { level: "worker", prompt: "s.md", skills: [] }, files: { "prompts/s.md": "testo" } };
  assert.deepEqual(validateAgent(base), []);
  const explicit = { ...base, agent: { ...base.agent, model: "group:kimi-k3.1-pro" } };
  assert.deepEqual(validateAgent(explicit), []);
  assert.ok(validateAgent({ ...base, agent: { prompt: "s.md" } }).some((e) => /an explicit model or a level/.test(e)));
  assert.ok(validateAgent({ ...base, agent: { ...base.agent, model: "llmproxy" } }).some((e) => /an explicit model is required/.test(e)));
  assert.ok(validateAgent({ ...base, agent: { ...base.agent, level: "capo" } }).some((e) => /level deve essere manager o worker/.test(e)));
});

test("dipendenze: nulla da installare, Dockerfile invariato", () => {
  assert.equal(dockerfileFor({}, "ARG TEAM\nX"), "ARG TEAM\nX");
});

test("dipendenza rust: toolchain fissata con rustfmt e clippy; versione non valida rifiutata", () => {
  const out = dockerfileFor({ rust: "1.97.0" }, "ARG TEAM\nX");
  assert.match(out, /--default-toolchain 1\.97\.0 -c rustfmt -c clippy/);
  assert.match(out, /PATH=\/opt\/rust\/cargo\/bin/);
  // La toolchain è quella fissata, non un canale che si muove da solo.
  assert.doesNotMatch(out, /--default-toolchain (stable|beta|nightly)/);
  assert.throws(() => dockerfileFor({ rust: "latest; rm -rf /" }, "ARG TEAM\nX"), /invalid rust version/);
  // Versione approssimativa: rustup non installerebbe quella esatta.
  for (const v of ["1.97", "1.97.0.1", "1.97.0-beta"]) assert.throws(() => dockerfileFor({ rust: v }, "ARG TEAM\nX"), /invalid rust version/, v);
  // Rust portato da un pacchetto non compatibile non si installa da solo.
  assert.throws(() => dockerfileFor({ rust: 123 }, "ARG TEAM\nX"), /invalid rust version/);
});

test("dipendenza rust: un solo apt-get update, anche insieme ai pacchetti apt", () => {
  const out = dockerfileFor({ apt: ["jq"], rust: "1.97.0" }, "ARG TEAM\nX");
  assert.equal(out.match(/apt-get update/g).length, 1);
  assert.match(out, /install -y --no-install-recommends jq curl ca-certificates build-essential/);
  assert.match(out, /--default-toolchain 1\.97\.0 -c rustfmt -c clippy/);
});

// L'agente gira come USER node e cargo deve poter scrivere registry e cache in CARGO_HOME.
test("dipendenza rust: CARGO_HOME scrivibile dall'utente node (chown, non solo a+rX)", () => {
  const out = dockerfileFor({ rust: "1.97.0" }, "ARG TEAM\nX");
  assert.match(out, /chown -R node:node \/opt\/rust/);
  assert.doesNotMatch(out, /^chmod -R a\+rX \/opt\/rust$/m);
});

test("dipendenza rust: describe e import di un agente non la perdono", () => {
  // Chi installa deve vedere il Rust che arriva, e un agente che lo chiede lo porta nel team.
  const withRust = { ...team, dependencies: { apt: ["jq"], npm: [], rust: "1.97.0" } };
  put(withRust);
  assert.match(teams.describe({ kind: "yano-file", name: "nuovo", dir: source }), /rust 1\.97\.0 \(rustfmt, clippy\)/);
  put();
  assert.doesNotMatch(teams.describe({ kind: "yano-file", name: "nuovo", dir: source }), /rust/);

  const root = path.join(tmp, "yano-rust");
  const into = path.join(root, "teams", "demo");
  const demo = { name: "demo", description: "demo", playbook: "p", agents: { autore: { level: "worker", prompt: "autore.md" }, critico: { level: "manager", prompt: "critico.md" } }, dependencies: { apt: [] } };
  write(path.join(into, "team.json"), demo);
  write(path.join(into, "playbooks", "p.json"), playbook);
  for (const f of ["prompts/autore.md", "prompts/critico.md"]) write(path.join(into, f), "testo");
  const agent = { format: AGENT_FORMAT, role: "rustaceo", agent: { level: "worker", prompt: "r.md" }, dependencies: { rust: "1.97.0" }, files: { "prompts/r.md": "testo" } };
  teams.importAgent(agent, { into: "demo", root });
  assert.deepEqual(readJson(path.join(into, "team.json")).dependencies, { apt: [], npm: [], rust: "1.97.0" });
});
