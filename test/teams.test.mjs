// Importazione di team come pacchetti autonomi.
import test from "node:test";
import assert from "node:assert/strict";
import { approveProofs, planProofs } from "./fixtures/proofs.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-teams-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
const { ROOT, modelRuleErrors, readJson, resolveTeam } = await import("../src/config.mjs");
const teams = await import("../src/teams.mjs");
const engine = await import("../src/engine.mjs");

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const root = path.join(tmp, "yano");
write(path.join(root, "teams", "base.Dockerfile"), fs.readFileSync(path.join(ROOT, "teams", "base.Dockerfile"), "utf8"));
write(path.join(root, ".git", "info", "exclude"), "");

const source = path.join(tmp, "packs", "acme-sec");
const agent = (key, extra = {}) => ({ key, name: key, title: `Titolo ${key}`, dir: `agents/${key}`, skills: ["report", "caveman", "run-playbook"], reportsTo: "lead", ...extra });
for (const key of ["lead", "web", "infra"]) {
  write(path.join(source, "agents", key, "AGENTS.md"), `# x — Paperclip entry instructions\n\n## At every task start\n1. Follow run-playbook in Paperclip.\n\n## Role contract\n- Mission: missione di ${key}\nReports to: someone.\n\n## Boundaries\nNo destructive tests.\n`);
  write(path.join(source, "agents", key, "ROLE.md"), "## Principles\n- Say what you know.\n\n## Heartbeat\n1. Guarda i task Paperclip.\n");
  write(path.join(source, "agents", key, "COMPANY.md"), "# Company\n\nDescribe here the company.\n");
  write(path.join(source, "agents", key, "PLAYBOOKS", "02-CHECK.md"), "# Playbook: Check\n\nRun this checklist with the `run-playbook` skill.\n\n## Steps\n1. Controlla.\n");
}
write(path.join(source, "skills", "report", "SKILL.md"), "---\nname: report\ndescription: r\n---\nScrivi.\n");
fs.symlinkSync("/etc/hosts", path.join(source, "skills", "report", "hosts"));
write(path.join(source, "pack.json"), JSON.stringify({
  format: "agents-workflows-pack/v1", name: "Acme — Security testing", description: "test di sicurezza", coordinator: "lead",
  agents: [agent("lead", { reportsTo: null }), agent("web", { mcp: [{ name: "github", command: "npx", args: ["-y", "gh"], envKeys: ["GH_TOKEN"] }, { name: "drive", remoteUrl: "https://x/mcp" }] }), agent("infra")],
  workflows: [{ id: "acme-sec-check", title: "Check", useWhen: "ogni mese", ownerRole: "lead", teamRounds: 3, stages: [
    { steps: [{ id: "s1", title: "Scope", role: "lead", doneWhen: "Scope scritto.", mode: "checklist" }] },
    { steps: [
      { id: "s2", title: "Web", role: "web", doneWhen: "Provato.", optional: true, reviewBy: "lead" },
      { id: "s3", title: "Infra", role: "infra", doneWhen: "Provato.", optional: true },
    ] },
    { steps: [{ id: "s4", title: "Report", role: "ghost", doneWhen: "Consegnato.", mode: "checklist" }] },
  ] }],
}));

// Senza zip/unzip lo zip non si prova: saltato e dichiarato, mai rosso per l'ambiente. L'immagine
// yano-base li ha (`teams/yano-base.Dockerfile`), quindi dentro il container il test gira.
const hasZip = ["zip", "unzip"].every((bin) => spawnSync(bin, ["-v"], { stdio: "ignore" }).status === 0);

test("sorgenti: pacchetto singolo e cartella di pacchetti", () => {
  assert.deepEqual(teams.readSource(source).map((p) => [p.name, p.agents]), [["acme-sec", 3]]);
  assert.throws(() => teams.readSource(path.join(tmp, "home-vuota")), /project folder not found:|image not found or of unsupported type:|source not found:/);
});

test("sorgenti: pacchetto zip", { skip: hasZip ? false : "zip o unzip assenti sul sistema" }, () => {
  const dir = path.join(tmp, "zips");
  fs.mkdirSync(dir);
  execFileSync("zip", ["-qry", path.join(dir, "acme-sec.zip"), "."], { cwd: source });
  assert.equal(teams.readSource(dir)[0].name, "acme-sec");
});

