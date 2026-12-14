import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { TYPES, recipe } from "./development.mjs";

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
// Le regole si controllano sulla vista risolta (contratto v32, B-bis): con i livelli il team non scrive i modelli.
// Eccezione una tantum, solo dell'utente: ~/.yano/eccezione-advisor.json {"fino": ISO, "motivo": "...", "da": "..."}.
// Copre soltanto "advisor uguale a chi controlla" e scade da sola; ogni altra regola resta intera.
export const advisorExceptionActive = (file = path.join(HOME, "eccezione-advisor.json"), now = Date.now()) => {
  try {
    const e = JSON.parse(fs.readFileSync(file, "utf8"));
    return Boolean(e.motivo && e.da && Date.parse(e.fino) > now);
  } catch {
    return false;
  }
};
export const teamRuleErrors = (team, levels = loadLevels()) => [...new Set(teamPlaybooks(team).flatMap((p) => {
  try {
    return modelRuleErrors(resolveTeam(team, p, levels), p);
  } catch (err) {
    return [err.message];
  }
}))].filter((e) => !(advisorExceptionActive() && /^advisor e .* \(che controlla\) usano lo stesso modello/.test(e)));
export const AUTO_MODEL = "llmproxy";
// Un router (es. orcarouter/free) sceglie lui il modello: il nome servito può essere diverso da quello chiesto.
export const isRouterModel = (id) => /^orcarouter\//.test(String(bareModel(id) ?? ""));
// Lo stesso modello può arrivare come "x", "group:x" o "x@account": si confronta il nome.
export const bareModel = (id) => id?.replace(/^[^:\/]+:/, "").replace(/@[^@]*$/, "");

