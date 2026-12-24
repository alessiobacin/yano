// Vista e gestione dei team per la CLI e per Yano Studio: solo codice, nessun LLM.
// La composizione di un team (ruoli, flussi, capi) la cambia il creator; qui si guarda, si esporta,
// si installa ciò che il creator ha consegnato e si torna indietro.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECTOR, HOME, OUTSIDE_TEAMS, REPO_TEAMS, ROOT, agentDirOf, canonicalTeam, existsTeam, isOverride, listTeams, loadLevels, loadTeam, readJson, resolveTeam, teamDir, writeJson } from "./config.mjs";
import * as mcpManage from "./mcpmanage.mjs";
import { AGENT_FORMAT, FORMAT, dockerfileFor, pack, unpack } from "./pack.mjs";
import { dropShipped, fillShipped } from "./shipped.mjs";
import { addedSkills, apiSpecFiles, skillLibrary, skillMeta } from "./teamextras.mjs";
import * as vault from "./vault.mjs";

export const CREATOR = "team-and-agent-builder";
const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const PACKED_DIRS = ["prompts", "skills", "playbooks"];
const CLOSED = new Set(["done", "cancelled", "review_pending", "failed"]);
const workRoot = () => process.env.YANO_WORK || path.join(os.homedir(), "yano-work");
export const proposalsDir = () => path.join(workRoot(), CREATOR, "consegne");

const rawTeam = (name) => {
  if (!NAME.test(name ?? "") || !existsTeam(name)) throw new Error(`unknown team: ${name}`);
  return readJson(path.join(teamDir(name), "team.json"));
};
const insideRepo = (dir) => dir.startsWith(REPO_TEAMS + path.sep);

export function kindOf(name) {
  const dir = teamDir(name);
  if (isOverride(dir)) return "custom";
  if (insideRepo(dir)) return "base";
  return rawTeam(name).origin ? "imported" : "local";
}

const playbookNames = (team) => [...new Set((team.playbooks ?? [team.playbook]).filter(Boolean))];
const playbookFile = (team, p) => {
  const own = path.join(teamDir(team), "playbooks", `${p}.json`);
  return fs.existsSync(own) ? own : path.join(ROOT, "playbooks", `${p}.json`);
};

export function overview() {
  return listTeams().map((t) => ({
    name: t.name,
    label: t.label ?? t.name,
    description: t.description ?? "",
    kind: kindOf(t.name),
    agents: Object.keys(t.agents ?? {}).length,
    playbooks: playbookNames(t),
    removable: Boolean(rawTeam(t.name).origin),
  }));
}

const grantedSecrets = () => {
  try {
    return vault.loadPolicy(vault.dir).agents ?? {};
  } catch {
    return {};
  }
};
const apiOperations = (file) => {
  try {
    return Object.values(readJson(file).paths ?? {}).reduce((n, methods) => n + Object.keys(methods).filter((m) => /^(get|post|put|patch|delete|head)$/i.test(m)).length, 0);
  } catch {
    return 0;
  }
};