test("conversione: prompt senza Paperclip, playbook valido, modelli diversi, MCP spenti", () => {
  const r = teams.importTeam(teams.readSource(source)[0], { as: "sec", root });
  const dir = path.join(root, "teams", "sec");
  const team = readJson(path.join(dir, "team.json"));
  assert.deepEqual(r.playbooks, ["acme-sec-check"].map(() => team.playbook));
  assert.ok(team.onDemand && team.container && team.workspace === "documents");
  const prompt = fs.readFileSync(path.join(dir, "prompts", "web.md"), "utf8");
  assert.match(prompt, /missione di web/);
  assert.match(prompt, /No destructive tests/);
  assert.match(prompt, /Paperclip: qui non esiste/);
  assert.doesNotMatch(prompt, /run-playbook|Heartbeat|Describe here|Reports to|Follow/);
  assert.deepEqual(team.agents.web.skills, ["report", "procedure-web"]);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "skills", "procedure-web", "SKILL.md"), "utf8"), /run-playbook/);
  assert.ok(!fs.existsSync(path.join(dir, "skills", "report", "hosts")), "i collegamenti simbolici restano fuori");
  assert.deepEqual(team.agents.web.mcp, {});
  assert.deepEqual(team.mcpAvailable.github.needs, ["GH_TOKEN"]);
  const playbook = readJson(path.join(dir, "playbooks", `${team.playbook}.json`));
  // Dopo l'import i ruoli dichiarano il livello, non il modello (v32): chi installa usa i suoi livelli.
  assert.ok(Object.values(team.agents).every((a) => a.level && !a.model), JSON.stringify(Object.values(team.agents).map((a) => [a.level, a.model])));
  assert.deepEqual(modelRuleErrors(resolveTeam(team, playbook), playbook), []);
  assert.deepEqual(playbook.steps.map((s) => s.id), ["s1", "s2", "s3", "s4", "merge"]);
  assert.deepEqual(playbook.steps[3].needs, ["s2", "s3"]);
  assert.equal(playbook.steps[3].role, "lead");
  assert.ok(playbook.steps[0].allowSkip);
  for (const s of playbook.steps.slice(0, 4)) assert.notEqual(s.review, s.role);
  assert.match(fs.readFileSync(path.join(root, ".git", "info", "exclude"), "utf8"), /^\/teams\/sec\/$/m);
  assert.throws(() => teams.importTeam(teams.readSource(source)[0], { as: "sec", root }), /team[\s\S]*already exists \(yano team diff[\s\S]*, or import it under another name: --as\)/);

  // Il motore porta il playbook importato fino al merge, saltando un passo facoltativo.
  const { task } = engine.createTask(playbook, { id: "t1", title: "x", description: "d", worktree: "/w", port: 1 });
  const model = (role) => resolveTeam(team, playbook).agents[role].model;
  const give = (role, extra) => {
    const a = task.assignments[role];
    const plan = playbook.steps.find((s) => s.id === a.step)?.allowSkip;
    const res = engine.submit(task, role, { assignmentId: a.id, summary: "ok", models: [model(role)], ...(plan && a.kind === "work" ? { paths: ["src/"], tests: planProofs(task, extra.skip) } : {}), ...extra });
    assert.ok(res.ok, res.error);
    approveProofs(engine, task);
    if (plan && a.kind === "review" && extra.verdict === "approved") engine.admit(task);
    return res;
  };
  assert.match(engine.brief(task, task.assignments.lead), /s3 \(Infra, infra\)/);
  give("lead", { verdict: "done", skip: ["s3"], files: [] });
  give(playbook.steps[0].review, { verdict: "approved" });
  assert.equal(task.steps.s3.status, "done");
  give("web", { verdict: "done" });
  give("lead", { verdict: "approved" });
  give("lead", { verdict: "done" });
  const last = give(playbook.steps[3].review, { verdict: "approved" });
  assert.ok(last.effects.some((e) => e.type === "merge"));
});