// --- Livelli dei modelli (contratto v32): un solo posto, uguale per tutti i team ---
// Salendo nell'organigramma sale la capacità del modello: orchestrazione e capi costano, i lavoratori no.
export const DEFAULT_LEVELS = {
  orchestrator: "group:kimi-k3.1-pro",
  manager: "group:kimi-k3.1-pro",
  workers: ["opencode-go:muse-spark-1.3-contributor", "opencode-go:deepseek-v4.1-flash"],
  advisor: "group:kimi-k3.1-pro",
};
export const levelsFile = path.join(HOME, "levels.json");
// Un id di modello è un dato, non un comando: niente spazi, niente percorsi, niente caratteri di controllo.
const MODEL_ID = /^[A-Za-z0-9._:#/@-]{1,128}$/;
// Passi che esegue il motore: nessun ruolo né goal (contratto v36, A3.1).
export const ENGINE_TYPES = new Set(["scan", "visual", "inventory", "stability", "parity"]);
export const validModelId = (id) => typeof id === "string" && MODEL_ID.test(id);
// Gratuito = id che finisce con `:free` (la convenzione di src/visual/models.json). Si guarda il nome
// senza provider né `@account`: `group:x:free@account` è lo stesso modello gratuito di `group:x:free`.
export const isFreeModel = (id) => /:free$/.test(String(bareModel(id) ?? ""));
export const freeModelError = (id) => `il modello ${id} è gratuito: orchestratore, manager e advisor vogliono un modello più capace`;

// File assente o chiave assente: valori di partenza. Version diversa o JSON rotto: errore, mai un ripiego.
export function loadLevels(file = levelsFile) {
  if (!fs.existsSync(file)) return structuredClone(DEFAULT_LEVELS);
  let raw;
  try {
    raw = readJson(file);
  } catch (err) {
    throw new Error(`levels.json non è JSON valido: ${err.message}`);
  }
  if (raw?.version !== 1) throw new Error(`levels.json: version ${raw?.version ?? "assente"} non supportata (serve 1)`);
  const pick = (k) => raw[k] ?? DEFAULT_LEVELS[k];
  const declared = { orchestrator: pick("orchestrator"), manager: pick("manager"), workers: Array.isArray(raw.workers) ? [...raw.workers] : [...DEFAULT_LEVELS.workers], advisor: pick("advisor"), ...(Array.isArray(raw.reserve) ? { reserve: [...raw.reserve] } : {}) };
  // Fallback attivo (src/fallback.mjs): vale solo se è stato calcolato su questo stesso levels.json.
  // Un cambio fatto dall'utente al file annulla il fallback, che il motore ricalcola se serve.
  if (file === levelsFile && !declaredOnly) {
    const active = readActive();
    if (active && active.base === levelsHash(file)) return { ...active.levels, ...(active.mode ? { mode: active.mode } : {}), ...(declared.reserve ? { reserve: declared.reserve } : {}) };
  }
  return declared;
}

// I livelli come li ha scritti l'utente, senza il fallback: servono a chi lo calcola e a `yano model`.
let declaredOnly = false;
export function loadDeclaredLevels(file = levelsFile) {
  declaredOnly = true;
  try { return loadLevels(file); } finally { declaredOnly = false; }
}
export const activeLevelsFile = path.join(HOME, "levels-active.json");
export const levelsHash = (file = levelsFile) => {
  try { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16); } catch { return "assente"; }
};
export function readActive(file = activeLevelsFile) {
  try {
    const a = readJson(file);
    return a?.version === 1 && a.levels ? a : null;
  } catch { return null; }
}
// Scrive o toglie il fallback attivo (atomico, 0600). `swaps` vuoto = si torna ai livelli dichiarati.
export function writeActive({ levels, swaps, mode = null }, { file = activeLevelsFile, base = levelsHash(), now = new Date() } = {}) {
  if (!swaps?.length && !mode) { try { fs.unlinkSync(file); } catch { /* già assente */ } return null; }
  const data = { version: 1, base, since: now.toISOString(), swaps, ...(mode ? { mode } : {}), levels: { orchestrator: levels.orchestrator, manager: levels.manager, workers: [...levels.workers], advisor: levels.advisor } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return data;
}

// Solo id di modello: 0600 come gli altri file di yano, e la scrittura è atomica.
export function saveLevels(levels, file = levelsFile) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...levels }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function levelsErrors(levels) {
  const errors = [];
  for (const k of ["orchestrator", "manager", "advisor"]) {
    const m = levels[k];
    if (k === "advisor" && m === null && levels.mode) continue;
    if (!validModelId(m)) errors.push(`${k}: modello non valido: ${m ?? "(manca)"}`);
    else if (m === AUTO_MODEL) errors.push(`${k}: serve un modello esplicito (con "${AUTO_MODEL}" non si sa chi risponde)`);
    else if (isFreeModel(m)) errors.push(freeModelError(m));
  }
  const workers = levels.workers ?? [];
  if ((levels.reserve ?? []).some((m) => !validModelId(m))) errors.push("reserve: modello non valido");
  if (!workers.length || workers.length > 8 || workers.some((m) => !validModelId(m)) || (levels.mode !== "solo" && new Set(workers.map(bareModel)).size !== workers.length))
    errors.push("servono almeno un modello lavoratore, senza doppioni");
  return errors;
}

/**
 * La vista risolta di un team: ruolo → modello, più advisor e manager. È l'unica fonte (v32, B-bis):
 * eccezione esplicita > livello dichiarato > inferenza dal playbook. Non tocca il filesystem.
 */
