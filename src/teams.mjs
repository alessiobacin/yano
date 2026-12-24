// Team come pacchetti autonomi: importazione, confronto con l'origine, rimozione. Solo codice, nessun LLM.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, OUTSIDE_TEAMS, ROOT, canonicalTeam, isOverride, readJson, writeJson, modelRuleErrors, loadLevels, resolveTeam } from "./config.mjs";
import { dockerfileFor, isAgentFile, isPackFile, unpack, validateAgent } from "./pack.mjs";

const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
// Diventano estensioni di pi in yano; run-playbook è il motore stesso.
const EXTENSION_SKILLS = ["caveman", "ponytail"];
const DROPPED_SKILLS = ["run-playbook", ...EXTENSION_SKILLS];

// --- Sorgenti ---
function unzip(file, work) {
  const dir = fs.mkdtempSync(path.join(work, "zip-"));
  execFileSync("unzip", ["-q", file, "-d", dir], { stdio: ["ignore", "ignore", "pipe"] });
  return dir;
}

// Pacchetto Paperclip (zip o cartella con pack.json), team di yano (cartella con team.json),
// oppure una cartella che ne contiene diversi.
function inspect(entry, work) {
  const stat = fs.statSync(entry);
  if (stat.isFile() && isPackFile(entry)) {
    const dir = unpack(entry, fs.mkdtempSync(path.join(work, "file-")));
    const team = readJson(path.join(dir, "team.json"));
    return { name: team.name, kind: "yano-file", dir, description: team.description, agents: Object.keys(team.agents).length };
  }
  if (stat.isFile() && isAgentFile(entry)) {
    const pkg = readJson(entry);
    return { name: pkg.role, kind: "yano-agent", dir: entry, description: pkg.description ?? "", agents: 1 };
  }
  if (stat.isFile()) {
    if (!entry.endsWith(".zip")) return null;
    const dir = unzip(entry, work);
    return fs.existsSync(path.join(dir, "pack.json")) ? paperclip(dir, path.basename(entry, ".zip")) : null;
  }
  if (fs.existsSync(path.join(entry, "pack.json"))) return paperclip(entry, path.basename(entry));
  if (fs.existsSync(path.join(entry, "team.json"))) {
    const team = readJson(path.join(entry, "team.json"));
    return { name: slug(team.name), kind: "yano", dir: entry, description: team.description ?? "", agents: Object.keys(team.agents).length };
  }
  return null;
}

function paperclip(dir, base) {
  const pack = readJson(path.join(dir, "pack.json"));
  if (pack.format !== "agents-workflows-pack/v1") return null;
  return { name: slug(base), kind: "paperclip", dir, description: pack.description ?? pack.name ?? "", agents: pack.agents?.length ?? 0 };
}

const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-src-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

export function readSource(source, work = scratch()) {
  const abs = path.resolve(source);
  if (!fs.existsSync(abs)) throw new Error(`source not found: ${abs}`);
  const one = inspect(abs, work);
  const found = one ? [{ ...one, source: abs }] : fs.statSync(abs).isDirectory()
    ? fs.readdirSync(abs).sort().map((f) => {
        try {
          const p = inspect(path.join(abs, f), work);
          return p && { ...p, source: path.join(abs, f) };
        } catch { return null; }
      }).filter(Boolean)
    : [];
  if (!found.length) throw new Error(`no team in ${abs} (.yano-team.json files, Paperclip .zip packages or folders with team.json are needed)`);
  return found;
}

// Nomi delle variabili che servirebbero ai team di una sorgente, senza installarli.
export function variablesOfSource(source) {
  return readSource(source).map((p) => {
    if (p.kind === "yano") return { ...readJson(path.join(p.dir, "team.json")), name: p.name };
    const agents = readJson(path.join(p.dir, "pack.json")).agents ?? [];
    const needs = agents.flatMap((a) => (a.mcp ?? []).flatMap((m) => m.envKeys ?? []));
    return { name: p.name, variables: [...new Set(needs)].map((name) => ({ name })) };
  });
}

