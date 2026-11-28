// Un team in un file solo (yano-team/v1): controlli, impacchettamento, spacchettamento.
// Il file arriva da fuori: si accettano solo testi in cartelle note, mai Dockerfile né team che girano sul Mac.
import fs from "node:fs";
import path from "node:path";
import * as engine from "./engine.mjs";
import { ROOT, readJson, writeJson, modelRuleErrors } from "./config.mjs";
import { checkName } from "./env.mjs";
import { EXTENSIONS } from "./herdr.mjs";

export const FORMAT = "yano-team/v1";
const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const ALLOWED = /^(team\.json|README\.md|(prompts|skills|playbooks)\/[\w.-]+(\/[\w.-]+)*)$/;
const APT = /^[a-z0-9][a-z0-9.+-]{1,80}$/;
const NPM = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[\w.^~-]+)?$/;
const safePath = (f) => ALLOWED.test(f) && !f.split("/").includes("..");

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.name === ".DS_Store" || e.isSymbolicLink()) return [];
    return e.isDirectory() ? walk(full, base) : [path.relative(base, full)];
  }).sort();
}

// Si percorre ogni playbook con agenti finti: deve arrivare al merge.
function reachesMerge(playbook, team) {
  const { task } = engine.createTask(playbook, { id: "sim", title: "sim", description: "", worktree: "/w", port: 1 });
  for (let i = 0; i < 200 && task.status === "running"; i++) {
    const merging = Object.entries(task.steps).find(([, s]) => s.status === "merging");
    if (merging) {
      engine.merged(task, merging[0], { ok: true });
      continue;
    }
    const [role, a] = Object.entries(task.assignments)[0] ?? [];
    if (!role) return false;
    const verdict = a.kind === "review" ? "approved" : a.kind === "gate" ? "passed" : "done";
    if (!engine.submit(task, role, { assignmentId: a.id, verdict, summary: "s", models: [team.agents[role]?.model] }).ok) return false;
  }
  return task.status === "done";
}

export function validateTeam(dir) {
  const errors = [];
  const fail = (text) => errors.push(text);
  if (!fs.existsSync(path.join(dir, "team.json"))) return { errors: ["manca team.json"], files: [] };
  let team;
  try {
    team = readJson(path.join(dir, "team.json"));
  } catch (err) {
    return { errors: [`team.json non è JSON valido: ${err.message}`], files: [] };
  }
  // Il Dockerfile di un team installato non viaggia: lo riscrive yano all'importazione.
  const files = walk(dir).filter((f) => f !== "Dockerfile");
  for (const f of files) {
    if (!safePath(f)) fail(`file non ammesso: ${f} (solo team.json, README.md, prompts/, skills/, playbooks/)`);
    else if (fs.statSync(path.join(dir, f)).size > 400_000 || fs.readFileSync(path.join(dir, f)).includes(0)) fail(`file troppo grande o binario: ${f}`);
  }
  if (!NAME.test(team.name ?? "")) fail("name: minuscole, numeri e trattini");
  if (!team.description) fail("manca description");
  const roles = Object.entries(team.agents ?? {});
  if (!roles.length) fail("nessun agente in agents");
  for (const [role, a] of roles) {
    if (!NAME.test(role)) fail(`ruolo non valido: ${role}`);
    if (!a.prompt || !files.includes(`prompts/${a.prompt}`)) fail(`${role}: manca prompts/${a.prompt}`);
    for (const s of a.skills ?? []) if (!files.includes(`skills/${s}/SKILL.md`)) fail(`${role}: manca skills/${s}/SKILL.md`);
    for (const [name, m] of Object.entries(a.mcp ?? {})) if (!m.command && !m.url) fail(`${role}: l'MCP ${name} non ha command né url`);
  }
  for (const e of team.extensions ?? []) if (!EXTENSIONS[e]) fail(`estensione sconosciuta: ${e} (${Object.keys(EXTENSIONS).join(", ")})`);
  for (const p of team.dependencies?.apt ?? []) if (!APT.test(p)) fail(`pacchetto apt non valido: ${p}`);
  for (const p of team.dependencies?.npm ?? []) if (!NPM.test(p)) fail(`pacchetto npm non valido: ${p}`);
  for (const v of team.variables ?? []) {
    try {
      checkName(v.name);
    } catch (err) {
      fail(err.message);
    }
    if (/^LLMPROXY_|^TELEGRAM_/.test(v.name ?? "")) fail(`${v.name} è riservata a yano`);
    if (v.value || v.default) fail(`${v.name}: nel file non vanno valori, solo nome e descrizione`);
  }
  // Valori scritti dove ci va ${NOME}: sarebbero segreti dentro il file.
  for (const [role, a] of roles) {
    for (const [name, m] of Object.entries(a.mcp ?? {})) {
      for (const [k, v] of Object.entries({ ...m.env, ...m.headers })) if (/KEY|TOKEN|SECRET|PASS|AUTH|CRED/i.test(k) && !/\$\{\w+\}/.test(String(v))) fail(`${role}/${name}: ${k} deve richiamare una variabile con \${NOME}`);
    }
  }
  const names = team.playbooks ?? [team.playbook];
  if (!names[0]) fail("manca playbook");
  for (const name of names.filter(Boolean)) {
    const file = path.join(dir, "playbooks", `${name}.json`);
    if (!NAME.test(name) || !fs.existsSync(file)) {
      fail(`manca playbooks/${name}.json`);
      continue;
    }
    try {
      const p = readJson(file);
      const ids = new Set(p.steps.map((s) => s.id));
      if (p.steps.at(-1)?.type !== "merge") fail(`${name}: l'ultimo passo deve avere type merge`);
      if (!team.agents?.[p.escalateTo]) fail(`${name}: escalateTo deve essere un ruolo del team`);
      for (const s of p.steps) {
        for (const n of s.needs ?? []) if (!ids.has(n)) fail(`${name}/${s.id}: needs verso un passo inesistente (${n})`);
        if (s.type !== "merge" && (!team.agents?.[s.role] || !s.goal)) fail(`${name}/${s.id}: servono role (del team) e goal`);
        if (s.kind !== "gate" && !team.agents?.[s.review]) fail(`${name}/${s.id}: review deve essere un ruolo del team`);
      }
      if (!errors.length) {
        for (const e of modelRuleErrors(team, p)) fail(`${name}: ${e}`);
        if (!errors.length && !reachesMerge(p, team)) fail(`${name}: simulando il flusso non si arriva al merge (controlla needs, review e modelli)`);
      }
    } catch (err) {
      fail(`playbooks/${name}.json: ${err.message}`);
    }
  }
  return { errors, files, team };
}

