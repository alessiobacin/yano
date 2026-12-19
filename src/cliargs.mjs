// Analisi degli argomenti dei comandi di bin/yano.mjs (contratto v33, B): pura, senza I/O, così i
// test la coprono. I sottocomandi che parsano dentro src/*.mjs hanno là i loro test.
import { normalizeType } from "./development.mjs";
const uso = (m) => new Error(`uso: ${m}`);

// --nome: true vuole un valore, false è un booleano. Un flag non dichiarato è un errore, mai scartato.
export function splitArgs(argv, spec = {}) {
  const flags = spec.flags ?? {};
  const values = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    if (!Object.hasOwn(flags, token)) throw uso(`flag sconosciuto: ${token}`);
    if (flags[token]) {
      const value = argv[i + 1];
      if (value === undefined) throw uso(`${token} vuole un valore`);
      values[token] = value;
      i += 1;
    } else values[token] = true;
  }
  return { values, positional };
}

const TASK = { flags: { "--design": true, "--credentials": true, "--dev": true } };

export function parseTask(argv) {
  const [project, title, description, ...rest] = argv;
  if (!project || !title) throw uso('yano task <progetto|-> "titolo" ["descrizione"] [team] [playbook] [--design \'<json>\'] [--dev veloce|medio|approfondito] [--credentials A,B]');
  const { values, positional } = splitArgs(rest, TASK);
  const design = values["--design"] === undefined ? undefined : JSON.parse(values["--design"]);
  // Credenziali: solo nomi. Un elenco vuoto non è "nessuna credenziale": è un errore di battitura.
  const credentials = values["--credentials"] === undefined ? undefined : String(values["--credentials"]).split(",").map((x) => x.trim()).filter(Boolean);
  if (values["--credentials"] !== undefined && !credentials.length) throw uso("--credentials A,B (nomi delle credenziali, mai valori)");
  const [team = "dev", playbook] = positional;
  // Il tipo di sviluppo è una scelta dell'utente: qui si valida, prima di toccare il task.
  const development = values["--dev"] === undefined ? undefined : normalizeType(values["--dev"]);
  return { project, title, description: description ?? "", team, playbook, design, credentials, development };
}

const QUEUE_ADD = { flags: { "--after": true, "--design": true, "--needs-user": false, "--parallel": false, "--dev": true, "--replaces": true } };

export function parseQueueAdd(argv) {
  const { values, positional } = splitArgs(argv, QUEUE_ADD);
  const [project, title, brief, team, playbook] = positional;
  if (!project || !title) throw uso('yano queue add <progetto> "titolo" ["brief"] [team] [playbook] [--after qN,qN] [--needs-user] [--parallel] [--dev veloce|medio|approfondito] [--design \'<json>\']');
  return {
    project, title, brief: brief ?? "", team, playbook,
    development: values["--dev"] === undefined ? undefined : normalizeType(values["--dev"]),
    after: values["--after"]?.split(",").map((s) => s.trim()).filter(Boolean),
    needsUser: values["--needs-user"] === true,
    parallel: values["--parallel"] === true,
    design: values["--design"] === undefined ? undefined : JSON.parse(values["--design"]),
    replaces: values["--replaces"] || undefined,
  };
}

const DESIGN = { flags: { "--team": true, "--project": true } };

export function parseDesign(argv) {
  const [action, ...rest] = argv;
  const { values, positional } = splitArgs(rest, DESIGN);
  return { action, value: positional[0], team: values["--team"] ?? "dev", project: values["--project"] };
}

const SCAN = { flags: { "--json": false, "--tools": true } };

export function parseScan(argv) {
  const { values, positional } = splitArgs(argv, SCAN);
  const [target] = positional;
  if (!target) throw uso("yano scan <cartella> [--json] [--tools <file>]");
  return { target, json: values["--json"] === true, tools: values["--tools"] };
}

export function parseContext(argv) {
  return { probe: splitArgs(argv, { flags: { "--probe": false } }).values["--probe"] === true };
}

export function parseResume(argv) {
  const [taskId, ...rest] = splitArgs(argv, {}).positional;
  if (!taskId) throw uso('yano resume <task> [ruolo] "cosa cambiare"');
  // Tre argomenti: il secondo è il ruolo, il resto è la nota. Il ruolo lo valida il motore.
  return rest.length > 1 ? { taskId, roles: [rest[0]], note: rest[1] } : { taskId, roles: [], note: rest[0] };
}

const APP = { flags: { "--remove": false } };

