// Aggiunte a mano dell'utente agli agenti (skill, specifiche API): stanno in ~/.yano, mai nella repo.
import fs from "node:fs";
import path from "node:path";
import { HOME, ORG_DIR, agentDirOf, listTeams, loadTeam, readJson, teamDir, writeJson } from "./config.mjs";

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FILE_MAX = 2_000_000;
const SKILL_MAX = 8_000_000;

export const skillLibrary = (home = HOME) => path.join(home, "skills");
const extrasFile = (home) => path.join(home, "agent-extras.json");
export const userApiDir = (team, home = HOME) => path.join(home, "apis", team);
export const loadExtras = (home = HOME) => ({ version: 1, agents: {}, ...(fs.existsSync(extrasFile(home)) ? readJson(extrasFile(home)) : {}) });

// I file di una skill (anche binari), senza collegamenti simbolici (potrebbero portare fuori dalla cartella).
export function skillFiles(dir, base = dir) {
  let total = 0;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(d, e.name);
    if (e.name === ".DS_Store" || e.isSymbolicLink()) return [];
    if (e.isDirectory()) return walk(full);
    const content = fs.readFileSync(full);
    total += content.length;
    if (content.length > FILE_MAX || total > SKILL_MAX) throw new Error(`skill file too large: ${path.relative(base, full)}`);
    return [{ rel: path.relative(base, full).split(path.sep).join("/"), content }];
  });
  return walk(dir);
}

export function skillMeta(dir) {
  const file = path.join(dir, "SKILL.md");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  // Una riga sola, oppure un blocco YAML ("description: >" seguito da righe rientrate).
  const field = (name) => {
    const found = new RegExp(`^${name}:[ \\t]*(.*)((?:\\n[ \\t]+.*)*)`, "m").exec(front);
    if (!found) return "";
    const block = /^[>|][-+]?$/.test(found[1].trim());
    return (block ? found[2].split("\n").map((l) => l.trim()).filter(Boolean).join(" ") : found[1].trim()).replace(/^["']|["']$/g, "");
  };
  return { name: field("name"), description: field("description") };
}

const skillDirs = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, "SKILL.md"))).map((e) => e.name) : []);

/** Tutte le skill che si possono assegnare: libreria dell'utente, team installati e responsabile tecnico. */
export function skillCatalog(home = HOME) {
  const out = new Map();
  const add = (root, source) => {
    for (const name of skillDirs(root)) {
      if (!out.has(name)) out.set(name, { name, description: skillMeta(path.join(root, name)).description.slice(0, 300), dir: path.join(root, name), source });
    }
  };
  add(skillLibrary(home), "user");
  for (const team of listTeams()) add(path.join(teamDir(team.name), "skills"), team.name);
  add(path.join(ORG_DIR, "skills"), "org");
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const agentSpec = (team, role) => {
  const spec = loadTeam(team).agents?.[role];
  if (!spec) throw new Error(`unknown agent: ${team}/${role} (see: yano team show ${team})`);
  return spec;
};

// La sorgente è il nome di una skill del catalogo, una cartella con SKILL.md o un SKILL.md.
function intoLibrary(source, home) {
  const library = skillLibrary(home);
  const isPath = source.includes("/") || source.endsWith(".md");
  if (!isPath) {
    const found = skillCatalog(home).find((s) => s.name === source);
    if (!found) throw new Error(`unknown skill: ${source} (see: yano team skill list)`);
    if (found.source !== "user") fs.cpSync(found.dir, path.join(library, source), { recursive: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() });
    return source;
  }
  const abs = path.resolve(source);
  if (!fs.existsSync(abs)) throw new Error(`skill not found: ${abs}`);
  const folder = fs.statSync(abs).isDirectory() ? abs : null;
  const file = folder ? path.join(folder, "SKILL.md") : abs;
  if (!fs.existsSync(file)) throw new Error("the folder has no SKILL.md");
  const text = fs.readFileSync(file, "utf8");
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
  const name = /^name:\s*["']?([^"'\n]+)/m.exec(front ?? "")?.[1].trim();
  if (!name || !SKILL_NAME.test(name) || !/^description:\s*\S/m.test(front)) throw new Error("SKILL.md needs a frontmatter with name (lowercase letters, digits, -) and description");
  const files = folder ? skillFiles(folder) : [{ rel: "SKILL.md", content: text }];
  if (text.length > FILE_MAX || text.includes("\0")) throw new Error("skill file too large or binary");
  const target = path.join(library, name);
  fs.rmSync(target, { recursive: true, force: true });
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(target, f.rel)), { recursive: true });
    fs.writeFileSync(path.join(target, f.rel), f.content);
  }
  return name;
}

export function addSkill({ team, role, source }, home = HOME) {
  const spec = agentSpec(team, role);
  if (!source) throw new Error("usage: yano team skill add <team> <role> <name|folder|SKILL.md>");
  const name = intoLibrary(source, home);
  if ((spec.skills ?? []).includes(name)) throw new Error(`${team}/${role} already has the skill ${name}`);
  const data = loadExtras(home);
  const entry = (data.agents[`${team}/${role}`] ??= {});
  entry.skills = [...new Set([...(entry.skills ?? []), name])];
  writeJson(extrasFile(home), data);
  return name;
}

