import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-teamcfg-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const config = await import("../src/config.mjs");
const teamconfig = await import("../src/teamconfig.mjs");
const extras = await import("../src/teamextras.mjs");
const mcp = await import("../src/mcpmanage.mjs");
const { validateTeam, unpack } = await import("../src/pack.mjs");

const json = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const pkgOf = (name) => teamconfig.exportTeam(name, path.join(tmp, `${name}.yano-team.json`));
const edit = (file, change) => {
  const bundle = json(file);
  change(bundle.files, (rel, fn) => {
    const value = JSON.parse(bundle.files[rel]);
    fn(value);
    bundle.files[rel] = JSON.stringify(value);
  });
  fs.writeFileSync(file, JSON.stringify(bundle));
};

test("the list of shipped skills matches the folders", () => {
  const names = new Set();
  for (const team of fs.readdirSync(config.REPO_TEAMS, { withFileTypes: true })) {
    const dir = path.join(config.REPO_TEAMS, team.name, "skills");
    if (!team.isDirectory() || team.name === "org" || !fs.existsSync(dir)) continue;
    for (const s of fs.readdirSync(dir)) if (fs.existsSync(path.join(dir, s, "SKILL.md"))) names.add(s);
  }
  assert.deepEqual(json(path.join(config.ORG_DIR, "shipped-skills.json")), [...names].sort());
});

test("detail: every agent of dev reports to the CTO and shows its skills and MCP", () => {
  const dev = teamconfig.detail("dev");
  assert.equal(dev.kind, "base");
  assert.equal(dev.lead, "cto");
  const backend = dev.agents.find((a) => a.role === "backend");
  assert.equal(backend.boss, "cto");
  assert.ok(backend.model);
  assert.ok(backend.skills.some((s) => s.name === "nextjs-development" && !s.added));
  assert.ok(backend.mcp.some((m) => m.name === "context7"));
  assert.equal(dev.agents.find((a) => a.role === "cto").boss, null);
  assert.ok(dev.playbooks[0].steps.length > 3);
});

test("skills added by hand live outside the repo and reach the agent", async () => {
  assert.throws(() => extras.addSkill({ team: "dev", role: "backend", source: "nextjs-development" }), /already has/);
  extras.addSkill({ team: "dev", role: "backend", source: "ponytail-review" });
  const own = path.join(tmp, "mine");
  fs.mkdirSync(own);
  fs.writeFileSync(path.join(own, "SKILL.md"), "---\nname: fatture-italiane\ndescription: regole sulle fatture\n---\ntesto\n");
  extras.addSkill({ team: "dev", role: "backend", source: path.join(own, "SKILL.md") });
  const backend = () => teamconfig.detail("dev").agents.find((a) => a.role === "backend");
  assert.deepEqual(backend().skills.filter((s) => s.added).map((s) => s.name), ["ponytail-review", "fatture-italiane"]);

  const written = new Map();
  const box = { runDir: "/run/x", write: async (f, c) => written.set(f, String(c)) };
  const launch = await extras.launchExtras("dev", "backend", box);
  assert.deepEqual(launch.extraSkills, ["/run/x/skills/dev-backend/ponytail-review", "/run/x/skills/dev-backend/fatture-italiane"]);
  assert.match(written.get("/run/x/skills/dev-backend/fatture-italiane/SKILL.md"), /regole sulle fatture/);
  assert.equal((await extras.launchExtras("dev", "backend")).extraSkills[1], path.join(extras.skillLibrary(), "fatture-italiane"));

  assert.throws(() => extras.removeSkill({ team: "dev", role: "backend", name: "nextjs-development" }), /creator/);
  extras.removeSkill({ team: "dev", role: "backend", name: "ponytail-review" });
  assert.deepEqual(backend().skills.filter((s) => s.added).map((s) => s.name), ["fatture-italiane"]);
});

test("an MCP server is copied from another agent", () => {
  mcp.addServer({ team: "dev", role: "qa", name: "context7", from: "dev/backend" });
  const qa = teamconfig.detail("dev").agents.find((a) => a.role === "qa");
  assert.ok(qa.mcp.some((m) => m.name === "context7" && m.added));
  assert.throws(() => mcp.addServer({ team: "dev", role: "qa", name: "nope", from: "dev/backend" }), /no MCP server/);
});

test("export carries what was added by hand and can be read back", () => {
  const dir = unpack(pkgOf("dev"), fs.mkdtempSync(path.join(tmp, "out-")));
  const team = json(path.join(dir, "team.json"));
  assert.ok(team.agents.backend.skills.includes("fatture-italiane"));
  assert.ok(team.agents.qa.mcp.context7);
  assert.ok(fs.existsSync(path.join(dir, "skills", "impeccable", "SKILL.md")), "shipped skills are filled back");
});

test("apply changes a shipped team in a local copy, reset goes back", () => {
  fs.rmSync(path.join(tmp, "home", "agent-extras.json"));
  fs.rmSync(path.join(tmp, "home", "mcp-servers.json"));
  const file = pkgOf("dev");
  assert.deepEqual(teamconfig.planApply(file).changes, []);
  const repoBefore = fs.readFileSync(path.join(config.REPO_TEAMS, "dev", "team.json"), "utf8");
  edit(file, (files, change) => change("team.json", (team) => {
    team.agents.reviewer.reportsTo = "backend";
  }));
  assert.deepEqual(teamconfig.planApply(file).changes, [{ file: "team.json", change: "changed" }]);
  assert.equal(teamconfig.applyTeam(file).applied, true);
  assert.equal(teamconfig.kindOf("dev"), "custom");
  assert.ok(config.teamDir("dev").startsWith(config.OUTSIDE_TEAMS));
  assert.equal(teamconfig.detail("dev").agents.find((a) => a.role === "reviewer").boss, "backend");
  assert.ok(fs.existsSync(path.join(config.teamDir("dev"), "Dockerfile")));
  assert.equal(config.listTeams().filter((t) => t.name === "dev").length, 1);
  assert.equal(fs.readFileSync(path.join(config.REPO_TEAMS, "dev", "team.json"), "utf8"), repoBefore);
  teamconfig.resetTeam("dev");
  assert.equal(teamconfig.kindOf("dev"), "base");
  assert.throws(() => teamconfig.resetTeam("dev"), /no local changes/);
});

test("reportsTo must name someone of the team and cannot go in a circle", () => {
  const dir = teamconfig.snapshot("team-and-agent-builder", path.join(tmp, "circle"));
  const file = path.join(dir, "team.json");
  const team = json(file);
  team.agents.builder.reportsTo = "tester";
  team.agents.tester.reportsTo = "builder";
  team.agents.researcher.reportsTo = "nobody";
  fs.writeFileSync(file, JSON.stringify(team));
  const errors = validateTeam(dir).errors.join("\n");
  assert.match(errors, /builder: reportsTo goes in a circle/);
  assert.match(errors, /researcher: reportsTo must be a role/);
});

test("packages delivered by the creator are listed with their state", () => {
  const dir = teamconfig.proposalsDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(pkgOf("dev"), path.join(dir, "dev.yano-team.json"));
  fs.writeFileSync(path.join(dir, "rotto.yano-team.json"), "{}");
  const list = teamconfig.proposals();
  assert.deepEqual(list.map((p) => [p.name, p.status]), [["dev", "installed"], ["rotto.yano-team.json", "invalid"]]);
  const snapshots = teamconfig.writeSnapshots(path.join(tmp, "snap"));
  assert.ok(snapshots.includes("dev"));
  assert.ok(fs.existsSync(path.join(tmp, "snap", "dev", "playbooks", "feature.json")));
});