// `yano app <task> [--remove] -- <comando…>`: il comando dopo `--` è del task, non di yano,
// quindi si taglia prima di splitArgs (che rifiuterebbe i suoi flag, es. --port).
export function parseApp(argv) {
  const at = argv.indexOf("--");
  const command = at < 0 ? [] : argv.slice(at + 1);
  const { values, positional } = splitArgs(at < 0 ? argv : argv.slice(0, at), APP);
  const [taskId] = positional;
  if (!taskId) throw uso("yano app <task> [--remove] -- <comando…>");
  if (values["--remove"] && command.length) throw uso("--remove non vuole un comando");
  if (!values["--remove"] && !command.length) throw uso("yano app <task> -- <comando…> (oppure --remove)");
  return { taskId, remove: values["--remove"] === true, argv: command };
}

const CELERIS = { flags: { "--giorni": true, "--force": false } };
export function parseCeleris(argv) {  const [sub = "status", ...rest] = argv;
  const { values, positional } = splitArgs(rest, CELERIS);
  return { sub, arg: positional[0], file: positional[1], days: values["--giorni"], force: values["--force"] === true };
}

export function parseAnalystStats(argv) {
  return { day: splitArgs(argv, { flags: { "--date": true } }).values["--date"] };
}

const MEMORY = { flags: { "--ns": true, "--task": true, "--limit": true, "--json": false } };

// WhatsApp: setup, consenso, opt-out, coda e approvazione. `--all` è l'unico booleano.
const WHATSAPP = { flags: {
  "--channel": true, "--secret": true, "--base-url": true, "--instance": true, "--phone-number-id": true,
  "--interval": true, "--cap": true, "--all": false, "--phone": true, "--source": true, "--name": true,
  "--to": true, "--text": true, "--key": true, "--by": true, "--code": true,
} };

export function parseMemory(argv) {
  const [action = "status", ...rest] = argv;
  const { values, positional } = splitArgs(rest, MEMORY);
  return {
    action,
    query: action === "search" ? positional[0] : undefined,
    id: action === "rm" ? positional[0] : undefined,
    ns: values["--ns"], task: values["--task"], limit: Number(values["--limit"]) || 20, json: values["--json"] === true,
  };
}

const CHAT = { flags: { "--after": true, "--wait": true, "--json": false } };

export function parseChat(argv) {
  const [action, ...rest] = argv;
  if (action !== "send" && action !== "read") throw uso('yano chat send "testo" | yano chat read [--after N] [--wait S] [--json]');
  const { values, positional } = splitArgs(rest, CHAT);
  if (action === "send") {
    if (positional.length !== 1 || !positional[0].trim() || Object.keys(values).length) throw uso('yano chat send "testo"');
    return { action, text: positional[0] };
  }
  if (positional.length) throw uso("yano chat read [--after N] [--wait S] [--json]");
  const num = (v) => (v === undefined ? undefined : v.trim() === "" ? NaN : Number(v));
  const after = num(values["--after"]) ?? 0;
  if (!Number.isInteger(after) || after < 0) throw uso("--after N (intero >= 0)");
  const wait = num(values["--wait"]) ?? 0;
  if (!Number.isFinite(wait) || wait < 0) throw uso("--wait S (numero >= 0)");
  return { action, after, wait: Math.min(wait, 60), json: values["--json"] === true };
}

// `yano model task <task>` (v38): rapporto, oppure il cambio dei controlli di quel task.
const MODEL_TASK = { flags: { "--control": true } };

export function parseModelTask(argv) {
  const { values, positional } = splitArgs(argv, MODEL_TASK);
  const [taskId, role, model] = positional;
  if (!taskId) throw uso("yano model task <task> [<ruolo> <modello> | --control <modello>]");
  if (values["--control"] !== undefined) return { taskId, control: values["--control"] };
  return { taskId, role, model };
}

// Il contratto documentato degli argomenti: una riga per comando del dispatch di bin/yano.mjs.
// I flag sono quelli della riga di USAGE (test/cli-args.test.mjs lo verifica).

// approve: --no, --decide <bug>=copy|fix (ripetibile), --unfreeze "motivo" (contratto v36, J).
export function parseApprove(argv) {
  const [taskId, ...rest] = argv;
  if (!taskId) throw uso('yano approve <task> [--no] [--decide <bug>=copy|fix ...] [--unfreeze "motivo"]');
  let ok = true;
  let why;
  const decide = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === "--no") ok = false;
    else if (token === "--decide") {
      const value = rest[++i];
      const [id, decision] = String(value ?? "").split("=");
      if (!id || !decision) throw uso("--decide <bug>=copy|fix");
      decide.push({ id, decision });
    } else if (token === "--unfreeze") {
      why = rest[++i];
      if (why === undefined) throw uso('--unfreeze "motivo"');
    } else throw uso(`flag sconosciuto: ${token}`);
  }
  return { taskId, ok, ...(decide.length ? { decide } : {}), ...(why !== undefined ? { unfreeze: why } : {}) };
}