export function resolveTeam(team, playbook, levels = loadLevels()) {
  const agents = Object.fromEntries(Object.entries(team.agents ?? {}).map(([role, a]) => [role, { ...a }]));
  const roles = Object.keys(agents);
  const workers = levels.workers ?? [];
  const taken = new Map();
  for (const role of roles) {
    const explicit = agents[role].model;
    const level = agents[role].level ?? (role === playbook.escalateTo ? "manager" : "worker");
    if (explicit && explicit !== AUTO_MODEL) taken.set(role, explicit);
    else if (level === "manager") taken.set(role, levels.manager);
  }
  // Chi controlla non ha il modello di chi ha fatto: colorazione del grafo autore↔controllore.
  const edges = new Map(roles.map((r) => [r, new Set()]));
  const link = (a, b) => {
    if (!edges.has(a) || !edges.has(b) || a === b) return;
    edges.get(a).add(b);
    edges.get(b).add(a);
  };
  const gates = playbook.steps.filter((s) => s.kind === "gate");
  for (const s of playbook.steps) {
    if (s.type === "merge") link(playbook.escalateTo, s.review);
    else if (ENGINE_TYPES.has(s.type) || s.kind === "gate") continue;
    else {
      link(s.role, s.review);
      for (const g of gates) if (g.fixes?.includes(s.id)) link(s.role, g.role);
    }
  }
  // Chi lavora parte da workers[1], i controllori da workers[0]: un ruolo misto prova prima il proprio posto.
  const authors = new Set([playbook.escalateTo, ...playbook.steps.filter((s) => s.kind !== "gate" && s.type !== "merge" && !ENGINE_TYPES.has(s.type)).map((s) => s.role)]);
  const left = [];
  for (const role of roles.filter((r) => !taken.has(r)).sort((a, b) => edges.get(b).size - edges.get(a).size)) {
    const start = authors.has(role) ? Math.min(1, workers.length - 1) : 0;
    const order = [...workers.slice(start), ...workers.slice(0, start)];
    const used = levels.mode === "solo" ? new Set() : new Set([...edges.get(role)].map((r) => bareModel(taken.get(r))).filter(Boolean));
    const pick = order.find((m) => !used.has(bareModel(m)));
    if (pick) taken.set(role, pick);
    else left.push(role);
  }
  // Nessun ruolo resta senza modello: una risoluzione incompleta è un errore, mai un ripiego.
  if (left.length) throw new Error(`servono più di ${workers.length} modelli lavoratori: ${left.join(", ")}`);
  for (const [role, model] of taken) agents[role].model = model;
  const advisorModel = team.advisor?.model === null ? null : (team.advisor?.model ?? levels.advisor ?? null);
  const advisor = advisorModel === null ? null : { maxPerStep: 2, maxPerTask: 5, ...team.advisor, model: advisorModel };
  return { ...team, agents, advisor, manager: taken.get(playbook.escalateTo) ?? levels.manager, ...(levels.mode ? { mode: levels.mode } : {}) };
}

// Ciò che il task congela alla creazione: i modelli di ogni ruolo, advisor e manager (v32, B-bis).
export function snapshotModels(team, playbook, levels = loadLevels()) {
  const view = resolveTeam(team, playbook, levels);
  return {
    agents: Object.fromEntries(Object.entries(view.agents).map(([role, a]) => [role, a.model])),
    advisor: view.advisor?.model ?? null,
    manager: view.manager,
    levels: { manager: levels.manager, workers: [...(levels.workers ?? [])], advisor: levels.advisor },
    ...(levels.mode ? { mode: levels.mode } : {}),
  };
}

// Un nome servito per esteso, o il nome senza provider se è univoco: l'errore dice cosa manca.
export function pickModel(served, wanted) {
  const matches = validModelId(wanted) ? served.filter((m) => m === wanted || m.endsWith(`:${wanted}`)) : [];
  if (matches.length !== 1) throw new Error(matches.length ? `nome ambiguo: ${matches.join(", ")}` : `modello non disponibile: ${wanted} (vedi yano model)`);
  return matches[0];
}

// Le regole di tutti i team installati su una configurazione candidata: un solo errore e non si scrive.
export function levelsRuleErrors(levels) {
  return listTeams().flatMap((t) => teamRuleErrors(t, levels).map((e) => `${t.name}: ${e}`));
}

/**
 * `yano model set` (v32, C): costruisce la configurazione candidata, la valida tutta e scrive un file
 * solo — `levels.json` per un livello, `team.json` per l'eccezione. Lista e sonda sono iniettabili:
 * i test non chiamano la rete e senza lista non si cambia niente.
 */