// --- Conversione da Paperclip ---
const section = (text, title) => {
  const lines = String(text).split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${title}`.toLowerCase());
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
};
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
// I testi segnaposto non dicono nulla: non si caricano nel modello.
const filled = (text) => {
  const body = text.replace(/^#.*$/gm, "").trim();
  return body && !/^Describe here|^Stable facts worth keeping/.test(body) ? body : "";
};

function promptFor(agent, dir, label, hasProcedures) {
  const entry = read(path.join(dir, "AGENTS.md"));
  const role = read(path.join(dir, "ROLE.md"));
  const parts = [
    `Sei ${agent.title ?? agent.name} nel team "${label}" di yano.`,
    `Il brief del task è già stato concordato con {{owner}}: nelle istruzioni qui sotto "Owner" e "Board" indicano questa persona. Se serve un'approvazione o un dato che nel brief non c'è, consegna con verdict "needs_user" scrivendo la domanda. Non inventare approvazioni.`,
    "Skill e procedure possono citare Paperclip: qui non esiste. Task, approvazioni, passaggi e consegne passano solo dal brief e dalla consegna di yano.",
  ];
  const add = (title, body) => body && parts.push(`## ${title}\n${body}`);
  add("Role", section(entry, "Role contract").split("\n").filter((l) => !/^Reports to:/.test(l)).join("\n").trim());
  add("Principles", section(role, "Principles"));
  add("Boundaries", section(entry, "Boundaries"));
  add("Company", filled(read(path.join(dir, "COMPANY.md"))));
  add("Business", filled(read(path.join(dir, "BUSINESS.md"))));
  add("Notes", filled(section(role, "Reference notes")));
  if (hasProcedures) add("Procedure", `Le procedure del tuo ruolo sono nella skill "procedure-${agent.key}": caricala quando l'incarico corrisponde.`);
  return parts.join("\n\n") + "\n";
}