/** Un team com'è davvero: capi, modelli, skill, MCP, segreti concessi e flussi. */
export function detail(name, { home = HOME } = {}) {
  const team = loadTeam(name);
  const raw = rawTeam(name);
  const levels = loadLevels();
  const director = raw.reportsTo === DIRECTOR;
  const playbooks = playbookNames(team).map((p) => readJson(playbookFile(name, p))).map((p) => (director ? { ...p, escalateTo: DIRECTOR } : p));
  const models = new Map();
  for (const p of playbooks) {
    try {
      for (const [role, a] of Object.entries(resolveTeam(team, p, levels).agents)) if (!models.has(role)) models.set(role, a.model);
    } catch {
      // livelli incompleti: il modello resta sconosciuto, il resto si mostra
    }
  }
  const lead = playbooks[0]?.escalateTo ?? null;
  const overlay = mcpManage.loadOverlay(home);
  const grants = grantedSecrets();
  const agents = Object.entries(team.agents ?? {}).map(([role, a]) => {
    const isDirector = director && role === DIRECTOR;
    const own = overlay.agents[`${name}/${role}`]?.servers ?? {};
    const added = addedSkills(name, role, home);
    const skillsDir = path.join(agentDirOf(name, role), "skills");
    const fallbackBoss = director ? DIRECTOR : role === lead ? null : lead;
    return {
      role,
      director: isDirector,
      boss: isDirector ? null : (a.reportsTo ?? fallbackBoss),
      level: a.level ?? null,
      model: models.get(role) ?? a.model ?? null,
      modelExplicit: Boolean(a.model),
      skills: [
        ...(a.skills ?? []).map((s) => ({ name: s, description: skillMeta(path.join(skillsDir, s)).description, added: false })),
        ...added.map((s) => ({ name: s, description: skillMeta(path.join(skillLibrary(home), s)).description, added: true })),
      ],
      mcp: mcpManage.servers({ team: name, role }, home).map((s) => ({
        name: s.name,
        target: s.target,
        added: Boolean(own[s.name]),
        keys: s.keys.filter((k) => !k.engine).map((k) => ({ name: k.name, set: k.set })),
      })),
      cli: Object.keys(a.cli ?? {}),
      secrets: grants[`${name}/${role}`]?.secrets ?? [],
    };
  });
  const step = (s) => ({ id: s.id, title: s.title ?? null, type: s.type ?? s.kind ?? "work", role: s.role ?? null, review: s.review ?? null, needs: s.needs ?? [], optional: Boolean(s.optional) });
  return {
    name,
    label: team.label ?? name,
    description: team.description ?? "",
    kind: kindOf(name),
    removable: Boolean(raw.origin),
    reportsTo: raw.reportsTo ?? null,
    lead,
    agents,
    apis: [...apiSpecFiles(name, home)].map(([secret, { file, source }]) => ({ secret, source, operations: apiOperations(file) })),
    playbooks: playbooks.map((p) => ({ name: p.name, title: p.title ?? p.name, description: p.description ?? "", lead: p.escalateTo ?? null, steps: p.steps.map(step) })),
  };
}

const copyFiles = (from, to) => fs.cpSync(from, to, { recursive: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() && path.basename(f) !== ".DS_Store" });

/**
 * La definizione di un team in una cartella autonoma (anche i playbook comuni che usa). Con `extras`
 * ci finiscono pure le aggiunte a mano: serve a esportare la stessa configurazione altrove.
 */
export function snapshot(name, dest, { extras = false, home = HOME } = {}) {
  const dir = teamDir(name);
  const team = rawTeam(name);
  const { origin, override, ...clean } = team;
  fs.mkdirSync(dest, { recursive: true });
  for (const sub of PACKED_DIRS) if (fs.existsSync(path.join(dir, sub))) copyFiles(path.join(dir, sub), path.join(dest, sub));
  if (fs.existsSync(path.join(dir, "README.md"))) fs.copyFileSync(path.join(dir, "README.md"), path.join(dest, "README.md"));
  for (const p of playbookNames(team)) {
    const to = path.join(dest, "playbooks", `${p}.json`);
    if (!fs.existsSync(to)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(playbookFile(name, p), to);
    }
  }
  if (extras) {
    const overlay = mcpManage.loadOverlay(home);
    for (const [role, a] of Object.entries(clean.agents)) {
      for (const skill of addedSkills(name, role, home)) {
        copyFiles(path.join(skillLibrary(home), skill), path.join(dest, "skills", skill));
        a.skills = [...(a.skills ?? []), skill];
      }
      if (overlay.agents[`${name}/${role}`]?.servers) a.mcp = mcpManage.applyOverlay(a, name, role, overlay).mcp;
    }
  }
  writeJson(path.join(dest, "team.json"), clean);
  dropShipped(dest);
  return dest;
}

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "yano-team-"));
const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true });