export function pack(dir, out) {
  const { errors, files, team } = validateTeam(dir);
  if (errors.length) throw new Error(`team non valido:\n- ${errors.join("\n- ")}`);
  const target = path.resolve(out ?? path.join(path.dirname(path.resolve(dir)), `${team.name}.yano-team.json`));
  writeJson(target, { format: FORMAT, name: team.name, description: team.description, files: Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")])) });
  return target;
}

export const isPackFile = (file) => {
  if (!file.endsWith(".json")) return false;
  try {
    return readJson(file).format === FORMAT;
  } catch {
    return false;
  }
};

export function unpack(file, dir) {
  const bundle = readJson(file);
  if (bundle.format !== FORMAT) throw new Error(`formato non riconosciuto (serve ${FORMAT})`);
  for (const [name, content] of Object.entries(bundle.files ?? {})) {
    if (!safePath(name) || typeof content !== "string") throw new Error(`file non ammesso nel pacchetto: ${name}`);
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  const { errors } = validateTeam(dir);
  if (errors.length) throw new Error(`pacchetto non valido:\n- ${errors.join("\n- ")}`);
  return dir;
}

// Il Dockerfile lo scrive yano, dalle sole dipendenze dichiarate.
export function dockerfileFor(dependencies = {}, template = fs.readFileSync(path.join(ROOT, "teams", "base.Dockerfile"), "utf8")) {
  const { apt = [], npm = [] } = dependencies;
  for (const p of apt) if (!APT.test(p)) throw new Error(`pacchetto apt non valido: ${p}`);
  for (const p of npm) if (!NPM.test(p)) throw new Error(`pacchetto npm non valido: ${p}`);
  let run = "";
  if (apt.length) run += `RUN apt-get update && apt-get install -y --no-install-recommends ${apt.join(" ")} && rm -rf /var/lib/apt/lists/*\n`;
  if (npm.length) run += `RUN npm install -g ${npm.join(" ")} && npm cache clean --force\n`;
  return run ? template.replace("ARG TEAM\n", () => `ARG TEAM\n${run}`) : template;
}