function procedureSkill(agent, dir) {
  const folder = path.join(dir, "PLAYBOOKS");
  if (!fs.existsSync(folder)) return null;
  const files = fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name).sort();
  if (!files.length) return null;
  const texts = files.map((f) => read(path.join(folder, f)).split(/\n\n+/).filter((p) => !/run-playbook|run register/.test(p)).join("\n\n").replace(/^# /gm, "## ").trim());
  const titles = texts.map((t) => /^## (?:Playbook: )?(.+)$/m.exec(t)?.[1]).filter(Boolean);
  return `---\nname: procedure-${agent.key}\ndescription: ${JSON.stringify(`Checklist operative di ${agent.title ?? agent.name}: ${titles.join(", ")}`.slice(0, 900))}\n---\n\n${texts.join("\n\n")}\n`;
}

// I collegamenti simbolici di un pacchetto potrebbero portare dentro file del Mac.
const copyTree = (from, to) => fs.cpSync(from, to, { recursive: true, filter: (src) => !fs.lstatSync(src).isSymbolicLink() && path.basename(src) !== ".DS_Store" });

function workflowPlaybook(flow, { id, coordinator, reviewerFor, roles, notes }) {
  const steps = [];
  let previous = [];
  for (const stage of flow.stages) {
    const ids = [];
    for (const s of stage.steps) {
      const stepId = slug(s.id) === "merge" || !slug(s.id) ? `s${steps.length + 1}` : slug(s.id);
      let role = slug(s.role);
      if (!roles.includes(role)) {
        notes.push(`"${flow.title}": il ruolo ${s.role} non è nel pacchetto, il passo va a ${coordinator}`);
        role = coordinator;
      }
      const wanted = s.reviewBy && slug(s.reviewBy);
      const review = wanted && wanted !== role && roles.includes(wanted) ? wanted : reviewerFor(role);
      steps.push({
        id: stepId, title: s.title, role, review, limitMin: 20,
        ...(s.optional ? { optional: true } : {}),
        ...(previous.length ? { needs: previous } : {}),
        goal: `${s.title}. Fatto quando: ${s.doneWhen}\nI risultati vanno in file nella cartella di lavoro (documenti in consegne/, oppure i file del progetto se il lavoro è sul codice).`,
        reviewGoal: `Verifica rispetto a: ${s.doneWhen} Boccia solo problemi concreti.`,
      });
      ids.push(stepId);
    }
    previous = ids;
  }
  if (steps.some((s) => s.optional) && steps[0] && !steps[0].optional) steps[0].allowSkip = true;
  steps.push({ id: "merge", type: "merge", needs: previous, review: reviewerFor(coordinator) });
  return { name: id, title: flow.title, description: flow.useWhen ?? "", maxRounds: Math.min(flow.teamRounds ?? 3, 5), escalateTo: coordinator, taskLimitMin: 120, steps };
}

/**
 * Chi controlla deve avere un modello diverso da chi ha fatto: ai tempi dei modelli scritti nel team
 * questa era una colorazione del grafo; ora il team dichiara il livello (contratto v32) e la
 * colorazione la fa `resolveTeam`. Qui resta il controllo: se i livelli non bastano, il team non nasce.
 */
export function assignLevels(roles, playbooks, levels = loadLevels()) {
  const declared = Object.fromEntries(roles.map((role) => [role, { level: playbooks.some((p) => p.escalateTo === role) ? "manager" : "worker" }]));
  const team = { name: "bozza", agents: declared, advisor: { maxPerStep: 2, maxPerTask: 5 } };
  for (const p of playbooks) {
    const errors = modelRuleErrors(resolveTeam(team, p, levels), p);
    if (errors.length) throw new Error(errors.join("; "));
  }
  return declared;
}

function convertPaperclip(pkg, out, { name, dockerfile }) {
  const pack = readJson(path.join(pkg.dir, "pack.json"));
  const notes = [];
  const label = String(pack.name ?? name).replace(/^[^—]*—\s*/, "").trim().toLowerCase() || name;
  const agents = {};
  const mcpAvailable = {};
  const extensions = new Set(["caveman"]);
  const copied = new Set();
  const keys = new Set();
  for (const a of pack.agents ?? []) {
    const key = slug(a.key ?? a.name);
    if (!NAME.test(key) || keys.has(key)) throw new Error(`invalid or duplicate role in the package: ${a.key}`);
    keys.add(key);
    const dir = path.resolve(pkg.dir, a.dir ?? `agents/${key}`);
    if (!dir.startsWith(path.resolve(pkg.dir) + path.sep)) throw new Error(`path outside the package: ${a.dir}`);
    const skills = [];
    for (const raw of a.skills ?? []) {
      if (raw === "ponytail") extensions.add("ponytail");
      if (DROPPED_SKILLS.includes(raw)) continue;
      const skill = slug(raw);
      const from = path.join(pkg.dir, "skills", raw);
      if (skill !== raw || !fs.existsSync(path.join(from, "SKILL.md"))) {
        notes.push(`${key}: skill "${raw}" not present in the package`);
        continue;
      }
      if (!copied.has(skill)) copyTree(from, path.join(out, "skills", skill));
      copied.add(skill);
      skills.push(skill);
    }
    const procedures = procedureSkill({ ...a, key }, dir);
    if (procedures) {
      fs.mkdirSync(path.join(out, "skills", `procedure-${key}`), { recursive: true });
      fs.writeFileSync(path.join(out, "skills", `procedure-${key}`, "SKILL.md"), procedures);
      skills.push(`procedure-${key}`);
    }
    fs.mkdirSync(path.join(out, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(out, "prompts", `${key}.md`), promptFor({ ...a, key }, dir, label, !!procedures));
    // Gli MCP restano spenti: eseguono codice di terzi e spesso vogliono credenziali.
    for (const m of a.mcp ?? []) {
      const server = slug(m.name);
      mcpAvailable[server] ??= {
        config: m.command ? { command: m.command, args: m.args ?? [], ...(m.envKeys?.length ? { env: Object.fromEntries(m.envKeys.map((k) => [k, `\${${k}}`])) } : {}), exposure: "deferred" } : { url: m.remoteUrl, exposure: "deferred" },
        needs: m.envKeys ?? [],
        roles: [],
      };
      mcpAvailable[server].roles.push(key);
    }
    agents[key] = { prompt: `${key}.md`, skills, cli: { git: "storia e stato dei file", rg: "ricerca nei file" }, mcp: {} };
  }
  if (!Object.keys(agents).length) throw new Error("the package has no agents");
  const declared = pack.coordinator && slug(pack.coordinator);
  const coordinator = agents[declared] ? declared : slug(((pack.agents ?? []).find((a) => !a.reportsTo) ?? pack.agents[0]).key);
  if (Object.keys(agents).length === 1) {
    agents["yano-reviewer"] = { prompt: "yano-reviewer.md", skills: [], cli: { git: "vedere le differenze", rg: "ricerca nei file" }, mcp: {}, excludeTools: ["edit", "write"] };
    fs.writeFileSync(path.join(out, "prompts", "yano-reviewer.md"), "Controlli il lavoro di un altro agente rispetto al brief e ai criteri indicati. Non modifichi nulla. Boccia solo problemi concreti, con la prova.\n");
    notes.push("the team has a single role: a reviewer added (yano-reviewer)");
  }
  const roles = Object.keys(agents);
  const reviewerFor = (role) => (role !== coordinator ? coordinator : roles.find((r) => r !== coordinator && /qa|review|critic|audit/.test(r)) ?? roles.find((r) => r !== coordinator));
  const used = new Set();
  const playbooks = (pack.workflows ?? []).filter((f) => f.stages?.length).map((flow) => {
    let id = slug(String(flow.id ?? flow.title).replace(new RegExp(`^${pkg.name}-`), "")) || "flusso";
    while (used.has(id)) id = `${id}-2`;
    used.add(id);
    return workflowPlaybook(flow, { id, coordinator, reviewerFor, roles, notes });
  });
  if (!playbooks.length) {
    playbooks.push({ name: "incarico", title: "Incarico", description: "Lavoro singolo svolto dal responsabile e controllato da un altro agente", maxRounds: 3, escalateTo: coordinator, taskLimitMin: 90, steps: [
      { id: "lavoro", role: coordinator, review: reviewerFor(coordinator), limitMin: 30, goal: "Svolgi il brief. I risultati vanno in file nella cartella di lavoro (documenti in consegne/).", reviewGoal: "Verifica che il brief sia soddisfatto. Boccia solo problemi concreti." },
      { id: "merge", type: "merge", needs: ["lavoro"], review: reviewerFor(coordinator) },
    ] });
    notes.push("the package has no workflows: a simple playbook was created");
  }
  const levels = assignLevels(roles, playbooks);
  for (const role of roles) agents[role].level = levels[role].level;
  for (const p of playbooks) writeJson(path.join(out, "playbooks", `${p.name}.json`), p);
  const team = {
    name, label, description: pack.description ?? label,
    playbook: playbooks[0].name, playbooks: playbooks.map((p) => p.name),
    workspace: "documents", onDemand: true, container: { cpus: 2, memory: "4g" },
    extensions: [...extensions], agents, mcpAvailable,
    // L'advisor non si scrive: vale il livello di chi installa, salvo eccezione dichiarata.
    advisor: { maxPerStep: 2, maxPerTask: 5 },
  };
  writeJson(path.join(out, "team.json"), team);
  fs.writeFileSync(path.join(out, "Dockerfile"), dockerfile);
  const mentions = [...copied].filter((s) => /paperclip/i.test(read(path.join(out, "skills", s, "SKILL.md"))));
  if (mentions.length) notes.push(`skills that still mention Paperclip, to review: ${mentions.join(", ")}`);
  if (Object.keys(mcpAvailable).length) notes.push(`server MCP importati ma spenti: ${Object.keys(mcpAvailable).join(", ")} (yano team enable ${name} <mcp>)`);
  for (const p of playbooks) for (const e of modelRuleErrors(resolveTeam(team, p), p)) notes.push(`ATTENZIONE ${e}`);
  return notes;
}

// Cosa arriva nell'immagine, in una riga: lo leggono l'anteprima del team e quella dell'agente.
const describeDeps = (dependencies) => [
  ...(dependencies?.apt ?? []).map((p) => `apt ${p}`),
  ...(dependencies?.rust ? [`rust ${dependencies.rust} (rustfmt, clippy)`] : []),
  ...(dependencies?.npm ?? []).map((p) => `npm ${p}`),
].join(", ") || "nessuno oltre alla base";

// Cosa si porta dentro un team: da mostrare prima di installarlo.
export function describe(pkg) {
  const team = readJson(path.join(pkg.dir, "team.json"));
  const mcp = new Map();
  for (const a of Object.values(team.agents)) for (const [n, m] of Object.entries(a.mcp ?? {})) mcp.set(n, m.url ?? [m.command, ...(m.args ?? [])].join(" "));
  return [
    `${team.name}: ${team.description}`,
    `  agents: ${Object.entries(team.agents).map(([r, a]) => `${r} (${a.model ? a.model : `level ${a.level ?? "inferred"}`})`).join(", ")}`,
    `  packages in the container: ${describeDeps(team.dependencies)}`,
    `  MCP servers: ${[...mcp].map(([n, c]) => `${n} → ${c}`).join("; ") || "none"}`,
    `  variables: ${(team.variables ?? []).map((v) => `${v.name}${v.required ? " (required)" : ""}`).join(", ") || "none"}`,
  ].join("\n");
}

// Un agente: cosa porterebbe nel team, da mostrare e confermare prima di scrivere.
export function describeAgent(pkg) {
  const mcp = new Map();
  for (const [n, m] of Object.entries(pkg.agent?.mcp ?? {})) mcp.set(n, m.url ?? [m.command, ...(m.args ?? [])].join(" "));
  return [
    `${pkg.role}: ${pkg.description ?? ""}`,
    `  model: ${pkg.agent?.model ?? `level ${pkg.agent?.level ?? "inferred"}`}`,
    `  packages in the container: ${describeDeps(pkg.dependencies)}`,
    `  MCP servers: ${[...mcp].map(([n, c]) => `${n} → ${c}`).join("; ") || "none"}`,
    `  variables: ${(pkg.variables ?? []).map((v) => v.name).join(", ") || "none"}`,
    `  extensions: ${(pkg.extensions ?? []).join(", ") || "none"}`,
  ].join("\n");
}

// --- Installazione, confronto, rimozione ---
const teamsDir = (root) => path.join(root, "teams");
// Un team sta nella repo o fuori: si cerca in tutte e due, con l'alias del vecchio nome.
export const installed = (name, root = ROOT) => {
  if (!NAME.test(name ?? "")) throw new Error(`invalid team name: ${name}`);
  const local = path.join(OUTSIDE_TEAMS, canonicalTeam(name));
  if (isOverride(local)) return local;
  const dir = [teamsDir(root), OUTSIDE_TEAMS].map((d) => path.join(d, canonicalTeam(name))).find((d) => fs.existsSync(path.join(d, "team.json")));
  if (!dir) throw new Error(`unknown team: ${name}`);
  return dir;
};

function files(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.name === ".DS_Store" || e.isSymbolicLink()) return [];
    return e.isDirectory() ? files(full, base) : [path.relative(base, full)];
  }).sort();
}
function digest(dir, file) {
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) return null;
  let content = fs.readFileSync(full);
  // L'origine sta dentro team.json: non deve contare come differenza.
  if (file === "team.json") {
    const { origin, ...team } = JSON.parse(content);
    content = JSON.stringify(team);
  }
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