export function exportTeam(name, out, { home = HOME } = {}) {
  const tmp = scratch();
  try {
    snapshot(name, tmp, { extras: true, home });
    return pack(tmp, out ?? `${name}.yano-team.json`);
  } finally {
    remove(tmp);
  }
}

const listFiles = (dir, base = dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []).flatMap((e) => {
  const full = path.join(dir, e.name);
  return e.isDirectory() ? listFiles(full, base) : [path.relative(base, full).split(path.sep).join("/")];
});
const sortKeys = (v) => {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
};
const canonicalText = (file, rel) => {
  const text = fs.readFileSync(file, "utf8");
  if (!rel.endsWith(".json")) return text;
  const { origin, override, ...value } = JSON.parse(text);
  return JSON.stringify(sortKeys(value));
};

const readPackage = (file) => {
  const bundle = readJson(path.resolve(file));
  if (bundle.format !== FORMAT && bundle.format !== AGENT_FORMAT) throw new Error(`package not recognized (${FORMAT} or ${AGENT_FORMAT} is required)`);
  return bundle;
};

/** Cosa cambierebbe installando il pacchetto su un team che esiste già: senza scrivere nulla. */
export function planApply(file) {
  const bundle = readPackage(file);
  if (bundle.format !== FORMAT) throw new Error("this is a single agent: yano team import <file> --into <team>");
  const tmp = scratch();
  try {
    const next = path.join(tmp, "next");
    unpack(path.resolve(file), next);
    const team = readJson(path.join(next, "team.json"));
    dropShipped(next);
    const name = canonicalTeam(team.name);
    if (!existsTeam(name)) throw new Error(`team ${name} is not installed: yano team import <file>`);
    const now = snapshot(name, path.join(tmp, "now"));
    const before = new Set(listFiles(now));
    const after = new Set(listFiles(next).filter((f) => f !== "Dockerfile"));
    const changes = [...new Set([...before, ...after])].sort().flatMap((f) => {
      if (!before.has(f)) return [{ file: f, change: "added" }];
      if (!after.has(f)) return [{ file: f, change: "removed" }];
      return canonicalText(path.join(now, f), f) === canonicalText(path.join(next, f), f) ? [] : [{ file: f, change: "changed" }];
    });
    const old = rawTeam(name).agents ?? {};
    return {
      name,
      changes,
      agentsAdded: Object.keys(team.agents).filter((r) => !old[r]),
      agentsRemoved: Object.keys(old).filter((r) => !team.agents[r]),
    };
  } finally {
    remove(tmp);
  }
}

function assertNoOpenTasks(name, home) {
  const tasks = path.join(home, "tasks");
  const files = fs.existsSync(tasks) ? fs.readdirSync(tasks).filter((f) => f.endsWith(".json")) : [];
  const open = files.map((f) => readJson(path.join(tasks, f))).filter((t) => t.team === name && !CLOSED.has(t.status));
  if (open.length) throw new Error(`the team has open tasks (${open.map((t) => t.id).join(", ")}): wait for them or cancel them first`);
}

/** Copia locale di un team della repo, da modificare senza toccare la repo pubblica. */
export function ensureOverride(name) {
  const dir = teamDir(name);
  if (!insideRepo(dir)) return dir;
  const target = path.join(OUTSIDE_TEAMS, canonicalTeam(name));
  if (fs.existsSync(target)) throw new Error(`${target} already exists and is not a local version of ${name}: move it first`);
  fs.cpSync(dir, target, { recursive: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() && path.basename(f) !== ".DS_Store" });
  writeJson(path.join(target, "team.json"), { ...readJson(path.join(target, "team.json")), override: true });
  return target;
}

