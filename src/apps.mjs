// Ambienti obbligatori di un'app: l'unico posto che legge e scrive ~/.yano/apps.json e che dice
// se production esiste davvero (contratto t67, A/B). Funzioni pure tranne load/save.
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson } from "./config.mjs";

export const appsFile = (home = HOME) => path.join(home, "apps.json");
// Stato dei rilasci: un file per app, scritto solo da codice (contratto t67, B).
export const releaseFile = (app, home = HOME) => path.join(home, "releases", `${app}.json`);

export const empty = () => ({ version: 1, apps: {} });

export function load(home = HOME) {
  const file = appsFile(home);
  if (!fs.existsSync(file)) return empty();
  const raw = readJson(file);
  if (raw?.version !== 1) throw new Error(`apps.json: version ${raw?.version ?? "missing"} not supported (1 is required)`);
  return { version: 1, apps: raw.apps ?? {} };
}

export function save(state, home = HOME) {
  const file = appsFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, apps: state.apps }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return state;
}

export const loadRelease = (app, home = HOME) => {
  const file = releaseFile(app, home);
  return fs.existsSync(file) ? readJson(file) : { version: 1, app, environments: {}, history: [] };
};

export function saveRelease(release, home = HOME) {
  const file = releaseFile(release.app, home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...release }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return release;
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** L'app di un progetto: `project` è l'unica associazione, nessun percorso alternativo. */
export function appOf(project, state = load()) {
  if (!project) return null;
  const wanted = real(project);
  for (const [name, app] of Object.entries(state.apps)) {
    if (app?.project && real(app.project) === wanted) return { name, app };
  }
  return null;
}

/**
 * L'unica regola di stato (A): `production` esiste se yano ha un record di rilascio oppure se
 * l'app era già in linea quando è stata adottata. Il record prevale e non si riscrive apps.json.
 */
export const liveNow = (app, release) => (release?.environments?.production ?? null) != null || app?.production?.live === true;

/** I nomi che non devono mai arrivare a development (§G1). */
export const productionNames = (app) => [
  ...new Set([app?.production?.server, app?.database?.productionSecret, ...(app?.productionEnv ?? [])].filter(Boolean)),
];

export const releaseFixes = (playbook) => [...new Set((playbook?.steps ?? []).flatMap((s) => s.fixes ?? []))];

/** I tre passi del rilascio, aggiunti al playbook del task e mai al file (§E2). */
export function releaseSteps(playbook) {
  const fixes = releaseFixes(playbook);
  return [
    { id: "staging", type: "release", phase: "staging", needs: ["merge"], limitMin: 15 },
    { id: "approve", type: "approval", needs: ["staging"], fixes, limitMin: 0 },
    { id: "release", type: "release", phase: "production", needs: ["approve"], limitMin: 15 },
  ];
}

/** Ambienti che l'utente può togliere: development è il worktree e c'è sempre. */
export const OPTIONAL_ENVS = ["staging", "production"];
export const enabledEnvs = (app) => ["development", ...OPTIONAL_ENVS.filter((e) => !(app?.disabled ?? []).includes(e))];

/**
 * Il playbook che rilascia: `app: true` e un merge, e almeno un passo correggibile.
 * Senza staging non si rilascia niente (production riceve solo ciò che è stato provato in staging);
 * senza production ci si ferma allo staging. In entrambi i casi il task si chiude con `yano ok`.
 */
export function withRelease(playbook, disabled = []) {
  if (!playbook?.app || disabled.includes("staging")) return playbook;
  if (!playbook.steps.some((s) => s.type === "merge")) throw new Error("app playbook without a merge");
  if (!releaseFixes(playbook).length) throw new Error("app playbook without correctable steps: no gate says who to go back to");
  const ids = new Set(playbook.steps.map((s) => s.id));
  for (const s of releaseSteps(playbook)) if (ids.has(s.id)) throw new Error(`app playbook with step "${s.id}": the engine adds the release`);
  const added = releaseSteps(playbook).filter((s) => s.id === "staging" || !disabled.includes("production"));
  return { ...playbook, steps: [...playbook.steps, ...added] };
}

export const TRANSFORMS = ["email", "phone", "name", "address", "iban", "id", "date", "freeText"];
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const HOST_PORT = /^[A-Za-z0-9._-]{1,200}:\d{1,5}$/;
const isUrl = (u) => /^https:\/\/[^\s]+$/.test(String(u ?? "")) && !/localhost|127\.0\.0\.1/.test(String(u));

/** Gli errori di configurazione di §A: nessun default silenzioso, nessun valore nelle risposte. */
export function validate(name, app, { servers = [], state = empty() } = {}) {
  const errors = [];
  const has = (v) => v !== undefined && v !== null && v !== "";
  if (!app?.project || !path.isAbsolute(app.project)) errors.push(`the project of app ${name} is missing`);
  const other = Object.entries(state.apps).find(([n, a]) => n !== name && a?.project && app?.project && real(a.project) === real(app.project));
  if (other) errors.push(`project already linked to app ${other[0]}`);
  if (!["files", "docker"].includes(app?.deploy?.kind)) errors.push(`deploy.kind is required (files or docker)`);
  const on = OPTIONAL_ENVS.filter((e) => enabledEnvs(app).includes(e));
  for (const env of on) {
    if (!has(app?.[env]?.server)) errors.push(`the production target is required (where it runs: server and address)`);
  }
  const serverNames = new Set(servers);
  for (const env of on) {
    const s = app?.[env]?.server;
    if (has(s) && servers.length && !serverNames.has(s)) errors.push(`server not registered: ${s} (yano server add …)`);
  }
  if (has(app?.staging?.server) && app.staging.server === app?.production?.server) errors.push("staging and production cannot be on the same server");
  for (const env of on) {
    const u = app?.[env]?.url;
    if (!has(u)) errors.push(`the production target is required (where it runs: server and address)`);
    else if (!isUrl(u)) errors.push(`${env}.url must be https and not localhost`);
  }
  if (has(app?.staging?.url) && app.staging.url === app?.production?.url) errors.push("staging and production cannot have the same address");
  if (!["tailnet", "auth"].includes(app?.staging?.access)) errors.push("staging deve essere privato (tailnet o auth)");
  if (!app?.staging?.env || typeof app.staging.env !== "object") errors.push("staging.env is required (variables of the staging environment)");
  else for (const k of Object.keys(app.staging.env)) if (!ENV_NAME.test(k)) errors.push(`invalid variable name: ${String(k).slice(0, 40)}`);
  if (!Array.isArray(app?.staging?.egressAllow)) errors.push("the list of allowed external destinations is required (staging.egressAllow)");
  else for (const h of app.staging.egressAllow) if (!HOST_PORT.test(String(h))) errors.push(`invalid external destination: ${String(h).slice(0, 60)}`);
  if (!app?.production?.live && app?.production?.live !== false) errors.push("say whether production is already online (production.live: true|false)");
  if (app?.production?.live === true && !has(app?.production?.label)) errors.push("production is live: the label of the online version is required (production.label)");
  for (const [key, value] of Object.entries(app?.integrations ?? {})) {
    if (!["off", "sandbox"].includes(value)) errors.push(`integration ${key} is not off|sandbox`);
  }
  if (!app?.integrations || !Object.keys(app.integrations).length) errors.push("the integrations are required (all off or sandbox)");
  if (app?.scheduledJobs !== "off") errors.push("i job schedulati di staging devono essere off (scheduledJobs)");
  if (!has(app?.database?.stagingSecret) || !has(app?.database?.productionSecret)) errors.push("the two database secrets are required (database.stagingSecret, database.productionSecret)");
  if (has(app?.database?.stagingSecret) && app.database.stagingSecret === app.database.productionSecret) errors.push("staging and production cannot use the same database secret");
  if (app?.database?.engine !== "postgres") errors.push("data copy is supported only with database.engine: postgres");
  const tables = app?.personal?.tables;
  if (!tables || typeof tables !== "object" || !Object.keys(tables).length) errors.push("the data classification is missing (personal.tables)");
  else {
    for (const [table, rule] of Object.entries(tables)) {
      if (!rule || typeof rule !== "object") errors.push(`the classification of column ${table}.* is missing`);
      else for (const [col, t] of Object.entries(rule.columns ?? {})) if (!TRANSFORMS.includes(t)) errors.push(`the classification of column ${table}.${col} is missing`);
    }
  }
  if (!has(app?.seed)) errors.push("the fake data command is required (seed)");
  return errors;
}

/** Ciò che gli agenti possono sapere: versioni e se c'è un rilascio in attesa. Mai indirizzi (§H). */
export function environmentsOf(app, release) {
  return {
    staging: release?.environments?.staging?.commit ?? null,
    production: release?.environments?.production?.commit ?? null,
    pending: !!release?.pending,
  };
}

/** `yano release`: per ogni ambiente la versione, e da dove viene. */
export function environmentLines(app, release) {
  const environments = release?.environments ?? {};
  const label = (kind) => {
    const e = environments[kind];
    if (!e) return kind === "production" && app?.production?.live ? `${app.production.label ?? "?"} (fuori yano)` : "—";
    return `${e.commit ?? "?"} (yano)`;
  };
  const lines = [
    `App ${release?.app ?? "?"}: sviluppo, staging, production`,
    `development: ${environments.development?.commit ?? "—"}`,
    `staging: ${label("staging")}${environments.staging?.dataMode ? `, dati ${environments.staging.dataMode}` : ""}`,
    `production: ${label("production")}`,
  ];
  if (release?.pending) lines.push(`in attesa di decisione: ${release.pending.commit ?? "?"}`);
  return lines;
}

/** Il testo per l'umano che deve decidere (§H): deterministico, nessun LLM. */
export function releaseText(task, { app, commit, digest, stagingUrl, dataMode, protections, label } = {}) {
  const audited = protections && Object.values(protections).every((v) => v === true);
  const lines = [
    `Task ${task.id} — ${task.title}: versione pronta in staging.`,
    `App ${app}, versione ${String(commit ?? "?").slice(0, 7)}${digest ? ` (${digest})` : ""}, dati ${dataMode === "fake" ? "finti" : "anonimizzati"}${audited ? ", protezioni verificate" : ""}.`,
    `Prova: ${stagingUrl}`,
    `Cosa provare: ${task.title}; file toccati: ${(task.steps?.backend?.files ?? []).join(", ") || "—"}; frontend: ${task.steps?.frontend?.frontendKind ?? task.steps?.plan?.frontendKind ?? "nessuna"}.`,
  ];
  if (label) lines.push(`Before yano, production was ${label}: this is the first version released by yano.`);
  lines.push(
    "",
    `Poi decidi: yano release approve ${task.id} | yano release reject ${task.id} --note "…"`,
    `Da Telegram: /rilascio ok ${task.id} | /rilascio no ${task.id} <nota>`,
  );
  return lines.join("\n");
}