const genericDockerfile = (root) => read(path.join(root, "teams", "base.Dockerfile"));

// Ogni team importato risponde al responsabile tecnico (CTO): `reportsTo: null` nel pacchetto lo esclude.
function reportToDirector(out) {
  const file = path.join(out, "team.json");
  const team = readJson(file);
  if (team.reportsTo === undefined) writeJson(file, { ...team, reportsTo: "cto" });
}

function build(pkg, out, name, root) {
  if (pkg.kind === "paperclip") {
    const notes = convertPaperclip(pkg, out, { name, dockerfile: genericDockerfile(root) });
    reportToDirector(out);
    return notes;
  }
  copyTree(pkg.dir, out);
  const team = readJson(path.join(out, "team.json"));
  delete team.origin;
  // Un team arrivato in un file gira sempre in container, mai sul Mac.
  if (pkg.kind === "yano-file") {
    delete team.remote;
    team.onDemand = true;
    team.container = { cpus: Math.min(Number(team.container?.cpus) || 2, 6), memory: /^[1-8]g$/.test(team.container?.memory) ? team.container.memory : "4g" };
  }
  writeJson(path.join(out, "team.json"), { ...team, name });
  reportToDirector(out);
  if (pkg.kind === "yano-file" || !fs.existsSync(path.join(out, "Dockerfile"))) fs.writeFileSync(path.join(out, "Dockerfile"), dockerfileFor(team.dependencies, genericDockerfile(root)));
  return [];
}