export async function setModel(args, { listModels, probeModel, levels = loadDeclaredLevels() } = {}) {
  const LEVELS = ["orchestrator", "manager", "workers", "advisor"];
  const [what, ...rest] = args;
  if (!what) throw new Error("uso: yano model set orchestrator|manager|advisor|workers <modello> | <team> <ruolo> <modello|off>");
  let served;
  try {
    served = await listModels();
  } catch (err) {
    throw new Error(`lista dei modelli non leggibile: ${err.message}`);
  }
  // Basta il nome senza provider, se è univoco.
  const model = (wanted) => pickModel(served, wanted);
  const responds = async (m) => {
    const probe = await probeModel(m);
    if (!probe?.ok) throw new Error(`il modello non risponde come richiesto: ${probe?.detail ?? "nessuna risposta"}`);
  };
  const rules = (errors, what) => {
    if (errors.length) throw new Error(`il cambio romperebbe il controllo incrociato: ${errors.join("; ")}`);
    return what;
  };
  if (LEVELS.includes(what)) {
    const candidate = { ...levels };
    if (what === "workers") candidate.workers = rest.map(model);
    else {
      if (!rest.length) throw new Error(`uso: yano model set ${what} <modello>`);
      candidate[what] = model(rest[0]);
    }
    const errors = levelsErrors(candidate);
    if (errors.length) throw new Error(errors.join("; "));
    // Si sonda solo ciò che cambia: la lista dice che esiste, la sonda che risponde davvero.
    const changed = what === "workers" ? candidate.workers.filter((m) => !levels.workers?.includes(m)) : [candidate[what]].filter((m) => m !== levels[what]);
    for (const m of new Set(changed)) await responds(m);
    rules(levelsRuleErrors(candidate));
    saveLevels(candidate);
    return what === "workers" ? `workers -> ${candidate.workers.join(", ")}` : `${what} -> ${candidate[what]}`;
  }
  // Due argomenti sono la forma del livello, tre quella dell'eccezione: così l'errore dice cosa mancava.
  if (rest.length < 2) throw new Error(`livello sconosciuto: ${what} (orchestrator, manager, workers, advisor)`);
  if (!existsTeam(what)) throw new Error(`team sconosciuto: ${what}`);
  const team = loadTeam(what);
  const [role, wanted] = rest;
  const candidate = structuredClone(team);
  // Orchestratore, manager e advisor non usano gratuiti: un'eccezione non è una scorciatoia (v32, E4).
  const notFree = (m) => {
    if (isFreeModel(m)) throw new Error(freeModelError(m));
  };
  // Il capo del team è `escalateTo` del playbook, o un ruolo che dichiara il livello manager.
  const isManager = (name) => candidate.agents[name]?.level === "manager" || teamPlaybooks(candidate).some((p) => p.escalateTo === name);
  if (role === "advisor") {
    if (!wanted) throw new Error(`uso: yano model set ${what} advisor <modello|off>`);
    if (wanted === "off") candidate.advisor = { ...candidate.advisor, model: null };
    else {
      const m = model(wanted);
      notFree(m);
      await responds(m);
      candidate.advisor = { maxPerStep: 2, maxPerTask: 5, ...candidate.advisor, model: m };
    }
  } else {
    if (!role || !validModelId(role) || !candidate.agents?.[role]) throw new Error(`ruolo sconosciuto: ${role}`);
    const m = model(wanted);
    if (isManager(role)) notFree(m);
    await responds(m);
    candidate.agents[role].model = m;
  }
  // Un'eccezione tocca un team solo: si controllano le regole di quel team con i livelli di adesso.
  rules(teamRuleErrors(candidate, levels));
  writeJson(path.join(teamDir(what), "team.json"), candidate);
  return `${what}/${role} -> ${role === "advisor" ? candidate.advisor?.model ?? "spento" : candidate.agents[role].model}`;
}

// Installazione: valori di partenza solo se il file non c'è e solo con i modelli che llmProxy serve (v32, F).
export async function seedLevels({ listModels, file = levelsFile } = {}) {
  if (fs.existsSync(file)) return { written: false, missing: [] };
  const served = new Set((await listModels()).map(bareModel));
  const available = (m) => served.has(bareModel(m));
  const levels = { version: 1 };
  const missing = [];
  for (const k of ["orchestrator", "manager", "advisor"]) {
    if (available(DEFAULT_LEVELS[k])) levels[k] = DEFAULT_LEVELS[k];
    else missing.push(DEFAULT_LEVELS[k]);
  }
  const workers = DEFAULT_LEVELS.workers.filter(available);
  if (workers.length) levels.workers = workers;
  missing.push(...DEFAULT_LEVELS.workers.filter((m) => !available(m)));
  if (Object.keys(levels).length === 1) return { written: false, missing };
  saveLevels(levels, file);
  return { written: true, missing };
}