test("diff e update: si vede chi ha cambiato cosa, e si aggiorna solo ciò che si sceglie", () => {
  const dir = path.join(root, "teams", "sec");
  assert.deepEqual(teams.diffTeam("sec", { root }).changes, []);
  fs.appendFileSync(path.join(dir, "prompts", "lead.md"), "mia nota\n");
  const original = fs.readFileSync(path.join(source, "agents", "web", "AGENTS.md"), "utf8");
  write(path.join(source, "agents", "web", "AGENTS.md"), original.replace("missione di web", "missione nuova"));
  const changes = teams.diffTeam("sec", { root }).changes;
  assert.deepEqual(changes, [{ file: "prompts/lead.md", change: "tuo" }, { file: "prompts/web.md", change: "origine" }]);
  assert.throws(() => teams.updateTeam("sec", ["team.json"], { root }), /team.json/);
  assert.throws(() => teams.updateTeam("sec", ["../../x"], { root }), /" is not in[\s\S]*\(yano team list\)|is missing\. Run:|is not in the origin/);
  teams.updateTeam("sec", ["prompts/web.md"], { root });
  assert.match(fs.readFileSync(path.join(dir, "prompts", "web.md"), "utf8"), /missione nuova/);
  assert.deepEqual(teams.diffTeam("sec", { root }).changes, [{ file: "prompts/lead.md", change: "tuo" }]);
});

test("MCP: si accende solo con i segreti; rimozione solo di team importati e senza task aperti", () => {
  assert.throws(() => teams.enableMcp("sec", "github", () => ({}), { root }), /yano env set GH_TOKEN/);
  assert.deepEqual(teams.enableMcp("sec", "github", () => ({ GH_TOKEN: "x" }), { root }), ["web"]);
  assert.equal(readJson(path.join(root, "teams", "sec", "team.json")).agents.web.mcp.github.env.GH_TOKEN, "${GH_TOKEN}");
  const home = path.join(tmp, "h2");
  write(path.join(home, "tasks", "t1.json"), JSON.stringify({ id: "t1", team: "sec", status: "running" }));
  assert.throws(() => teams.removeTeam("sec", { root, home }), /the team has open tasks \([\s\S]*\): first yano close/);
  write(path.join(root, "teams", "mio", "team.json"), JSON.stringify({ name: "mio", agents: {} }));
  assert.throws(() => teams.removeTeam("mio", { root, home }), /was not imported/);
  assert.throws(() => teams.removeTeam("..", { root, home }), /invalid/);
  teams.removeTeam("sec", { root, home: path.join(tmp, "h3") });
  assert.ok(!fs.existsSync(path.join(root, "teams", "sec")));
});

test("un solo ruolo: arriva un revisore; troppi vincoli: errore chiaro", () => {
  const single = path.join(tmp, "solo");
  write(path.join(single, "agents", "uno", "AGENTS.md"), "## Role contract\n- Mission: m\n");
  write(path.join(single, "pack.json"), JSON.stringify({ format: "agents-workflows-pack/v1", name: "Solo", agents: [{ key: "uno", name: "Uno", dir: "agents/uno" }] }));
  const r = teams.importTeam(teams.readSource(single)[0], { root });
  assert.deepEqual(r.agents, ["uno", "yano-reviewer"]);
  assert.deepEqual(r.playbooks, ["incarico"]);
  const clique = { escalateTo: "a", steps: [["a", "b"], ["a", "c"], ["a", "d"], ["b", "c"], ["b", "d"], ["c", "d"]].map(([role, review]) => ({ role, review })) };
  assert.throws(() => teams.assignLevels(["a", "b", "c", "d"], [clique]), /more than 2 worker models are required/);
  write(path.join(single, "pack.json"), JSON.stringify({ format: "agents-workflows-pack/v1", name: "x", agents: [{ key: "uno", dir: "../.." }] }));
  assert.throws(() => teams.importTeam(teams.readSource(single)[0], { as: "cattivo", root }), /outside the pack/);
});

test("import --outside: il team va fuori dalla repo, non dentro", () => {
  const pkg = path.join(tmp, "fuori-src");
  write(path.join(pkg, "team.json"), JSON.stringify({ name: "remediation-fixture", description: "fuori", playbook: "feature", agents: { a: { model: "m1", prompt: "a.md", skills: [] } } }));
  write(path.join(pkg, "prompts", "a.md"), "Sei a.\n");
  const outside = path.join(process.env.YANO_WORK, "teams");
  const r = teams.importTeam(teams.readSource(pkg)[0], { outside: true });
  assert.equal(r.name, "remediation-fixture");
  assert.ok(fs.existsSync(path.join(outside, r.name, "team.json")));
  assert.ok(!fs.existsSync(path.join(root, "teams", r.name)), "la repo non viene toccata");
  assert.ok(!fs.existsSync(path.join(ROOT, "teams", r.name)), "la repo vera non viene toccata");
  teams.removeTeam(r.name, { root, home: path.join(tmp, "h4") });
  assert.ok(!fs.existsSync(path.join(outside, r.name)));
});

test("le immagini rendono leggibile il codice all'utente del container", () => {
  for (const file of ["base.Dockerfile", "dev/Dockerfile"]) assert.match(fs.readFileSync(path.join(ROOT, "teams", file), "utf8"), /chmod -R a\+rX \/opt\/yano[^\n]*\n(.*\n)*USER node/);
});
