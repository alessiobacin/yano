// Team in un file solo: controlli, importazione, Dockerfile generato da yano.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ROOT, readJson } from "../src/config.mjs";
import { pack, validateTeam, dockerfileFor, FORMAT } from "../src/pack.mjs";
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
  bad({ ...team, agents: { ...team.agents, critico: { ...team.agents.critico, model: "m/uno" } } }, playbook, /stesso modello/);
  bad({ ...team, dependencies: { apt: ["jq; echo x"] } }, playbook, /apt non valido/);
  bad({ ...team, dependencies: { npm: ["https://evil/x.tgz"] } }, playbook, /npm non valido/);
  bad({ ...team, variables: [{ name: "A_KEY", value: "segreto" }] }, playbook, /non vanno valori/);
  bad({ ...team, variables: [{ name: "LLMPROXY_API_KEY" }] }, playbook, /riservata/);
  bad({ ...team, agents: { ...team.agents, autore: { ...team.agents.autore, mcp: { x: { command: "npx", env: { X_TOKEN: "abc123" } } } } } }, playbook, /richiamare una variabile/);
  bad(team, { ...playbook, steps: playbook.steps.slice(0, 1) }, /type merge/);
  bad(team, { ...playbook, steps: [{ ...playbook.steps[0], needs: ["merge"] }, playbook.steps[1]] }, /non si arriva al merge/);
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
  bad({ ...design, types: { app: "unslop" } }, /design\.types\.app: il team non ha la skill unslop/);
  bad({ ...design, reserve: "assente" }, /design\.reserve: il team non ha la skill assente/);
  bad({ ...design, types: {} }, /design\.types: serve almeno un tipo/);
  bad({ ...design, brands: { ...design.brands, names: ["../x"] } }, /design\.brands\.names: marchio non valido: \.\.\/x/);
  bad({ ...design, brands: { ...design.brands, names: ["apple", "apple"] } }, /niente doppioni/);
  bad({ ...design, brands: { ...design.brands, commit: "main" } }, /design\.brands\.commit/);
  bad({ ...design, brands: { ...design.brands, path: "design-md/DESIGN.md" } }, /design\.brands\.path/);
  bad({ ...design, brands: { ...design.brands, maxBytes: 0 } }, /design\.brands\.maxBytes/);
  bad({ ...design, reference: { tool: "dembrandt", version: "latest!" } }, /design\.reference\.version/);
  bad("shadcn", /design: deve essere un oggetto/);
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
  assert.match(teams.describe(found), /apt jq, npm cowsay@1\.6\.0[\s\S]*x → https:\/\/x\/mcp[\s\S]*SERVIZIO_API_KEY \(necessaria\)/);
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
    assert.throws(() => teams.readSource(file), /non ammesso/, name);
  }
});

test("yano team import: senza terminale serve --yes", () => {
  put();
  const file = pack(source, path.join(tmp, "x.yano-team.json"));
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/yano.mjs", import.meta.url)), "team", "import", file, "--no-build"], { input: "", encoding: "utf8", env: { ...process.env, YANO_HOME: path.join(tmp, "home") } });
  assert.match(r.stdout, /pacchetti nel container/);
  assert.match(r.stdout + r.stderr, /--yes/);
  assert.ok(!fs.existsSync(path.join(ROOT, "teams", "nuovo")));
});

test("dipendenze: nulla da installare, Dockerfile invariato", () => {
  assert.equal(dockerfileFor({}, "ARG TEAM\nX"), "ARG TEAM\nX");
});
