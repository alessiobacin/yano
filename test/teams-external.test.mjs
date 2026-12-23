// I team possono stare fuori dalla repo (~/yano-work/teams): si caricano, si importano e si rimuovono
// come quelli della repo, e la repo ha la precedenza. Qui YANO_WORK è temporaneo.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-ext-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
const config = await import("../src/config.mjs");
const teams = await import("../src/teams.mjs");
const { ROOT, REPO_TEAMS, OUTSIDE_TEAMS, HOME } = config;

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const extTeam = (name, extra = {}) => {
  const dir = path.join(OUTSIDE_TEAMS, name);
  write(path.join(dir, "team.json"), JSON.stringify({ name, label: name, description: "team fuori dalla repo", playbook: "feature", agents: { a: { model: "m1", prompt: "a.md", skills: [] } }, ...extra }));
  write(path.join(dir, "prompts", "a.md"), "Sei a.\n");
  return dir;
};

test("cartelle: prima la repo, poi ~/yano-work/teams; alias del vecchio nome", () => {
  assert.deepEqual(config.teamDirs(), [REPO_TEAMS, OUTSIDE_TEAMS]);
  assert.equal(OUTSIDE_TEAMS, path.join(tmp, "work", "teams"));
  assert.equal(teamDirsOutside(config.teamDir("dev")), false, "dev sta nella repo");
  assert.equal(config.teamDir("team-builder"), path.join(REPO_TEAMS, "team-and-agent-builder"));
  assert.equal(config.canonicalTeam("team-builder"), "team-and-agent-builder");
  assert.equal(config.loadTeam("team-builder").name, "team-and-agent-builder");
  assert.equal(config.existsTeam("team-builder"), true);
  assert.equal(config.existsTeam("non-esiste"), false);
});

const teamDirsOutside = (dir) => !dir.startsWith(REPO_TEAMS + path.sep);

test("un team fuori dalla repo si carica come uno della repo, e la repo vince", () => {
  extTeam("ext", { label: "ext", playbook: "feature", agents: { a: { model: "m1", prompt: "a.md", skills: [], cli: { curl: "leggere" } } } });
  assert.equal(teamDirsOutside(config.teamDir("ext")), true);
  assert.equal(config.loadTeam("ext").label, "ext");
  assert.ok(config.listTeams().some((t) => t.name === "ext"));

  // stesso nome in repo e fuori: vince la repo, e non compare due volte
  extTeam("dev");
  assert.equal(config.teamDir("dev"), path.join(REPO_TEAMS, "dev"));
  assert.equal(config.loadTeam("dev").name, "dev");
  assert.equal(config.listTeams().filter((t) => t.name === "dev").length, 1);
  // la repo viene prima degli esterni e i nomi non si ripetono
  const names = config.listTeams().map((t) => t.name);
  assert.ok(names.indexOf("dev") < names.indexOf("ext"));
  assert.equal(new Set(names).size, names.length);
  assert.equal(names.includes("team-builder"), false, "il vecchio nome non si vede più");
  assert.equal(names.includes("team-and-agent-builder"), true);
});

test("import --outside scrive fuori dalla repo; rm elimina anche un team esterno", () => {
  const pkg = path.join(tmp, "packs", "mio");
  write(path.join(pkg, "team.json"), JSON.stringify({ name: "mio", description: "mio", playbook: "feature", agents: { a: { model: "m1", prompt: "a.md", skills: [] } } }));
  write(path.join(pkg, "prompts", "a.md"), "Sei a.\n");
  const r = teams.importTeam(teams.readSource(pkg)[0], { outside: true });
  assert.equal(r.name, "mio");
  assert.equal(teamDirsOutside(teams.installed("mio")), true);
  assert.ok(!fs.existsSync(path.join(REPO_TEAMS, "mio")), "la repo non viene toccata");
  assert.ok(fs.existsSync(path.join(OUTSIDE_TEAMS, "mio", "team.json")));
  assert.ok(fs.existsSync(path.join(OUTSIDE_TEAMS, "mio", "Dockerfile")), "il Dockerfile lo scrive yano");
  assert.ok(config.listTeams().some((t) => t.name === "mio"));
  assert.equal(config.loadTeam("mio").name, "mio");
  assert.throws(() => teams.importTeam(teams.readSource(pkg)[0], { outside: true }), /team[\s\S]*already exists \(yano team diff[\s\S]*, or import it under another name: --as\)/);

  teams.removeTeam("mio", { home: path.join(tmp, "home") });
  assert.ok(!fs.existsSync(path.join(OUTSIDE_TEAMS, "mio")));
});

test("i test non toccano ~/.yano, ~/yano-work né ~/.ssh reali", () => {
  assert.ok(HOME.startsWith(tmp + path.sep), HOME);
  assert.ok(OUTSIDE_TEAMS.startsWith(tmp + path.sep), OUTSIDE_TEAMS);
  assert.ok(!config.teamDir("ext").includes(`${path.sep}.ssh${path.sep}`));
  assert.ok(!ROOT.startsWith(tmp + path.sep), ROOT);
});