export function applyTeam(file, { home = HOME } = {}) {
  const plan = planApply(file);
  if (!plan.changes.length) return { ...plan, applied: false, warnings: [] };
  assertNoOpenTasks(plan.name, home);
  const tmp = scratch();
  try {
    unpack(path.resolve(file), tmp);
    const before = rawTeam(plan.name);
    const target = ensureOverride(plan.name);
    const dockerfile = path.join(target, "Dockerfile");
    const next = readJson(path.join(tmp, "team.json"));
    const depsChanged = JSON.stringify(before.dependencies ?? {}) !== JSON.stringify(next.dependencies ?? {});
    const generated = fs.existsSync(dockerfile) && fs.readFileSync(dockerfile, "utf8") === dockerfileFor(before.dependencies);
    for (const sub of PACKED_DIRS) {
      remove(path.join(target, sub));
      if (fs.existsSync(path.join(tmp, sub))) fs.cpSync(path.join(tmp, sub), path.join(target, sub), { recursive: true });
    }
    if (fs.existsSync(path.join(tmp, "README.md"))) fs.copyFileSync(path.join(tmp, "README.md"), path.join(target, "README.md"));
    fillShipped(target, next);
    const current = readJson(path.join(target, "team.json"));
    writeJson(path.join(target, "team.json"), {
      ...next,
      name: plan.name,
      ...(current.origin ? { origin: current.origin } : {}),
      ...(current.override ? { override: true } : {}),
      // Dove gira lo decide chi ha installato il team, non il pacchetto.
      ...(before.onDemand !== undefined ? { onDemand: before.onDemand } : {}),
      ...(before.container ? { container: before.container } : {}),
    });
    const warnings = [];
    if (depsChanged && generated) fs.writeFileSync(dockerfile, dockerfileFor(next.dependencies));
    else if (depsChanged) warnings.push("the container packages changed but the Dockerfile is hand written: check it");
    return { ...plan, applied: true, warnings };
  } finally {
    remove(tmp);
  }
}

/** Torna alla versione di yano di un team della repo modificato in locale. */
export function resetTeam(name, { home = HOME } = {}) {
  const dir = teamDir(name);
  if (!isOverride(dir)) throw new Error(`${name} has no local changes`);
  assertNoOpenTasks(canonicalTeam(name), home);
  remove(dir);
}

const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12);

/** Ciò che il creator ha consegnato, con lo stato rispetto a quello che è installato. */
export function proposals(dir = proposalsDir()) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^[\w.-]+\.yano-(team|agent)\.json$/.test(f)).sort().map((f) => {
    const file = path.join(dir, f);
    const base = { file: f, path: file, id: hash(file), modified: fs.statSync(file).mtime.toISOString() };
    try {
      const bundle = readPackage(file);
      if (bundle.format === AGENT_FORMAT) {
        const into = typeof bundle.into === "string" && existsTeam(bundle.into) ? canonicalTeam(bundle.into) : null;
        const installed = into ? Boolean(rawTeam(into).agents?.[bundle.role]) : false;
        return { ...base, type: "agent", name: String(bundle.role), description: String(bundle.description ?? ""), into, status: installed ? "installed" : "new" };
      }
      const team = JSON.parse(bundle.files["team.json"]);
      const name = canonicalTeam(String(team.name));
      const common = { ...base, type: "team", name, description: String(bundle.description ?? "") };
      if (!existsTeam(name)) return { ...common, status: "new" };
      const plan = planApply(file);
      return { ...common, status: plan.changes.length ? "update" : "installed", changes: plan.changes, agentsAdded: plan.agentsAdded, agentsRemoved: plan.agentsRemoved };
    } catch (err) {
      return { ...base, type: "unknown", name: f, description: "", status: "invalid", error: String(err.message).slice(0, 500) };
    }
  });
}

/** Le definizioni attuali di tutti i team, per chi deve modificarne uno (il creator). */
export function writeSnapshots(dest) {
  remove(dest);
  const written = [];
  for (const { name } of listTeams()) {
    try {
      snapshot(name, path.join(dest, name));
      written.push(name);
    } catch {
      // un team rotto non blocca gli altri
    }
  }
  return written;
}