// Orchestratore, manager e advisor non usano gratuiti (v32, §E4): vale sulla vista risolta, quindi anche
// per un modello esplicito già scritto nel team.json o arrivato dentro un pacchetto di terzi.
export function freeOversightErrors(view, playbook) {
  const agents = view.agents ?? {};
  // Sono "manager" i ruoli con il livello manager: in veloce il capo della ricetta è chi controlla,
  // non un orchestratore, e un lavoratore gratuito resta ammesso.
  const managers = Object.entries(agents).filter(([, a]) => a.level === "manager").map(([, a]) => a.model);
  // Con la vista risolta `manager` c'è; con un team grezzo si guarda il capo del playbook.
  const models = [view.manager ?? agents[playbook.escalateTo]?.model, ...managers, view.advisor?.model];
  return [...new Set(models.filter(isFreeModel))].map(freeModelError);
}

// Regola: ogni lavoro è controllato da un agente con un altro modello. Con un playbook a ricette
// (contratto v37, F) la regola vale per tutte: 3 tipi × 2 forme, escalation compresa.
export function modelRuleErrors(team, playbook) {
  return [...new Set(variantsOf(playbook).flatMap((p) => ruleErrors(team, p)))];
}

// Una ricetta ha piano, un passo di sviluppo, scansione e merge: gli altri playbook non si toccano.
const isRecipeBook = (playbook) => !!playbook?.steps?.some((s) => s.id === "backend" || s.id === "frontend") && ["plan", "scan", "merge"].every((id) => playbook.steps.some((s) => s.id === id));

function variantsOf(playbook) {
  // Il playbook dichiarato viene per primo: i suoi errori restano quelli di sempre, le ricette
  // aggiungono i propri senza cambiare l'ordine conosciuto.
  if (!isRecipeBook(playbook)) return [playbook];
  const forms = [playbook];
  for (const type of TYPES) for (const backendOnly of [true, false]) {
    forms.push(recipe(playbook, { type, backendOnly }), recipe(playbook, { type, backendOnly, latent: true }));
  }
  return forms;
}

function ruleErrors(team, playbook) {
  const errors = [...freeOversightErrors(team, playbook)];
  const model = (role) => team.agents[role]?.model;
  for (const [role, agent] of Object.entries(team.agents)) {
    if (!agent.model || agent.model === AUTO_MODEL) errors.push(`${role}: serve un modello esplicito (con "${AUTO_MODEL}" non si sa chi risponde)`);
  }
  const pair = (author, checker, step) => {
    if (team.mode === "solo") return;
    if (!checker) errors.push(`passo ${step}: nessuno controlla il lavoro di ${author}`);
    else if (bareModel(model(author)) === bareModel(model(checker))) errors.push(`passo ${step}: ${author} e ${checker} usano lo stesso modello (${model(author)})`);
  };
  const gates = playbook.steps.filter((s) => s.kind === "gate");
  for (const s of playbook.steps) {
    if (s.type === "merge") pair(playbook.escalateTo, s.review, s.id);
    else if (ENGINE_TYPES.has(s.type)) {
      // Inventario, stabilità e parità li esegue il motore: nessun agente, nessun modello da confrontare.
      if (s.type === "scan" && !s.fixes?.length) errors.push(`passo ${s.id}: la scansione deve dire in fixes a chi torna un esito grave`);
      for (const g of gates) if (g.fixes?.includes(s.id)) errors.push(`passo ${g.id}: il passo ${s.id} non si corregge, va rieseguito`);
    } else if (s.kind !== "gate") {
      // La QA del blocco si controlla da sé (independent): nessun revisore in più.
      if (!s.independent) pair(s.role, s.review, s.id);
      for (const g of gates) if (g.fixes?.includes(s.id) && g.role) pair(s.role, g.role, g.id);
    }
  }
  const advisor = team.advisor?.model;
  if (advisor) {
    if (advisor === AUTO_MODEL) errors.push(`advisor: serve un modello esplicito`);
    const checkers = playbook.steps.flatMap((s) => (s.kind === "gate" ? [s.role] : s.review ? [s.review] : [])).filter(Boolean);
    // Il capo del team (escalateTo) e l'advisor sono entrambi "i modelli più capaci": possono coincidere.
    for (const role of new Set(checkers)) if (role !== playbook.escalateTo && bareModel(model(role)) === bareModel(advisor)) errors.push(`advisor e ${role} (che controlla) usano lo stesso modello (${advisor})`);
  }
  return [...new Set(errors)];
}