// I team importati sono dati tuoi: git di yano li ignora. In un worktree `.git` è un file: niente
// `info/exclude` e niente errore (prima `mkdir` su `.git/info` faceva fallire l'import).
function exclude(name, root) {
  const gitDir = path.join(root, ".git");
  let st = null;
  try { st = fs.statSync(gitDir); } catch { return; }
  if (!st.isDirectory()) return;
  const file = path.join(gitDir, "info", "exclude");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = `/teams/${name}/`;
  if (!read(file).split("\n").includes(line)) fs.appendFileSync(file, `\n${line}\n`);
}

export function importTeam(pkg, { as, root = ROOT, outside = false } = {}) {
  const name = canonicalTeam(as ?? pkg.name);
  if (!NAME.test(name)) throw new Error(`invalid team name: ${name}`);
  if ([teamsDir(root), OUTSIDE_TEAMS].some((d) => fs.existsSync(path.join(d, name)))) throw new Error(`team ${name} already exists (yano team diff ${name}; to apply a new version: yano team apply <file>, or import it under another name: --as)`);
  // Fuori dalla repo: niente git di yano da aggiornare.
  const dir = path.join(outside ? OUTSIDE_TEAMS : teamsDir(root), name);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-team-"));
  try {
    const notes = build(pkg, tmp, name, root);
    const team = readJson(path.join(tmp, "team.json"));
    team.origin = { source: pkg.source, kind: pkg.kind, pack: pkg.name, importedAt: new Date().toISOString(), files: Object.fromEntries(files(tmp).map((f) => [f, digest(tmp, f)])) };
    writeJson(path.join(tmp, "team.json"), team);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.cpSync(tmp, dir, { recursive: true });
    if (!outside) exclude(name, root);
    return { name, agents: Object.keys(team.agents), playbooks: team.playbooks ?? [team.playbook], notes };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Un agente si aggiunge a un team esistente: solo la sua voce e i suoi file, mai sovrascritture.
export function importAgent(pkg, { into, check = false, root = ROOT } = {}) {
  if (!into) throw new Error("an agent needs --into <team>");
  const errors = validateAgent(pkg);
  if (errors.length) throw new Error(`invalid package:\n- ${errors.join("\n- ")}`);
  const dir = installed(into, root);
  const team = readJson(path.join(dir, "team.json"));
  if (team.agents?.[pkg.role]) throw new Error(`team ${into} already has the role ${pkg.role} (no file written)`);
  const written = Object.keys(pkg.files ?? {});
  for (const f of written) if (fs.existsSync(path.join(dir, f))) throw new Error(`${f} already exists in team ${into} (no file written)`);
  const union = (a = [], b = []) => [...new Set([...a, ...b])];
  const variables = (pkg.variables ?? []).filter((v) => !(team.variables ?? []).some((x) => x.name === v.name));
  const plan = `piano: +ruolo ${pkg.role}, +${written.length} file${variables.length ? `, +variabili ${variables.map((v) => v.name).join(",")}` : ""} (niente scritto)`;
  if (check) return { role: pkg.role, files: written, variables: variables.map((v) => v.name), plan };
  for (const [f, content] of Object.entries(pkg.files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  }
  writeJson(path.join(dir, "team.json"), {
    ...team,
    agents: { ...team.agents, [pkg.role]: pkg.agent },
    ...(variables.length ? { variables: [...(team.variables ?? []), ...variables] } : {}),
    // Anche il rust chiesto dall'agente arriva nel team: se no la sua immagine non lo avrebbe.
    ...(pkg.dependencies ? { dependencies: { ...team.dependencies, apt: union(team.dependencies?.apt, pkg.dependencies.apt), npm: union(team.dependencies?.npm, pkg.dependencies.npm), ...(pkg.dependencies.rust && pkg.dependencies.rust !== team.dependencies?.rust ? { rust: pkg.dependencies.rust } : {}) } } : {}),
    ...(pkg.extensions?.length ? { extensions: union(team.extensions, pkg.extensions) } : {}),
  });
  return { role: pkg.role, files: written, variables: variables.map((v) => v.name), plan };
}

function origin(name, root) {
  const dir = installed(name, root);
  const team = readJson(path.join(dir, "team.json"));
  if (!team.origin) throw new Error(`team ${name} was not imported: it has no origin to compare with`);
  return { dir, team, origin: team.origin };
}

// Rigenera il team dalla sorgente in una cartella temporanea.
function fresh(name, from, root) {
  if (!fs.existsSync(from.source)) return null;
  const pkg = readSource(from.source).find((p) => p.name === from.pack);
  if (!pkg) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-diff-"));
  build(pkg, tmp, name, root);
  return tmp;
}

export function diffTeam(name, { root = ROOT } = {}) {
  const { dir, origin: from } = origin(name, root);
  const source = fresh(name, from, root);
  const all = [...new Set([...Object.keys(from.files), ...files(dir), ...(source ? files(source) : [])])].sort();
  const changes = [];
  for (const file of all) {
    const base = from.files[file] ?? null;
    const mine = digest(dir, file);
    const theirs = source ? digest(source, file) : base;
    if (mine === theirs) continue;
    const local = mine !== base;
    const upstream = theirs !== base;
    if (local || upstream) changes.push({ file, change: local && upstream ? "entrambi" : local ? "tuo" : "origine" });
  }
  if (source) fs.rmSync(source, { recursive: true, force: true });
  return { source: from.source, available: !!source, importedAt: from.importedAt, changes };
}

// Riprende dall'origine solo i file indicati: aggiornare è sempre una scelta.
export function updateTeam(name, wanted, { root = ROOT } = {}) {
  const { dir, origin: from } = origin(name, root);
  const source = fresh(name, from, root);
  if (!source) throw new Error(`the source is no longer available: ${from.source}`);
  try {
    for (const file of wanted) {
      if (file === "team.json") throw new Error("team.json holds your choices (models, MCP): edit it by hand or import the team again");
      if (!files(source).includes(file)) throw new Error(`${file} is not in the origin`);
    }
    const team = readJson(path.join(dir, "team.json"));
    for (const file of wanted) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(path.join(source, file), path.join(dir, file));
      team.origin.files[file] = digest(dir, file);
    }
    writeJson(path.join(dir, "team.json"), team);
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
  }
}

export function removeTeam(name, { root = ROOT, home = HOME } = {}) {
  const { dir } = origin(name, root);
  const tasks = path.join(home, "tasks");
  const open = fs.existsSync(tasks) ? fs.readdirSync(tasks).map((f) => readJson(path.join(tasks, f))).filter((t) => t.team === name && t.status === "running") : [];
  if (open.length) throw new Error(`the team has open tasks (${open.map((t) => t.id).join(", ")}): first yano close`);
  fs.rmSync(dir, { recursive: true });
}

export function enableMcp(name, server, secretsFor, { root = ROOT } = {}) {
  const dir = installed(name, root);
  const team = readJson(path.join(dir, "team.json"));
  const entry = team.mcpAvailable?.[server];
  if (!entry) throw new Error(`team ${name} has no available MCP "${server}" (${Object.keys(team.mcpAvailable ?? {}).join(", ") || "none"})`);
  if (entry.config.command && entry.config.command !== "npx" && entry.config.command !== "node") throw new Error(`"${entry.config.command}" is not in the team image: add it first to teams/${name}/Dockerfile and to team.json`);
  const missing = entry.needs.filter((k) => !(k in secretsFor(name)));
  if (missing.length) throw new Error(`missing secrets: ${missing.map((k) => `yano env set ${k}`).join("; ")}`);
  for (const role of entry.roles) team.agents[role].mcp[server] = entry.config;
  writeJson(path.join(dir, "team.json"), team);
  return entry.roles;
}
