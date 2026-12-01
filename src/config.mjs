import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const HOME = process.env.YANO_HOME || path.join(os.homedir(), ".yano");
export const BROKER = process.env.YANO_BROKER || "mqtt://127.0.0.1:1883";
export const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
export const writeJson = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(v, null, 2) + "\n");
  fs.renameSync(`${f}.tmp`, f);
};
// I team stanno nella repo o fuori (~/yano-work/teams, o $YANO_WORK/teams): la repo vince.
export const REPO_TEAMS = path.join(ROOT, "teams");
export const OUTSIDE_TEAMS = path.join(process.env.YANO_WORK || path.join(os.homedir(), "yano-work"), "teams");
const TEAM_ALIASES = { "team-builder": "team-and-agent-builder" };
export const canonicalTeam = (name) => TEAM_ALIASES[name] ?? name;
export const teamDirs = () => [REPO_TEAMS, OUTSIDE_TEAMS];
export const teamDir = (name) => {
  const dirs = teamDirs().map((dir) => path.join(dir, canonicalTeam(name)));
  return dirs.find((dir) => fs.existsSync(path.join(dir, "team.json"))) ?? dirs[0];
};
export const existsTeam = (name) => !!name && fs.existsSync(path.join(teamDir(name), "team.json"));
export const listTeams = () => {
  const seen = new Set();
  return teamDirs().flatMap((dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [])
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, "team.json")))
    .map((e) => readJson(path.join(dir, e.name, "team.json"))).map((t) => ({ ...t, name: canonicalTeam(t.name) })))
    .filter((t) => !seen.has(t.name) && seen.add(t.name));
};
export const loadTeam = (name) => {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`nome team non valido: ${name}`);
  return readJson(path.join(teamDir(name), "team.json"));
};
// Un team può portarsi i propri playbook; altrimenti si usano quelli comuni.
export const loadPlaybook = (name, team) => {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`nome playbook non valido: ${name}`);
  const own = team && path.join(teamDir(team), "playbooks", `${name}.json`);
  return readJson(own && fs.existsSync(own) ? own : path.join(ROOT, "playbooks", `${name}.json`));
};
export const teamPlaybooks = (team) => (team.playbooks ?? [team.playbook]).map((p) => loadPlaybook(p, team.name));
export const teamRuleErrors = (team) => [...new Set(teamPlaybooks(team).flatMap((p) => modelRuleErrors(team, p)))];
export const orchestratorFile = path.join(ROOT, "teams", "orchestrator.json");
export const AUTO_MODEL = "llmproxy";
// Lo stesso modello può arrivare come "x", "group:x" o "x@account": si confronta il nome.
export const bareModel = (id) => id?.replace(/^[^:\/]+:/, "").replace(/@[^@]*$/, "");

// Regola: ogni lavoro è controllato da un agente con un altro modello.
export function modelRuleErrors(team, playbook) {
  const errors = [];
  const model = (role) => team.agents[role]?.model;
  for (const [role, agent] of Object.entries(team.agents)) {
    if (!agent.model || agent.model === AUTO_MODEL) errors.push(`${role}: serve un modello esplicito (con "${AUTO_MODEL}" non si sa chi risponde)`);
  }
  const pair = (author, checker, step) => {
    if (!checker) errors.push(`passo ${step}: nessuno controlla il lavoro di ${author}`);
    else if (bareModel(model(author)) === bareModel(model(checker))) errors.push(`passo ${step}: ${author} e ${checker} usano lo stesso modello (${model(author)})`);
  };
  const gates = playbook.steps.filter((s) => s.kind === "gate");
  for (const s of playbook.steps) {
    if (s.type === "merge") pair(playbook.escalateTo, s.review, s.id);
    else if (s.type === "scan" || s.type === "visual") {
      // Scansione e QA visuale non le fa un agente: nessun modello da confrontare, e nessun gate le corregge.
      if (s.type === "scan" && !s.fixes?.length) errors.push(`passo ${s.id}: la scansione deve dire in fixes a chi torna un esito grave`);
      for (const g of gates) if (g.fixes?.includes(s.id)) errors.push(`passo ${g.id}: il passo ${s.id} non si corregge, va rieseguito`);
    } else if (s.kind !== "gate") {
      pair(s.role, s.review, s.id);
      for (const g of gates) if (g.fixes?.includes(s.id)) pair(s.role, g.role, g.id);
    }
  }
  const advisor = team.advisor?.model;
  if (advisor) {
    if (advisor === AUTO_MODEL) errors.push(`advisor: serve un modello esplicito`);
    const checkers = playbook.steps.flatMap((s) => (s.kind === "gate" ? [s.role] : s.review ? [s.review] : []));
    // Il capo del team (escalateTo) e l'advisor sono entrambi "i modelli più capaci": possono coincidere.
    for (const role of new Set(checkers)) if (role !== playbook.escalateTo && bareModel(model(role)) === bareModel(advisor)) errors.push(`advisor e ${role} (che controlla) usano lo stesso modello (${advisor})`);
  }
  return [...new Set(errors)];
}