export function parseInventory(argv) {
  const { values, positional } = splitArgs(argv, { flags: { "--json": false } });
  const [target] = positional;
  if (!target) throw uso("yano inventory <progetto|task> [--json]");
  return { target, json: values["--json"] === true };
}

export function parseParity(argv) {
  const { values, positional } = splitArgs(argv, { flags: { "--json": false } });
  const [taskId] = positional;
  if (!taskId) throw uso("yano parity <task> [--json]");
  return { taskId, json: values["--json"] === true };
}

// `yano limits show|set ... [--json]` (t146): stesso parsing di bin/yano.mjs, testabile da solo.
const LIMITS_FIELDS = ["maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping", "overlapPolicy"];
export function parseLimits(argv) {
  const { values, positional } = splitArgs(argv, { flags: { "--json": false } });
  const [action, field, rawValue] = positional;
  if (action !== "show" && action !== "set") throw uso("yano limits show|set [<campo> <valore>] [--json]");
  if (action === "show" && (field !== undefined || rawValue !== undefined)) throw uso("yano limits show [--json]");
  if (action === "set" && (field === undefined || rawValue === undefined || positional.length > 3)) throw uso("yano limits set <campo> <valore>");
  if (action === "set" && !LIMITS_FIELDS.includes(field)) throw uso(`yano limits set <campo> <valore> — campi validi: ${LIMITS_FIELDS.join(", ")}`);
  const value = action === "set" ? (field === "overlapPolicy" ? rawValue : Number(rawValue)) : undefined;
  return { action, ...(action === "set" ? { field, value } : {}), json: values["--json"] === true };
}

const TEAM = { flags: { "--all": false, "--as": true, "--no-build": false, "--yes": false, "--into": true, "--check": false, "--outside": false } };
const ENV = { flags: { "--team": true } };

export const SPECS = {
  up: { flags: {} },
  boot: { flags: {} },
  autostart: { flags: {} },
  build: { flags: {} },
  cron: { flags: { "--when": true, "--text": true, "--on": false, "--off": false } },
  telegram: { flags: {} },
  team: TEAM,
  teams: TEAM,
  agent: { flags: {} },
  env: ENV,
  secret: ENV,
  secrets: ENV,
  vault: { flags: { "--kind": true, "--program": true, "--env": true, "--password-stdin": false, "--host": false, "--rotate": false } },
  projects: { flags: {} },
  import: { flags: { "--source": true, "--team": true, "--apply": false, "--apply-permissions": false } },
  server: { flags: { "--host": true, "--user": true, "--auth": true, "--key-file": true, "--sudo": true } },
  setup: { flags: {} },
  log: { flags: {} },
  scan: SCAN,
  design: DESIGN,
  approve: { flags: { "--no": false, "--decide": true, "--unfreeze": true } },
  inventory: { flags: { "--json": false } },
  parity: { flags: { "--json": false } },
  mcp: { flags: { "--team": true } },
  pending: { flags: { "--json": false, "--telegram": false } },
  page: { flags: { "--port": true, "--host": true } },
  memory: MEMORY,
  whatsapp: WHATSAPP,
  down: { flags: {} },
  requirements: { flags: { "--json": false } },
  install: { flags: { "--check": false } },
  health: { flags: {} },
  usage: { flags: { "--days": true, "--all": false, "--json": false, "--check": false } },
  doctor: { flags: {} },
  logs: { flags: {} },
  demo: { flags: {} },
  cli: { flags: {} },
  model: { flags: { "--control": true } },
  shots: { flags: {} },
  status: { flags: {} },
  queue: { flags: { "--all": false, "--after": true, "--design": true, "--needs-user": false, "--parallel": false, "--dev": true, "--replaces": true } },
  limits: { flags: { "--json": false } },
  chat: CHAT,
  analyst: { flags: { "--date": true } },
  update: { flags: {} },
  celeris: CELERIS,
  app: { flags: { "--config": true, "--live": false, "--no-live": false, "--label": true, "--remove": false } },
  release: { flags: { "--note": true, "--to": true } },
  context: { flags: { "--probe": false } },
  task: TASK,
  retry: { flags: {} },
  extend: { flags: {} },
  "waive": { flags: {} },
  solo: { flags: {} },
  ok: { flags: {} },
  scheda: { flags: { "--days": true, "--json": false } },
  no: { flags: {} },
  resume: { flags: {} },
  close: { flags: {} },
};
