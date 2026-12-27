// Immagine di un team fuori dalla repo: il contesto di build è temporaneo e si cancella dopo.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-ctx-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
const { ROOT, OUTSIDE_TEAMS, teamDir } = await import("../src/config.mjs");
const box = await import("../src/box.mjs");

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));

test("team della repo: contesto di build invariato", () => {
  const c = box.buildContext("dev");
  assert.equal(c.context, ROOT);
  assert.equal(c.dockerfile, path.join(ROOT, "teams", "dev", "Dockerfile"));
  c.cleanup();
  assert.ok(fs.existsSync(ROOT));
});

test("team fuori dalla repo: contesto temporaneo con teams/<nome> e il codice, poi cancellato", () => {
  const dir = path.join(OUTSIDE_TEAMS, "remoto");
  write(path.join(dir, "team.json"), JSON.stringify({ name: "remoto", description: "fuori", playbook: "feature", agents: { a: { model: "m1", prompt: "a.md", skills: [] } }, dependencies: { apt: ["jq"] } }));
  write(path.join(dir, "prompts", "a.md"), "Sei a.\n");
  assert.equal(teamDir("remoto"), dir);

  const c = box.buildContext("remoto");
  assert.notEqual(c.context, ROOT);
  assert.ok(c.context.startsWith(os.tmpdir()));
  for (const p of ["package.json", "package-lock.json", "bin/yano.mjs", "src/config.mjs", "extension", "playbooks/feature.json", "teams/advisor.md", "teams/remoto/team.json", "teams/remoto/prompts/a.md"]) {
    assert.ok(fs.existsSync(path.join(c.context, p)), p);
  }
  assert.equal(c.dockerfile, path.join(c.context, "teams", "remoto", "Dockerfile"), "il Dockerfile generato sta nel contesto");
  assert.match(fs.readFileSync(c.dockerfile, "utf8"), /COPY teams\/\$\{TEAM\}/);
  assert.match(fs.readFileSync(c.dockerfile, "utf8"), /apt-get install -y --no-install-recommends jq/);
  c.cleanup();
  assert.ok(!fs.existsSync(c.context), "il contesto temporaneo si cancella");
  assert.ok(fs.existsSync(path.join(OUTSIDE_TEAMS, "remoto", "team.json")), "il team resta dov'è");
});

test("il Dockerfile del team esterno, se c'è, viaggia nel contesto", () => {
  const dir = path.join(OUTSIDE_TEAMS, "col-dockerfile");
  write(path.join(dir, "team.json"), JSON.stringify({ name: "col-dockerfile", description: "fuori", playbook: "feature", agents: { a: { model: "m1", prompt: "a.md", skills: [] } } }));
  write(path.join(dir, "prompts", "a.md"), "Sei a.\n");
  write(path.join(dir, "Dockerfile"), "FROM yano-base:latest\n");
  const c = box.buildContext("col-dockerfile");
  assert.equal(fs.readFileSync(c.dockerfile, "utf8"), "FROM yano-base:latest\n");
  c.cleanup();
});

test("l'immagine di un team esterno cambia col suo prompt", () => {
  const dir = path.join(OUTSIDE_TEAMS, "remoto");
  assert.ok(box.imageInputs("remoto").includes(path.join(dir, "prompts", "a.md")));
  const before = box.imageTag("remoto");
  fs.writeFileSync(path.join(dir, "prompts", "a.md"), "Sei a, ma diverso.\n");
  assert.notEqual(box.imageTag("remoto"), before);
});

test("un Dockerfile vecchio viene completato con ciò che src/ importa da broker/", () => {
  const dir = path.join(OUTSIDE_TEAMS, "vecchio");
  write(path.join(dir, "team.json"), JSON.stringify({ name: "vecchio", description: "fuori", playbook: "feature", agents: { a: { model: "m1", prompt: "a.md", skills: [] } } }));
  write(path.join(dir, "prompts", "a.md"), "Sei a.\n");
  write(path.join(dir, "Dockerfile"), "FROM yano-base:latest\nCOPY src ./src\nCOPY teams/${TEAM} ./teams/${TEAM}\n");
  const c = box.buildContext("vecchio");
  assert.match(fs.readFileSync(c.dockerfile, "utf8"), /^COPY broker\/lib\/redact\.mjs \.\/broker\/lib\/redact\.mjs$/m);
  assert.ok(fs.existsSync(path.join(c.context, "broker", "lib", "redact.mjs")));
  c.cleanup();
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "Dockerfile"), "utf8"), /redact/, "il file del team non si tocca");
});
