// Analisi degli argomenti dei comandi di bin/yano.mjs (contratto v33, B): pura, senza I/O, così i
// test la coprono. I sottocomandi che parsano dentro src/*.mjs hanno là i loro test.
import { normalizeType } from "./development.mjs";
import { PARALLEL_RANGES } from "./limits.mjs";
const uso = (m) => new Error(`usage: ${m}`);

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
    if (!Object.hasOwn(flags, token)) throw uso(`unknown flag: ${token}`);
    if (flags[token]) {
      const value = argv[i + 1];
      if (value === undefined) throw uso(`${token} wants a value`);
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
  if (values["--credentials"] !== undefined && !credentials.length) throw uso("--credentials A,B (credential names, never values)");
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

const SCAN = { flags: { "--json": false, "--tools": true, "--list": false } };

export function parseScan(argv) {
  const { values, positional } = splitArgs(argv, SCAN);
  const [target] = positional;
  if (!target) throw uso("yano scan <folder> [--json] [--tools <file>]");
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
  if (values["--remove"] && command.length) throw uso("--remove does not take a command");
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

const MEMORY = { flags: { "--ns": true, "--about": true, "--task": true, "--limit": true, "--json": false } };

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
    ...(values["--about"] === undefined ? {} : { about: values["--about"] }),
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
  if (!taskId) throw uso('yano approve <task> [<request>] [--no] [--decide <bug>=copy|fix ...] [--unfreeze "motivo"]');
  let ok = true;
  let why;
  let request;
  const decide = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (/^r\d+$/.test(token) && request === undefined) request = token;
    else if (token === "--no") ok = false;
    else if (token === "--decide") {
      const value = rest[++i];
      const [id, decision] = String(value ?? "").split("=");
      if (!id || !decision) throw uso("--decide <bug>=copy|fix");
      decide.push({ id, decision });
    } else if (token === "--unfreeze") {
      why = rest[++i];
      if (why === undefined) throw uso('--unfreeze "motivo"');
    } else throw uso(`unknown flag: ${token}`);
  }
  return { taskId, ok, ...(request ? { request } : {}), ...(decide.length ? { decide } : {}), ...(why !== undefined ? { unfreeze: why } : {}) };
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

// `yano limits show|set|grant|answer ... [--json]` (t146/t151): parser dedicato sul contratto daemon.
const LIMITS_PARALLEL = ["maxParallelGlobal", "maxParallelSameProject", "maxParallelOverlapping", "overlapPolicy"];
const LIMITS_FIELDS = ["contextTokens", "compactions", "stepInferences", "stepTokens", "taskTokens", "planInferences"];
const LIMITS_LEVELS = ["L0", "L1", "L2", "L3"];
const LIMITS_ROUNDS = ["0", "1", "2", "3"];
const LIMITS_POLICIES = ["ask", "wait", "start-and-review"];
const LIMITS_ANSWER_ACTIONS = ["resume", "grant", "split", "postpone", "cancel"];
const LIMITS_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LIMITS_DANGEROUS = new Set(["__proto__", "prototype", "constructor"]);
const LIMITS_FLAGS = { "--json": false, "--level": true, "--round": true, "--role": true, "--team": true, "--to": true, "--amount": true, "--why": true, "--close-task": false, "--proposal": true };
const LIMITS_SUBCOMMAND_FLAGS = {
  show: ["--json"],
  set: ["--json", "--level", "--round", "--role", "--team"],
  grant: ["--json", "--role", "--to", "--amount", "--why", "--close-task"],
  answer: ["--json", "--role", "--to", "--amount", "--why", "--close-task", "--proposal"],
};
const LIMITS_SET_RANGES = PARALLEL_RANGES; // fonte unica: parser e motore non possono divergere
const limitsId = (value, what) => {
  if (typeof value !== "string" || LIMITS_DANGEROUS.has(value) || !LIMITS_ID.test(value)) throw uso(`invalid ${what}: ${String(value)}`);
  return value;
};
const limitsPositiveInt = (value, what) => {
  const text = String(value ?? "").trim();
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(Number(text))) throw uso(`${what}: intero positivo richiesto`);
  return Number(text);
};
function parseLimitsArgs(argv) {
  const seen = new Set();
  const values = {};
  const positional = [];
  let afterDashDash = false;
  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    if (!afterDashDash && token === "--") { afterDashDash = true; continue; }
    if (afterDashDash || !token.startsWith("--")) { positional.push(token); continue; }
    const eq = token.indexOf("=");
    const flag = eq < 0 ? token : token.slice(0, eq);
    const inline = eq < 0 ? undefined : token.slice(eq + 1);
    if (!Object.hasOwn(LIMITS_FLAGS, flag)) throw uso(`unknown flag: ${flag}`);
    if (seen.has(flag)) throw uso(`flag ripetuto: ${flag}`);
    seen.add(flag);
    if (LIMITS_FLAGS[flag]) {
      let value = inline;
      if (value === undefined) {
        value = argv[i + 1] === undefined ? undefined : String(argv[i + 1]);
        if (value === undefined || value.startsWith("--")) throw uso(`${flag} wants a value`);
        i += 1;
      }
      if (value === "") throw uso(`${flag} wants a value`);
      values[flag] = value;
    } else {
      if (inline !== undefined) throw uso(`${flag} does not take a value`);
      values[flag] = true;
    }
  }
  return { values, positional };
}
function limitsCheckFlags(action, values) {
  const allowed = LIMITS_SUBCOMMAND_FLAGS[action];
  for (const flag of Object.keys(values)) if (!allowed.includes(flag)) throw uso(`flag ${flag} does not apply to yano limits ${action}`);
}
function limitsGrantPayload(values, { direct = false } = {}) {
  const out = {};
  if (values["--to"] !== undefined) out.to = limitsPositiveInt(values["--to"], "--to");
  if (values["--amount"] !== undefined) out.amount = limitsPositiveInt(values["--amount"], "--amount");
  if (values["--role"] !== undefined) out.role = limitsId(values["--role"], "ruolo");
  if (values["--why"] !== undefined) out.why = values["--why"].trim();
  if (direct) { out.closeTask = values["--close-task"] === true; out.level = 2; }
  else if (values["--close-task"] === true) out.closeTask = true;
  return out;
}
export function parseLimits(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const [action] = list;
  if (!LIMITS_SUBCOMMAND_FLAGS[action]) throw uso("yano limits show|set|grant|answer …");
  const { values, positional } = parseLimitsArgs(list);
  limitsCheckFlags(action, values);
  const json = values["--json"] === true;
  const [, ...args] = positional;
  if (action === "show") {
    if (args.length) throw uso("yano limits show [--json]");
    return { action, json };
  }
  if (action === "set") {
    if (args.length !== 2) throw uso("yano limits set <field> <value> [--level L0|L1|L2|L3 | --round 0|1|2|3] [--role <role> | --team <team>] [--json]");
    const [field, rawValue] = args;
    const configurable = [...LIMITS_FIELDS, ...LIMITS_PARALLEL];
    if (!configurable.includes(field)) throw uso(`invalid field for yano limits set: ${field} (valid: ${configurable.join(", ")})`);
    const scopedFlags = ["--level", "--round", "--role", "--team"].filter((flag) => values[flag] !== undefined);
    if ((values["--level"] !== undefined && values["--round"] !== undefined) || (values["--role"] !== undefined && values["--team"] !== undefined)) throw uso("alternative options (--level/--round and --role/--team are alternatives)");
    if (LIMITS_PARALLEL.includes(field) && scopedFlags.length) throw uso(`flag ${scopedFlags[0]} does not apply to field ${field}`);
    let value;
    if (field === "overlapPolicy") {
      if (!LIMITS_POLICIES.includes(rawValue)) throw uso(`invalid overlapPolicy: ${rawValue} (valid: ${LIMITS_POLICIES.join(", ")})`);
      value = rawValue;
    } else {
      value = limitsPositiveInt(rawValue, `valore di ${field}`);
      const range = LIMITS_SET_RANGES[field];
      if (range && (value < range[0] || value > range[1])) throw uso(`value of ${field} out of range: integer between ${range[0]} and ${range[1]}`);
    }
    const out = { action, field, value, json };
    if (LIMITS_FIELDS.includes(field)) {
      if (values["--level"] !== undefined) {
        if (!LIMITS_LEVELS.includes(values["--level"])) throw uso(`invalid level: ${values["--level"]}`);
        out.level = values["--level"];
      } else if (values["--round"] !== undefined) {
        if (!LIMITS_ROUNDS.includes(values["--round"])) throw uso(`invalid round: ${values["--round"]}`);
        out.round = Number(values["--round"]);
      } else out.level = "L0";
      if (values["--role"] !== undefined) out.role = limitsId(values["--role"], "ruolo");
      if (values["--team"] !== undefined) out.team = limitsId(values["--team"], "team");
    }
    return out;
  }
  if (action === "grant") {
    if (args.length !== 2) throw uso('yano limits grant <task> <campo> (--to N | --amount N) --why "motivo" [--role <ruolo>] [--close-task] [--json]');
    const [taskId, field] = args;
    limitsId(taskId, "task");
    if (!LIMITS_FIELDS.includes(field)) throw uso(`invalid field for yano limits grant: ${field} (valid: ${LIMITS_FIELDS.join(", ")})`);
    if ((values["--to"] !== undefined) === (values["--amount"] !== undefined)) throw uso("yano limits grant needs exactly one of --to and --amount");
    const why = values["--why"];
    if (typeof why !== "string" || why.trim() === "") throw uso('yano limits grant needs a non-empty --why "reason"');
    const payload = limitsGrantPayload(values, { direct: true });
    return { action, taskId, field, ...payload, json };
  }
  // answer
  if (args.length < 2 || args.length > 3) throw uso('yano limits answer <task> <resume|grant|split|postpone|cancel> [<campo>] [--proposal <id>] [--role <ruolo>] [--to N | --amount N] [--why "…"] [--close-task] [--json]');
  const [taskId, answerAction, maybeField] = args;
  limitsId(taskId, "task");
  if (!LIMITS_ANSWER_ACTIONS.includes(answerAction)) throw uso(`invalid answer action: ${answerAction} (valid: ${LIMITS_ANSWER_ACTIONS.join("|")})`);
  const grantFlags = ["--role", "--to", "--amount", "--why", "--close-task"];
  const hasGrantPayload = maybeField !== undefined || grantFlags.some((flag) => values[flag] !== undefined);
  if (answerAction !== "grant" && hasGrantPayload) throw uso(`yano limits answer ${answerAction} does not accept grant parameters`);
  if (values["--to"] !== undefined && values["--amount"] !== undefined) throw uso("--to and --amount are alternatives");
  if (values["--proposal"] !== undefined) limitsId(values["--proposal"], "proposal");
  const out = { action, taskId, answerAction, json };
  if (values["--proposal"] !== undefined) out.proposalId = values["--proposal"];
  if (answerAction === "grant") {
    if (maybeField !== undefined && !LIMITS_FIELDS.includes(maybeField)) throw uso(`invalid field for yano limits answer grant: ${maybeField} (valid: ${LIMITS_FIELDS.join(", ")})`);
    if (maybeField !== undefined) out.field = maybeField;
    if (values["--why"] !== undefined && values["--why"].trim() === "") throw uso("--why must not be empty");
    Object.assign(out, limitsGrantPayload(values));
    if (!Object.keys(out).some((k) => !["action", "taskId", "answerAction", "proposalId", "json"].includes(k))) out.closeTask = false;
  }
  return out;
}