export function removeSkill({ team, role, name }, home = HOME) {
  agentSpec(team, role);
  const data = loadExtras(home);
  const entry = data.agents[`${team}/${role}`];
  if (!entry?.skills?.includes(name)) throw new Error(`${team}/${role}: "${name}" was not added by hand (skills of the team are changed by the creator team)`);
  entry.skills = entry.skills.filter((s) => s !== name);
  writeJson(extrasFile(home), data);
}

const CLI = /^[a-z0-9][a-z0-9._+-]{0,40}$/i;
/** Un comando in più per un agente: il nome, a cosa serve e il pacchetto che lo installa nel container. */
export function addCli({ team, role, name, note = "", apt, npm }, home = HOME) {
  const spec = agentSpec(team, role);
  if (!CLI.test(name ?? "")) throw new Error("command name: letters, digits, . _ + -");
  if (spec.cli?.[name]) throw new Error(`${team}/${role} already has the command ${name}`);
  const data = loadExtras(home);
  const entry = (data.agents[`${team}/${role}`] ??= {});
  entry.cli = { ...entry.cli, [name]: { note: String(note).replace(/\s+/g, " ").slice(0, 120), ...(apt ? { apt } : {}), ...(npm ? { npm } : {}) } };
  writeJson(extrasFile(home), data);
}
export function removeCli({ team, role, name }, home = HOME) {
  const data = loadExtras(home);
  const entry = data.agents[`${team}/${role}`];
  if (!entry?.cli?.[name]) throw new Error(`${team}/${role}: "${name}" was not added by hand`);
  delete entry.cli[name];
  writeJson(extrasFile(home), data);
}
export const addedCli = (team, role, home = HOME) => loadExtras(home).agents[`${team}/${role}`]?.cli ?? {};
/** Pacchetti dei comandi aggiunti a mano agli agenti di un team: entrano nella sua immagine. */
export function extraPackages(team, home = HOME) {
  const all = Object.entries(loadExtras(home).agents).filter(([k]) => k.startsWith(`${team}/`)).flatMap(([, a]) => Object.values(a.cli ?? {}));
  const of = (k) => [...new Set(all.map((c) => c[k]).filter(Boolean))].sort();
  return { apt: of("apt"), npm: of("npm") };
}

/** Le skill aggiunte a mano che l'agente non ha già dal team e che esistono ancora in libreria. */
export function addedSkills(team, role, home = HOME) {
  const own = loadTeam(team).agents?.[role]?.skills ?? [];
  return (loadExtras(home).agents[`${team}/${role}`]?.skills ?? [])
    .filter((n) => SKILL_NAME.test(n) && !own.includes(n) && fs.existsSync(path.join(skillLibrary(home), n, "SKILL.md")));
}

const specsIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".guide.json")).sort() : []);

/** Specifiche API del team più quelle aggiunte dall'utente (che vincono), per nome del segreto. */
export function apiSpecFiles(team, home = HOME) {
  const out = new Map();
  for (const [dir, source] of [[path.join(teamDir(team), "apis"), "team"], [userApiDir(team, home), "user"]]) {
    for (const f of specsIn(dir)) out.set(f.slice(0, -5), { file: path.join(dir, f), source });
  }
  return out;
}

/**
 * Cosa aggiungere al comando di un agente che parte. `box` (container): { runDir, write(file, testo) };
 * i file vanno copiati dentro, perché l'immagine contiene solo il team.
 */
export async function launchExtras(team, role, box = null, home = HOME) {
  const extraSkills = [];
  for (const name of addedSkills(team, role, home)) {
    const dir = path.join(skillLibrary(home), name);
    if (!box) {
      extraSkills.push(dir);
      continue;
    }
    const dest = path.posix.join(box.runDir, "skills", `${team}-${role}`, name);
    for (const f of skillFiles(dir)) await box.write(path.posix.join(dest, f.rel), f.content);
    extraSkills.push(dest);
  }
  let apiDirAt;
  const specs = apiSpecFiles(team, home);
  // La guida dell'analisi sta sempre fuori dal team, anche per una specifica che è nel team.
  const guides = new Map([...specs.keys()].map((n) => [n, path.join(userApiDir(team, home), `${n}.guide.json`)]).filter(([, f]) => fs.existsSync(f)));
  if (guides.size || [...specs.values()].some((s) => s.source === "user")) {
    apiDirAt = box ? path.posix.join(box.runDir, "apis", team) : path.join(home, "apis-run", team);
    if (!box) fs.rmSync(apiDirAt, { recursive: true, force: true });
    for (const [name, { file }] of [...specs, ...[...guides].map(([n, f]) => [`${n}.guide`, { file: f }])]) {
      const content = fs.readFileSync(file, "utf8");
      if (box) await box.write(path.posix.join(apiDirAt, `${name}.json`), content);
      else {
        fs.mkdirSync(apiDirAt, { recursive: true });
        fs.writeFileSync(path.join(apiDirAt, `${name}.json`), content);
      }
    }
  }
  return { ...(extraSkills.length ? { extraSkills } : {}), ...(apiDirAt ? { apiDirAt } : {}) };
}
