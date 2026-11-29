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
export const teamDir = (name) => path.join(ROOT, "teams", name);
export const listTeams = () =>
  fs.readdirSync(path.join(ROOT, "teams"), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(teamDir(e.name), "team.json")))
    .map((e) => readJson(path.join(teamDir(e.name), "team.json")));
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
    for (const role of new Set(checkers)) if (bareModel(model(role)) === bareModel(advisor)) errors.push(`advisor e ${role} (che controlla) usano lo stesso modello (${advisor})`);
  }
  return [...new Set(errors)];
}