const TEAM = { flags: { "--apt": true, "--npm": true, "--note": true, "--all": false, "--as": true, "--no-build": false, "--yes": false, "--into": true, "--check": false, "--outside": false, "--json": false } };
const ENV = { flags: { "--team": true } };

export const SPECS = {
  up: { flags: {} },
  boot: { flags: {} },
  autostart: { flags: {} },
  build: { flags: {} },
  cron: { flags: { "--json": false, "--when": true, "--text": true, "--on": false, "--off": false } },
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
  server: { flags: { "--host": true, "--user": true, "--auth": true, "--key-file": true, "--sudo": true, "--full": false, "--path": true, "--backup": false, "--access": false, "--agent": true, "--keep-server": false, "--yes": false } },
  storage: { flags: { "--share": true, "--user": true } },
  setup: { flags: {} },
  log: { flags: {} },
  live: { flags: { "--once": false } },
  tasklog: { flags: { "--json": false, "--all": false } },
  scan: SCAN,
  design: DESIGN,
  approve: { flags: { "--no": false, "--decide": true, "--unfreeze": true } },
  inventory: { flags: { "--json": false } },
  parity: { flags: { "--json": false } },
  mcp: { flags: { "--team": true, "--role": true, "--url": true, "--env": true, "--from": true, "--days": true, "--json": false, "--client-id": true } },
  pending: { flags: { "--json": false, "--telegram": false } },
  supervisione: { flags: { "--json": false } },
  mcptools: { flags: { "--json": false, "--since": true } },
  api: { flags: { "--team": true, "--json": false, "--limit": true, "--force": false, "--background": false } },
  page: { flags: { "--port": true, "--host": true } },
  memory: MEMORY,
  whatsapp: WHATSAPP,
  down: { flags: {} },
  requirements: { flags: { "--json": false } },
  install: { flags: { "--check": false } },
  health: { flags: {} },
  gc: { flags: { "--apply": false, "--keep-hours": true } },
  usage: { flags: { "--days": true, "--all": false, "--json": false, "--check": false } },
  doctor: { flags: {} },
  logs: { flags: {} },
  demo: { flags: {} },
  cli: { flags: {} },
  model: { flags: { "--control": true, "--json": false, "--url": true, "--api": true, "--label": true, "--no-key": false } },
  shots: { flags: {} },
  status: { flags: {} },
  queue: { flags: { "--all": false, "--after": true, "--design": true, "--needs-user": false, "--parallel": false, "--dev": true, "--replaces": true } },
  limits: { flags: LIMITS_FLAGS },
  chat: CHAT,
  analyst: { flags: { "--date": true } },
  update: { flags: {} },
  celeris: CELERIS,
  app: { flags: { "--config": true, "--live": false, "--no-live": false, "--label": true, "--remove": false, "--without": true, "--with": true } },
  release: { flags: { "--note": true, "--to": true } },
  context: { flags: { "--probe": false } },
  task: TASK,
  retry: { flags: {} },
  extend: { flags: {} },
  "waive": { flags: {} },
  "cancel": { flags: {} },
  solo: { flags: {} },
  ok: { flags: {} },
  scheda: { flags: { "--days": true, "--json": false } },
  no: { flags: {} },
  resume: { flags: {} },
  close: { flags: {} },
  help: { flags: {} },
  persist: { flags: {} },
  watch: { flags: {} },
  browser: { flags: {} },
  studio: { flags: { "--port": true, "--dev": false } },
};
