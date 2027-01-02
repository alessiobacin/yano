// Motore yano: unico proprietario dello stato dei task. Nessun LLM.
import * as consumption from "./consumption.mjs";
import { limitsConfig, effectiveLimits as limitsEffectiveFn } from "./limits.mjs";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as engine from "./engine.mjs";
import { inventory } from "./inventory.mjs";
import * as parityApi from "./parity.mjs";
import { connect, T, teamTopics } from "./bus.mjs";
import * as boxApi from "./box.mjs";
import * as supervision from "./supervision.mjs";
import * as mcptools from "./mcptools.mjs";
import * as designApi from "./design.mjs";
import { ensureSecrets, secretsFile } from "./secrets.mjs";
import * as recurring from "./recurring.mjs";
import * as serverwatch from "./serverwatch.mjs";
import { createNotifier, isQuestion, send as sendTelegram, presence, readConfig as readNotifyConfig } from "./notify.mjs";
import { startTelegram } from "./telegram.mjs";
import * as env from "./env.mjs";
import * as vault from "./vault.mjs";
import * as appsApi from "./apps.mjs";
import { recordDecision } from "../broker/lib/broker/release.mjs";
import * as tasklog from "./tasklog.mjs";
import * as diary from "./diary.mjs";
import * as memory from "./memory.mjs";
import { applyOverlay } from "./mcpmanage.mjs";
import * as teamExtras from "./teamextras.mjs";
import * as teamConfig from "./teamconfig.mjs";
import { startOmShim, omConfig, yanoScope, omSearch, formatHits } from "./omshim.mjs";
import { PORT as GATEWAY_PORT } from "./gateway.mjs";
import { startMcp } from "./mcp.mjs";
import { createHeavyGate } from "./heavy.mjs";
import { createLane } from "./lane.mjs";
import * as accessApi from "./access.mjs";
import { expireRequests, isCommand, openRequest, settleRequests, takeRequest } from "./requests.mjs";
import { startPage } from "./statuspage.mjs";
import { scan, writeScan } from "./scan.mjs";
import { runVisual, writeVisual, summaryLines, readLearned, saveLearned } from "./visual.mjs";
import { loadModels } from "./visual/ask.mjs";
import { spawn } from "node:child_process";
import { formatTokens } from "./usage.mjs";
// Proroghe concesse: ledger taskTokens (t162) + extraTokens storico dei task vecchi.
const prorogheConcesse = (task) => Math.max(0, Number(task?.extraTokens) || 0) + (task?.grants ?? []).filter((g) => g.field === "taskTokens").reduce((s, g) => s + (Number(g.amount) || 0), 0);
import * as oversight from "./oversight.mjs";
import { askAdvisor } from "./advisor.mjs";
import { existsTeam, HOME, ROOT, AUTO_MODEL, readJson, writeJson, loadTeam, loadPlaybook, listTeams, teamDir, agentDirOf, modelRuleErrors, loadLevels, resolveTeam, snapshotModels, teamPlaybooks, pickModel } from "./config.mjs";
import { gcTeam } from "./gc.mjs";
import { branchExists, createWorktree, commitFiles, mergeTask, removeWorktree, head, changedFiles, changedPaths, diffRange, git, changedBetween, projectFiles } from "./git.mjs";
import * as developmentApi from "./development.mjs";
import { ensureReport, cachedReport, firstFailure, reportPath, readReport, writeReport, labelTriage, suiteBlocking, runChecks, targetedTests, runTargeted, timeoutMs, redact, suiteEnv, runDeclared } from "./tests.mjs";
import { preflight } from "./preflight.mjs";
import * as selfUpdateApi from "./selfupdate.mjs";
import * as codeMapApi from "./codemap.mjs";
import { reindexCode, engineCodeConfig } from "./omcode.mjs";
import { measureIsolated } from "./browserbridge/run.mjs";
import { run as childRun } from "./child.mjs";
import * as herdrApi from "./herdr.mjs";
import * as queueApi from "./queue.mjs";
import { parallelLimits, parallelTouched, setParallelLimit, DEFAULT_PARALLEL } from "./limits.mjs";
import * as analystApi from "./analyst.mjs";
import * as analystRun from "./analystrun.mjs";
import * as healthApi from "./health.mjs";
import { effectiveLevels, improve, swapText, modeText, stateKey } from "./fallback.mjs";
import { selectReviewer } from "./review.mjs";
import * as profiles from "./profiles.mjs";
import { availabilityFile } from "./gateway.mjs";
import * as mcpOauth from "./mcpoauth.mjs";
import { loadDeclaredLevels, levelsRuleErrors, levelsErrors, writeActive, readActive, levelsHash } from "./config.mjs";
import * as teamsApi from "./teams.mjs";
import * as projectsApi from "./projects.mjs";
import { install as installDeps } from "./deps.mjs";
import * as procsApi from "./procs.mjs";
import { agentStatus, createWatchdog, hurryText, nudgeText } from "./watchdog.mjs";
import * as celeris from "./celeris.mjs";
import * as whatsappApi from "./whatsapp.mjs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { REV, shortRev, sameRev } from "./rev.mjs";
import * as unfreezeApi from "./unfreeze.mjs";

const ORCH = "orchestrator";
const RELAUNCH_WINDOW = 10 * 60_000;
// I controllori ricevono il pacchetto di revisione: la suite la esegue il motore, una volta per commit.
const CONTROL_KINDS = new Set(["review", "gate", "judgment"]);

// Pacchetto di revisione: il lavoro lo legge chi chiama (Mac o container), qui si impagina.
// `commit` è la HEAD da controllare: serve al motore per riconoscere un rapporto vecchio.
export function reviewPack(task, a, pack) {
  if (!CONTROL_KINDS.has(a.kind) || !task.tests) return undefined;
  const diff = pack?.diff ?? "";
  const diffFile = path.join(task.root, ".yano", "review", `${a.step}.diff`);
  if (diff.length > engine.DIFF_LIMIT) {
    fs.mkdirSync(path.dirname(diffFile), { recursive: true });
    fs.writeFileSync(diffFile, diff + "\n");
  }
  // readReport ripulisce i valori sensibili noti: un rapporto vecchio non può riportarli nel brief.
  const report = task.tests.commit ? readReport(task.root, task.tests.commit) : null;
  return { commit: pack?.commit ?? null, files: pack?.files ?? "", diff, diffFile, testsFile: task.tests.commit ? reportPath(task.root, task.tests.commit) : undefined, tests: { ...task.tests, errors: report?.errors ?? "" } };
}

// Cosa può chiedere un agente in container parlando sotto yano/teams/<team>: chiedere il permesso
// sì (serve al broker), approvare mai: la decisione è dell utente sul Mac.
export const TEAM_OPS = new Set(["submit", "consult", "consulted", "guard", "progress"]);

// Esito reale di commitFiles: l'indice del Mac si aggiorna solo quando nasce un commit.
// Nel container il commit vive solo là: l'indice si aggiorna al merge, mai sul worktree interno.
export async function commitStep(task, step, files, { log = () => {}, onError, boxes = boxApi, commit = commitFiles, reindex = reindexCode } = {}) {
  let committed = false;
  try {
    committed = commit(task.worktree, files, `yano(${step}): ${task.title}`, task.box ? boxes.worktreeGit(task.team, task.worktree, task.agentUid ?? null) : undefined);
  } catch (err) {
    if (onError) await onError({ event: "commit_failed", step, reason: err.message });
    else throw err;
  }
  if (committed && !task.box) await reindex(task.worktree ?? task.root, { log }).catch((err) => log(`[code-index] ${err.message}`));
  return committed;
}

/** Ogni quanto il motore ricontrolla le credenziali mancanti. Default 60s, minimo 5s. */
export function credentialsRecheckMs(env = process.env) {
  const raw = Number(env.YANO_CREDENTIALS_RECHECK_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 60_000;
  return Math.max(5_000, Math.round(raw));
}

// La validazione dei nomi sta nel motore (puro): qui si usa quella, una sola definizione.
const normalizeCredentials = engine.normalizeCredentials;

// Guasto d'ambiente, non della voce: la coda si ferma, la voce resta in attesa (contratto v27, B).
const envError = (err) => Object.assign(err instanceof Error ? err : new Error(String(err)), { env: true });

// Il package.json del progetto decide se c'è un'interfaccia: assente va bene, illeggibile no.
function readPackage(project) {
  const file = path.join(project, "package.json");
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`package.json not readable: ${err.message}`);
  }
}

// Dà al motore solo ciò che serve a decidere: stato, motivo, rilievi, modelli, chiamate, copertura.
function visualResultOf(report) {
  const status = report.status ?? "failed";
  const errors = report.errors ?? [];
  const summary = status === "ok" || status === "partial"
    ? summaryLines(report).join("\n")
    : errors[0] ?? (status === "unavailable" ? "nessun modello ha risposto" : "QA visuale non eseguita");
  return {
    status, summary, findings: report.findings ?? [], probes: report.probes ?? [], models: report.models ?? [], calls: report.calls ?? 0,
    measures: report.measures ?? [], scope: report.scope ?? "full", notTried: report.notTried ?? [], engines: report.engines ?? [], recheck: !!report.recheck,
  };
}

// Runtime dell'orchestratore, fuori da ~/.yano: prompt, script e cartella agent dei suoi file.
export const orchestratorRuntime = () => path.join(process.env.YANO_WORK || path.join(os.homedir(), "yano-work"), "orchestrator");

/**
 * Prepara prompt, agent dir e script di lancio dell'orchestratore. Nessun isolamento di sistema: il
 * limite è l'elenco di strumenti passato a `--tools` (contratto v30).
 */
export function prepareOrchestrator({ runtime, promptSource, owner = "", model, gatewayUrl, gatewayKey, mqttUser, mqttPassword, vault: vaultInfo = {}, spec = {}, herdr = herdrApi, home = os.homedir(), yanoHome = HOME } = {}) {
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const promptFile = path.join(runtime, "orchestrator.md");
  fs.writeFileSync(promptFile, fs.readFileSync(promptSource, "utf8").replaceAll("{{owner}}", owner), { mode: 0o600 });
  const agentDir = path.join(runtime, "agent");
  herdr.prepareAgentDirs({ orchestrator: { dir: agentDir, baseUrl: gatewayUrl, apiKey: gatewayKey } });
  const command = herdr.agentCommand({ id: ORCH, role: ORCH, cwd: home, team: "dev", spec: { ...spec, model }, promptFile, extensions: herdr.ORCHESTRATOR.extensions, agentDir, allowTools: herdr.ORCHESTRATOR_TOOLS });
  // Ambiente a lista bianca: niente valori di .env, niente chiavi vere, niente socket da reindirizzare.
  const envMap = {
    ...command.env,
    YANO_HOME: yanoHome,
    ...(owner ? { YANO_OWNER: owner } : {}),
    ...(mqttUser ? { YANO_MQTT_USER: mqttUser } : {}),
    ...(mqttPassword ? { YANO_MQTT_PASSWORD: mqttPassword } : {}),
    ...(vaultInfo.url && vaultInfo.token ? { YANO_VAULT_URL: vaultInfo.url, YANO_VAULT_TOKEN: vaultInfo.token } : {}),
  };
  const script = herdr.launchScript({ id: ORCH, env: envMap, cwd: home, args: command.args, runDir: runtime });
  return { script, promptFile, agentDir, env: envMap };
}

/**
 * Il token del broker non passa mai da argv: dentro un container `launchScript` lo serializza in `-e`
 * e chiunque legge /proc. Lo si sposta nel file 0600 dei segreti, che è già il canale riservato.
 * `YANO_MCP` porta il bearer del broker negli header, quindi stesso trattamento.
 */
export function splitBrokerEnv(env, vaultInfo, secrets = {}) {
  const clean = { ...env };
  const hidden = { ...secrets };
  if (vaultInfo?.token) {
    hidden.YANO_VAULT_URL = vaultInfo.url;
    hidden.YANO_VAULT_TOKEN = vaultInfo.token;
    if (clean.YANO_MCP) { hidden.YANO_MCP = clean.YANO_MCP; delete clean.YANO_MCP; }
  }
  return { env: clean, secrets: hidden };
}

export function startDaemon({ herdr = herdrApi, health = healthApi, boxes = boxApi, procs = procsApi, log = console.log, graceMs = 90_000, tickMs = 30_000, envRetryMs = 60_000, watch = {}, boxed = (team) => !!team.container, notifier = createNotifier({ log }), deliver = sendTelegram, visual, update = {}, tests = {}, credentials = { missing: vault.missingCredentials }, analyst = {}, whatsapp = whatsappApi, fallback = {}, capAdvisor = askAdvisor, memorySearch = omSearch, watched = null, browser = measureIsolated } = {}) {
  const dir = path.join(HOME, "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const tasks = new Map(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => {
    const t = readJson(path.join(dir, f));
    return [t.id, t];
  }));
  // Un lavoro alla volta sullo stato; chi aspetta a lungo lascia la corsia agli altri task (src/lane.mjs).
  const lane = createLane();
  // Task con un lavoro lungo in corso fuori dalla corsia: i loro messaggi aspettano, i controlli a tempo li saltano.
  const busyTasks = new Map();
  const aside = async (id, label, job) => {
    if (!lane.held()) return job();
    if (!id || busyTasks.has(id)) return lane.aside(job);
    let end;
    busyTasks.set(id, { label, at: Date.now(), done: new Promise((r) => (end = r)) });
    try { return await lane.aside(job); }
    finally { busyTasks.delete(id); end(); }
  };
  const queued = (fn) => lane.enter(fn);
  // Un'operazione su un task che ha un lavoro lungo in corso aspetta la fine di quello, senza fermare gli altri.
  const enqueue = async (id, fn) => {
    for (;;) {
      const busy = id ? busyTasks.get(id) : null;
      if (busy) { await busy.done; continue; }
      const r = await queued(async () => (id && busyTasks.has(id) ? { again: true } : { value: await fn() }));
      if (!r.again) return r.value;
    }
  };
  // Un controllo a tempo che sta ancora girando (aspetta fuori dalla corsia) non ne fa partire un secondo.
  const turning = new Set();
  const solo = async (name, fn) => {
    if (turning.has(name)) return;
    turning.add(name);
    try { return await fn(); } finally { turning.delete(name); }
  };
  const online = new Set();
  // Lanci rinviati durante un aggiornamento: un incarico aperto non deve fermare l'aggiornamento.
  const postponedIds = new Set();
  const beats = new Map();
  const watchdog = createWatchdog({ cfg: watch });
  const timing = new Map();
  // Etichette del watchdog in attesa: lo stato vero si rilegge dopo, non si inventa.
  const watchLabels = new Map();
  const WATCH_LABEL_MS = 120_000;
  const client = connect({ clientId: "yano-engine" });
  // I workspace dei team residenti restano aperti con la tab "in attesa": la chiusura dei task non li
  // tocca. Si ricreano all'avvio e a ogni giro del monitor, se Herdr o yano sono ripartiti. Se Herdr
  // non risponde si scrive nel log: il motore non cade.
  const keepWorkspaces = () => {
    const labels = listTeams().filter((t) => !t.onDemand).map((t) => t.label ?? t.name);
    try { herdr.ensureWorkspaces?.(labels, { onError: (label, err) => log(`workspace ${label}: ${err.message}`) }); } catch (err) { log(`workspace residenti: ${err.message}`); }
  };
  keepWorkspaces();
  const orchFile = path.join(HOME, "run", "orchestrator.json");
  // A task concluso il registro dettagliato si salva da solo (una volta per stato), senza fermare il motore.
  const recordTask = (t) => {
    if (!["review_pending", "release_pending", "done", "cancelled"].includes(t.status) || t.logged === t.status) return;
    t.logged = t.status;
    setImmediate(() => {
      (async () => {
        const team = loadTeam(t.team);
        await tasklog.saveTaskLog(t, { team, boxes: boxed(team) ? boxes : {} });
      })().catch((err) => log(`[${t.id}] task record not written: ${err.message}`));
    });
  };
  const save = (t) => {
    const { promoted } = settleRequests(t);
    // La prossima richiesta in coda diventa quella da decidere: se il suo passo è fermo, qualcuno deve saperlo.
    if (promoted && t.steps?.[promoted.step]?.status === "blocked" && client.connected) notifyOrch(t, { step: promoted.step, event: "question", reason: promoted.why ?? promoted.label, pending: requestLabel(promoted) })?.catch?.(() => {});
    recordTask(t);
    writeJson(path.join(dir, `${t.id}.json`), t);
    try { diary.write(t); } catch (err) { log(`[${t.id}] log not written: ${err.message}`); }
  };
  for (const task of tasks.values()) if (engine.migrateStartCommand(task)) save(task);
  // Richieste rimaste aperte su task già finiti (t229): si chiudono.
  for (const task of tasks.values()) if (settleRequests(task).expired.length) save(task);
  // Prove pesanti una alla volta (t91): un solo semaforo per suite, stability, parity e QA visuale.
  // Il resto del lavoro dei task resta parallelo. Lock su file: vale anche fra vecchio e nuovo motore.
  const heavyGate = createHeavyGate({ file: path.join(HOME, "run", "heavy.lock") });
  const heavy = { run: (info, fn) => aside(info.taskId, info.kind ?? "prova", () => heavyGate.run(info, fn)) };
  const heavyWait = (task, step, label) => () => {
    const text = `in attesa del turno: ${label}`;
    log(`[${task.id}] ${text}`);
    engine.record(task, { type: "heavy_wait", step: step ?? null, text });
    save(task);
  };
  // Pausa = cronometro azzerato (v35, A): il tempo fermo non entra mai nel conteggio del passo.
  const pauseStretch = (task, role) => {
    const a = task?.assignments?.[role];
    if (!a || (a.working === false && !a.since)) return;
    a.working = false;
    delete a.since;
    save(task);
  };
  // Un riavvio del motore è una pausa: all'avvio ogni incarico riparte fermo e riparte da zero.
  for (const task of tasks.values()) {
    if (task.status !== "running") continue;
    for (const role of Object.keys(task.assignments ?? {})) pauseStretch(task, role);
  }
  // Un ricordo rifiutato a monte lascia una riga qui e nel task: mai in silenzio (contratto v26, C).
  const remember = (task, list) => memory.remember(task, list, {
    save: () => save(task),
    onError: (reason) => {
      const text = `memory not written: ${reason}`;
      log(`[${task.id}] ${text}`);
      (task.log ??= []).push({ at: new Date().toISOString(), text });
    },
  });
  // All'avvio: prima i testi persi (`recover`), poi il ritentativo dei ricordi non salvati.
  for (const task of tasks.values()) {
    if (task.memory?.enabled !== true) continue;
    // Anche le vecchie voci senza id (il difetto delle 150) vanno recuperate, non solo la coda.
    const needs = (task.memory.queue ?? []).length || (task.memory.written ?? []).some((w) => !w.id);
    if (!needs) continue;
    memory.recover(task);
    save(task);
    // Il proxy della memoria parte insieme al motore: un flush immediato trovava la porta chiusa, tre errori
    // aprivano l'interruttore per 10 minuti e scattava un falso «om giù». Si aspetta che sia su.
    void (async () => {
      for (const end = Date.now() + 60_000; Date.now() < end; ) {
        if ((await memory.ping({ timeoutMs: 1000 }).catch(() => ({ ok: false }))).ok) break;
        await new Promise((r) => setTimeout(r, 2000).unref?.());
      }
      memory.breakerReset();
      await memory.flush(task, { save: () => save(task), onError: (reason) => {
        const text = `memory not written: ${reason}`;
        log(`[${task.id}] ${text}`);
        (task.log ??= []).push({ at: new Date().toISOString(), text });
      } });
    })();
  }
  // YANO_MEMORY=off vale anche per i task già creati: la misura deve dirlo.
  for (const id of memory.alignMemory(tasks.values())) {
    save(tasks.get(id));
    log(`memory: off (YANO_MEMORY=off): ${id} no longer measures the memory`);
  }
  const diaryFile = (task) => (task.root ? diary.fileFor(task) : undefined);
  const owned = (text) => text.replaceAll("{{owner}}", env.owner());
  // Sul Mac l'agente legge la memoria dal gateway col token del team: stessi permessi dei container,
  // e nessuna chiave master di memoria esce mai dal motore. Senza token lo si dice e la memoria
  // resta spenta per quell'agente (mai un silenzio: sembrerebbe un servizio fermo).
  // Token del team per la memoria degli agenti: `error` dice perché manca, se è un errore.
  // Memorizzato (vedi memory.tokenMemo): il brief non rilegge secrets.json a ogni incarico.
  // Il sigillo è la data di modifica di secrets.json: `yano vault token --rotate` riscrive il file
  // (in un altro processo), quindi il vecchio token non resta in cache.
  const secretsMark = () => {
    try {
      return String(fs.statSync(secretsFile).mtimeMs);
    } catch {
      return "";
    }
  };
  const agentMemoryToken = memory.tokenMemo((team) => {
    try {
      return { token: ensureSecrets([team]).gateway?.[team] ?? null };
    } catch (err) {
      return { token: null, error: err.message };
    }
  }, secretsMark, { intervalMs: memory.TOKEN_RECHECK_MS });
  // HOME dell'agente: una cartella vuota per task (dentro la sua cartella temporanea) con una
  // identità git minima, perché i conflitti si chiudono con un commit dell'agente. Niente chiavi.
  const sanitizedHome = (task) => {
    // Fuori da `~/.yano` e dalla HOME vera: da qui `..` non porta ai segreti del motore.
    const home = path.join(os.tmpdir(), "yano-agenti", task.id);
    if (!fs.existsSync(home)) {
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = yano\n\temail = yano@localhost\n[safe]\n\tdirectory = *\n", { mode: 0o600 });
    }
    return home;
  };
  const memoryAgentEnv = (team) => {
    if (!memory.enabled()) return {};
    const { token, error } = agentMemoryToken(team);
    // Un avviso solo, e solo quando la memoria resta spenta: niente rumore quando funziona.
    if (!token) log(memory.agentWarning(team, error));
    return memory.agentEnv({ token, port: GATEWAY_PORT });
  };
  // Gli agenti leggono il grafo dal gateway col token del team: nessuna chiave di scrittura di om.
  const codeAgentEnv = (task) => {
    if (!engineCodeConfig()) return {};
    const { token } = agentMemoryToken(task.team);
    if (!token) return {};
    const scope = env.envFor(task.team, loadTeam(task.team)).OMNI_YANO_SCOPE || process.env.OMNI_YANO_SCOPE || yanoScope(task.root || ROOT);
    const host = task.box ? "host.docker.internal" : "127.0.0.1";
    return {
      YANO_TEAM_TOKEN: token,
      YANO_CODE_URL: `http://${host}:${GATEWAY_PORT}/code`,
      ...(scope ? { OMNI_YANO_SCOPE: scope } : {}),
    };
  };
  const agentId = (task, role) => `${task.id}.${role}`;
  // task.box si decide alla creazione: cambiare team.json non tocca i task in corso.
  const root = (task) => (task?.box ? teamTopics(task.team) : "yano");
  const rootOf = (id) => root(tasks.get(id.split(".")[0]));
  const inbox = (id) => T.inbox(id, rootOf(id));
  const wtGit = (task) => (task.box ? boxes.worktreeGit(task.team, task.worktree) : undefined);
  const requestLabel = (p) => (p ? `${p.label}${isCommand(p) && p.id ? ` (richiesta ${p.id})` : ""}` : undefined);
  const notify = (task, e) => {
    if ((e.event === "blocked" || e.event === "question") && task.steps[e.step]) task.steps[e.step].blockReason = e.reason;
    const msg = { type: "notify", taskId: task.id, title: task.title, diary: diaryFile(task), pending: requestLabel(task.pending), ...e };
    log(`[${task.id}] ${e.event} ${e.step ?? ""} ${e.reason ?? ""}`);
    // L'accesso lo chiede il motore all'utente, con il codice: svegliare l'orchestratore sarebbe un giro a vuoto.
    if (e.event === "credentials" && task.pending?.access) return;
    // Blocchi e ritardi di un passo sono del manager del team, non dell'orchestratore: restano nel diario
    // del task e nel log. All'orchestratore arriva solo ciò che riguarda il task (task_blocked, task_overdue).
    if (MANAGER_DESK.has(e.event)) {
      const text = `manager ${e.event}${e.step ? " " + e.step : ""}: ${e.reason ?? ""}`.slice(0, 400);
      task.log.push({ at: new Date().toISOString(), text });
      engine.record(task, { type: "manager", text });
      save(task);
      return;
    }
    return client.send(inbox(ORCH), msg);
  };
  const MANAGER_DESK = new Set(["blocked", "still_blocked", "slow", "commit_failed"]);
  // Avviso all'orchestratore su un task (non su un agente).
  const notifyOrch = (task, e) => {
    log(`[${task.id}] ${e.event} ${e.step ?? ""} ${e.reason ?? ""}`);
    return client.send(inbox(ORCH), { type: "notify", taskId: task.id, title: task.title, diary: diaryFile(task), ...e });
  };
  // Nel container il worktree non sta sul Mac: file e diff li stampa la stessa CLI laggiù.
  const packOf = async (task) =>
    task.box
      ? JSON.parse(await boxes.exec(task.team, ["node", path.join(boxes.APP, "src", "tests.mjs"), task.worktree ?? task.root, task.base, "--pack"]))
      : { commit: head(task.worktree), files: changedFiles(task.worktree, task.base), diff: diffRange(task.worktree, task.base) };
  // Se il pacchetto non si legge il brief dice che il rapporto non vale per questo commit.
  const safePack = async (task) => {
    try {
      return await packOf(task);
    } catch {
      return undefined;
    }
  };
  // Memoria nell'incarico (v19): poche righe, tetti stretti, servizio giù tollerato. Mai un throw.
  const briefFor = async (task, a, pkg) => {
    let mems = [];
    if (a.kind !== "review" && task.memory?.enabled === true) {
      // Anche quando il motore potrebbe leggere la memoria, l'agente non può senza il suo token:
      // il brief lo dice invece di lasciarglielo scoprire dallo strumento.
      if (!agentMemoryToken(task.team).token) mems = { unavailable: true, reason: "the team token is missing" };
      else {
        try { mems = await memory.recall(task, a); }
        catch { mems = { unavailable: true }; }
      }
    }
    const list = Array.isArray(mems) ? mems : [];
    task.steps[a.step].memory = { used: list.length, chars: list.reduce((n, m) => n + m.text.length, 0) };
    const text = engine.brief(task, a, pkg, mems);
    const map = await mapFor(task, a);
    return map.length ? `${text}\n\n${map.join("\n")}` : text;
  };
  // Mappa del codice (src/codemap.mjs): nei passi di lavoro i file del piano, nei controlli quelli toccati.
  // Il piano non la riceve: non sa ancora quali file. YANO_CODEMAP=off la spegne.
  const mapFor = async (task, a) => {
    if (process.env.YANO_CODEMAP === "off" || !task.worktree || a.step === task.playbook?.steps?.[0]?.id) return [];
    try {
      const files = a.kind === "work" ? task.paths ?? [] : [...new Set([...(task.touched ?? []), ...(task.paths ?? [])])];
      if (!files.length) return [];
      // Letture asincrone e in parallelo: git sincrono qui fermava il motore per tutta la costruzione del brief.
      const show = (f) => (task.box
        ? childRun("docker", ["exec", boxes.boxName(task.team), "git", "-C", task.worktree, "show", `HEAD:${f}`], { timeout: 10_000 })
        : childRun("git", ["-C", task.worktree, "show", `HEAD:${f}`], { timeout: 10_000 })).then((r) => (r.status === 0 ? String(r.stdout) : null));
      const list = [...new Set(files)].slice(0, 12);
      const texts = new Map(await Promise.all(list.map(async (f) => [f, await show(f).catch(() => null)])));
      const out = codeMapApi.codeMap(list, (f) => texts.get(f) ?? null, { budgetTokens: a.kind === "work" ? 1500 : 1000, query: `${task.title} ${task.description ?? ""}`.slice(0, 2000) });
      task.steps[a.step].codemap = { files: files.length, tokens: Math.ceil(out.join("\n").length / 4) };
      return out;
    } catch (err) {
      log(`[${task.id}] code map not built: ${err.message}`);
      return [];
    }
  };

  async function selectReviewModel(task, role) {
    const a = task.assignments[role];
    // Il revisore non eredita né il contesto né la famiglia dell'autore quando esiste un worker sano.
    if (a?.kind !== "review" || a.reviewer?.assignmentId === a.id) return;
    const configured = modelsOf(task).agents?.[role];
    if (!configured || configured === AUTO_MODEL) return;
    let served = [];
    let listError;
    try { served = await listServed(); } catch (err) { listError = err; }
    const step = task.steps?.[a.step];
    const selected = await selectReviewer({
      configured,
      authorModels: step?.authorModels ?? [],
      advisorModels: step?.advisorModels ?? [],
      lead: role === task.playbook?.escalateTo,
      served,
      isHealthy: modelUp,
    });
    if (listError && selected.reason !== "configured-different-family") {
      selected.reason = "model-list-unavailable";
      selected.detail = listError.message;
      // Lista non disponibile ≠ nessuna alternativa: niente fallback sulla stessa famiglia.
      selected.fallback = false;
    }
    a.reviewer = { ...selected, assignmentId: a.id };
    modelsOf(task).agents[role] = selected.model;
    save(task);
    log(`[${task.id}] review ${a.id}: ${selected.model} (${selected.family}), ${selected.reason}`);
  }

  // Un team è occupato solo se un altro suo task ha un incarico aperto o un passo in corso: le tab ferme non contano.
  const BUSY_STEP = /^(working|reviewing|escalating|judging|scanning|testing)/;
  const teamBusy = (team, exceptId) => [...tasks.values()].some((t) => t.team === team && t.id !== exceptId && t.status === "running" && !t.paused &&
    (Object.keys(t.assignments ?? {}).length > 0 || Object.values(t.steps ?? {}).some((st) => BUSY_STEP.test(String(st?.status ?? "")))));
  // Un container resta acceso finché il team ha un task aperto (o un'app da provare).
  const needsBox = (team) => [...tasks.values()].some((t) => t.team === team && !["done", "cancelled", "suspended"].includes(t.status) &&
    !(t.status === "review_pending" && !t.appCommand));
  const idleMin = Number(process.env.YANO_BOX_IDLE_MIN ?? boxApi.IDLE_MIN);
  const idleBoxTick = () => (idleMin > 0 ? boxes.stopIdle?.({ busy: needsBox, idleMs: idleMin * 60_000, log }) : null);
  // Il worktree nel container è di un solo uid alla volta (t171): segue chi ha l'incarico, non l'ultimo avviato.
  // Chi non ha incarichi non lo prende, e un controllo non lo toglie a un altro ruolo che sta scrivendo (t228:
  // l'autore, già acceso, tornava al lavoro sui file di un altro agente e non poteva scriverli).
  const takeWorktree = async (task, role, uid) => {
    const mine = task.assignments?.[role];
    if (!mine) return;
    if (mine.kind !== "work" && Object.entries(task.assignments).some(([r, a]) => r !== role && a.kind === "work" && a.working)) return;
    await boxes.chownBoxWorktree?.(task.team, task.worktree, uid);
    task.agentUid = uid;
  };
  const dispatch = async (task, role) => {
    const a = task.assignments[role];
    if (!a) return;
    await selectReviewModel(task, role);
    // Il cambio di modello per questo task (v38, §C.4): il marker si consuma al primo dispatch del
    // passo, quindi una sola riapertura, con la sessione del passo e il modello nuovo.
    const parked = task.pendingModels?.[role];
    // Failover: il modello è caduto, l'agente va riaperto qualunque sia il passo dell'incarico. restartStep indica
    // il passo di un blocco di indipendenza (t145: marker `plan`, incarico `design`) e il marker non si
    // consumava mai: l'agente restava vivo sul modello esaurito (429) per ore. Un cambio chiesto a mano
    // (coordinatore) resta invece legato al passo e non interrompe un incarico sano.
    if (parked && (a.step === parked.step || ["failover", "uscita da solo"].includes(parked.by))) {
      delete task.pendingModels[role];
      if (!Object.keys(task.pendingModels).length) delete task.pendingModels;
      try { await relaunch(agentId(task, role)); save(task); return; }
      catch (err) {
        // Il marker è stato tolto sopra (e l'oggetto con lui se era l'ultimo): va ricreato, altrimenti TypeError e failover perso.
        (task.pendingModels ??= {})[role] = parked;
        save(task);
        log(`[${task.id}] ${role} not restarted with the new model: ${err.message}`);
        return;
      }
    }
    // Task già oltre il tetto: non si lancia nessun agente (partirebbe, rileggerebbe il contesto e verrebbe fermato). Decide il capo.
    if (a.kind !== "escalation") {
      const over = consumption.taskCapReason(task);
      if (over && !capGrant(task, a.id, over)) {
        log(`[${task.id}] ${role} not launched: ${over}`);
        await block(task, role, a, `tetto di consumo raggiunto: ${over}. Agente non lanciato.`, undefined, undefined, "cap");
        return;
      }
    }
    // Controllo di seguito: l'ultimo commit esaminato diventa il punto di partenza del prossimo controllo.
    if (a.kind === "review" || a.kind === "gate") {
      try {
        const st = task.steps?.[a.step];
        const head = wtGit(task)("rev-parse", "HEAD");
        if (st && head && st.reviewedHead !== head) { if (st.reviewedHead) st.prevHead = st.reviewedHead; st.reviewedHead = head; }
      } catch {}
    }
    const ref = task.tabs?.[role];
    // Passo diverso, tab aperta senza incarico, o nessuna tab (dopo `ok` o una sospensione): la tab si
    // riapre sul passo dell'incarico, quindi con la stessa sessione pi. L'incarico parte quando
    // l'agente si ricollega.
    if (!ref || (ref.step ?? "idle") !== a.step || (a.kind === "review" && ref.assignment !== a.id)) return relaunch(agentId(task, role));
    // Prima di ogni incarico di controllo il rapporto del commit corrente; se c'è già si riusa.
    if (CONTROL_KINDS.has(a.kind)) await testsStep(task, a);
    // Agente già acceso: nessun riavvio, quindi il worktree gli va ripassato qui se nel frattempo era di un altro.
    const uid = task.box ? boxes.agentIdentity?.(task.team, role)?.uid : null;
    if (uid && uid !== task.agentUid) await takeWorktree(task, role, uid);
    // Il cronometro del passo parte con l'incarico, dopo la suite: quel tempo non è dell'agente.
    a.since = Date.now();
    a.working = true;
    if (online.has(agentId(task, role))) {
      const advise = a.kind === "work" ? task.steps[a.step].advise : undefined;
      const text = await briefFor(task, a, reviewPack(task, a, await safePack(task)));
      return client.send(inbox(agentId(task, role)), { type: "assign", taskId: task.id, assignmentId: a.id, text, advise, context: engine.contextOf(task, a) });
    }
  };

  // --- Aggiornamento del motore (contratto v14): suite prima del riavvio, health dopo, coda ferma ---
  const updateRoot = update.root ?? ROOT;
  const hooks = { restart: update.restart };
  const updateState = () => (selfUpdateApi.enabled() ? selfUpdateApi.load() : selfUpdateApi.idle());
  // La configurazione su disco non è più quella del processo: durante un aggiornamento il motore
  // vecchio leggerebbe team, playbook, prompt ed estensione del commit nuovo.
  const staleConfig = () => {
    const up = updateState();
    if (up.phase === "pending") return "engine update waiting for a restart";
    if (up.phase === "restarting") return "engine update running";
    // Aggiornamento che non può partire (suite rossa, rollback): il lavoro NON si ferma. Si continua sul motore
    // che gira; l'aggiornamento si riprova da solo (unfreeze) e la suite rossa diventa un task di correzione.
    if (up.phase === "tests_failed" || up.phase === "broken") return null;
    let now = null;
    try { now = head(ROOT); } catch { return null; }
    if (!sameRev(now, REV)) return `the code on disk is ${shortRev(now)}, the engine runs ${shortRev(REV)}`;
    return null;
  };
  const refuseStale = (id) => {
    const reason = staleConfig();
    if (!reason) return;
    // Solo gli agenti di un incarico sbloccano l'aggiornamento: l'orchestratore non deve da solo.
    if (id !== ORCH) postponedIds.add(id);
    throw Object.assign(new Error(`${reason}: launch of ${id} postponed`), { postponed: true });
  };
  // "Incarico aperto": un task vivo con almeno un incarico. Un task bloccato non trattiene il riavvio.
  const working = () => [...tasks.values()].some((t) => t.status === "running" && Object.keys(t.assignments ?? {}).length > 0);

  async function notifyUpdate(state, text) {
    log(`aggiornamento: ${state.phase} ${state.reason ?? ""}`);
    try { herdr.alert?.("yano: aggiornamento", text); } catch {}
    // Si aspetta la consegna: con il riavvio del motore l'avviso non deve restare in mezzo.
    try { await notifier.raise("self-update", text); } catch (err) { log(`notice not sent: ${err.message}`); }
    const task = state.taskId ? tasks.get(state.taskId) : undefined;
    if (task) {
      task.log.push({ at: new Date().toISOString(), text });
      engine.record(task, { type: "self_update", text });
      save(task);
    }
    try {
      if (client.connected) await client.send(inbox(ORCH), { type: "notify", event: "self_update", phase: state.phase, reason: text, commit: state.commit, taskId: state.taskId ?? null });
    } catch {}
  }

  const updateDeps = {
    root: updateRoot,
    // Dipendenze, servizi e suite sono iniettabili: le prove non avviano npm, docker né processi veri.
    deps: update.deps ?? ((files) => installDeps(files, { root: updateRoot })),
    // La suite sul motore nuovo gira come quella dei task: in un container usa e getta. Un rapporto
    // rosso in cache non si riusa: il retry sullo stesso commit deve rieseguire la suite.
    suite: update.suite ?? selfUpdateApi.updateSuite,
    images: update.images ?? (() => aside("self-update", "immagini", async () => { for (const team of boxes.boxTeams()) await boxes.buildImage(team, { log }); })),
    // Il gestore segreti è un processo staccato: senza questo resta sul codice vecchio (contratto v24, A).
    services: update.services ?? (async () => { await healthApi.restartVault(); await healthApi.startBroker(); }),
    // Le prove degli altri task ora girano fuori dalla corsia: il riavvio le lascia finire, ma non per sempre.
    restart: async () => {
      const others = [...busyTasks.entries()].filter(([id]) => id !== "self-update" && id !== selfUpdateApi.load().taskId).map(([, b]) => b.done);
      if (others.length) {
        log(`update: waiting for ${others.length} long job(s) before the restart`);
        let timer;
        await lane.aside(() => Promise.race([Promise.allSettled(others), new Promise((r) => { timer = setTimeout(r, 10 * 60_000); })]));
        clearTimeout(timer);
      }
      return hooks.restart?.();
    },
    health: update.health ?? (() => health.checkAll({ probe: true, boxes: false })),
    waitMs: update.waitMs ?? selfUpdateApi.healthWaitMs(),
    notify: notifyUpdate,
    log,
  };

  // La suite dell'aggiornamento passa dallo stesso turno delle prove dei task (t91),
  // ma la suite di default resta quella di selfupdate: il retry non riusa il rosso in cache.
  const rawUpdateSuite = updateDeps.suite;
  const gatedUpdateDeps = {
    ...updateDeps,
    suite: (dir) => {
      const state = updateState();
      const task = state.taskId ? tasks.get(state.taskId) : undefined;
      const onWait = task ? heavyWait(task, null, "suite") : () => log("update waiting for its turn: suite");
      return heavy.run({ taskId: state.taskId ?? "self-update", step: null, kind: "suite", onWait }, () => rawUpdateSuite(dir));
    },
  };

  // Sblocco automatico (src/unfreeze.mjs): il codice a mano e l'aggiornamento fermo non aspettano una persona.
  const unfreezeState = { driftAt: null, retries: 0, key: null };
  async function unfreezeTick(now = Date.now()) {
    if (!selfUpdateApi.enabled()) return;
    const up = selfUpdateApi.load();
    let headNow = null;
    try { headNow = head(ROOT); } catch { /* niente git: niente da fare */ }
    const drift = !!headNow && !sameRev(headNow, REV);
    unfreezeState.driftAt = up.phase === "idle" && drift ? (unfreezeState.driftAt ?? now) : null;
    const key = `${up.phase}:${up.commit ?? ""}`;
    if (unfreezeState.key !== key) { unfreezeState.key = key; if (up.phase === "idle") unfreezeState.retries = 0; }
    const [act] = unfreezeApi.decide({ phase: up.phase, phaseAtMs: Date.parse(up.at) || now, retries: unfreezeState.retries, driftMs: unfreezeState.driftAt ? now - unfreezeState.driftAt : 0, now });
    if (!act) return;
    log(`sblocco: ${act.type} — ${act.why}`);
    try {
      if (act.type === "mark") {
        const files = changedBetween(ROOT, REV, headNow);
        selfUpdateApi.save({ ...selfUpdateApi.idle(), phase: "pending", taskId: null, from: REV, commit: headNow, files, images: boxes.boxTeams().length > 0, at: new Date().toISOString() });
        unfreezeState.driftAt = null;
      } else if (act.type === "apply") {
        await applyUpdate();
      } else if (act.type === "retry") {
        unfreezeState.retries += 1;
        selfUpdateApi.save(selfUpdateApi.retry(up));
      } else if (act.type === "force") {
        unfreezeState.retries = 0;
        selfUpdateApi.save(selfUpdateApi.retry(up));
        await notifier.raise("unfreeze:force", `yano: aggiornamento fermo da troppo (${up.reason ?? "suite rossa"}): riavvio sul codice nuovo, la verifica di salute fa il rollback se è rotto.`).catch(() => {});
        await selfUpdateApi.execute(selfUpdateApi.load(), { ...updateDeps, suite: async () => ({ status: "passed", forced: true }) });
      }
    } catch (err) { log(`sblocco: ${err.message}`); }
  }

  // Passi bloccati: ripresa automatica, poi orchestratore, poi tu (src/unfreeze.mjs, decideStuck).
  // Dopo un riavvio del motore un passo eseguito dal motore (scansione, QA visuale) può restare "in corso" per sempre:
  // la sua esecuzione è morta col processo e `engineBusy` si è salvato a true. Una volta, al primo giro, si ripulisce
  // e si rilancia il passo.
  let enginePassesRecovered = false;
  async function recoverEnginePasses() {
    for (const task of tasks.values()) {
      if (task.status !== "running" || busyTasks.has(task.id)) continue;
      const wasBusy = !!task.engineBusy;
      delete task.engineBusy;
      for (const [id, st] of Object.entries(task.steps ?? {})) {
        try {
          if (st?.status === "scanning") { log(`[${task.id}] resumed after restart: scan ${id}`); save(task); await scanStep(task, id); }
          else if (st?.status === "visual_qa") { log(`[${task.id}] resumed after restart: visual QA ${id}`); save(task); await visualStep(task, id); }
        } catch (err) { log(`[${task.id}] ripresa ${id}: ${err.message}`); }
      }
      if (wasBusy) save(task);
    }
  }
  // Un blocco da decidere: prima il capo (con il parere dell'advisor sul tetto), poi l'orchestratore, il proprietario solo in fondo.
  async function decideHeld(task, id, now) {
    const step = task.steps[id];
    const st = (task.stuck ??= { since: {}, retries: 0 });
    const kind = step.blockedBy?.kind;
    if (kind === "split") return; // la divisione l'ha già decisa il capo: l'orchestratore l'ha ricevuta
    const lead = task.playbook?.escalateTo;
    const canEscalate = !!lead && task.playbook.steps.find((x) => x.id === id)?.role !== lead;
    if (kind === "cap" && canEscalate && (task.capEscalations ?? 0) < 2) {
      const key = `cap${task.capEscalations ?? 0}`;
      if (task.models?.advisor && task.capAdvice?.key !== key) { void capAdvise(task, key, step.blockReason ?? "tetto di consumo raggiunto").catch((err) => log(`opinion on the cap: ${err.message}`)); return; }
      if (task.capAdvice?.key === key && task.capAdvice.verdict === "pending") return;
      task.capEscalations = (task.capEscalations ?? 0) + 1;
      save(task);
      await apply(task, engine.escalateBlocked(task, id, `tetto di consumo raggiunto: ${step.blockReason ?? ""}`));
      return;
    }
    if (!st.orch) {
      st.orch = now;
      save(task);
      const why = step.blockReason ?? kind;
      if (client.connected) await notifyOrch(task, { step: id, event: "task_stuck", reason: `step ${id} stopped (${kind}): ${String(why).slice(0, 300)}. The lead has already decided or is missing. Decide now.` });
    }
    const base = consumption.limits().taskTokens;
    if (st.orch && !st.owner && (now - st.orch > 120 * 60_000 || prorogheConcesse(task) >= base)) {
      st.owner = now;
      save(task);
      await notifier.raise(`stuck:${task.id}.${id}`, stuckText(task, id, "l'orchestratore non l'ha sbloccato"));
    }
  }
  // Ciò che arriva a te di un passo fermo: cosa, perché, come si risponde. Leggibile da solo, sul telefono.
  const stuckText = (task, id, why) => [
    `yano: ${task.id} fermo su ${id} — ${String(task.title ?? "").slice(0, 80)}`,
    `${why}. ${String(task.steps[id]?.blockReason ?? task.steps[id]?.blockedBy?.kind ?? "").replace(/\s+/g, " ").slice(0, 350)}`.trim(),
    `Rispondi qui, oppure: yano retry ${task.id} "<cosa fare>"`,
  ].join("\n");
  async function autoFixIndependence(task, id, now) {
    const st = (task.stuck ??= { since: {}, retries: 0 });
    if ((st.indep ?? 0) >= 2) return; // dopo due tentativi decide l'orchestratore, come per ogni altro blocco
    const role = task.steps[id].blockedBy?.role;
    if (!role) return;
    const team = loadTeam(task.team);
    const managers = [...new Set([task.playbook.escalateTo, ...Object.entries(team.agents ?? {}).filter(([, a]) => a.level === "manager").map(([r]) => r)])];
    const served = await listServed();
    modelsOf(task);
    const report = engine.modelTaskReport(task, { managers, served });
    const options = report.candidates.filter((c) => c.per.includes(role)).map((c) => c.model);
    st.indep = (st.indep ?? 0) + 1;
    for (const model of options) {
      const check = engine.modelTaskCheck(task, { role, model, managers });
      if (!check.ok) continue;
      const probe = await aside(task.id, "modello", () => health.probeModel(model));
      if (!probe?.ok) continue;
      engine.applyModelTask(task, { roles: check.roles, model, by: "motore" });
      save(task);
      log(`[${task.id}] check not independent: ${role} moves to ${model}`);
      await apply(task, engine.retry(task, `controllore cambiato in ${model} per l'indipendenza`, { auto: true }));
      return;
    }
    log(`[${task.id}] no alternative reviewer for ${role} among the served models`);
    save(task);
  }
  async function stuckTick(now = Date.now()) {
    if (!enginePassesRecovered) { enginePassesRecovered = true; await recoverEnginePasses(); }
    for (const task of tasks.values()) {
      if (task.status !== "running" || task.paused || busyTasks.has(task.id)) continue;
      // Rete di sicurezza: gate bocciati con tutti i controlli chiusi e nessuno al lavoro (es. un gate chiuso dal capo
      // per escalation, che non passa dalla consegna) restavano fermi per sempre. Si rilasciano i difetti allo sviluppatore.
      if (!Object.keys(task.assignments ?? {}).length && Object.values(task.steps ?? {}).some((s) => s?.status === "gate_failed")) {
        const fx = engine.gateRelease(task);
        if (fx.length) { log(`[${task.id}] gate bocciati fermi: difetti rimandati allo sviluppatore`); save(task); try { await run(task, fx); } catch (err) { log(`[${task.id}] rilascio gate: ${err.message}`); } }
      }
      const blocked = Object.entries(task.steps ?? {}).filter(([, st]) => st?.status === "blocked").map(([id]) => id);
      // Task fermo senza motivo: nessuno al lavoro, niente bloccato, passi pronti in attesa (es. un lancio rimandato
      // dall'aggiornamento del motore). Dopo 2 minuti il motore riprova ad assegnarli invece di aspettare per sempre.
      const ready = Object.values(task.steps ?? {}).some((s) => ["pending", "queued", "review_queued", "fix_queued", "escalate_queued", "judgment_queued"].includes(s?.status));
      if (!blocked.length && !task.engineBusy && !Object.keys(task.assignments ?? {}).length && ready) {
        task.idleSince ??= now;
        if (now - task.idleSince > 120_000) {
          delete task.idleSince;
          const fx = engine.kick(task);
          save(task);
          if (fx.length) { log(`[${task.id}] stuck task with nobody working: restarting the ready steps`); try { await run(task, fx); } catch (err) { log(`[${task.id}] ripartenza: ${err.message}`); } }
        }
      } else if (task.idleSince) delete task.idleSince;
      const st = (task.stuck ??= { since: {}, retries: 0 });
      // Blocchi per tetto nati prima del tipo esplicito: si riconoscono dal motivo e seguono la scala di decisione.
      for (const id of blocked) {
        const sp = task.steps[id];
        if (!sp.blockedBy?.kind && /tetto di consumo/.test(String(sp.blockReason ?? ""))) { sp.blockedBy = { kind: "cap" }; save(task); }
      }
      for (const id of Object.keys(task.waits ?? {})) if (!blocked.includes(id)) unfreezeApi.trackWait(task, id, null, now);
      if (!blocked.length) {
        if (st.orch || st.owner || st.indep) { task.stuck = { since: {}, retries: 0 }; save(task); }
        continue;
      }
      // Tetto, giri esauriti, troppe consegne, divisione: non si riprova a tempo, si decide (capo, poi orchestratore).
      for (const id of blocked.filter((i) => engine.HOLD_KINDS.has(task.steps[i].blockedBy?.kind))) {
        try { await decideHeld(task, id, now); } catch (err) { log(`[${task.id}] decisione su ${id}: ${err.message}`); }
      }
      // Controllo non indipendente: il motore sceglie da solo un controllore servito che non ha lavorato né consigliato (niente attese a vuoto).
      for (const id of blocked.filter((i) => task.steps[i].blockedBy?.kind === "independence")) {
        try { await autoFixIndependence(task, id, now); } catch (err) { log(`[${task.id}] alternative reviewer for ${id}: ${err.message}`); }
      }
      // Tutti gli altri blocchi: una scala sola (src/unfreeze.mjs), contata per passo e per causa.
      for (const id of blocked.filter((i) => !engine.HOLD_KINDS.has(task.steps[i].blockedBy?.kind))) {
        const step = task.steps[id];
        if (step?.status !== "blocked") continue;
        const cls = supervision.classify(step.blockReason, step.blockedBy);
        const known = task.waits?.[id];
        const w = unfreezeApi.trackWait(task, id, cls.cause, now);
        if (w !== known || step.cause !== cls.cause) { step.cause = cls.cause; save(task); }
        // Un guasto nostro che il motore sa riparare lo prende superviseInfra; finiti i tentativi si torna qui.
        if (cls.infra && cls.repair && (w.repairs ?? 0) < REPAIRS_MAX) continue;
        const waitsUser = supervision.WAITS_USER.has(cls.cause);
        const act = unfreezeApi.decideStuck({ blockedMs: now - (waitsUser ? w.blockedAt ?? w.since : w.since), retries: w.retries, told: !!w.told, orchestratorNotified: !!w.orch, ownerNotified: !!(waitsUser ? w.askedAt : w.owner), waitsUser });
        if (!act) continue;
        log(`[${task.id}] step ${id} (${cls.label}): ${act.type} — ${act.why}`);
        try {
          if (act.type === "tell") {
            if (!client.connected) continue;
            w.told = now;
            save(task);
            const infraNote = cls.infra ? ` [CAUSA DI INFRASTRUTTURA (${cls.label}): riparazione automatica già tentata senza esito. NON creare task per questo]` : "";
            if (cls.infra) notifier.raise(`infra:${task.id}.${id}`, stuckText(task, id, `${cls.label}: la riparazione automatica non è bastata`));
            await notifyOrch(task, { event: "task_blocked", step: id, reason: `step ${id} has been blocked for more than 10 minutes and the manager did not unblock it (${cls.label}): ${step.blockReason ?? ""}${infraNote}` });
          } else if (act.type === "retry") {
            w.retries += 1;
            save(task);
            await apply(task, engine.retry(task, `ripresa automatica (${act.why})`, { auto: true, only: [id] }));
          } else if (act.type === "orchestrator") {
            if (!client.connected) continue;
            w.orch = now;
            save(task);
            await notifyOrch(task, { event: "task_stuck", step: id, reason: `${act.why} (${cls.label}); riprese automatiche fatte: ${w.retries}. Sbloccalo tu ora: yano_status per capire, yano_retry con indicazioni nuove, un altro modello o dividere in task più piccoli con yano_create_task. Ripetere la stessa cosa non azzera il conto: fra 70 minuti decide ${env.owner()}.` });
          } else if (act.type === "owner") {
            if (waitsUser) w.askedAt = now; else w.owner = now;
            save(task);
            await notifier.raise(`stuck:${task.id}.${id}`, stuckText(task, id, waitsUser ? `aspetta una tua risposta da ${Math.round((now - (w.blockedAt ?? w.since)) / 60_000)} min` : `fermo da ${Math.round((now - w.since) / 60_000)} min, ${w.retries} riprese senza esito`));
          }
        } catch (err) { log(`[${task.id}] sblocco ${id}: ${err.message}`); }
      }
    }
  }

  let updating = false;
  const applyUpdate = async () => {
    // La suite dell'aggiornamento lascia la corsia: un secondo giro non deve farne partire un'altra né aspettarla.
    if (updating) return;
    updating = true;
    postponedIds.clear();
    try { return await selfUpdateApi.execute(selfUpdateApi.load(), gatedUpdateDeps); } finally { updating = false; }
  };
  const settleUpdate = () => selfUpdateApi.settle(selfUpdateApi.load(), gatedUpdateDeps);

  // Dopo un merge riuscito sul repository del motore: la coda si ferma finché non gira il codice nuovo.
  async function markUpdate(task, from) {
    if (!selfUpdateApi.enabled() || !from) return;
    if (!selfUpdateApi.isOwnRepo(task.root, { root: updateRoot })) return;
    try {
      const commit = head(task.root);
      const files = changedBetween(task.root, from, commit);
      const marked = selfUpdateApi.mark(selfUpdateApi.load(), { taskId: task.id, from, commit, files, images: boxes.boxTeams().length > 0 });
      if (marked.phase !== "pending") return;
      selfUpdateApi.save(marked);
      log(`update: waiting for a restart after the merge of ${task.id} (${files.join(", ")})`);
    } catch (err) {
      log(`update not marked: ${err.message}`);
    }
  }

  // I discendenti di un pi morto l'estensione non li vede più: li chiude il motore, solo per
  // l'id dell'agente (mai per nome comando). Se l'host non è leggibile si salta e resta nel log.
  const reapAgent = async (id) => {
    try {
      await procs.killMarked(id);
    } catch (err) {
      log(`pulizia di ${id} saltata: ${err.message}`);
    }
  };

  // --- Refactoring: effetti deterministici del motore (contratto v36, C/E/G) ---
  const rsha = (t) => createHash("sha256").update(t).digest("hex");
  const readOr = (file, def) => { try { return readJson(file); } catch { return def; } };
  const snapshotDir = (task) => path.join(task.root, ".yano", "refactor", task.id, "suite");
  const parityFile = (task, step) => path.join(task.root, ".yano", "parity", `${task.id}-${step}.json`);
  const blockStep = async (task, stepId, reason, kind) => {
    const step = task.steps[stepId];
    step.status = "blocked";
    step.blockReason = reason;
    engine.record(task, { type: "blocked", step: stepId, kind, text: reason });
    log(`[${task.id}] ${reason}`);
    await notify(task, { event: "blocked", step: stepId, reason });
    save(task);
  };
  const hashDir = (dir) => {
    const list = [];
    const walk = (base, rel = "") => {
      for (const e of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(base, r);
        else list.push([r, rsha(fs.readFileSync(path.join(base, r)))]);
      }
    };
    if (!fs.existsSync(dir)) return rsha("[]");
    walk(dir);
    list.sort((x, y) => x[0].localeCompare(y[0]));
    return rsha(JSON.stringify(list));
  };
  // La suite vive in uno snapshot neutro, fuori dai worktree: la vecchia app non la contiene (E2).
  const copySnapshot = (task, wt) => {
    const snap = snapshotDir(task);
    const suite = readOr(path.join(wt, "refactor", "suite.json"), { tests: [] });
    const wanted = [...new Set(["refactor/parity.config.json", "refactor/coverage.json", "refactor/suite.json", ...(suite.tests ?? []).map((t) => t.file).filter(Boolean)])];
    // `t.file` lo scrive l'agente tester: niente percorsi assoluti o con `..` che escano dal progetto
    // o dallo snapshot (lettura/copia di file fuori perimetro).
    const within = (base, rel) => {
      const root = path.resolve(base);
      const full = path.resolve(base, rel);
      return full === root || full.startsWith(`${root}${path.sep}`);
    };
    const bad = wanted.filter((rel) => typeof rel !== "string" || path.isAbsolute(rel) || !within(wt, rel) || !within(snap, rel));
    if (bad.length) return { error: `suite: paths outside the project/snapshot: ${bad.slice(0, 5).join(", ")}` };
    fs.rmSync(snap, { recursive: true, force: true });
    const realWt = fs.realpathSync(wt);
    const files = [];
    for (const rel of wanted) {
      const src = path.join(wt, rel);
      if (!fs.existsSync(src)) continue;
      // Anche un symlink dentro il progetto non deve portare fuori: si controlla il percorso reale.
      const realSrc = fs.realpathSync(src);
      if (realSrc !== realWt && !realSrc.startsWith(`${realWt}${path.sep}`)) return { error: `suite: path leaving the project: ${rel}` };
      const dst = path.join(snap, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      files.push(rel);
    }
    return { snap, files };
  };
  const inventoryStep = async (task, stepId) => {
    let res;
    try { res = inventory(task.worktree ?? task.root); }
    catch (err) { res = { complete: false, hash: null, entries: [], unrecognized: [{ source: "-", reason: err.message }] }; }
    if (res.complete) writeJson(path.join(task.root, ".yano", "refactor", task.id, "inventory.json"), res);
    const r = engine.inventoryResult(task, stepId, { complete: res.complete, hash: res.hash, entries: res.entries, unrecognized: res.unrecognized, count: res.entries.length });
    save(task);
    if (r.ok) await run(task, r.effects);
  };
  const stabilityStep = async (task, stepId) => {
    const wt = task.worktree ?? task.root;
    const config = readOr(path.join(wt, "refactor", "parity.config.json"), null);
    const suite = readOr(path.join(wt, "refactor", "suite.json"), null);
    const coverage = readOr(path.join(wt, "refactor", "coverage.json"), null);
    if (!config || !suite || !coverage) return blockStep(task, stepId, "manca refactor/parity.config.json, refactor/suite.json o refactor/coverage.json", "stability");
    const snapInfo = copySnapshot(task, wt);
    if (snapInfo.error) return blockStep(task, stepId, snapInfo.error, "stability");
    const { snap, files } = snapInfo;
    const hash = hashDir(snap);
    const tests = (suite.tests ?? []).map((t) => t.id);
    const check = parityApi.validateCoverage({ map: coverage.map, probes: config.probes, inventoryIds: task.inventory?.ids ?? [], suiteIds: tests, drop: config.normalize?.drop ?? [] });
    if (check.errors.length) return blockStep(task, stepId, check.errors[0], "stability");
    const port = (task.port ?? 3100) + 20;
    const opts = { config, appRoot: wt, suiteDir: snap, port, databaseUrl: `yano_${task.id}_old`, timeoutMs: 120000 };
    // Le due runSide sono un solo turno del semaforo (t91); l'attesa è fuori da tempi e timeout.
    task.engineBusy = true;
    let a;
    let b;
    try {
      ({ a, b } = await heavy.run({ taskId: task.id, step: stepId, kind: "stability", onWait: heavyWait(task, stepId, "stability") }, async () => ({ a: await parityApi.runSide({ side: "old", ...opts }), b: await parityApi.runSide({ side: "old", ...opts }) })));
    } finally {
      delete task.engineBusy;
    }
    let r;
    if (!a.ok || !b.ok) r = engine.stabilityResult(task, stepId, { ok: false, reason: a.error ?? b.error ?? "suite not run" });
    else if (JSON.stringify(a.results) !== JSON.stringify(b.results)) {
      const diff = a.results.find((x) => (b.results.find((y) => y.test === x.test)?.status ?? "missing") !== x.status);
      r = engine.stabilityResult(task, stepId, { ok: false, reason: `test instabile: ${diff?.test ?? "?"} (esito A ≠ B)` });
    } else {
      const failures = a.results.filter((x) => x.status === "failed").map((x) => x.test);
      r = engine.stabilityResult(task, stepId, { ok: true, resultsHash: rsha(JSON.stringify(a.results)), failures, hash, files, repoFiles: files, tests });
    }
    save(task);
    if (r.ok) await run(task, r.effects);
  };
  const parityStep = async (task, stepId) => {
    const snap = snapshotDir(task);
    if (!task.frozen || !fs.existsSync(snap)) return blockStep(task, stepId, "parità: baseline non congelata", "parity");
    const config = readOr(path.join(snap, "refactor", "parity.config.json"), null);
    const coverage = readOr(path.join(snap, "refactor", "coverage.json"), null);
    if (!config || !coverage) return blockStep(task, stepId, "parità: snapshot congelato illeggibile", "parity");
    if (hashDir(snap) !== task.frozen.hash) return blockStep(task, stepId, "parità: snapshot congelato modificato", "parity");
    // La vecchia app è la radice del progetto (su task.base), la nuova è il worktree: se manca un
    // secondo albero il gate non può esistere (mai confrontare la nuova app con sé stessa).
    const roots = parityApi.sideRoots(task);
    if (roots.error) return blockStep(task, stepId, roots.error, "parity");
    if (task.base) {
      try {
        const branch = git(roots.old, "rev-parse", "--abbrev-ref", "HEAD");
        if (branch !== task.base) return blockStep(task, stepId, `parità: la vecchia app non è su ${task.base} (è su ${branch})`, "parity");
      } catch (err) {
        return blockStep(task, stepId, `parità: vecchia app illeggibile (${err.message})`, "parity");
      }
    }
    const base = task.port ?? 3100;
    // Vecchia e nuova app sono un solo turno del semaforo (t91); l'attesa è fuori da tempi e timeout.
    task.engineBusy = true;
    let a;
    let b;
    try {
      ({ a, b } = await heavy.run({ taskId: task.id, step: stepId, kind: "parity", onWait: heavyWait(task, stepId, "parità") }, async () => ({
        a: await parityApi.runSide({ side: "old", config, appRoot: roots.old, suiteDir: snap, port: base + 20, databaseUrl: `yano_${task.id}_old`, timeoutMs: 120000 }),
        b: await parityApi.runSide({ side: "new", config, appRoot: roots.new, suiteDir: snap, port: base + 21, databaseUrl: `yano_${task.id}`, timeoutMs: 120000 }),
      })));
    } finally {
      delete task.engineBusy;
    }
    if (!a.ok || !b.ok) return blockStep(task, stepId, a.error ?? b.error ?? "suite non eseguita", "parity");
    const probes = (config.probes ?? []).filter((p) => p.kind === "http").map((p) => ({ id: p.id, old: a.values[p.id] ?? null, new: b.values[p.id] ?? null }));
    // Effetti sul DB: hash del dump per lato e, per ogni probe db, il valore osservato (G3, K12).
    const db = [];
    if (config.db?.dump) db.push({ id: "dump", old: a.db ?? null, new: b.db ?? null });
    for (const p of (config.probes ?? []).filter((x) => x.kind === "db")) db.push({ id: p.id, old: a.values[p.id] ?? null, new: b.values[p.id] ?? null });
    const cov = parityApi.coverageOf({ map: coverage.map, runs: { old: a.ran, new: b.ran } });
    const cmp = parityApi.compare({ old: a.results, new: b.results, probes, db, differences: task.differences ?? [], baselineFailures: task.baseline?.failures ?? [], coverage: cov, frozenMatch: true, pending: task.pending ?? null });
    const report = parityFile(task, stepId);
    writeJson(report, { version: 1, task: task.id, at: new Date().toISOString(), frozenHash: task.frozen.hash, inventoryHash: task.frozen.inventoryHash, blocksHash: task.frozen.blocksHash, old: { results: a.results, db: a.db ?? null }, new: { results: b.results, db: b.db ?? null }, compare: { probes, db }, different: cmp.different, expected: cmp.expected, proof: cmp.proof, coverage: cmp.coverage, verdict: cmp.verdict, mismatches: cmp.mismatches });
    const r = engine.parityResult(task, stepId, { verdict: cmp.verdict, coverage: cmp.coverage, report, mismatches: cmp.mismatches });
    save(task);
    if (r.ok) await run(task, r.effects);
  };

  async function run(task, effects) {
    for (const e of effects) {
      if (e.type === "commit") {
        await commitStep(task, e.step, e.files, { log, onError: (ev) => notify(task, ev) });
      } else if (e.type === "dispatch") {
        log(`[${task.id}] ${e.role} <- ${e.assignment.step}`);
        // Nei team numerosi un agente parte solo quando gli tocca.
        if (task.onDemand && !task.tabs?.[e.role]) await spawnAgent(task, e.role);
        await dispatch(task, e.role);
      } else if (e.type === "extend") {
        // Primitiva unica (t162): pending limits aperto -> grant su quello;
        // senza -> grant taskTokens sintetico L1. Mai extraTokens.
        const observed = Object.values(task.steps ?? {}).reduce((s, st) => s + consumption.weightedTokens(st.usage ?? {}), 0);
        const r = engine.grantTaskTokens(task, { tokens: e.tokens, by: e.by, why: e.reason, step: e.step, observed, config: limitsConfigSafe() });
        if (!r.ok) log(`[${task.id}] extension not granted: ${r.error}`);
        else if (r.effects?.length) await run(task, r.effects);
        save(task);
      } else if (e.type === "cancel") {
        const id = agentId(task, e.role);
        await client.send(inbox(id), { type: "cancel", assignmentId: e.assignmentId });
        // A passo finito non deve restare niente in esecuzione.
        await client.send(inbox(id), { type: "reap", taskId: task.id, reason: `fine incarico ${e.assignmentId}` }).catch(() => {});
      } else if (e.type === "merge") {
        save(task);
        await merge(task, e.step);
      } else if (e.type === "scan") {
        save(task);
        // Se le eccezioni non si sono salvate il passo è già bloccato: nessuna riscansione.
        if (task.steps[e.step]?.status === "scanning") await scanStep(task, e.step);
      } else if (e.type === "visual") {
        save(task);
        await visualStep(task, e.step);
      } else if (e.type === "inventory") {
        save(task);
        try { await inventoryStep(task, e.step); } catch (err) { await blockStep(task, e.step, `inventory not run: ${err.message}`, "inventory"); }
      } else if (e.type === "prove") {
        save(task);
        try {
          // Task in container: la prova gira nel container del team, nel worktree del task (sul Mac quel percorso non esiste).
          const boxRun = task.box ? { run: (o) => boxes.execStatus(task.team, o.command, { cwd: o.cwd, env: task.tmp ? { TMPDIR: task.tmp } : {}, timeoutMs: o.timeoutMs }), reportDir: (fs.mkdirSync(path.join(task.root, ".yano", "proofs", task.id), { recursive: true }), path.join(task.root, ".yano", "proofs", task.id)) } : {};
          const r = await aside(task.id, "prova", () => runDeclared(task.worktree, e.tests, { env: task.tmp ? { TMPDIR: task.tmp } : {}, sandbox: tests.sandbox, ...boxRun }));
          const result = engine.proofResult(task, e.step, { report: r.reports.find((x) => x.step === e.step) });
          const requeued = !result.ok && result.error === "proof not compliant";
          await run(task, result.effects);
          if (!result.ok && !requeued) await blockStep(task, e.step, `proof failed: ${result.error}`, "proof");
          else if (!result.ok) log(`[${task.id}] proof failed on ${e.step}, back to the agent: ${result.error}`);
          else if (!r.ok) log(`[${task.id}] proof failed on ${e.step}, back to the agent: ${r.error ?? ""}`);
        } catch (err) {
          // Il lancio del passo successivo è solo rimandato (motore in aggiornamento): ripartirà da solo, non è un blocco.
          if (err.postponed) { log(`[${task.id}] ${err.message}: restarts after the update`); continue; }
          log(`[${task.id}] proof could not run on ${e.step}: ${err.message}`);
          await blockStep(task, e.step, `proof failed: ${err.message}`, "proof");
        }
      } else if (e.type === "stability") {
        save(task);
        try { await stabilityStep(task, e.step); } catch (err) { await blockStep(task, e.step, `stability not run: ${err.message}`, "stability"); }
      } else if (e.type === "parity") {
        save(task);
        try { await parityStep(task, e.step); } catch (err) { await blockStep(task, e.step, `parity not run: ${err.message}`, "parity"); }
      } else if (e.type === "freeze") {
        save(task);
      } else if (e.type === "scan-ignore") {
        // Le eccezioni le scrive solo yano, e solo dopo l'ok dell'utente: mai nel worktree.
        const r = addScanIgnores(task, e.entries, e.by);
        if (!r.ok) {
          const step = task.steps[e.step];
          step.status = "blocked";
          step.blockReason = `exceptions not saved: ${r.error}`;
          engine.record(task, { type: "blocked", step: e.step, kind: "scan", text: step.blockReason });
          log(`[${task.id}] ${step.blockReason}`);
          await notify(task, { event: "blocked", step: e.step, reason: step.blockReason });
        } else {
          // Subito il commit del solo file scritto: in main non resta niente di yano non committato.
          const committed = commitScanIgnores(task, e.by);
          if (!committed.ok) {
            const text = `commit di .yano-scan-ignore.json non riuscito: ${committed.error}. Le eccezioni restano valide: committale a mano.`;
            engine.record(task, { type: "commit_failed", step: e.step, text });
            log(`[${task.id}] ${text}`);
            await notify(task, { event: "commit_failed", step: e.step, reason: text });
          }
        }
      } else if (e.type === "release") {
        // Il broker è l'unico che esegue sui server: il motore chiede, lui fa (contratto t67, D).
        save(task);
        await releasePhase(task, e);
      } else if (e.type === "memory") {
        // Effetto del motore: senza attesa e senza mai propagare errori al task.
        try { remember(task, e.entries); }
        catch (err) { log(`[${task.id}] memory not written: ${err.message}`); }
      } else if (e.type === "notify") {
        await notify(task, e);
        if (e.event === "task_review") await announceReview(task);
        if (e.event === "release_pending") await announceRelease(task);
        if (e.event === "task_done") await release(task);
      } else if (e.type === "suspend") {
        await suspend(task);
      }
    }
    save(task);
    // Il gate dei percorsi chiude ogni giro: il piano appena approvato fa partire subito lo sviluppo.
    if (!gating) await gate();
  }

  // Gate dei percorsi (contratto v17, C): aggiorna i file davvero toccati, confronta gli insiemi e
  // ferma o ammette. Fermare non tocca il lavoro: niente cancel, niente reset, si riprende dal passo.
  // Limiti di parallelismo con rete di sicurezza (t146): file assente/rotto = default in memoria, un log solo;
  // i task in volo non si fermano mai per un limits.json guasto. Rilette senza cache a mtime cambiata.
  let parCache = { key: null, value: { ...DEFAULT_PARALLEL } };
  let parLog = null;
  function safeParallel() {
    let key = null;
    try { const st = fs.statSync(path.join(HOME, "limits.json")); key = `${st.mtimeMs}:${st.size}`; } catch { key = "assente"; }
    if (key === parCache.key) return parCache.value;
    try {
      // Per-campo (t146 review): campo toccato dall'utente = valore da limits.json; mai toccato = regola storica
      // (globale assente → state.max in pick / nessun cap nel gate; stesso progetto e sovrapposizione = 1, politica wait).
      const touched = parallelTouched();
      if (!touched.maxParallelGlobal && !touched.maxParallelSameProject && !touched.maxParallelOverlapping && !touched.overlapPolicy) parCache = { key, value: null };
      else {
        const eff = parallelLimits();
        parCache = { key, value: {
          maxParallelGlobal: touched.maxParallelGlobal ? eff.maxParallelGlobal : undefined,
          maxParallelSameProject: touched.maxParallelSameProject ? eff.maxParallelSameProject : undefined,
          maxParallelOverlapping: touched.maxParallelOverlapping ? eff.maxParallelOverlapping : undefined,
          overlapPolicy: touched.overlapPolicy ? eff.overlapPolicy : undefined,
        } };
      }
      return parCache.value;
    } catch (err) {
      if (parLog !== String(err.message)) { parLog = String(err.message); log(`[limits] ${parLog} — uso i default di parallelismo (${DEFAULT_PARALLEL.maxParallelGlobal}/${DEFAULT_PARALLEL.maxParallelSameProject}/${DEFAULT_PARALLEL.maxParallelOverlapping}/${DEFAULT_PARALLEL.overlapPolicy}); i task in volo non si fermano`); }
      parCache = { key, value: { ...DEFAULT_PARALLEL } };
      return parCache.value;
    }
  }
  let gating = false;
  async function gate() {
    if (gating) return;
    gating = true;
    try {
      for (let again = true; again;) {
        again = false;
        const live = [...tasks.values()].filter(engine.gateable);
        for (const task of live) if (!busyTasks.has(task.id)) refreshTouched(task);
        const parLimits = safeParallel();
        // Storico di base, campi toccati dall'utente vincono (valori undefined in safeParallel non sovrascrivono).
        const gateLimits = { maxParallelGlobal: Infinity, maxParallelSameProject: 1, maxParallelOverlapping: 1, overlapPolicy: "wait" };
        if (parLimits) for (const [k, v] of Object.entries(parLimits)) if (v !== undefined) gateLimits[k] = v;
        const verdicts = engine.conflicts(live, gateLimits);
        for (const task of live) {
          // Un task con un lavoro lungo in corso tiene i suoi file, ma non si tocca finché non ha finito.
          if (busyTasks.has(task.id)) continue;
          const want = verdicts[task.id] ?? null;
          const had = task.paused ?? null;
          if (want) {
            if (JSON.stringify(want) === JSON.stringify(had)) continue;
            task.paused = want;
            const text = `stopped: ${want.reason} with ${want.by}${want.paths.length ? ` (${want.paths.join(", ")})` : ""}`;
            log(`[${task.id}] ${text}`);
            engine.record(task, { type: "paused", text });
            // Politica chiedi (t146): sovrapposizione vera (dopo il piano) → domanda all'utente, niente partenza silenziosa.
            if (parLimits?.overlapPolicy === "ask" && want.reason === "sovrapposizione" && !task.pending && task.overlapDeniedBy !== want.by) {
              task.pending = { kind: "overlap", by: want.by, paths: want.paths, label: `sovrapposizione con ${want.by} sui file ${want.paths.join(", ")}: parte insieme a ${want.by}? (il merge ribasa e il revisore vede il conflitto)` };
              const at = new Date().toISOString();
              try { await client.send(inbox(ORCH), { type: "notify", event: "question", taskId: task.id, reason: task.pending.label, at }); } catch { /* il pending resta: la queue list lo dice */ }
            }
            save(task);
          } else if (had || (task.paths && task.admitted !== true)) {
            // Il fermo è sparito (o il piano è appena stato approvato): si riparte dallo stesso passo.
            await run(task, engine.admit(task).effects);
            // L'ammissione può aver aspettato fuori dalla corsia: i verdetti degli altri si ricalcolano.
            again = true;
            break;
          }
        }
      }
    } finally {
      gating = false;
    }
  }

  // I file che il task ha davvero toccato, anche quelli non dichiarati nel piano (v17, C1).
  function refreshTouched(task) {
    if (!task.paths || !task.worktree || !task.base) return;
    try {
      const list = changedPaths(task.worktree, task.base, wtGit(task));
      if (list.join("\n") === (task.touched ?? []).join("\n")) return;
      task.touched = list;
      save(task);
    } catch (err) {
      log(`[${task.id}] diff not readable: ${err.message}`);
    }
  }

  // Rapporto della suite del commit corrente: la esegue il motore, una volta per commit. Stesso commit =
  // stesso rapporto, anche dopo un riavvio (task.tests sta in task.json). L'uscita non entra mai lì.
  // La esecuzione è lunga e tiene ferma la coda del motore come la scansione e la QA visuale.
  // shortcut: suite sincrona nella coda, se serve diventa un effetto asincrono.
  // Triage in ombra: dopo una suite rossa Celeris dice difetto/instabile/ambiente; l'esito della
  // suite successiva è l'etichetta (labelTriage). Lo stato pendente sta nel progetto, mai in HOME.
  function observeTriage(root, report) {
    const file = path.join(root, ".yano", "tests", "celeris-triage.json");
    const key = report.command ?? "suite";
    let all = {};
    try { all = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* primo giro */ }
    const prev = all[key] ?? null;
    const label = labelTriage({ status: report.status, commit: report.commit, prev });
    if (label && prev?.id) {
      try { celeris.outcome(prev.id, label); } catch { /* il registro non ferma il motore */ }
    }
    const write = () => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(all, null, 2) + "\n"); } catch { /* non ferma il motore */ } };
    if (report.status === "failed") {
      const p = celeris.shadow("triage", `Suite rossa al commit ${report.commit}: ${String(report.errors ?? "").slice(0, 4000)}`, { project: root });
      if (p) p.then((row) => {
        if (row?.id && celeris.decided(row)) { all[key] = { id: row.id, commit: report.commit }; write(); }
      }).catch(() => {});
    } else if (all[key]) {
      delete all[key];
      write();
    }
  }

  async function testsStep(task, a, { startedAt = 0, reuseFailed = true } = {}) {
    const dir = task.worktree ?? task.root;
    const previousCommit = task.tests?.commit ?? null;
    // Mentre il motore esegue i test l'agente aspetta: non è tempo di lavoro (v35, A).
    task.engineBusy = true;
    try {
      // Un solo await: `r` è il risultato (rapporto, file, cache), non la promessa.
      // Una prova pesante alla volta in tutto il daemon (t91); il resto del lavoro resta parallelo.
      // L'attesa è fuori da tempi e timeout: durationMs parte dentro la prova, dopo l'acquisizione.
      const r = await heavy.run({ taskId: task.id, step: a?.step ?? null, kind: "suite", onWait: heavyWait(task, a?.step ?? null, "suite") }, () => task.box ? testsInBox(task, { startedAt, reuseFailed }) : ensureReport({ projectRoot: task.root, suiteDir: dir, env: task.tmp ? { TMPDIR: task.tmp } : undefined, sandbox: tests.sandbox, reuseFailed, startedAt }));
      const { report } = r;
      const invalidated = startedAt && previousCommit && previousCommit !== report.commit ? { reason: "commit vecchio", sha: previousCommit } : r.invalidated;
      if (invalidated) {
        const commits = invalidated.sha ? `, ${String(invalidated.sha).slice(0, 12)} → ${report.commit.slice(0, 12)}` : "";
        engine.record(task, { type: "tests", status: "invalidated", text: `Suite: invalid report (${invalidated.reason}${commits}); run again on the current commit` });
      }
      if (!r.cached) observeTriage(task.root ?? dir, report);
      const before = task.tests?.status;
      task.tests = { commit: report.commit, status: report.status, file: r.file, durationMs: report.durationMs, command: report.command, counts: report.counts, isolation: report.isolation };
      // Suite fallita: è un tentativo fallito, con il ruolo di chi sta lavorando. Passata dopo un
      // fallimento: la lezione di cosa ha funzionato (v19, B).
      if (task.memory?.enabled === true && !r.cached) {
        const step = a?.step ?? Object.values(task.assignments ?? {})[0]?.step ?? Object.keys(task.steps)[0];
        const role = a?.role ?? Object.keys(task.assignments ?? {})[0];
        if (report.status === "failed") remember(task, memory.entries.testsFailed(task, { step, role, command: report.command, errors: String(report.errors ?? "").slice(0, 240) }));
        else if (report.status === "passed" && before === "failed") remember(task, memory.entries.testsPassed(task, { step, pass: report.counts?.pass ?? 0, fail: report.counts?.fail ?? 0 }));
      }
      if (!r.cached) log(`[${task.id}] test ${report.status} ${String(report.commit).slice(0, 7)}`);
      engine.record(task, { type: "tests", commit: report.commit, status: report.status, cached: r.cached, text: `Test: ${report.status} on commit ${String(report.commit).slice(0, 7)}${r.cached ? " (report reused)" : ""}` });
    } catch (err) {
      // Un test non eseguito non è mai superato.
      task.tests = { commit: null, status: "not_run", file: null, durationMs: 0, command: null, counts: null, isolation: null };
      log(`[${task.id}] tests not run: ${err.message}`);
      engine.record(task, { type: "tests", status: "not_run", text: `suite not run: ${err.message}` });
    } finally {
      delete task.engineBusy;
    }
    save(task);
  }

  // Nel container la suite gira dentro l'immagine; il rapporto lo scrive il Mac, fuori da git.
  async function testsInBox(task, { startedAt = 0, reuseFailed = true } = {}) {
    const dir = task.worktree ?? task.root;
    const sha = wtGit(task)("rev-parse", "HEAD");
    // Un rosso in cache sullo stesso commit non si riusa quando il gate chiede una prova nuova (reuseFailed: false).
    const cached = cachedReport(task.root, sha, { startedAt, reuseFailed });
    if (cached.cached) return cached;
    // La suite gira come node: il worktree di un agente (uid proprio, 2755) non gli permette di creare node_modules
    // (npm ci EACCES, suite rossa per sempre senza colpa del diff, t185/t186). I permessi si riparano prima di ogni prova.
    try { await boxes.repairPermissions?.(task.team, task.id); } catch {}
    // Il TMPDIR del task vale là dove gira la suite: dentro il container è il suo /work/tmp/<id>.
    const env = task.tmp === boxes.tmpDir(task.id) ? ["env", `TMPDIR=${task.tmp}`] : [];
    const out = JSON.parse(await boxes.exec(task.team, [...env, "node", path.join(boxes.APP, "src", "tests.mjs"), dir, "--json"]));
    // Qui la suite gira già nel container del team: il container usa e getta non serve, ma il
    // rapporto deve dire che era isolata.
    const report = { ...out, isolation: { mode: "container", image: null, network: null, warning: null } };
    return { report, file: writeReport(task.root, report), cached: false, ...(cached.invalidated ? { invalidated: cached.invalidated } : {}) };
  }

  // Piramide dei controlli: dal più economico al più caro, si ferma al primo rosso. L'ultima tappa
  // è il revisore del playbook: qui non si chiama, si limita a lasciargli il passo.
  async function pyramid(task, first = "static", deps = {}, work = null) {
    const order = ["static", "unit", "suite", "visual", "review"];
    const start = Math.max(0, order.indexOf(first));
    const dir = task.worktree ?? task.root;
    // La consegna ha già cancellato l'incarico: chi chiama passa il passo di lavoro.
    const a = work ?? Object.values(task.assignments ?? {}).find((x) => x.kind === "work")
      ?? { step: Object.keys(task.steps)[0], role: task.playbook?.escalateTo };
    const step = a.step;
    task.pyramid = { stage: first, status: "running", stoppedAt: null, checks: [] };
    const childEnv = suiteEnv(task.tmp ? { TMPDIR: task.tmp } : {});
    const local = tests.sandbox === false ? false : undefined;
    for (const stage of order.slice(start)) {
      let check;
      try {
        if (stage === "static") {
          check = deps.staticCheck ? await deps.staticCheck() : await (async () => {
            const rows = await aside(task.id, "controlli", () => runChecks(dir, { sandbox: local, projectRoot: task.root, env: childEnv, limit: timeoutMs(), stage: "static" }));
            const failed = rows.filter((c) => !c.ok);
            return { ok: !failed.length, detail: failed.length ? failed.map((c) => `${c.id}: ${String(c.output).slice(0, 160)}`).join("; ") : `${rows.length} controlli statici verdi` };
          })();
        } else if (stage === "unit") {
          check = deps.unitCheck ? await deps.unitCheck() : await (async () => {
            // Nel container il worktree non esiste sul Mac: git darebbe ENOENT e ogni consegna sarebbe respinta. La suite intera gira lì.
            if (task.box) return { ok: true, detail: "unit: in the container the suite of the next step runs them" };
            const files = targetedTests(changedFiles(dir, task.base ?? "HEAD"), path.join(dir, "test"));
            const r = await aside(task.id, "test mirati", () => runTargeted(dir, files, { env: childEnv, sandbox: local }));
            return { ok: r.status === "passed", detail: `${files.length} test mirati: ${r.status}${r.status === "passed" ? "" : ` — ${String(r.errors).slice(0, 160)}`}` };
          })();
        } else if (stage === "suite") {
          check = deps.suiteCheck ? await deps.suiteCheck() : await (async () => {
            // Il gate corre prima del commit: il rapporto del commit corrente è quello della baseline,
            // quindi non si riusa un fallimento in cache o il lavoro consegnato non viene mai provato.
            await testsStep(task, a, { reuseFailed: false });
            // Senza comando non c'è suite da misurare: non è un controllo fallito, ma il rapporto
            // resta `not_run` e il gate di merge applica la stessa distinzione.
            if (task.tests?.status === "not_run" && !task.tests.command) return { ok: true, detail: "suite not configured: check not applicable" };
            return { ok: task.tests?.status === "passed", detail: `suite: ${task.tests?.status ?? "not run"}` };
          })();
        } else if (stage === "visual") {
          check = deps.visualCheck ? await deps.visualCheck() : await (async () => {
            const visualStepId = task.playbook?.steps?.find((s) => s.id === "visual")?.id;
            if (!visualStepId || !engine.visualApplicable(task)) return { ok: true, detail: "visual QA not applicable" };
            const status = task.steps[visualStepId]?.status;
            if (!status || ["pending", "queued", "working"].includes(status)) return { ok: true, detail: `visual QA waiting for its own step (${status ?? "not run"})` };
            return { ok: status === "done" || status === "skipped", detail: `QA visuale: ${status}` };
          })();
        } else {
          check = deps.reviewCheck ? await deps.reviewCheck() : { ok: true, detail: "LLM reviewer: check of the playbook" };
        }
      } catch (err) {
        check = { ok: false, detail: `${stage} not run: ${err.message}` };
      }
      check = { ok: !!check.ok, detail: redact(String(check.detail ?? "")) };
      // Un fallimento della suite non blocca solo se i test rossi c'erano già sulla baseline:
      // timeout e not_run non sono fallimenti noti e vanno sempre rimandati indietro.
      if (stage === "suite" && !check.ok) {
        const baseSha = task.preflight?.baseline?.commit;
        const verdict = suiteBlocking({ report: readReport(task.root, task.tests?.commit) ?? { status: "failed", errors: check.detail }, baseline: baseSha ? readReport(task.root, baseSha) : null });
        if (verdict.reason === "preexisting") {
          engine.record(task, { type: "tests", status: "preexisting", text: `Suite red only for tests already red on the base (${verdict.preexisting.length}): the pyramid goes on` });
          check = { ok: true, detail: `fallimenti preesistenti: ${verdict.preexisting.slice(0, 3).join("; ")}` };
        } else if (verdict.blocking) {
          engine.record(task, { type: "tests", status: verdict.reason, text: `Suite bloccante (${verdict.reason}): ${check.detail}` });
          check = { ok: false, detail: `suite: ${verdict.reason}${verdict.fresh.length ? `: ${verdict.fresh.slice(0, 3).join("; ")}` : ""}` };
        }
      }
      task.pyramid.checks.push({ stage, ok: check.ok, detail: check.detail });
      engine.record(task, { type: "pyramid", stage, ok: check.ok, text: `${stage}: ${check.ok ? "ok" : "rosso"} — ${check.detail}` });
      if (!check.ok) {
        task.pyramid.status = "failed";
        task.pyramid.stoppedAt = stage;
        // Stessa consegna rifiutata per lo stesso motivo sullo stesso commit: l'agente riconsegna a ciclo continuo e brucia token.
        // Dalla quarta volta il rifiuto si fa attendere (fino a 2 minuti) e si avvisa una volta.
        const failKey = `${step}:${stage}:${task.tests?.commit ?? ""}`;
        const prev = task.pyramidFails?.key === failKey ? task.pyramidFails.n : 0;
        task.pyramidFails = { key: failKey, n: prev + 1 };
        if (prev + 1 === 4) {
          log(`[${task.id}] ${step}: delivery refused 4 times in a row at ${stage} (same commit): slowing down the answers`);
          notifier?.raise(`pyramid-loop:${task.id}:${step}`, `yano: ${task.id} ${step} riconsegna ${stage} rosso sullo stesso commit: l'agente gira a vuoto. Risposte rallentate; serve un intervento (yano retry/resume).`);
        }
        if (prev + 1 > 3) await aside(task.id, "attesa", () => new Promise((r) => setTimeout(r, Math.min(120_000, (prev - 2) * 20_000))));
        const effects = engine.sendBack(task, step, `Controllo ${stage} rosso: ${check.detail}`);
        task.steps[step].needsCheck = true;
        await run(task, effects);
        save(task);
        return { ok: false, stage, detail: check.detail };
      }
    }
    task.pyramid.status = "passed";
    save(task);
    return { ok: true, stage: "review" };
  }

  // Valutazione deterministica dei percorsi e del diff del task: se la ricetta cambia, si riprende.
  async function escalateNow(task) {
    const dir = task.worktree ?? task.root;
    let paths = [];
    let diff = "";
    try {
      if (task.box) {
        paths = changedPaths(dir, task.base ?? "HEAD", wtGit(task));
        diff = (await packOf(task)).diff ?? "";
      } else {
        paths = changedPaths(dir, task.base ?? "HEAD");
        diff = diffRange(dir, task.base ?? "HEAD");
      }
    } catch (err) {
      log(`[${task.id}] diff not readable for the escalation: ${err.message}`);
      return false;
    }
    // Le eccezioni si leggono dalla copia principale del progetto, mai dal worktree del task.
    let ignore = [];
    try { ignore = developmentApi.ignoreListOf(fs.readFileSync(path.join(task.root, developmentApi.IGNORE_FILE), "utf8")); } catch { /* nessun file: nessuna eccezione */ }
    const esc = developmentApi.escalate(task, { paths, diff, ignore });
    if (!esc.added.length && !esc.reset) return false;
    if (esc.added.length) engine.record(task, { type: "escalation", text: `sensitive diff: added ${esc.added.join(", ")} (${esc.locations.map((l) => l.file).join(", ")})` });
    save(task);
    log(`[${task.id}] escalation: ${esc.added.join(", ") || "scansione da rifare"}`);
    await run(task, engine.reschedule(task));
    return true;
  }

  // Scansione deterministica: la esegue il motore, non un agente. Rapporto fuori da git.
  async function scanStep(task, step) {
    const dir = task.worktree ?? task.root;
    const outDir = path.join(task.root, ".yano", "scan");
    // Prima di ogni scansione: un diff sensibile aggiunge reviewer e security (contratto v37, D).
    if (await escalateNow(task)) return;
    // I task creati prima della v37 non hanno `development`: se ne crea uno vuoto qui.
    const shape = developmentApi.developmentOf(task);
    shape.scannedKey = shape.sensitiveKey ?? "";
    // Scansione del motore: nel frattempo nessun agente sta lavorando per questo task.
    task.engineBusy = true;
    let result;
    try {
      const { report, summary } = task.box ? await aside(task.id, "scansione", () => scanInBox(task, dir)) : scan(dir, { ignoreFile: ignoreFiles(task, dir), outDir, scope: { base: task.base ?? null } });
      writeScan(outDir, { report, summary }, step);
      const broken = report.errors.length > 0 || report.tools.some((t) => t.status === "missing" || t.status === "failed");
      result = { status: broken ? "failed" : "ok", clean: report.clean, grave: report.grave, summary, findings: report.findings };
    } catch (err) {
      // Anche un errore della scansione non è mai "pulito".
      result = { status: "failed", clean: false, grave: false, summary: `scan not run: ${err.message}`, findings: [] };
    }
    delete task.engineBusy;
    await run(task, engine.scanResult(task, step, result).effects);
  }

  // Le eccezioni valgono solo dalla radice del progetto: yano le scrive lì dopo l'ok dell'utente.
  // Un file nel worktree lo scriverebbe un agente senza approvazione, quindi non si legge.
  function ignoreFiles(task, dir) {
    noteStrayIgnore(task, dir);
    return [path.join(task.root, ".yano-scan-ignore.json")];
  }
  function noteStrayIgnore(task, dir) {
    // Senza worktree la cartella di lavoro è la radice: quel file è quello approvato, non un intruso.
    if (dir === task.root || !fs.existsSync(path.join(dir, ".yano-scan-ignore.json"))) return;
    const text = "Eccezioni alla scansione trovate nel worktree: ignorate (valgono solo quelle approvate nella radice del progetto).";
    log(`[${task.id}] ${text}`);
    engine.record(task, { type: "watchdog", text });
  }

  // Unico punto in cui yano scrive le eccezioni: radice del progetto, atomico, mai sovrascrivere
  // un file illeggibile (le eccezioni già approvate non si perdono).
  function addScanIgnores(task, entries, by) {
    const file = path.join(task.root, ".yano-scan-ignore.json");
    let json = { version: 1, ignore: [] };
    if (fs.existsSync(file)) {
      try {
        json = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        return { ok: false, error: ".yano-scan-ignore.json not readable" };
      }
    }
    const list = (json.ignore ??= []);
    const same = (a, b) => ["tool", "rule", "file"].every((k) => a[k] === b[k]) && (a.line ?? null) === (b.line ?? null) && (a.commit ?? null) === (b.commit ?? null);
    const at = new Date().toISOString();
    for (const e of entries) {
      if (list.some((x) => same(x, e))) continue;
      list.push({ tool: e.tool, rule: e.rule, file: e.file, line: e.line ?? null, commit: e.commit ?? null, reason: e.reason, by, at });
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(json, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
    log(`[${task.id}] scan exceptions saved in ${file}`);
    return { ok: true, file };
  }

  // Un commit per scrittura del motore, del solo file scritto (mai `git add -A`), poi la verifica che
  // sia tracciato e pulito: se non lo è l'utente lo sa e le eccezioni restano valide (v14, E).
  function commitScanIgnores(task, by) {
    const file = ".yano-scan-ignore.json";
    try {
      commitFiles(task.root, [file], `yano(scan): eccezioni approvate da ${by}`);
      git(task.root, "ls-files", "--error-unmatch", "--", file);
      if (git(task.root, "status", "--porcelain", "--", file)) throw new Error(`${file} is still modified after the commit`);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err.stdout || err.stderr || err.message).trim().split("\n")[0].slice(0, 300) };
    }
  }

  // Nel container gli strumenti stanno nell'immagine: si scansiona là e si riporta indietro il JSON.
  async function scanInBox(task, dir) {
    const projectIgnore = path.join(task.root, ".yano-scan-ignore.json");
    const insideIgnore = path.join(dir, ".yano", "ignore-project.json");
    noteStrayIgnore(task, dir);
    // Solo le eccezioni della radice entrano nel container: il file del worktree non si passa mai.
    await boxes.writeFile(task.team, insideIgnore, fs.existsSync(projectIgnore) ? fs.readFileSync(projectIgnore, "utf8") : JSON.stringify({ version: 1, ignore: [] }));
    // Il perimetro del ramo passa al processo nel container: senza base, là si torna a tutta la storia.
    const base = task.base ? ["--base", task.base] : ["--base"];
    return JSON.parse(await boxes.exec(task.team, ["node", path.join(boxes.APP, "src", "scan.mjs"), dir, insideIgnore, ...base]));
  }

  // QA visuale: la esegue il motore come la scansione. Il rapporto resta fuori da git, sul Mac.
  async function runVisualTask(task, step) {
    const dir = task.worktree ?? task.root;
    const remaining = Math.max(0, loadModels().maxCalls - (task.steps[step].calls ?? 0));
    const plan = task.steps.plan?.summary ?? "";
    // Comando di avvio dichiarato nel task (già validato dall'op `app`), oppure ripiego npm.
    // `appCommand`: `task.app` è il nome dell'app in modalità rilascio (t67), non si tocca.
    const app = task.appCommand?.argv ?? null;
    // Il passo è già girato (correzioni dopo un rilievo): si rifà tutto il desktop per le regressioni.
    const recheck = (task.history ?? []).some((h) => h.type === "deliver" && h.kind === "visual" && h.verdict !== "skipped");
    const learned = readLearned(task.root);
    if (!task.box) return runVisual({ dir, port: task.port, plan, remaining, recheck, app, learned });
    // Nel container gira la stessa CLI e stampa il rapporto in JSON; anche un'uscita 2 porta il rapporto.
    const planFile = path.join(dir, ".yano", "visual", "plan.txt");
    await boxes.writeFile(task.team, planFile, plan);
    const learnedIn = path.join(dir, ".yano", "visual", "learned.json");
    await boxes.writeFile(task.team, learnedIn, JSON.stringify(learned));
    // Il comando arriva come argv di docker exec: mai un file del worktree.
    const appArg = app ? ["--app-json", JSON.stringify(app)] : [];
    const args = ["node", path.join(boxes.APP, "src", "visual.mjs"), dir, String(task.port), "--json", "--plan", planFile, "--remaining", String(remaining), ...(recheck ? ["--recheck"] : []), "--learned", learnedIn, ...appArg];
    try { return JSON.parse(await boxes.exec(task.team, args)); }
    catch (err) { if (err.stdout) { try { return JSON.parse(err.stdout); } catch {} } throw err; }
  }

  async function visualStep(task, step) {
    let report;
    // La QA visuale la esegue il motore: nel frattempo nessun agente lavora per questo task.
    task.engineBusy = true;
    try {
      // Solo la QA vera prende il turno (t91): lo skip non passa mai dal semaforo.
      // Senza un modo di avviare l'app (comando dichiarato, script dev/start) la QA visuale non parte: si salta, non si blocca.
      const startable = (task.appCommand?.argv?.length ?? 0) > 0 || !!(readPackage(task.root)?.scripts?.dev || readPackage(task.root)?.scripts?.start);
      report = engine.visualApplicable(task) && (startable || visual)
        ? await heavy.run({ taskId: task.id, step, kind: "visual", onWait: heavyWait(task, step, "QA visuale") }, () => (visual ?? runVisualTask)(task, step))
        : { status: "skipped" };
      if (report.status !== "skipped") writeVisual(task.root, report, step);
      try { if (report.goals?.length && saveLearned(task.root, report.goals)) log(`[${task.id}] objectives: learned paths saved for the next round`); } catch (err) { log(`[${task.id}] learned paths not saved: ${err.message}`); }
    } catch (err) {
      report = { status: "failed", findings: [], probes: [], models: [], calls: 0, errors: [`visual QA not run: ${err.message}`] };
    } finally {
      delete task.engineBusy;
    }
    await run(task, engine.visualResult(task, step, visualResultOf(report)).effects);
  }

  async function merge(task, step) {
    // Il rapporto riusato deve essere nato dopo questo istante e parlare di HEAD.
    const startedAt = Date.now();
    // Prima del merge: ultima valutazione del diff. Se qualcosa è cambiato il merge aspetta i gate.
    if (await escalateNow(task)) return;
    // La suite sull'ultimo commit: senza un gate dopo il lavoro (veloce e medio backend-only) nessuno
    // la eseguirebbe, e un test mai eseguito non è superato.
    // Un timeout/not_run già registrato su HEAD non va rieseguito: la suite che non è mai finita
    // non diventa verde solo perché il suo rapporto è stato scritto prima del merge.
    const g = task.box ? wtGit(task) : (...a) => git(task.worktree ?? task.root, ...a);
    let current = null;
    try { current = g("rev-parse", "HEAD"); } catch {}
    const atHead = current ? readReport(task.root, current) : null;
    const unfinished = ["timeout", "not_run"].includes(atHead?.status);
    if (!unfinished) await testsStep(task, { step, role: task.playbook.escalateTo }, { startedAt });
    else { task.tests = { ...task.tests, commit: current, status: atHead.status, file: reportPath(task.root, current) }; }
    // Timeout e not_run con comando non sono fallimenti noti: fermano il merge anche se i nomi
    // rossi sono vecchi. Senza comando la suite non esiste, quindi non c'è nulla da bloccare.
    const suiteReport = readReport(task.root, task.tests?.commit);
    const suiteVerdict = (() => {
      try {
        const baseSha = g("merge-base", task.base ?? "HEAD", "HEAD");
        const baseline = task.preflight?.baseline?.commit ?? baseSha;
        return suiteBlocking({ report: suiteReport, baseline: readReport(task.root, baseline) });
      } catch { return { blocking: true, reason: "fresh", fresh: [], preexisting: [] }; }
    })();
    const suiteNotApplicable = suiteReport?.status === "not_run" && !suiteReport.command;
    if (suiteVerdict.blocking && !suiteNotApplicable) {
      const which = suiteVerdict.fresh.length ? `: ${suiteVerdict.fresh.slice(0, 5).join("; ")}${suiteVerdict.fresh.length > 5 ? ` (+${suiteVerdict.fresh.length - 5})` : ""}` : "";
      const why = suiteVerdict.reason === "timeout" ? "timed out" : suiteVerdict.reason === "not_run" ? "was not run" : `fails on the latest commit${which}`;
      let failure = "";
      if (suiteVerdict.reason === "fresh") {
        const first = firstFailure(readReport(task.root, task.tests?.commit));
        const firstName = first.name ? [first.file, first.name].filter(Boolean).join(" > ") : null;
        const facts = [
          first.durationMs === null ? null : `durata ${first.durationMs} ms`,
          `uscita ${first.exitCode ?? "n/d"}`,
          first.flags.length ? first.flags.join(", ") : null,
        ].filter(Boolean).join(", ");
        failure = firstName ? `; primo test fallito: ${firstName} (${facts})` : "";
      }
      log(`[${task.id}] merge stopped: the suite ${why}${failure}`);
      engine.record(task, { type: "tests", status: suiteVerdict.reason, text: `Merge stopped: the suite ${why}${failure}` });
      const kind = suiteVerdict.reason === "fresh" ? "suite_failed" : "user";
      await run(task, engine.merged(task, step, { ok: false, kind, detail: `the suite ${why}${failure}: fix it before the merge` }).effects);
      return;
    }
    if (suiteVerdict.reason === "preexisting") {
      engine.record(task, { type: "tests", status: "preexisting", text: `Suite red only for tests already red on the base (${suiteVerdict.preexisting.length}): the merge goes on` });
      log(`[${task.id}] merge with tests already red on the base: ${suiteVerdict.preexisting.slice(0, 5).join("; ")}`);
    }
    let result;
    const from = (() => { try { return head(task.root); } catch { return null; } })();
    try { result = await mergeTask(task, task.steps[step].round, task.box ? { wt: wtGit(task), sync: () => boxes.syncBase(task), publish: () => boxes.publishBranch(task) } : {}); }
    catch (err) { result = { ok: false, kind: "user", detail: err.message }; }
    // Prima di dichiarare il merge: la coda si ferma subito e un'attesa del test non è ambigua.
    if (result.ok) await markUpdate(task, from);
    if (result.ok) await aside(task.id, "indice", () => reindexCode(task.root, { log })).catch((err) => log(`[code-index] ${err.message}`));
    await run(task, engine.merged(task, step, result).effects);
  }

  // Chiude gli agenti; il worktree si rimuove solo a task unito (il branch resta).
  async function release(task) {
    try {
      for (const ref of Object.values(task.tabs ?? {})) herdr.closeTab(ref);
      task.tabs = {};
      // Anche i processi rimasti appesi, per ogni agente del task.
      for (const role of Object.keys(task.assignments ?? {})) await reapAgent(agentId(task, role));
      if (task.box) await boxes.killAgents(task.team, `${task.id}\\.`);
      if (task.status === "done") task.box ? await boxes.removeBoxWorktree(task) : removeWorktree(task);
    } catch (err) {
      // Dopo il merge il worktree di solito non c'è già più: non è un errore.
      if (!/is not a working tree/.test(err.message)) log(`[${task.id}] pulizia incompleta: ${err.message}`);
    }
  }

  // Sospensione: tab e processi chiusi, worktree e sessioni intatti (contratto v29, D).
  async function suspend(task) {
    try {
      for (const ref of Object.values(task.tabs ?? {})) herdr.closeTab(ref);
      task.tabs = {};
      for (const role of Object.keys(loadTeam(task.team).agents)) await reapAgent(agentId(task, role));
      if (task.box) await boxes.killAgents(task.team, `${task.id}\\.`);
    } catch (err) {
      log(`[${task.id}] sospensione incompleta: ${err.message}`);
    }
  }

  // L'avviso di verifica: testo deterministico e Telegram vero, best-effort (contratto v29, D).
  async function announceReview(task) {
    const commit = (() => { try { return head(task.root); } catch { return null; } })();
    const text = engine.reviewText(task, { commit });
    try { herdr.alert?.(`yano: ${task.id} da verificare`, text); } catch {}
    try { await deliver(text); } catch (err) { log(`telegram: ${err.message}`); }
  }

  // Le due fasi del rilascio: staging e produzione passano dal broker, mai da un agente.
  async function releasePhase(task, e) {
    await run(task, (await aside(task.id, "rilascio", () => releaseCall(task, e))).effects);
  }

  async function releaseCall(task, e) {
    const release = task.release ?? {};
    try {
      if (e.phase === "staging") {
        const out = await vault.call("/v1/release/staging", { app: task.app, commit: release.commit, taskId: task.id });
        return engine.stagingDone(task, out);
      }
      const out = await vault.call("/v1/release/promote", { app: task.app, commit: release.commit, digest: release.digest, taskId: task.id });
      return engine.promoteDone(task, out);
    } catch (err) {
      log(`[${task.id}] rilascio ${e.phase}: ${err.message}`);
      return engine.releaseFailed(task, e.step, err.message);
    }
  }

  // La consegna all'umano: URL compreso, perché serve a chi decide (contratto t67, H).
  async function announceRelease(task) {
    const app = appsApi.load().apps[task.app] ?? {};
    const release = task.release ?? {};
    const text = appsApi.releaseText(task, {
      app: task.app,
      commit: release.commit,
      digest: release.digest,
      stagingUrl: release.stagingUrl,
      dataMode: release.dataMode,
      protections: release.protections,
      label: app.production?.live === true && !appsApi.loadRelease(task.app).environments?.production ? app.production.label : null,
    });
    try { herdrApi.alert?.(`yano: ${task.id} in staging`, text); } catch {}
    try { await deliver(text); } catch (err) { log(`telegram: ${err.message}`); }
  }

  // Worktree nuovo dal branch unito con la base aggiornata: le sessioni restano quelle dei passi.
  async function rework(task) {
    // Nel container il branch vive là dentro: lo controlla `resumeBoxWorktree`.
    if (task.box) return await boxes.resumeBoxWorktree(task);
    if (!branchExists(task.root, task.branch)) throw new Error(`branch ${task.branch} no longer exists: it cannot be resumed`);
    if (fs.existsSync(task.worktree)) removeWorktree(task);
    git(task.root, "worktree", "add", task.worktree, task.branch);
    try {
      git(task.worktree, "merge", "--no-ff", "-m", `yano: ${task.title}`, task.base);
    } catch (err) {
      // Niente stato a metà: merge annullato, worktree tolto, task com'era.
      try { git(task.worktree, "merge", "--abort"); } catch {}
      try { removeWorktree(task); } catch {}
      throw new Error(`base ${task.base} conflicts with ${task.branch}: ${String(err.stdout || err.stderr || err.message).slice(0, 600)}`);
    }
  }

  // Nessuna risposta entro la scadenza: i processi si fermano, il task resta da verificare.
  async function reviewTick({ now = new Date() } = {}) {
    for (const task of tasks.values()) {
      const r = engine.suspendReview(task, { now });
      if (r.ok) await run(task, r.effects);
    }
  }

  // I modelli del task: quelli congelati alla creazione, o risolti e persistiti una volta se il task è
  // legacy (scritto da una versione che non li salvava). Mai riletti da levels.json a ogni spawn.
  function modelsOf(task) {
    if (task.models) return task.models;
    const team = loadTeam(task.team);
    const levels = loadLevels();
    task.models = snapshotModels(team, task.playbook, levels);
    task.manager ??= { role: task.playbook.escalateTo, model: resolveTeam(team, task.playbook, levels).manager };
    save(task);
    return task.models;
  }

  // La lista dei modelli serviti serve a risolvere un nome e ai candidati del rapporto (v38).
  async function listServed() {
    try {
      return await health.listModels();
    } catch (err) {
      throw new Error(`list of models not readable: ${err.message}`);
    }
  }

  // Un solo avvio alla volta per agente: due lanci in parallelo (supervisione, incarico, ripresa) lasciavano due copie
  // che si rubano il collegamento MQTT a ciclo continuo e rilanciano la suite a ogni giro.
  const inFlight = new Map();
  const once = (id, fn) => {
    // Chi trova un avvio già in corso lo aspetta senza tenere la corsia: a quell'avvio serve per finire.
    if (inFlight.has(id)) return lane.aside(() => inFlight.get(id));
    const p = Promise.resolve().then(fn).finally(() => inFlight.delete(id));
    inFlight.set(id, p);
    return p;
  };
  const spawnAgent = (task, role) => once(agentId(task, role), () => spawnAgentInner(task, role));
  async function spawnAgentInner(task, role) {
    const id = agentId(task, role);
    refuseStale(id);
    // onDemand apre il processo prima del dispatch: la scelta deve precedere anche quel primo avvio.
    await selectReviewModel(task, role);
    // Un ruolo senza modello esplicito non parte: né col routing automatico né senza `--model`.
    let model = modelsOf(task).agents?.[role];
    // Ruolo aggiunto dopo (escalation a reviewer/security) mentre i modelli erano in ripiego: rimasto "llmproxy".
    // Si sceglie ora dai livelli attivi, un controllore diverso dagli autori se c'è, invece di rifiutare per sempre.
    // Segnaposto "llmproxy" lasciato dallo snapshot (task nato durante un ripiego): si sceglie ora per ogni ruolo.
    // Un ruolo senza nessun modello nello snapshot resta rifiutato com'era (tranne i controlli aggiunti dopo).
    if ((model === AUTO_MODEL || (!model && ["qa", "reviewer", "security"].includes(role)))) {
      const levels = loadLevels();
      const authors = new Set(Object.entries(task.models?.agents ?? {}).filter(([r, m]) => r !== role && m && m !== AUTO_MODEL && ["backend", "frontend", "fullstack", "builder", "designer"].includes(r)).map(([, m]) => m));
      const pool = [...(levels.workers ?? []), levels.manager].filter((m) => m && m !== AUTO_MODEL);
      const pick = pool.find((m) => !authors.has(m)) ?? pool[0];
      if (pick) {
        task.models.agents = { ...(task.models.agents ?? {}), [role]: pick };
        save(task);
        log(`[${task.id}] ${role}: no model assigned, using ${pick} from the active levels`);
        model = pick;
      }
    }
    if (!model || model === AUTO_MODEL) throw Object.assign(new Error(`no model for role ${role} of task ${task.id}: the launch is refused`), { noModel: true });
    const team = loadTeam(task.team);
    const spec = { ...team.agents[role], model };
    const promptFile = path.join(HOME, "run", `${id}.md`);
    const clis = [...Object.entries(spec.cli ?? {}), ...Object.entries(teamExtras.addedCli(task.team, role)).map(([c, x]) => [c, x.note])].map(([c, note]) => `- ${c}: ${note}`).join("\n") || "- nessuna in particolare";
    fs.mkdirSync(path.dirname(promptFile), { recursive: true });
    const prompt = `${owned(fs.readFileSync(path.join(agentDirOf(task.team, role), "prompts", spec.prompt), "utf8"))}\n## CLI assegnate al tuo ruolo\n${clis}\n\n## Regole\nLavori solo sugli incarichi che arrivano da yano. Ogni incarico si chiude con yano_submit.\n`;
    let where = { cwd: task.worktree, promptFile };
    if (task.box) {
      await aside(task.id, "container", () => boxes.ensureBox(task.team, { log, build: false, busy: () => teamBusy(task.team) }));
      // Un utente di sistema per agente. Il token del broker arriva solo al suo exec.
      const identity = boxes.agentIdentity?.(task.team, role) ?? { uid: 0, home: boxes.AGENT_DIR, agentDir: boxes.AGENT_DIR, gitConfig: "/home/node/agents/.gitconfig" };
      if (!identity) throw new Error(`role ${role} is not in team ${task.team}`);
      where = { cwd: task.worktree, promptFile: `${boxes.RUN_DIR}/${id}.md`, box: { name: boxes.boxName(task.team), root: boxes.APP, agentDir: identity.agentDir, home: identity.home, user: identity.uid, gitConfig: identity.gitConfig } };
      // t171: a ogni cambio agente l'ownership del worktree passa al suo uid (prima era del
      // gruppo agents: chiunque poteva riscrivere .git/config e rubare il token al git della vittima).
      await takeWorktree(task, role, identity.uid);
      await boxes.writeFile(task.team, where.promptFile, prompt);
    } else fs.writeFileSync(promptFile, prompt);
    // I nomi di production non arrivano all'agente nemmeno se concessi (t67, G1).
    const protectedNames = task.app ? appsApi.productionNames(appsApi.load().apps[task.app]) : [];
    const secrets = env.envFor(task.team, team, protectedNames);
    const codeEnv = codeAgentEnv(task);
    // La sessione pi è quella del passo che l'agente sta per ricevere.
    const assignment = task.assignments?.[role];
    const step = assignment?.step;
    // I segreti in cassaforte non arrivano all'agente: gli MCP che li chiedono passano dal broker.
    const vaultInfo = vault.agentVault(task.team, task.box ? vault.urlForContainer() : vault.url(), role);
    // Skill e specifiche API aggiunte a mano stanno in ~/.yano: nel container vanno copiate.
    const extras = await teamExtras.launchExtras(task.team, role, task.box ? { runDir: boxes.RUN_DIR, write: (file, content) => boxes.writeFile(task.team, file, content) } : null);
    const command = herdr.agentCommand({ id, role, step, session: assignment?.kind === "review" ? assignment.id : undefined, team: task.team, spec: ((s) => ({ ...s, mcp: herdrApi.usableMcp(s.mcp, { ...secrets, ...codeEnv }, { vault: vaultInfo, ...(task.box ? { oauth: { base: `http://host.docker.internal:${GATEWAY_PORT}`, ready: mcpOauth.connected } } : {}) }) }))(applyOverlay(spec, task.team, role)), extensions: team.extensions, ...extras, ...where });
    // L'agente non vede la HOME del motore: una chiave di memoria del Mac non è
    // raggiungibile per costruzione, non per una blacklist di comandi. Il container ha già la sua.
    const agentHome = !task.box ? sanitizedHome(task) : null;
    Object.assign(command.env, {
      ...(agentHome ? { HOME: agentHome, YANO_HOME: agentHome } : {}),
      YANO_OWNER: env.owner(), YANO_TASK_ID: task.id, YANO_TASK_PORT: String(engine.portFor(task, step)), YANO_TASK_DB: `yano_${task.id}`,
      ...(task.tmp ? { YANO_TASK_TMP: task.tmp } : {}),
      YANO_MEMORY: task.memory?.enabled === true ? "on" : "off",
      // Lista chiusa: il ruolo dell'autore non c'è, quindi né il brief né lo strumento lo leggono.
      YANO_MEMORY_SPACES: memory.spaces(task, role).join(","),
      // Nel container l'indirizzo e il token li mette box.mjs; sul Mac questo helper.
      ...(task.box || task.memory?.enabled !== true ? {} : memoryAgentEnv(task.team)),
      ...codeEnv,
    });
    // Stesso token del ruolo sul Mac e dentro il docker exec; argv resta pulito (vedi splitBrokerEnv).
    const launched = splitBrokerEnv(command.env, vaultInfo, secrets);
    const script = herdr.launchScript({ ...command, env: launched.env, secrets: launched.secrets });
    task.tabs ??= {};
    // La tab di Herdr sta sul Mac: per un task nel container parte dal progetto.
    // step dice con quale sessione è stata aperta: se cambia, va riaperta (vedi dispatch).
    // I residenti tengono aperto il workspace con la tab "in attesa"; i team su richiesta no.
    const opened = herdr.openTab({ workspace: team.label ?? team.name, tab: `${role} ${task.id}`, cwd: task.box ? task.root : task.worktree, script, keep: !team.onDemand });
    if (opened) task.tabs[role] = { ...opened, step, ...(assignment?.kind === "review" ? { assignment: assignment.id } : {}) };
    else log(`[${task.id}] workspace ${team.label ?? team.name} does not belong to yano: no tab for ${role}`);
  }

  function spawnOrchestrator() {
    refuseStale(ORCH);
    const runtime = orchestratorRuntime();
    const secretsNow = ensureSecrets([]);
    // L'orchestratore è unico e globale: il livello si legge all'avvio, cambiarlo chiede un riavvio.
    const spec = { model: loadLevels().orchestrator };
    // Gli MCP passano dal broker con l'identità dell'orchestratore: nessun valore arriva a lui.
    const vaultInfo = vault.agentVault(ORCH, vault.url());
    // Il finto Herdr dei test può implementare solo openTab: il resto viene dall'API vera.
    const api = { ...herdrApi, ...herdr };
    const plan = prepareOrchestrator({
      runtime, promptSource: path.join(ROOT, "teams", "orchestrator.md"), owner: env.owner(), model: spec.model,
      gatewayUrl: `http://127.0.0.1:${GATEWAY_PORT}/llm`, gatewayKey: secretsNow.gateway?.orchestrator,
      mqttUser: "yano", mqttPassword: secretsNow.host, vault: vaultInfo ?? {},
      spec: { ...spec, mcp: herdrApi.usableMcp(spec.mcp, {}, { vault: vaultInfo }) },
      herdr: api,
    });
    writeJson(orchFile, { ...herdr.openTab({ workspace: herdrApi.ORCHESTRATOR.workspace, tab: ORCH, cwd: os.homedir(), script: plan.script }), codeKey: orchCodeKey() });
  }
  // Il codice che l'orchestratore carica all'avvio (estensione e prompt): se un aggiornamento lo cambia,
  // un orchestratore vecchio non vede i nuovi strumenti (es. replaces). Si riavvia quando è fermo.
  function orchCodeKey() {
    const h = createHash("sha256");
    for (const p of [path.join(ROOT, "extension", "yano.ts"), path.join(ROOT, "teams", "orchestrator.md")]) { try { h.update(fs.readFileSync(p)); } catch { h.update("-"); } }
    return h.digest("hex").slice(0, 16);
  }
  let orchIdleSince = 0;
  // Sentinella della catena del motore: se un'operazione la tiene ferma (docker, git, una QA) oltre la
  // soglia, lo si dice subito con cosa sta aspettando, invece di scoprirlo ore dopo.
  let chainAt = Date.now();
  let stallAlerted = false;
  const STALL_MS = Number(process.env.YANO_STALL_MS || 20 * 60_000);
  function chainStallCheck(now = Date.now()) {
    const idleMs = now - chainAt;
    if (idleMs < STALL_MS) {
      if (stallAlerted) { stallAlerted = false; log("engine moving again"); notifier.clear("engine:stall"); }
      return;
    }
    if (stallAlerted) return;
    stallAlerted = true;
    let waiting = "";
    try {
      const out = execFileSync("ps", ["-o", "etime=,command=", "-g", String(process.pid)], { encoding: "utf8", timeout: 5000 });
      waiting = out.split("\n").map((l) => l.trim()).filter((l) => l && !l.includes("daemon.mjs") && !l.includes("gateway.mjs") && !l.startsWith("ps ")).slice(0, 3).map((l) => l.slice(0, 160)).join(" | ");
    } catch { /* nessun dettaglio */ }
    const text = `yano: il motore è fermo da ${Math.round(idleMs / 60_000)} minuti (la catena dei task non avanza)${waiting ? `; sta aspettando: ${waiting}` : ""}.`;
    log(text);
    notifier.raise("engine:stall", text);
  }
  async function refreshStaleOrchestrator(now = Date.now()) {
    if (!online.has(ORCH) || fs.existsSync(path.join(HOME, "orchestrator-off"))) { orchIdleSince = 0; return; }
    let saved = {};
    try { saved = readJson(orchFile) ?? {}; } catch { return; }
    if (saved.codeKey === orchCodeKey()) { orchIdleSince = 0; return; }
    if (beats.get(ORCH)?.busy) { orchIdleSince = 0; return; }
    orchIdleSince ||= now;
    if (now - orchIdleSince < 60_000) return;
    orchIdleSince = 0;
    log("orchestrator: extension or prompt changed with the update, restarting while idle");
    online.delete(ORCH);
    beats.delete(ORCH);
    await relaunch(ORCH);
  }

  // Supervisore: l'orchestratore e gli agenti con un incarico devono essere vivi.
  const offlineSince = new Map();
  const relaunches = new Map();
  let orchestratorStarted = false;
  // L'agente che esce subito lascia scritto come (launchScript in herdr.mjs) e la tab resta aperta con l'errore.
  // «Non si collega dopo 3 riavvii» era il fermo più frequente e non diceva mai perché.
  const lastFailure = new Map();
  const launchFailure = (id) => {
    const file = path.join(HOME, "run", `${id}.exit`);
    let e;
    try { e = readJson(file); fs.rmSync(file, { force: true }); } catch { return null; }
    const [taskId, role] = id.split(".");
    let screen = "";
    try {
      const pane = paneOf(herdr.panes?.() ?? [], tasks.get(taskId)?.tabs?.[role]);
      if (pane) screen = herdr.paneTail(pane.pane_id).split("\n").filter((l) => /[a-zA-Z]/.test(l) && !/^yano: agent/.test(l)).slice(-4).join(" | ").slice(0, 400);
    } catch { /* senza schermo resta il codice di uscita */ }
    return { ...e, screen, sign: `${e.code}|${screen.replace(/\d+/g, "#")}` };
  };
  const relaunch = (id) => once(id, () => relaunchInner(id));
  async function relaunchInner(id) {
    if (id === ORCH) {
      if (fs.existsSync(orchFile)) herdr.closeTab(readJson(orchFile));
      return spawnOrchestrator();
    }
    const [taskId, role] = id.split(".");
    const task = tasks.get(taskId);
    // Prima si dice all'agente di chiudere (finché è vivo e collegato), poi si chiude la tab e si pulisce.
    // Senza attesa: se il broker non c'è, il messaggio si perde ma la tab deve partire lo stesso.
    client.send(inbox(id), { type: "reap", taskId, reason: "riavvio dell'agente" }).catch(() => {});
    if (task.tabs?.[role]) herdr.closeTab(task.tabs[role]);
    // Due copie dello stesso agente si ruberebbero il collegamento MQTT.
    if (task.box) await boxes.killAgents(task.team, `${task.id}\\.${role}$`);
    // La pulizia viene prima della nuova tab: i processi del passo precedente non devono restare.
    await reapAgent(id);
    shown.delete(id);
    await spawnAgentInner(task, role);
    save(task);
  }
  async function supervise() {
    if (!client.connected) {
      offlineSince.clear();
      return health.startBroker().catch((err) => log(err.message));
    }
    // Interruttore: con ~/.yano/orchestrator-off l'orchestratore resta spento (gira a vuoto e consuma: 8M token in un passo).
    const offFile = path.join(HOME, "orchestrator-off");
    if (fs.existsSync(offFile) && Date.now() - fs.statSync(offFile).mtimeMs > 3600000) { try { fs.unlinkSync(offFile); log("orchestrator: the pause is over, starting again"); } catch {} }
    const wanted = fs.existsSync(offFile) ? [] : [ORCH];
    // Un task fermo per sovrapposizione (t.paused) non ha nessuno al lavoro: rilanciare i suoi agenti li fa girare a vuoto e manda avvisi di instabilità.
    for (const t of tasks.values()) if (t.status === "running" && !t.paused && !busyTasks.has(t.id)) wanted.push(...Object.keys(t.assignments).map((role) => agentId(t, role)));
    const now = Date.now();
    for (const id of wanted) {
      if (online.has(id)) {
        offlineSince.delete(id);
        lastFailure.delete(id);
        continue;
      }
      const failure = id === ORCH ? null : launchFailure(id);
      if (failure) {
        const [taskId, role] = id.split(".");
        const task = tasks.get(taskId);
        const why = `l'agente non parte: uscito con codice ${failure.code} dopo ${failure.secs} s${failure.screen ? ` (${failure.screen})` : ""}`;
        note(task, `${role}: ${why}`);
        // Lo stesso errore due volte non passa da solo: altri riavvii sono tempo perso.
        if (lastFailure.get(id) === failure.sign) {
          lastFailure.delete(id);
          relaunches.delete(id);
          await block(task, role, task.assignments[role], `${why}, stesso errore due volte`, undefined);
          continue;
        }
        lastFailure.set(id, failure.sign);
        offlineSince.set(id, now - graceMs);
      }
      // Primo avvio senza orchestratore noto: parte subito.
      const first = id === ORCH && !orchestratorStarted && !fs.existsSync(orchFile);
      if (!offlineSince.has(id)) offlineSince.set(id, now);
      if (!first && now - offlineSince.get(id) < graceMs) continue;
      const recent = (relaunches.get(id) ?? []).filter((at) => now - at < RELAUNCH_WINDOW);
      if (recent.length >= 3) {
        if (id !== ORCH) {
          const [taskId, role] = id.split(".");
          const task = tasks.get(taskId);
          await block(task, role, task.assignments[role], "l'agente non si collega dopo 3 riavvii in 10 minuti", task.tabs?.[role]);
        }
        continue;
      }
      relaunches.set(id, [...recent, now]);
      offlineSince.set(id, now);
      orchestratorStarted ||= id === ORCH;
      log(`start ${id}`);
      try { await relaunch(id); } catch (err) {
        log(`${id} not started: ${err.message}`);
        // Un rinvio non è un riavvio andato a male: il contatore torna com'era.
        if (err.postponed) { relaunches.set(id, recent); continue; }
        if (err.noModel) {
          const [taskId, role] = id.split(".");
          const task = tasks.get(taskId);
          await block(task, role, task.assignments?.[role], err.message, task.tabs?.[role]);
          continue;
        }
      }
      if (recent.length === 2) {
        herdr.alert("yano: agente instabile", `${id} riavviato 3 volte in 10 minuti`);
        notifier.raise(`agent:${id}`, `yano: ${id} è instabile (riavviato 3 volte in 10 minuti)`);
        if (id !== ORCH) await client.send(inbox(ORCH), { type: "notify", event: "service_down", reason: `agente ${id} instabile` });
      }
    }
  }

  // Watchdog: agenti collegati ma fermi con un incarico aperto, e passi bloccati che nessuno riprende.
  const paneOf = (list, ref) => list.find((p) => p.tab_id === ref?.tab);
  async function block(task, role, a, why, ref, beat, kind) {
    if (!a) return;
    const pane = ref && herdr.panes ? paneOf(herdr.panes(), ref) : null;
    const screen = pane ? herdr.paneTail(pane.pane_id).split("\n").filter((l) => /[a-zA-Z]/.test(l)).slice(-5).join(" | ").slice(0, 600) : "";
    const diagnosis = [why, beat?.tool && `last tool: ${beat.tool}`, beat?.error && `last error: ${beat.error}`, screen && `screen: ${screen}`].filter(Boolean).join(". ");
    herdr.alert(`yano: ${agentId(task, role)} bloccato`, why);
    // I token spesi dall'agente fermato contano sul passo: senza, i totali sono sottostimati.
    const r = engine.submit(task, role, { assignmentId: a.id, verdict: "stalled", summary: diagnosis, usage: beat?.usage, ...(kind === "cap" ? { blockedKind: "cap" } : {}) });
    if (r.ok) await run(task, r.effects);
  }
  const note = (task, text) => {
    log(`[${task.id}] watchdog ${text}`);
    task.log.push({ at: new Date().toISOString(), text: `watchdog ${text}` });
    engine.record(task, { type: "watchdog", text });
    save(task);
  };

  // Perché no, se i limiti sono finiti: evita di annunciare consulenze che verrebbero rifiutate.
  const exhausted = (task, step) => {
    const { maxPerStep, maxPerTask } = task.advisor;
    // Una consulenza fallita non consuma il tetto: solo quelle riuscite (o ancora in corso) contano.
    const done = (task.consults ?? []).filter((c) => c.ok !== false);
    if (done.length >= maxPerTask) return `the ${maxPerTask} consultations of the task are used up`;
    if (done.filter((c) => c.step === step).length >= maxPerStep) return `the ${maxPerStep} consultations of this step are used up`;
  };

  // Advisor giù (429/402/rete): per 10 minuti il motore non lo richiama da solo (v35, B.2).
  const ADVISE_COOLDOWN_MS = 10 * 60_000;
  const advisorDown = (task, now) => !!task.advisorDown && now - Date.parse(task.advisorDown.at) < ADVISE_COOLDOWN_MS;

  const advise = async (task, role, a, reason, fallback, origin) => {
    if (advisorDown(task, Date.now())) return false;
    // Chi ha chiesto la consulenza: l'op `consult` lo consuma solo se il motivo torna identico.
    a.adviseOrigin = { origin, reason };
    note(task, `${role}: consulenza dell'advisor (${reason})`);
    const brief = await briefFor(task, a, reviewPack(task, a, await safePack(task)));
    return client.send(inbox(agentId(task, role)), { type: "advise", assignmentId: a.id, taskId: task.id, reason, fallback, brief });
  };

  // Tempo del passo: il cronometro corre solo nel lavoro vero dell'agente (v35, A).
  // Un task fermo per sovrapposizione (task.paused) aspetta un altro: il suo tempo non corre.
  const workable = (task, status) => task.status === "running" && !task.paused && status === "working" && !task.engineBusy && (!task.pending || isCommand(task.pending));

  // Tempo scaduto sul passo: una consulenza sola, oltre 2× il limite. Il tempo totale del task non
  // consulta più (v35: `taskLimitMin` resta un campo dei playbook, inerte).
  async function deadlines(task, role, a, now, status) {
    if (!workable(task, status)) return pauseStretch(task, role);
    // Primo tick o ripresa dopo una pausa: il tratto di lavoro (ri)parte adesso.
    if (a.working === false || !a.since) { a.working = true; a.since = now; save(task); }
    if (!task.advisor || !engine.advisorEligible(task, a) || exhausted(task, a.step)) return;
    const limit = task.playbook.steps.find((s) => s.id === a.step)?.limitMin;
    const step = task.steps[a.step];
    // Una volta sola per passo, anche su un incarico nuovo (v35, A).
    if (!limit || step.timeConsulted || now - a.since < limit * 2 * 60_000) return;
    // Advisor giù: il segno non si spende e il tick successivo dopo il cooldown ritenta (v35, B.2).
    if (advisorDown(task, now)) return;
    step.timeConsulted = true;
    save(task);
    return advise(task, role, a, `time: step at work for ${Math.round((now - a.since) / 60_000)} min, limit ${limit}`, undefined, "time");
  }

  async function guard() {
    if (!client.connected) return;
    const list = herdr.panes?.() ?? [];
    const open = new Set();
    const stuck = new Set();
    const now = Date.now();
    // Pagato il tempo di attesa, lo stato vero dell'agente è l'etichetta della decisione in ombra.
    for (const [wid, pending] of watchLabels) {
      if (now < pending.due) continue;
      const watched = tasks.get(pending.taskId);
      if (!watched || watched.status !== "running" || !online.has(pending.agent)) { watchLabels.delete(wid); continue; }
      const seen = agentStatus(paneOf(list, watched.tabs?.[pending.role]), beats.get(pending.agent), list.length > 0);
      if (seen === "unknown") {
        pending.tries += 1;
        pending.due = now + WATCH_LABEL_MS;
        if (pending.tries > 3) watchLabels.delete(wid);
        continue;
      }
      try { celeris.outcome(wid, seen); } catch { /* il registro non ferma la guardia */ }
      watchLabels.delete(wid);
    }
    for (const task of tasks.values()) {
      if (task.status !== "running") continue;
      for (const [stepId, step] of Object.entries(task.steps ?? {})) if (step?.status === "blocked") stuck.add(`${task.id}.${stepId}`);
      // Lavoro lungo del motore in corso: i suoi agenti si tengono d'occhio al prossimo giro.
      if (busyTasks.has(task.id)) { for (const role of Object.keys(task.assignments ?? {})) open.add(agentId(task, role)); continue; }
      // Controllo dell'orchestratore: solo il task intero (stima + 10 minuti), mai i singoli agenti.
      // Accumula il tempo di lavoro: conta solo se il task corre, non è in pausa e nessun passo è bloccato.
      const working = !task.paused && !Object.values(task.steps ?? {}).some((s) => s?.status === "blocked");
      if (working && task.lastTickAt) task.activeMs = (task.activeMs ?? 0) + Math.min(Math.max(now - task.lastTickAt, 0), 60_000);
      task.lastTickAt = now;
      const ov = oversight.checkTask(task, now);
      if (ov.action === "overdue") {
        task.overdueNotifiedAt = now;
        save(task);
        await notifyOrch(task, { event: "task_overdue", reason: `il task è oltre la stima di ${ov.estimateMin} min (+10): ${ov.overdueMin} min di ritardo. ${oversight.taskSummary(task)}` });
      }
      for (const [role, a] of Object.entries(task.assignments)) {
        const id = agentId(task, role);
        open.add(id);
        // Gli agenti non collegati li riavvia il supervisore.
        if (!online.has(id)) continue;
        const ref = task.tabs?.[role];
        const beat = beats.get(id);
        const status = agentStatus(paneOf(list, ref), beat, list.length > 0);
        const r = watchdog.observe(id, { assignmentId: a.id, status, activityAt: beat?.at ?? null, toolName: beat?.toolName, toolSince: beat?.toolSince, error: beat?.error });
        // Solo quando Herdr non sa dire niente: in ombra, nessuna azione cambia.
        if (status === "unknown") {
          const p = celeris.shadow("watchdog", `Agente ${id} del passo ${a.step}: Herdr non sa dire lo stato, ultima attività ${beat?.at ?? "mai"}.`, { project: task.root ?? task.worktree });
          if (p) p.then((row) => {
            if (row?.id && celeris.decided(row) && row.decision && watchLabels.size < 200) watchLabels.set(row.id, { due: now + WATCH_LABEL_MS, tries: 0, agent: id, role, taskId: task.id });
          }).catch(() => {});
        }
        // Comando appeso: prima si toglie di mezzo quello, poi semmai si chiede aiuto all'advisor.
        if (r.kind !== "stuck_tool") await deadlines(task, role, a, now, status);
        if (r.action === "unstick") {
          const minutes = Math.max(1, Math.round((now - (Number(beat?.toolSince) || now)) / 60_000));
          note(task, `${role}: ${r.reason}`);
          await client.send(inbox(id), {
            type: "unstick",
            taskId: task.id,
            assignmentId: a.id,
            toolCallId: beat?.toolCallId ?? "",
            reason: r.reason,
            text: `The command has been hanging for ${minutes} min: it was interrupted. Run it again in pieces, with an explicit timeout, or in the background.`,
          });
        } else if (r.action === "nudge" && r.nudges === watchdog.cfg.maxNudges && task.advisor && !a.stallConsult && engine.advisorEligible(task, a) && !exhausted(task, a.step)) {
          a.stallConsult = true;
          // Stessa consulenza del motore, in ombra: la review successiva dà l'etichetta.
          celeris.shadowOn(task.steps[a.step], "advisor", `Consulenza di stallo (${role} sul passo ${a.step}): ${r.reason}${beat?.error ? `. Ultimo errore: ${beat.error}` : ""}`, { project: task.root ?? task.worktree });
          await advise(task, role, a, `${r.reason}${beat?.error ? `. Ultimo errore: ${beat.error}` : ""}`, nudgeText(a.id), "stall");
        } else if (r.action === "retry") {
          // Fornitore tornato forse disponibile: un solo messaggio breve, senza richiamo né advisor.
          note(task, `${role}: ${r.reason}`);
          await client.send(inbox(id), { type: "nudge", assignmentId: a.id, taskId: task.id, text: `Il modello aveva risposto con un errore del fornitore. Riprova adesso l'ultima azione; se l'incarico è finito chiama yano_submit con assignmentId="${a.id}".`, brief: engine.brief(task, a) });
        } else if (r.action === "nudge") {
          note(task, `${role}: ${r.reason}`);
          await client.send(inbox(id), { type: "nudge", assignmentId: a.id, taskId: task.id, text: nudgeText(a.id), brief: engine.brief(task, a) });
        } else if (r.action === "restart") {
          note(task, `${role}: ${r.reason}${beat?.error ? ` (last error: ${beat.error})` : ""}`);
          online.delete(id);
          beats.delete(id);
          offlineSince.set(id, now);
          try { await relaunch(id); } catch (err) { log(`${id} not restarted: ${err.message}`); }
        } else if (r.action === "block") {
          note(task, `${role}: ${r.reason}`);
          await block(task, role, a, r.reason, ref, beat);
        }
        // Controllo del manager sul proprio gruppo: stima + 10 minuti senza consegna → "a che punto sei?".
        if (a.working !== false && Number.isFinite(a.since)) {
          a.estimateMin ??= oversight.stepEstimateMin(task.playbook, a.step);
          const o = oversight.checkAssignment(a, now);
          if (o.action === "ask") {
            a.askedAt = now;
            a.askedPercent = a.progress?.percent ?? null;
            save(task);
            note(task, `${role}: oltre la stima di ${a.estimateMin} min (+10), chiedo l'avanzamento`);
            await client.send(inbox(id), { type: "progress_request", assignmentId: a.id, taskId: task.id, text: `Il manager chiede a che punto sei sull'incarico ${a.id}: chiama subito yano_progress con la percentuale fatta e i minuti che mancano, poi riprendi il lavoro. Se sei bloccato scrivilo nella nota.` });
          } else if (o.action === "answered") {
            delete a.askedAt;
            save(task);
          } else if (o.action === "stalled" || o.action === "silent") {
            delete a.askedAt;
            note(task, `${role}: ${o.reason}`);
            await block(task, role, a, o.reason, ref, beat);
          }
        }
        const t = timing.get(a.id) ?? { since: now };
        timing.set(a.id, t);
        const minutes = Math.round((now - t.since) / 60_000);
        if (!t.hurried && now - t.since >= watchdog.cfg.hurryMs) {
          t.hurried = true;
          note(task, `${role}: incarico aperto da ${minutes} min, sollecito a chiudere`);
          await client.send(inbox(id), { type: "hurry", assignmentId: a.id, text: hurryText(a.id, minutes) });
        } else if (!t.reported && now - t.since >= watchdog.cfg.overdueMs) {
          t.reported = true;
          note(task, `${role}: incarico aperto da ${minutes} min`);
          herdr.alert(`yano: ${id} è molto lento`, `incarico aperto da ${minutes} minuti`);
          await notify(task, { event: "slow", step: a.step, reason: `${role} has been working for ${minutes} minutes. Last tool: ${beat?.tool || "unknown"}` });
        }
      }
    }
    watchdog.sweep(open);
    notifier.keepOnly("stuck:", stuck);
    // Anche l'orchestratore può congelarsi mentre risulta al lavoro.
    const o = beats.get(ORCH);
    if (online.has(ORCH) && o?.busy && now - o.at >= watchdog.cfg.frozenMs) {
      log(`watchdog: orchestrator without activity, restarting`);
      online.delete(ORCH);
      beats.delete(ORCH);
      offlineSince.set(ORCH, now);
      await relaunch(ORCH);
    }
  }

  // Controlli periodici: si avvisa solo quando qualcosa passa da funzionante a guasto.
  let checks = [];
  const broken = new Set();
  const failing = new Map();
  let lastDeep = 0;
  async function monitor() {
    keepWorkspaces();
    const deep = Date.now() - lastDeep > 30 * 60_000;
    const fresh = deep ? await health.checkAll() : [await health.checkBroker(), await health.checkLlm()];
    if (deep) lastDeep = Date.now();
    checks = [...new Map([...checks, ...fresh].map((c) => [c.name, c])).values()];
    for (const c of fresh) {
      if (c.ok) {
        broken.delete(c.name);
        failing.delete(c.name);
        notifier.clear(`service:${c.name}`);
        continue;
      }
      // Su Telegram solo se è ancora guasto al controllo successivo: un singhiozzo non conta.
      failing.set(c.name, (failing.get(c.name) ?? 0) + 1);
      if (failing.get(c.name) === 2) notifier.raise(`service:${c.name}`, `yano: ${c.name} non funziona. ${c.detail ?? ""}`);
      if (broken.has(c.name)) continue;
      broken.add(c.name);
      log(`FAILED ${c.name}: ${c.detail}`);
      herdr.alert(`yano: ${c.name} non funziona`, c.detail);
      if (client.connected) await client.send(inbox(ORCH), { type: "notify", event: "service_down", reason: `${c.name}: ${c.detail}` });
    }
  }

  // Fallback dei modelli (ex q85): ogni tanto si prova chi risponde (prova leggera, nessuna chiave) e si
  // calcola la configurazione valida più vicina ai livelli dichiarati. Si scrive in levels-active.json,
  // che loadLevels usa al posto di levels.json finché vale; si torna da solo al preferito. Avviso sempre.
  const probe = fallback.probe ?? (typeof health.probeModel === "function" ? (m) => health.probeModel(m) : null);
  const probeCache = new Map();
  const PROBE_TTL = fallback.ttlMs ?? 10 * 60_000;
  // Un modello giù si riprova presto (il credito può tornare), uno su ogni 10 minuti.
  const DOWN_TTL = fallback.downTtlMs ?? 2 * 60_000;
  async function modelUp(model) {
    const hit = probeCache.get(model);
    if (hit && Date.now() - hit.at < (hit.ok ? PROBE_TTL : DOWN_TTL)) return hit.ok;
    let ok = false;
    try { ok = !!(await probe(model))?.ok; } catch { ok = false; }
    probeCache.set(model, { at: Date.now(), ok });
    return ok;
  }

  // Guasti visti dal gateway durante il lavoro (src/gateway.mjs scrive ~/.yano/availability.jsonl):
  // 402 = credito finito, subito giù; 429 o errori del provider, giù al terzo in 5 minuti.
  const availFile = fallback.availabilityFile ?? availabilityFile();
  // Dall'inizio del file: le righe oltre i 10 minuti si scartano da sole, e un guasto visto poco prima
  // di un riavvio di yano non va perso.
  let availOffset = 0;
  const failTimes = new Map();
  const leafOf = (m) => String(m ?? "").replace(/^[^:/]+:/, "").replace(/@[^@]*$/, "").split("/").pop();
  const sameModel = (a, b) => leafOf(a) === leafOf(b);
  // Modelli caduti da poco (anche fuori dai livelli, es. uno congelato in un task): si riprova il failover
  // dei task finché dura la finestra, perché al primo tentativo un sostituto valido potrebbe mancare.
  const failedRecently = new Map();
  const FAIL_WINDOW = 10 * 60_000;

  // Failover dei task in corso: il modello congelato nello snapshot è caduto, si sostituisce solo per quel
  // task (src/engine.mjs failoverTask) e si riavvia l'agente che già falliva, quindi senza perdere cache.
  async function failoverTasks(now = Date.now()) {
    for (const [k, v] of failedRecently) if (now - v.at > FAIL_WINDOW) failedRecently.delete(k);
    if (!failedRecently.size) return 0;
    let levels;
    try { levels = loadLevels(); } catch { return 0; }
    const cfg = profiles.config();
    // Candidati: i modelli dei livelli che non sono caduti e che rispondono alla prova (in cache).
    const pool = [];
    for (const m of new Set([levels.orchestrator, levels.manager, levels.advisor, ...(levels.workers ?? []), ...(levels.reserve ?? [])].filter(Boolean))) {
      if (!failedRecently.has(leafOf(m)) && (!probe || (await modelUp(m)))) pool.push(m);
    }
    pool.sort((x, y) => profiles.fit("worker", y, cfg) - profiles.fit("worker", x, cfg));
    let changed = 0;
    for (const task of tasks.values()) {
      if (task.status !== "running" || !task.models?.agents) continue;
      const failedHere = [...new Set([...Object.values(task.models.agents), task.models.advisor, task.models.manager].filter(Boolean))].filter((m) => failedRecently.has(leafOf(m)));
      for (const model of failedHere) {
        const r = engine.failoverTask(task, model, pool);
        if (!r.ok) {
          if (!task.failoverNoted?.[leafOf(model)]) {
            (task.failoverNoted ??= {})[leafOf(model)] = true;
            save(task);
            log(`[${task.id}] failover: ${r.error}`);
            notifier.raise(`failover:${task.id}:${leafOf(model)}`, `yano: ${task.id}: il modello ${model} non risponde e non ho un sostituto valido (${r.error}).`);
          }
          continue;
        }
        changed += 1;
        save(task);
        log(`[${task.id}] failover: ${r.roles.join(", ")}: ${model} → ${r.model}`);
        notifier.raise(`failover:${task.id}:${leafOf(model)}`, `yano: ${task.id}: ${model} non risponde, ${r.roles.join(", ")} passano a ${r.model} (solo per questo task).`);
        // Il marker si consuma al dispatch del passo: se l'agente ha già l'incarico lo si riapre ora.
        for (const { role, step } of r.restart) {
          if (task.assignments?.[role]) { try { await dispatch(task, role); } catch (err) { log(`[${task.id}] ${role} not restarted: ${err.message}`); } }
        }
      }
    }
    return changed;
  }

  // Modalità "solo" nata da un guasto: appena ci sono di nuovo modelli indipendenti vivi da qualche minuto, il task torna al controllo incrociato.
  const soloSince = new Map();
  async function leaveSoloTasks(now = Date.now()) {
    const solos = [...tasks.values()].filter((t) => t.status === "running" && t.models?.mode === "solo");
    if (!solos.length) { soloSince.clear(); return 0; }
    let levels;
    try { levels = loadLevels(); } catch { return 0; }
    const cfg = profiles.config();
    const pool = [];
    for (const m of new Set([levels.orchestrator, levels.manager, levels.advisor, ...(levels.workers ?? []), ...(levels.reserve ?? [])].filter(Boolean))) {
      if (!failedRecently.has(leafOf(m)) && (!probe || (await modelUp(m)))) pool.push(m);
    }
    pool.sort((x, y) => profiles.fit("worker", y, cfg) - profiles.fit("worker", x, cfg));
    let changed = 0;
    for (const task of solos) {
      if (new Set(pool.map(leafOf)).size < 2) { soloSince.delete(task.id); continue; }
      const since = soloSince.get(task.id) ?? now;
      soloSince.set(task.id, since);
      if (now - since < 5 * 60_000) continue;
      const workerLeaves = new Set((levels.workers ?? []).map(leafOf));
      const workerPool = pool.filter((m) => workerLeaves.has(leafOf(m)));
      let managers = [];
      try { managers = Object.entries(loadTeam(task.team).agents ?? {}).filter(([, a]) => a.level === "manager").map(([r]) => r); } catch { /* resta il solo capo */ }
      const r = engine.leaveSolo(task, pool, { workerPool, managers });
      if (!r.ok) continue;
      changed += 1;
      soloSince.delete(task.id);
      save(task);
      log(`[${task.id}] out of solo mode: ${r.moves.map((m) => `${m.role} → ${m.model}`).join(", ")}`);
      notifier?.raise(`solo:${task.id}`, `yano: ${task.id} esce dalla modalità solo: ${r.moves.map((m) => `${m.role} su ${m.model}`).join(", ")}.`);
      for (const { role } of r.restart) {
        if (task.assignments?.[role]) { try { await dispatch(task, role); } catch (err) { log(`[${task.id}] ${role} not restarted: ${err.message}`); } }
      }
    }
    return changed;
  }

  async function liveFailures(now = Date.now()) {
    let data;
    try { data = fs.readFileSync(availFile); } catch { return false; }
    if (data.length < availOffset) availOffset = 0;
    if (data.length === availOffset) return false;
    const text = data.subarray(availOffset).toString("utf8");
    availOffset = data.length;
    let declared;
    try { declared = loadDeclaredLevels(); } catch { declared = null; }
    const known = declared ? [...new Set([declared.orchestrator, declared.manager, declared.advisor, ...declared.workers, ...(declared.reserve ?? [])].filter(Boolean))] : [];
    const downed = new Set();
    let anyFailed = false;
    for (const line of text.split("\n")) {
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (!ev?.model || !["credit", "rate", "server"].includes(ev.kind) || now - ev.at > FAIL_WINDOW) continue;
      const leaf = leafOf(ev.model);
      let isDown = ev.kind === "credit";
      if (!isDown) {
        const list = [...(failTimes.get(leaf) ?? []).filter((t) => now - t < 5 * 60_000), ev.at];
        failTimes.set(leaf, list);
        isDown = list.length >= 3;
      }
      if (!isDown) continue;
      failedRecently.set(leaf, { at: Math.max(now - 1, ev.at), model: ev.model });
      anyFailed = true;
      for (const m of known.filter((k) => sameModel(k, ev.model))) downed.add(m);
    }
    for (const m of downed) { probeCache.set(m, { at: now, ok: false }); log(`live failure: ${m} does not answer, reviewing the roles`); }
    if (downed.size) await modelFallback();
    if (anyFailed) await failoverTasks(now);
    return downed.size > 0 || anyFailed;
  }
  // Un cambio per convenienza aspetta che nessun task giri: a metà lavoro si perderebbe la cache.
  let pendingUpgrade = false;
  let pendingUpgradeSince = 0;
  // Anche senza nuovi eventi (il passo che falliva può essere fermo in attesa del watchdog): ogni minuto
  // i modelli congelati nei task in corso si provano, e uno che non risponde entra nel failover.
  let lastTaskProbe = 0;
  const probeMisses = new Map();
  async function probeTaskModels(now = Date.now()) {
    if (!probe || now - lastTaskProbe < 60_000) return;
    lastTaskProbe = now;
    const seen = new Set();
    for (const task of tasks.values()) {
      if (task.status !== "running" || !task.models?.agents) continue;
      for (const m of [...Object.values(task.models.agents), task.models.advisor, task.models.manager].filter(Boolean)) {
        if (seen.has(leafOf(m))) continue;
        seen.add(leafOf(m));
        if (failedRecently.has(leafOf(m))) continue;
        let up = true;
        try { up = await modelUp(m); } catch {}
        // Una sola sonda mancata non basta (rete, riavvio del proxy): servono 3 minuti di fila.
        const k = leafOf(m);
        if (up) { probeMisses.delete(k); continue; }
        probeMisses.set(k, (probeMisses.get(k) ?? 0) + 1);
        if (probeMisses.get(k) >= 3) failedRecently.set(k, { at: now, model: m });
      }
    }
  }
  // Un cambio di modello per failover resta in attesa (pendingModels) finché l'agente non riparte: se il ruolo
  // ha un incarico fermo, lo si rilancia (al massimo una volta al minuto per ruolo).
  const resumed = new Map();
  const resumedCount = new Map();
  async function resumePending(now = Date.now()) {
    for (const task of tasks.values()) {
      if (task.status !== "running") continue;
      for (const role of Object.keys(task.pendingModels ?? {})) {
        const a = task.assignments?.[role];
        const key = task.id + ":" + role;
        if (!a || a.working || now - (resumed.get(key) ?? 0) < 60_000 || (resumedCount.get(key) ?? 0) >= 3) continue;
        resumed.set(key, now);
        resumedCount.set(key, (resumedCount.get(key) ?? 0) + 1);
        try { await dispatch(task, role); log(`[${task.id}] ${role} riavviato col nuovo modello`); } catch (err) { log(`[${task.id}] ${role} not restarted: ${err.message}`); }
      }
    }
  }
  // Voci di memoria rimaste in coda (servizio fermo un momento): si riprovano ogni minuto, senza aspettare un riavvio.
  // om giù: avviso speciale una volta sola (con quanti ricordi aspettano nel buffer locale) e avviso di ritorno
  // quando le voci sono sincronizzate. Soglia: interruttore aperto o voci in attesa da più di OM_ALERT_MS.
  const OM_ALERT_MS = Number(process.env.YANO_OM_ALERT_MS) || 5 * 60_000;
  const omWatch = { since: 0, alerted: false };
  const omAlert = () => {
    let waiting = 0;
    let oldest = Infinity;
    for (const task of tasks.values()) for (const q of task.memory?.queue ?? []) if (q.text) { waiting += 1; oldest = Math.min(oldest, Date.parse(q.at) || Date.now()); }
    const open = memory.breakerState().open;
    const now = Date.now();
    const bad = open || (waiting > 0 && now - oldest > 60_000);
    if (bad) {
      omWatch.since ||= now;
      if (!omWatch.alerted && now - omWatch.since >= OM_ALERT_MS) {
        omWatch.alerted = true;
        log(`OMNI-MEMORY DOWN: ${waiting} memories in the local buffer`);
        notifier?.raise("om:down", `🚨🧠 OMNI-MEMORY NON FUNZIONA\n${open ? "Il servizio non risponde (interruttore aperto)." : "Le scritture non passano."}\n${waiting} ricordi sono salvati nel buffer locale di yano e verranno sincronizzati da soli appena om torna su. I task continuano a lavorare.\nControlla: yano health · omni-memory su BACKUP.`);
      }
    } else if (omWatch.alerted && waiting === 0) {
      omWatch.alerted = false; omWatch.since = 0;
      log("omni-memory di nuovo su: buffer sincronizzato");
      notifier?.clear("om:down");
      notifier?.raise("om:up", "✅🧠 Omni-memory è tornata su: il buffer locale di yano è stato sincronizzato.");
    } else omWatch.since = 0;
  };
  const retryMemory = () => {
    if (!memory.enabled()) return;
    try { omAlert(); } catch (err) { log(`avviso memoria: ${err.message}`); }
    // Interruttore aperto: niente raffica di tentativi che falliscono subito; si riprova alla riapertura.
    if (memory.breakerState().open) return;
    for (const task of tasks.values()) {
      if (task.memory?.enabled !== true || !(task.memory.queue ?? []).some((q) => q.text)) continue;
      for (const q of task.memory.queue) if (q.text && q.status === "failed") { q.attempts = 0; q.status = "pending"; }
      void memory.flush(task, { save: () => save(task), onError: () => {} });
    }
  };
  // Supervisione deterministica (20/12): registro a tre livelli, riparazioni di infrastruttura, riga oraria all'orchestratore.
  // Nessun modello nel giro normale: i modelli si svegliano solo per un'anomalia che dura e che il codice non sa riparare.
  const REPAIRS_MAX = 2;
  const SUP_FILE = path.join(HOME, "supervision.json");
  let supBusy = false;
  let supDupAt = 0;
  let supLastWrite = 0;
  let supLastHour = 0;
  let supPrev = new Set();
  let supImageBuild = null;
  async function repairDuplicates() {
    for (const team of new Set([...tasks.values()].filter((t) => t.box && t.status === "running").map((t) => t.team))) {
      const procs = await boxes.agentProcs?.(team);
      if (!procs?.length) continue;
      const stop = supervision.duplicatePids(procs);
      for (const uid of new Set(stop.map((p) => p.uid))) {
        const mine = stop.filter((p) => p.uid === uid);
        log(`supervision: ${mine.length} duplicate copies of ${[...new Set(mine.map((p) => p.agent))].join(", ")}: stopping them`);
        await boxes.stopProcs(team, uid, mine.map((p) => p.pid));
      }
    }
  }
  async function superviseInfra(now = Date.now()) {
    if (supBusy) return;
    supBusy = true;
    try {
      if (now - supDupAt >= 5 * 60_000) { supDupAt = now; await repairDuplicates().catch((err) => log(`supervisione: duplicati: ${err.message}`)); }
      const d = supervision.digest(tasks.values(), { now });
      if (now - supLastWrite >= 60_000) {
        supLastWrite = now;
        try { fs.writeFileSync(SUP_FILE, JSON.stringify(d, null, 1)); } catch { /* sola lettura per la CLI */ }
      }
      // Riparazioni di infrastruttura, al massimo REPAIRS_MAX tentativi per passo e causa.
      for (const a of d.anomalies.filter((x) => x.infra && x.repair && x.step)) {
        const task = tasks.get(a.task);
        if (!task || busyTasks.has(task.id) || (a.minutes ?? 0) < 2) continue;
        // I tentativi stanno nel conto del passo: prima si azzeravano a ogni ripresa e la riparazione girava a vuoto.
        const w = unfreezeApi.trackWait(task, a.step, a.cause, now);
        const tried = w?.repairs ?? 0;
        if (!w || tried >= REPAIRS_MAX) continue;
        w.repairs = tried + 1;
        save(task);
        log(`supervision: ${a.task}.${a.step} blocked by ${a.cause}: repairing (attempt ${tried + 1}/${REPAIRS_MAX})`);
        try {
          if (a.repair === "permessi" && task.box) await boxes.repairPermissions?.(task.team, task.id);
          else if (a.repair === "immagine") {
            if (!supImageBuild) supImageBuild = (async () => { for (const team of boxes.boxTeams()) if (!(await boxes.hasImage(team))) await boxes.buildImage(team, { log }); })().catch((err) => log(`supervisione: immagine: ${err.message}`)).finally(() => { supImageBuild = null; });
            continue; // al ritorno della costruzione il prossimo giro riprova il passo
          }
          await enqueue(task.id, () => ops.retry({ taskId: task.id, steps: [a.step], note: `Riparato dal motore (${a.cause}): riprendi dal punto in cui eri.` }));
        } catch (err) { log(`supervisione: riparazione ${a.repair}: ${err.message}`); }
      }
      // Riga oraria all'orchestratore: solo se ci sono anomalie che durano da più di un giro e non sono riparabili dal motore.
      if (now - supLastHour >= 60 * 60_000) {
        supLastHour = now;
        const stay = supervision.persistent(d.anomalies, supPrev);
        supPrev = new Set(d.anomalies.map((x) => x.key));
        log(`supervisione: ${d.line}`);
        const up = supervision.forOrchestrator(stay, { repairsLeft: (x) => (x.step ? REPAIRS_MAX - (tasks.get(x.task)?.waits?.[x.step]?.repairs ?? 0) : 0) });
        if (up.length) {
          const text = up.map((x) => x.text).join("; ");
          try { await client.send(inbox(ORCH), { type: "notify", event: "supervision", taskId: null, title: "supervisione", reason: text }); } catch { /* l'orchestratore può non esserci */ }
        }
      }
    } finally { supBusy = false; }
  }
  const liveTick = async () => {
    retryMemory();
    await superviseInfra().catch((err) => log(`supervisione: ${err.message}`));
    try { chainStallCheck(); } catch (err) { log(`engine stopped: ${err.message}`); }
    await refreshStaleOrchestrator().catch((err) => log(`orchestratore: ${err.message}`));
    await liveFailures();
    await probeTaskModels();
    await resumePending();
    if (failedRecently.size) await failoverTasks();
    await leaveSoloTasks().catch((err) => log(`automatic exit: ${err.message}`));
    if (pendingUpgrade && ![...tasks.values()].some((t) => t.status === "running")) await modelFallback();
  };

  // Celeris sceglie tra le assegnazioni già valide (mai fuori): senza chiave o fuori uso vale il punteggio.
  const askAssign = fallback.ask ?? ((state, opts) => celeris.ask("assign", state, opts));
  const assignOn = fallback.celeris ?? (() => Boolean(celeris.key()));
  async function choose(result, cfg) {
    const opts = result.options;
    if (!opts || opts.length < 2 || !assignOn()) return result;
    const labels = opts.map((_, i) => String.fromCharCode(65 + i));
    const line = (o) => `${o.levels.orchestrator} (orchestrator), ${o.levels.manager} (manager), ${o.levels.advisor ?? "nessuno"} (advisor), lavoratori: ${o.levels.workers.join(" + ")}`;
    const all = [...new Set(opts.flatMap((o) => [o.levels.orchestrator, o.levels.manager, o.levels.advisor, ...o.levels.workers]).filter(Boolean))];
    const card = (m) => { const p = profiles.profileOf(m, cfg); return `${m}: intelligenza ${p.intel}/5, prezzo ${p.price}/5, cache ${p.cache ? "si" : "no"}`; };
    const state = `Assegnazioni valide dei modelli ai ruoli di un sistema di sviluppo software. I lavoratori consumano quasi tutti i token; manager e advisor decidono e rivedono. Meglio intelligenza alta e prezzo basso, ma chi lavora molto deve avere la cache.\n${opts.map((o, i) => `${labels[i]}) ${line(o)}`).join("\n")}\nSchede: ${all.map(card).join("; ")}`;
    try {
      const live = celeris.config().uses.assign?.enabled === true;
      const row = await askAssign(state, { project: ROOT, mode: live ? "live" : "shadow", options: labels });
      const i = celeris.decided(row) ? labels.indexOf(row.decision) : -1;
      if (i >= 0) {
        log(`celeris assign: ${live ? "scelta" : "in ombra"} ${labels[i]}${i === 0 ? " (come il punteggio)" : ` (il punteggio avrebbe scelto A)`}`);
        if (live) return opts[i];
      } else log(`celeris assign: nessuna scelta (${row?.fallback ?? "senza risposta"}), vale il punteggio`);
    } catch (err) { log(`celeris assign: ${err.message}`); }
    return result;
  }

  // Controllo dei consumi (src/consumption.mjs): numeri e soglie fisse, nessun LLM.
  // Tetti duri sui consumi: chi li supera viene fermato (verdetto stalled), non soltanto segnalato.
  const capped = new Set();
  const orchSamples = [];
  // Errori del contratto limits: il codice viaggia nel reply e nel messaggio,
  // così chi chiama distingue TASK_NOT_FOUND dagli altri guasti lato daemon.
  const limitError = (code, message) => Object.assign(new Error(`${code}: ${message ?? code}`), { code });
  const limitsConfigSafe = () => {
    try { return limitsConfig(); } catch (err) { throw limitError("LIMIT_CONFIG_INVALID", err.message); }
  };
  const commitDraft = (task, draft) => {
    for (const k of Object.keys(task)) delete task[k];
    Object.assign(task, draft);
  };
  // Apre (o lascia stare) il pending limits di un passo bloccato per tetto.
  // Delega alla primitiva engine.openLimitsHold: level (clamp da stepExtra),
  // blockedBy, idempotenza e limitsPending ARRAY sono del motore; qui restano
  // solo metadati del tetto effettivo, persistenza e notifica per livello.
  const openLimits = (task, stepId) => {
    const step = task?.steps?.[stepId];
    if (!step || step.status !== "blocked") return false;
    const kind = step.blockedBy?.kind;
    if (kind !== "cap" && kind !== "limits") return false;
    if ((task.limitsPending ?? []).some((p) => p.kind === "limits" && p.step === stepId)) return false;
    let cfg;
    try { cfg = limitsConfigSafe(); } catch (err) { log(`limits: ${err.message}`); return false; }
    // Tetti effettivi per ruolo/team (override da config): servono solo come
    // metadati (from/ceiling) del gradino che la primitiva apre; mai per
    // ricavare il livello, che appartiene al motore.
    const role = task.playbook?.steps?.find((s) => s.id === stepId)?.role;
    const eff = (levelName) => {
      try { return limitsEffectiveFn({ level: levelName, role, team: task.team, config: cfg, env: {} }); } catch { return null; }
    };
    const observed = consumption.weightedTokens(step.usage ?? {});
    let total = 0;
    for (const st of Object.values(task.steps ?? {})) if (st?.usage) total += consumption.weightedTokens(st.usage);
    // Level appartiene alla primitiva: si chiama per leggerlo da r.pending, poi
    // si ripristina lo snapshot e si decide gate/metadati dal suo livello.
    // cap va azzerato prima (la primitiva rifiuta blockedBy estraneo al limits);
    // su gate chiuso o !ok si ripristina prevBlockedBy per OGNI kind: mai perdere
    // il blocco in memoria (cap o limits) — assegnare null distruggerebbe limits.
    const prevBlockedBy = step.blockedBy;
    if (kind === "cap") delete step.blockedBy;
    const prevPending = task.pending;
    const prevStatus = task.status;
    const hadPending = "pending" in task, hadLimits = "limitsPending" in task, prevLimits = task.limitsPending;
    const probe = engine.openLimitsHold(task, stepId, { field: "stepTokens", observed });
    if (!probe.ok) {
      if (prevBlockedBy === undefined) delete step.blockedBy; else step.blockedBy = prevBlockedBy;
      log(`limits: ${probe.code}: ${probe.error}`); return false;
    }
    const level = probe.pending.level;
    // Gate (non policy di livello): la primitiva apre sempre, quindi il daemon
    // non conferma finché l'osservato non ha superato il tetto EFFETTIVO del
    // gradino precedente (override ruolo/team). Il livello resta del motore.
    const fromStep = eff(`L${level - 1}`)?.stepTokens;
    const fromTask = eff(`L${level - 1}`)?.taskTokens;
    const over = (v, n) => Number.isFinite(n) && v > n;
    // Ripristina snapshot: annulla la probe (pending/blockedBy/status mutati).
    delete step.blockedBy;
    if (hadLimits) task.limitsPending = prevLimits; else delete task.limitsPending;
    if (hadPending) task.pending = prevPending; else delete task.pending;
    task.status = prevStatus;
    if (prevBlockedBy === undefined) delete step.blockedBy; else step.blockedBy = prevBlockedBy;
    if (!over(observed, fromStep) && !over(total, fromTask)) return false;
    const useTask = over(total, fromTask);
    const field = useTask ? "taskTokens" : "stepTokens";
    const fromV = eff(`L${level - 1}`)?.[field];
    const ceilV = eff(`L${level}`)?.[field];
    if (!Number.isFinite(fromV) || !Number.isFinite(ceilV)) return false;
    if (kind === "cap") delete step.blockedBy;
    const r = engine.openLimitsHold(task, stepId, {
      field, observed: useTask ? total : observed, from: fromV, ceiling: ceilV,
      question: `Il passo ${stepId} ha superato il tetto ${field === "taskTokens" ? "del task" : "di token"} (livello L${level}): concedere il margine successivo?`,
      proposals: [
        { id: "grant", action: "grant", level, field, to: ceilV, amount: ceilV - fromV, why: "Margine configurato", closeTask: false },
        { id: "split", action: "split", tasks: [{ title: "Parte uno" }, { title: "Parte due" }] },
        { id: "postpone", action: "postpone", task: { title: "Rimandato" } },
        { id: "cancel", action: "cancel" },
      ],
    });
    if (!r.ok) {
      if (prevBlockedBy === undefined) delete step.blockedBy; else step.blockedBy = prevBlockedBy;
      log(`limits: ${r.code}: ${r.error}`); return false;
    }
    const pending = r.pending;
    save(task);
    notifier?.raise(`limits:${task.id}:${stepId}:L${pending.level}`, `yano: ${task.id} passo ${stepId} ha superato il tetto ${pending.field} (livello L${pending.level}), serve una decisione.`);
    return true;
  };

  const consumptionTick = (now = Date.now()) => {
    const r = consumption.tick({ beats, tasks: tasks.values(), notifier, log, now });
    // Budget orario dell'orchestratore: se lo supera lo fermo e resta spento un'ora (cooldown).
    const ou = beats.get(ORCH)?.usage;
    if (ou) {
      orchSamples.push({ at: now, tokens: consumption.totalTokens(ou) });
      while (orchSamples.length > 400 || (orchSamples.length > 2 && orchSamples[0].at < now - 3600000 - 60000)) orchSamples.shift();
      const spent = consumption.orchestratorSpent(orchSamples, { now });
      if (spent > consumption.orchestratorBudget() && !fs.existsSync(path.join(HOME, "orchestrator-off"))) {
        const why = `${formatTokens(spent)} token in un'ora (tetto ${formatTokens(consumption.orchestratorBudget())})`;
        log(`orchestrator stopped: ${why}; it stays off for an hour`);
        fs.writeFileSync(path.join(HOME, "orchestrator-off"), JSON.stringify({ at: new Date(now).toISOString(), why }) + "\n");
        notifier?.raise("cap:orchestrator", `yano: orchestratore fermato — ${why}`);
        void reapAgent(ORCH).catch((err) => log(`orchestratore: ${err.message}`));
        orchSamples.length = 0;
      }
    }
    for (const s of consumption.hardStops(beats, tasks.values())) {
      const task = tasks.get(s.taskId);
      const a = task?.assignments?.[s.role];
      if (!a || capped.has(a.id)) continue;
      // Il capo lavora anche a tetto raggiunto: la sua decisione è l'uscita, non lo si ferma.
      if (s.kind === "task" && a.kind === "escalation") continue;
      if (s.kind === "task" && capGrant(task, a.id, s.why)) continue;
      // Passo: il lavoro non si ferma al primo tetto. Il motore concede da solo dei giri (configurabili); solo a giri finiti decide il capo.
      if (s.kind === "step") {
        const lim = consumption.limits();
        task.stepExtra ??= {};
        if ((task.stepExtra[s.role] ?? 0) < lim.stepGrantRounds) {
          task.stepExtra[s.role] = (task.stepExtra[s.role] ?? 0) + 1;
          save(task);
          log(`[${task.id}] ${s.role}: giro di concessione ${task.stepExtra[s.role]}/${lim.stepGrantRounds} (${s.why})`);
          try { remember(task, memory.entries.decision(task, { what: "concessione al passo", text: `${s.role} giro ${task.stepExtra[s.role]}/${lim.stepGrantRounds}: ${s.why}` })); } catch { /* idem */ }
          continue;
        }
      }
      capped.add(a.id);
      const text = `tetto di consumo raggiunto: ${s.why}. Agente fermato per non spendere altri token.`;
      log(`[${task.id}] ${s.role}: ${text}`);
      notifier?.raise(`cap:${a.id}`, `yano: ${s.id} fermato — ${s.why}`);
      void block(task, s.role, a, text, task.tabs?.[s.role], beats.get(s.id), "cap").catch((err) => log(`tetto di consumo: ${err.message}`));
    }
    // Passi già fermi per tetto (kind cap) o riaperti dopo un grant: il tick
    // apre il pending del livello successivo, una notifica per livello.
    for (const task of tasks.values()) {
      if (task.status !== "running" && task.status !== "waiting_decision" && task.status !== "waiting_user") continue;
      for (const stepId of Object.keys(task.steps ?? {})) openLimits(task, stepId);
    }
    return r;
  };

  // Proroghe automatiche del tetto del task, ciascuna una sola volta: +30% e, quando restano solo controlli e merge, +15%.
  // Oltre, non si prolunga da soli: decide il capo (CTO) e, dopo di lui, l'orchestratore.
  function capGrant(task, id, why) {
    const base = consumption.limits().taskTokens;
    let extra = 0;
    let label = "";
    if (!task.autoExtended) { extra = Math.round(base * 0.3); task.autoExtended = Date.now(); label = "proroga automatica (una sola)"; }
    else if (!task.finishGrace && closingOnly(task)) { extra = Math.round(base * 0.15); task.finishGrace = Date.now(); label = "proroga di chiusura (restano solo controlli e merge, una sola)"; }
    else return false;
    const g = engine.grantTaskTokens(task, { tokens: extra, by: "system", why: label, level: 1, config: limitsConfigSafe(), observed: Object.values(task.steps ?? {}).reduce((s, st) => s + consumption.weightedTokens(st.usage ?? {}), 0) });
    if (!g.ok) return false;
    save(task);
    log(`[${task.id}] task cap: ${label} ${formatTokens(extra)}; ${why}`);
    notifier?.raise(`cap:${id}`, `yano: ${task.id} prorogato di ${formatTokens(extra)} — ${why}.`);
    try { remember(task, memory.entries.decision(task, { what: "proroga", text: `${label} ${formatTokens(extra)}: ${why}` })); } catch { /* idem */ }
    return true;
  }
  // Sono rimasti solo controlli (revisione, QA, sicurezza) e merge: il lavoro di scrittura è finito.
  function closingOnly(task) {
    return Object.entries(task.steps ?? {}).every(([sid, st]) => {
      if (st?.status === "done" || st?.skipped) return true;
      const d = task.playbook?.steps?.find((x) => x.id === sid);
      return d?.kind === "gate" || sid === "reviewer" || ["scan", "visual", "merge", "parity", "stability"].includes(d?.type ?? sid);
    });
  }

  // Parere dell'advisor sul tetto del task, in ombra: arriva al capo nell'incarico di decisione. Asincrono: il lavoro non si ferma.
  // Senza advisor, o se non risponde, la proroga procede. Se consiglia di dividere, il passo resta bloccato.
  async function capAdvise(task, key, why) {
    const model = task.models?.advisor;
    if (!model || task.capAdvice?.key === key) return;
    task.capAdvice = { key, verdict: "pending", at: new Date().toISOString() };
    save(task);
    let verdict = "proroga";
    let text = "advisor non disponibile: proroga senza parere";
    try {
      const done = Object.entries(task.steps ?? {}).map(([id, st]) => `${id}:${st?.status}`).join(" ");
      const r = await capAdvisor({ model, agentDir: path.join(orchestratorRuntime(), "agent"), timeoutMs: 180_000, attempts: 1, text: `# Il task ${task.id} ha raggiunto il tetto di consumo\n${task.title}\n\nMotivo: ${why}\nProroghe già concesse: ${formatTokens(prorogheConcesse(task))}\nPassi: ${done}\n\nDomanda: conviene prorogare il tetto o il lavoro va diviso/chiuso? Comincia la risposta con una sola parola: PROROGA oppure DIVIDI, poi spiega in poche righe.` });
      text = String(r.advice ?? "").slice(0, 600);
      verdict = /^\W*DIVIDI/i.test(text) ? "dividi" : "proroga";
    } catch (err) { text = `advisor non ha risposto (${String(err.message).slice(0, 120)}): proroga senza parere`; }
    task.capAdvice = { key, verdict, text, at: new Date().toISOString() };
    task.log.push({ at: task.capAdvice.at, text: `advisor opinion on the cap (${verdict}): ${text.slice(0, 300)}` });
    save(task);
    log(`[${task.id}] advisor opinion on the cap: ${verdict}`);
    try { remember(task, memory.entries.decision(task, { what: "parere advisor sul tetto", text: `${verdict}: ${text.slice(0, 300)}` })); } catch { /* idem */ }
  }

  async function modelFallback() {
    if (!probe) return null;
    let declared;
    try { declared = loadDeclaredLevels(); } catch (err) { log(`fallback: ${err.message}`); return null; }
    const models = [...new Set([declared.orchestrator, declared.manager, declared.advisor, ...declared.workers, ...(declared.reserve ?? [])].filter(Boolean))];
    const status = new Map();
    for (const m of models) status.set(m, await modelUp(m));
    const up = (m) => status.get(m) === true;
    const rules = (lv) => [...levelsErrors(lv), ...levelsRuleErrors(lv)];
    const cfg = profiles.config();
    const fit = profiles.fitFor(cfg);
    let r = effectiveLevels(declared, up, rules, fit);
    const before = readActive();
    const valid = before && before.base === levelsHash() ? before : null;
    const was = valid ? stateKey(valid) : "|";
    if (r.error) {
      log(`fallback: ${r.error}`);
      notifier.raise("models:fallback", `yano: ${r.error}. Il lavoro resta fermo finché un modello torna.`);
      return r;
    }
    if (r.swaps.length || r.mode) r = await choose(r, cfg);
    else {
      // Niente è giù. Se cambia qualcosa (upgrade per convenienza, o ritorno ai dichiarati) è un cambio
      // non urgente: aspetta che nessun task giri, perché a metà lavoro si perderebbe la cache.
      let desired = r;
      if (cfg.auto) {
        const better = improve(declared, up, rules, fit, { margin: cfg.margin, pins: cfg.pins });
        if (better) desired = await choose(better, cfg);
      }
      const current = valid?.levels ?? declared;
      const broken = [current.orchestrator, current.manager, current.advisor, ...current.workers].filter(Boolean).some((m) => !up(m));
      // Si aspetta solo per un miglioramento di comodo. Uscire da un ripiego (modelli sostituiti, un solo
      // modello per tutti, niente advisor) non aspetta: con la coda sempre piena "la fine dei task" non arriva
      // mai (19/12: 5 ore su un solo modello). Anche un'attesa oltre 30 minuti si chiude.
      const degraded = !!(valid && (valid.mode || (valid.swaps ?? []).length));
      const waitedTooLong = pendingUpgrade && Date.now() - pendingUpgradeSince > 30 * 60_000;
      if (stateKey(desired) !== was && !broken && !degraded && !waitedTooLong && [...tasks.values()].some((t) => t.status === "running")) {
        if (!pendingUpgrade) pendingUpgradeSince = Date.now();
        if (!pendingUpgrade) log(`model fallback: change ready (${swapText(desired.swaps) || "back to the declared ones"}), waiting for the tasks to end`);
        pendingUpgrade = true;
        return r;
      }
      r = desired;
    }
    pendingUpgrade = false;
    writeActive(r);
    const now = stateKey(r);
    if (now !== was) {
      const swaps = swapText(r.swaps), mode = modeText(r);
      log(swaps || mode ? `fallback modelli: ${mode || swaps}` : "fallback modelli: si torna ai livelli dichiarati");
      notifier.clear("models:fallback");
      notifier.raise("models:fallback", mode ? `yano: ${mode}. Proseguo comunque.` : r.upgrade ? `yano: cambio modelli a fine task, più adatti e convenienti: ${swaps}` : swaps ? `yano: modelli sostituiti perché non rispondono: ${swaps}` : "yano: i modelli dichiarati rispondono di nuovo, fallback tolto");
    }
    return r;
  }

  // Cosa ha detto l'orchestratore: serve per gli avvisi e per chi lo segue via MCP.
  const outboxFile = path.join(HOME, "outbox.json");
  const outbox = fs.existsSync(outboxFile) ? readJson(outboxFile) : [];

  // Dopo un tuo messaggio da Telegram le risposte tornano lì, finché non scrivi al Mac.
  let onTelegram = false;

  async function schedule(now = new Date()) {
    // Senza orchestratore collegato si aspetta: la richiesta non si perde.
    if (!online.has(ORCH)) return;
    for (const item of recurring.due(now)) {
      await client.send(inbox(ORCH), { type: "recurring", id: item.id, text: item.text });
      recurring.ran(item.id, now);
      log(`richiesta ricorrente ${item.id} inviata`);
    }
  }

  // Coda automatica: riconciliazione, poi partono le voci che ci stanno (contratto v12, C e D).
  const occupants = () => [...tasks.values()].filter(engine.occupying).map((t) => ({ taskId: t.id, root: t.root, paused: !!t.paused, paths: t.paths ?? null, touched: t.touched ?? [], expectedPaths: queueApi.expectedPaths(t) }));
  // Coda ferma per un guasto d'ambiente (v27): `retryAt` è in memoria, l'episodio si annuncia una volta.
  let envRetryAt = 0;
  let blockedAnnounced = false;
  // Il motivo non si taglia: `notify.send` spezza a 4000 caratteri, non tronca.
  const announceBlocked = async (reason, waiting) => {
    const ids = waiting.map((i) => i.id);
    const text = `yano: the queue is stopped, ${ids.length === 1 ? "1 item is waiting" : `${ids.length} items are waiting`}. ${reason}`;
    log(`queue: stopped by an environment failure: ${reason.split("\n")[0]}`);
    notifier.raise("queue:blocked", text);
    try { herdr.alert("yano: coda ferma", reason); } catch {}
    if (client.connected) await client.send(inbox(ORCH), { type: "notify", event: "queue_blocked", queueIds: ids, reason });
  };
  const announceUnblocked = async (launched) => {
    log(`queue: unblocked (${launched.length} starting)`);
    notifier.clear("queue:blocked");
    if (client.connected) await client.send(inbox(ORCH), { type: "notify", event: "queue_unblocked", launched });
  };
  const announceStopped = async (item) => {
    const text = `yano: item ${item.id} "${item.title}" cannot start. ${item.reason}`;
    log(`queue: ${item.id} stopped (${item.reason})`);
    notifier.raise(`queue:${item.id}`, text);
    try { herdr.alert(`yano: coda, ${item.id} ferma`, item.reason ?? ""); } catch {}
    if (client.connected) await client.send(inbox(ORCH), { type: "notify", event: "queue_stopped", queueId: item.id, taskId: item.taskId, title: item.title, reason: item.reason });
  };
  // La ripresa sostituisce il testo del fermo: se eri via ti arriva il fermo, poi la ripresa.
  const announceResumed = async (item) => {
    const text = `yano: la voce ${item.id} "${item.title}" è ripartita (${item.status}).`;
    log(`queue: ${item.id} starting again (${item.status})`);
    notifier.raise(`queue:${item.id}`, text);
    if (client.connected) await client.send(inbox(ORCH), { type: "notify", event: "queue_resumed", queueId: item.id, taskId: item.taskId, title: item.title, status: item.status });
  };
  // Motore fermo con voci che aspettano l'utente: un avviso solo, con i comandi da lanciare (v22).
  const announceStalled = async (items) => {
    const lines = items.map((i) => `${i.id} "${i.title}" (${i.reason})`);
    const text = `yano: la coda è ferma, nessun task in corso. ${items.length === 1 ? "Una voce aspetta" : `${items.length} voci aspettano`} voci fermate o tolte: ${lines.join("; ")}. Ricollegale con: yano queue after <voce> <nuove dipendenze> (oppure "-" per nessuna).`;
    log(`queue: stopped by fallen dependencies (${items.map((i) => i.id).join(", ")})`);
    notifier.raise("queue:stalled", text);
    try { herdr.alert("yano: coda ferma", text); } catch {}
    if (client.connected) await client.send(inbox(ORCH), { type: "notify", event: "queue_stalled", queueIds: items.map((i) => i.id), text });
  };
  const announceIdle = async (items) => {
    const ids = items.map((i) => i.id);
    const command = ids.map((id) => `yano queue start ${id}`).join("; ");
    const text = `yano: il motore è fermo, ${ids.length === 1 ? "1 voce aspetta" : `${ids.length} voci aspettano`} te (${items.map((i) => `${i.id} "${i.title}"`).join(", ")}). Rilascia: ${command}`;
    log(`queue: stopped, ${ids.length} entries wait for the user`);
    notifier.raise("queue:idle", text);
    try { herdr.alert("yano: coda ferma", text); } catch {}
    if (client.connected) await client.send(inbox(ORCH), { type: "notify", event: "queue_idle", queueIds: ids, command });
  };
  // L'id del task si riserva su file prima di creare: un riavvio a metà creazione non fa doppioni.
  // `taken` tiene gli id già presi nella stessa transazione di claim (più voci in un giro).
  // Numeri e porte dei task in creazione: la creazione lascia la corsia mentre prepara container e prove.
  const reserved = new Map();
  const nextTaskId = (project, taken) => {
    let n = 1;
    while (tasks.has(`t${n}`) || reserved.has(`t${n}`) || taken?.has(`t${n}`) || branchExists(project, `yano/t${n}`)) n++;
    return `t${n}`;
  };
  // `queue.json` si tocca solo in transazioni sincrone: carica, muta, salva. Una funzione asincrona
  // dentro è un errore, non un'attesa: la sezione critica è corta e mai attraverso un `await`.
  let queueLock = Promise.resolve();
  const withQueue = (fn) => {
    const r = queueLock.then(() => {
      const state = queueApi.load();
      const out = fn(state);
      if (out?.then) throw new Error("critical section of the queue is asynchronous: no await inside");
      if (out?.changed) queueApi.save(state);
      return out?.value;
    });
    queueLock = r.catch(() => {});
    return r;
  };
  // La voce si riserva su file prima di creare: un riavvio a metà creazione non fa doppioni.
  function claimItem(state, item, taken) {
    if (!item.taskId) {
      item.taskId = nextTaskId(item.project, taken);
      taken.add(item.taskId);
    }
    item.status = "starting";
    item.reason = null;
    item.recoverable = false;
    return { id: item.id, taskId: item.taskId, project: item.project, title: item.title, brief: item.brief, team: item.team, playbook: item.playbook, images: item.images, design: item.design ?? undefined, parallel: item.parallel, development: item.development ?? undefined };
  }
  async function promote() {
    if (!client.connected) return;
    // Claim: transazione corta e sincrona. Decide il modo e riserva gli id su file.
    const claim = await withQueue((state) => {
      const wasBlocked = !!state.blocked;
      let changed = queueApi.reconcile(state, { taskOf: (id) => tasks.get(id), branchOf: (item) => branchExists(item.project, `yano/${item.taskId}`) });
      changed = queueApi.refresh(state) || changed;
      const jobs = [];
      const taken = new Set(state.items.map((i) => i.taskId).filter(Boolean));
      const up = updateState();
      let mode = "idle";
      if (selfUpdateApi.blocks(up)) {
        // La coda non avvia niente mentre aspetta il riavvio; con "pending" e nessun incarico aperto
        // l'aggiornamento parte adesso (una voce attiva non viene mai interrotta).
        if (up.phase === "pending" && (!working() || postponedIds.size)) mode = "update";
      } else if (queueApi.isBlocked(state, Date.now(), envRetryAt)) {
        // Coda ferma per un guasto d'ambiente: nessun lancio finché il controllo non torna ok (v27, C.1).
      } else {
        mode = "launch";
        // "starting" rimaste da un riavvio: si ritenta con lo stesso taskId, mai un secondo task.
        for (const item of state.items.filter((i) => i.status === "starting" && !tasks.has(i.taskId))) jobs.push(claimItem(state, item, taken));
        const capsEx = analystApi.loadConfig().caps?.experimentsPerDay ?? 1;
        const today = analystApi.localDay();
        const todayTask = (i) => { const t = tasks.get(i.taskId); return !!t?.createdAt && analystApi.localDay(new Date(t.createdAt)) === today; };
        let experimentsToday = state.items.filter((i) => i.experiment && ["starting", "started", "done"].includes(i.status) && todayTask(i)).length;
        const experimentRunning = state.items.some((i) => i.experiment && ["starting", "started"].includes(i.status));
        const parLimits = safeParallel();
        for (const item of queueApi.pick(state, occupants(), parLimits)) {
          // Un esperimento al giorno e uno solo in corso: il resto aspetta, senza occupare il posto.
          if (item.experiment && (experimentRunning || experimentsToday >= capsEx)) continue;
          jobs.push(claimItem(state, item, taken));
          if (item.experiment) experimentsToday++;
        }
        if (jobs.length) changed = true;
      }
      return { changed, value: { wasBlocked, mode, jobs } };
    });

    // Attese fuori dalla sezione critica: la coda risponde anche mentre docker e la suite lavorano.
    if (claim.mode === "update") await applyUpdate();
    const outcomes = [];
    let envFailed = false;
    for (const job of claim.jobs) {
      // Un guasto d'ambiente su una voce ferma le altre: tornano in attesa nel settle, senza avvio.
      if (envFailed) { outcomes.push({ id: job.id, status: "skipped" }); continue; }
      try {
        await ops.create({ project: job.project, title: job.title, description: job.brief, team: job.team, playbook: job.playbook, images: job.images, design: job.design, id: job.taskId, queueId: job.id, parallel: job.parallel, development: job.development });
        outcomes.push({ id: job.id, status: "started", taskId: job.taskId });
      } catch (err) {
        if (err?.env) { envFailed = true; outcomes.push({ id: job.id, status: "env", message: String(err.message) }); }
        // Lancio rimandato (motore da aggiornare): il task esiste già e ripartirà da solo, la voce non si perde.
        else if (err?.postponed && tasks.has(job.taskId)) outcomes.push({ id: job.id, status: "started", taskId: job.taskId });
        else outcomes.push({ id: job.id, status: "stopped", reason: String(err.message).split("\n")[0] });
      }
    }

    // Settle: transazione corta e sincrona. Applica gli esiti e dice quali avvisi mandare (dopo).
    const notes = await withQueue((state) => {
      let changed = false;
      const alerts = [];
      const launched = [];
      for (const out of outcomes) {
        const item = state.items.find((i) => i.id === out.id);
        // Voce tolta mentre `ops.create` era in volo: il task creato resta, la voce non si reinventa.
        if (!item) { alerts.push({ kind: "missing", id: out.id }); continue; }
        if (out.status === "started") {
          item.status = "started";
          // Lo sblocco si vede dal primo lancio che passa (contratto v27, C.2).
          state.blocked = null;
          launched.push(item.id);
        } else if (out.status === "env") {
          // Guasto d'ambiente, non della voce: torna in attesa e la coda si ferma. Niente è stato
          // creato (i controlli stanno tutti prima del worktree), quindi il taskId si libera.
          item.status = "pending";
          item.taskId = null;
          item.reason = null;
          item.recoverable = false;
          item.notified = false;
          queueApi.block(state, out.message);
          envRetryAt = Date.now() + envRetryMs;
        } else if (out.status === "stopped") {
          // Un errore della voce non si ritenta in ciclo: la voce si ferma e l'utente lo sa.
          item.status = "stopped";
          item.reason = out.reason;
        } else {
          // Non avviata perché l'ambiente ha già fallito su una voce prima: resta in attesa.
          item.status = "pending";
          item.taskId = null;
          item.reason = null;
          item.recoverable = false;
          item.notified = false;
        }
        changed = true;
        alerts.push({ kind: "log", id: item.id, status: item.status, taskId: item.taskId });
      }
      // Coda ferma: niente da riprovare se non resta nessuna voce in attesa (tolte o rilasciate).
      if (state.blocked && !state.items.some((i) => i.status === "pending" || i.status === "starting")) {
        queueApi.unblock(state);
        changed = true;
      }
      if (state.blocked && !blockedAnnounced) {
        blockedAnnounced = true;
        changed = true;
        alerts.push({ kind: "blocked", reason: state.blocked.reason, waiting: state.items.filter((i) => i.status === "pending" || i.status === "starting").map((i) => ({ ...i })) });
      } else if (!state.blocked && (blockedAnnounced || claim.wasBlocked)) {
        blockedAnnounced = false;
        envRetryAt = 0;
        changed = true;
        alerts.push({ kind: "unblocked", launched });
      }
      // `notified` acceso = fermo già annunciato: se la voce non è più ferma, la ripresa va annunciata una
      // volta sola. Regge anche se un `queue list` ha già fatto ripartire la voce tra due giri.
      for (const item of state.items) {
        if (item.status === "stopped" || !item.notified) continue;
        item.notified = false;
        changed = true;
        alerts.push({ kind: "resumed", item: { ...item } });
      }
      for (const item of state.items.filter((i) => i.status === "stopped" && !i.notified)) {
        item.notified = true;
        changed = true;
        alerts.push({ kind: "stopped", item: { ...item } });
      }
      // Niente in corso e niente di avviabile: il motore è fermo per una decisione dell'utente.
      const idle = queueApi.idleWaiting(state, occupants());
      const idleIds = new Set(idle.map((i) => i.id));
      const fresh = idle.some((i) => !i.notifiedIdle);
      for (const item of state.items) {
        if (!!item.notifiedIdle === idleIds.has(item.id)) continue;
        item.notifiedIdle = idleIds.has(item.id);
        changed = true;
      }
      if (fresh) alerts.push({ kind: "idle", items: idle.map((i) => ({ ...i })) });
      else if (!idle.length) alerts.push({ kind: "clearIdle" });
      // Coda ferma per dipendenze cadute: lo si dice una volta per insieme di voci.
      const stalled = queueApi.idleStalled(state, occupants());
      const stallKey = stalled.map((i) => i.id).join(",");
      if (stallKey !== (state.stallKey ?? "")) {
        state.stallKey = stallKey;
        changed = true;
        // Le stesse voci ferme si annunciano una volta sola: prima l'avviso tornava a ogni task concluso (10 l'01/01).
        if (stalled.length && stallKey !== state.stallSent) { state.stallSent = stallKey; alerts.push({ kind: "stalled", items: stalled.map((i) => ({ ...i })) }); }
        else if (!stalled.length) alerts.push({ kind: "clearStalled" });
      }
      return { changed, value: alerts };
    });

    // Avvisi solo dopo il salvataggio, sui dati tornati dal settle.
    for (const note of notes) {
      if (note.kind === "log") log(`queue: ${note.id} -> ${note.status} (${note.taskId})`);
      else if (note.kind === "missing") log(`queue: ${note.id} removed during the start`);
      else if (note.kind === "blocked") await announceBlocked(note.reason, note.waiting);
      else if (note.kind === "unblocked") await announceUnblocked(note.launched);
      else if (note.kind === "resumed") await announceResumed(note.item);
      else if (note.kind === "stopped") await announceStopped(note.item);
      else if (note.kind === "idle") await announceIdle(note.items);
      else if (note.kind === "clearIdle") notifier.clear("queue:idle");
      else if (note.kind === "stalled") await announceStalled(note.items);
      else if (note.kind === "clearStalled") notifier.clear("queue:stalled");
    }
  }

  // Per i lavori che producono documenti, senza un repository indicato.
  function documentsProject(teamName) {
    const dir = path.join(process.env.YANO_WORK || path.join(os.homedir(), "yano-work"), teamName);
    if (!fs.existsSync(path.join(dir, ".git"))) {
      fs.mkdirSync(dir, { recursive: true });
      const run = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
      run("init", "-b", "main");
      // Repo di yano, non del progetto: l'identità è dichiarata qui (contratto v33, C).
      run("-c", "user.name=yano", "-c", "user.email=yano@localhost", "commit", "--allow-empty", "-m", "cartella di lavoro di yano");
    }
    return dir;
  }

  // Il creator modifica team esistenti: trova le definizioni attuali nella sua cartella di lavoro.
  function teamSnapshots(dir) {
    const run = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    teamConfig.writeSnapshots(path.join(dir, "teams-attuali"));
    if (!run("status", "--porcelain", "--", "teams-attuali").trim()) return;
    run("add", "--all", "--", "teams-attuali");
    run("-c", "user.name=yano", "-c", "user.email=yano@localhost", "commit", "-m", "definizioni attuali dei team", "--", "teams-attuali");
  }

  // --- L'analista giornaliero (contratto v20): propone soltanto, il tuo accetta crea la voce di coda.
  const tellUser = analyst.deliver ?? deliver;
  const askAnalyst = analyst.askAnalyst ?? analystRun.askAnalyst;
  let analystBusy = false;
  const experimentId = (item) => `e${String(item.id).replace(/^p/, "")}`;

  // Esperimenti e proposte accettate: il risultato misurato si legge dal file, non dalle parole.
  async function analystRefresh(now = new Date()) {
    const registry = analystApi.loadProposals();
    const queueState = queueApi.load();
    const changed = analystApi.refresh(registry, {
      taskOf: (queueId) => {
        const item = queueState.items.find((i) => i.id === queueId);
        return item?.taskId ? tasks.get(item.taskId) : undefined;
      },
      resultOf: (item) => (item.experiment ? analystRun.resultFile(item.experiment) : null),
      now,
    });
    if (changed) analystApi.saveProposals(registry);
  }

  // Solo un «accetta» arriva qui: senza il tuo ok nessuna voce di coda e nessun esperimento (A2).
  async function analystAccept(cfg, item) {
    if (!analystApi.queueAllowed(item)) throw new Error(`proposal ${item.id} is not accepted`);
    if (!["proposal", "hypothesis"].includes(item.kind)) throw new Error(`a ${item.kind} does not become a queue entry`);
    let project = cfg.project;
    let experiment = false;
    if (item.kind === "hypothesis") {
      item.experiment ??= experimentId(item);
      project = analystRun.cloneExperiment(cfg.project, item.experiment);
      experiment = true;
    }
    // Una scrittura breve, in transazione sincrona come tutte quelle di queue.json.
    const queueItem = await withQueue((state) => ({
      changed: true,
      value: queueApi.add(state, {
        project,
        title: item.title,
        description: analystApi.briefOf(item, { result: experiment ? analystRun.resultFile(item.experiment) : null }),
        team: "dev",
        experiment,
      }),
    }));
    item.queueId = queueItem.id;
    item.experimentTaskId = null;
    return queueItem;
  }

  async function analystAnswer({ id, action, note = "", now = new Date() } = {}) {
    const registry = analystApi.loadProposals();
    const { item } = analystApi.applyAnswer(registry, { id, action, note }, now);
    const queueItem = item.status === "accepted" ? await analystAccept(analystApi.loadConfig(), item) : undefined;
    analystApi.saveProposals(registry);
    return { item, queueItem };
  }

  async function runAnalyst({ now = new Date() } = {}) {
    if (analystBusy) throw new Error("analysis already running");
    const cfg = analystApi.loadConfig();
    const day = analystApi.dayBefore(now);
    const zero = { input: 0, output: 0 };
    const quiet = { ran: false, day, cost: zero, sent: false, proposals: [], news: 0 };
    if (!cfg.enabled) return { ...quiet, reason: "analisi spenta" };
    // Una sola analisi al giorno; `yano analyst run` prima delle 06:30 è legittimo.
    if (cfg.lastRun && analystApi.localDay(new Date(cfg.lastRun)) === analystApi.localDay(now)) return { ...quiet, reason: "already analysed today" };
    if (analystApi.left(cfg, now) <= 0) {
      analystApi.writeReport(day, analystApi.renderReport({ day, stats: { totals: {} }, output: {}, cost: zero, web: cfg.web, notes: ["tetto di token raggiunto: nessuna analisi e nessun messaggio"] }));
      return { ...quiet, reason: "tetto di token" };
    }
    analystBusy = true;
    try {
      const registry = analystApi.loadProposals();
      analystApi.hypothesisSeed(registry);
      const all = [...tasks.values()];
      const dayStats = analystApi.stats(all, { ...analystApi.windowOf(day), day, queue: queueApi.load().items });
      const sampled = analystRun.sample(all);
      const web = Object.keys(cfg.web ?? {}).length;
      const notes = [];
      let cost = { ...zero };
      let output = { proposals: [], hypotheses: [], news: [] };
      if (dayStats.runs.length || web) {
        try {
          analystRun.prepareAgentDir(cfg.web);
          const reply = await askAnalyst({ model: cfg.model, text: analystRun.promptText({ day, stats: dayStats, sample: sampled, registry, web: cfg.web }), agentDir: analystRun.AGENT_DIR, timeoutMs: cfg.caps.runTimeoutMs });
          cost = reply.usage ?? cost;
          output = analystApi.parseOutput(reply.text);
        } catch (err) {
          notes.push(`analysis failed: ${err.message}`);
        }
      } else {
        notes.push("no run and no web search: silence");
      }
      const checked = analystApi.validate(output, cfg.caps, { readMeasure: analystApi.measured });
      // Le ipotesi restano in registro e non mandano messaggi finché non hanno numeri.
      for (const h of checked.hypotheses) if (!analystApi.dedupe(registry, h)) analystApi.addItem(registry, { ...h, kind: "hypothesis", status: "hypothesis" });
      for (const p of checked.dropped) {
        if (!analystApi.dedupe(registry, p)) analystApi.addItem(registry, { ...p, kind: "proposal", status: "discarded", limits: p.reason });
        notes.push(`scartata: ${p.title ?? "?"} (${p.reason})`);
      }
      // La prova c'è ma non passa la soglia: si annota con i numeri, non si manda (G4).
      for (const p of checked.failed) {
        if (!analystApi.dedupe(registry, p)) analystApi.addItem(registry, { ...p, kind: "proposal", status: "discarded", limits: p.reason });
        notes.push(`sotto soglia: ${p.title ?? "?"} (${p.reason})`);
      }
      // Le novità si registrano: la stessa non torna a disturbare senza un fatto nuovo.
      for (const n of checked.news) if (!analystApi.dedupe(registry, n)) analystApi.addItem(registry, { ...n, kind: "news", status: "proposed", cost: { ...cost } });
      const news = registry.items.filter((i) => i.kind === "news" && i.status === "proposed" && !i.shownAt);
      // Una proposta uscita da un esperimento aspetta qui il primo messaggio (A: arrivano solo con numeri).
      const shown = registry.items.filter((i) => i.kind !== "news" && i.status === "proposed" && !i.shownAt);
      for (const p of checked.proposals) {
        if (analystApi.dedupe(registry, p)) { notes.push(`already presented: ${p.title}`); continue; }
        shown.push(analystApi.addItem(registry, { ...p, kind: "proposal", status: "proposed", cost: { ...cost } }));
      }
      const message = analystApi.renderMessage({ day, cost, proposals: shown, news });
      let sent = false;
      if (message) {
        try {
          await tellUser(message);
          sent = true;
          // Presentata solo se è partita davvero: un Telegram non configurato non brucia la proposta.
          for (const p of [...shown, ...news]) p.shownAt = now.toISOString();
        } catch (err) { notes.push(`telegram: ${err.message}`); }
      }
      analystApi.writeReport(day, analystApi.renderReport({ day, stats: dayStats, sample: sampled, output, cost, web: cfg.web, proposals: registry.items, notes }));
      analystApi.addSpend(cfg, cost, now);
      cfg.lastRun = now.toISOString();
      cfg.lastDay = day;
      analystApi.saveConfig(cfg);
      analystApi.saveProposals(registry);
      return { ran: true, day, cost, sent, proposals: shown.map((p) => p.id), news: news.length };
    } finally {
      analystBusy = false;
    }
  }

  async function analystTick(now = new Date()) {
    await analystRefresh(now);
    const cfg = analystApi.loadConfig();
    if (analystApi.due(cfg, now)) await runAnalyst({ now });
  }
  // Nel giro del motore l'analisi non blocca i task: il rapporto arriva quando è pronto.
  const analystStep = () => analystRefresh().then(() => {
    const cfg = analystApi.loadConfig();
    // Un'analisi già in corso non si riavvia e non si scrive nel diario a ogni giro (99 righe in un'ora).
    if (!analystBusy && analystApi.due(cfg)) runAnalyst({}).catch((err) => log(`analista: ${err.message}`));
  });

  const ops = {
    async create({ project, title, description, team: teamName = "dev", playbook: wanted, images = [], design, requestedBy = "orchestratore", id: wantedId, queueId, credentials: declared, parallel = false, development, replaces, overflow }) {
      // Supervisione: l'orchestratore non apre doppioni né task per cause di infrastruttura che il motore ripara da solo.
      {
        const blocked = supervision.createGuard({ title, description, requestedBy: queueId || overflow !== "queue" ? "altro" : requestedBy, replaces }, [...tasks.values()], supervision.digest(tasks.values()).anomalies);
        if (blocked) { log(`create rifiutato: ${blocked}`); throw new Error(blocked); }
      }
      // Dall'orchestratore (pezzi, seguiti): oltre il massimo di task in parallelo non si parte subito,
      // si va in coda. Senza questo i pezzi partivano tutti insieme (6 task, Mac a carico 36).
      if (overflow === "queue" && !queueId) {
        const busy = occupants().filter((o) => !o.paused).length;
        const max = queueApi.setMax(queueApi.load());
        if (busy >= max) {
          const fromQueue = replaces ? tasks.get(replaces)?.queueId ?? null : null;
          const item = await withQueue((state) => ({ changed: true, value: queueApi.add(state, { project, title, description, team: teamName, playbook: wanted, images, design: design ?? null, parallel, development, ...(fromQueue && state.items.some((i) => i.id === fromQueue) ? { replaces: fromQueue } : {}) }) }));
          log(`[${item.id}] queued instead of starting: ${busy} tasks already at work (maximum ${max})`);
          return { queued: item.id, title: item.title, status: item.status, note: `${busy} tasks already at work (maximum ${max}): queued as ${item.id}, it starts by itself` };
        }
      }
      // Tipo di sviluppo e credenziali si controllano PRIMA del worktree: se qualcosa non va il task non nasce.
      const devType = developmentApi.normalizeType(development);
      const creds = normalizeCredentials(declared);
      if (creds.length) {
        const missing = await aside(null, "credenziali", () => credentials.missing(creds));
        if (missing.length) throw envError(new Error(`missing credentials, task not created:\n${missing.join("\n")}`));
      }
      if (!project && loadTeam(teamName).workspace === "documents") project = documentsProject(teamName);
      if (!project || !path.isAbsolute(project)) throw new Error("the absolute path of the project is required");
      // Il progetto deve esistere e non essere un segreto (la repo di yano è ammessa per i task); le immagini idem.
      project = projectsApi.checkProject(project, { task: true });
      if (!title?.trim()) throw new Error("a title is required");
      for (const f of images) if (!/\.(png|jpe?g|gif|webp)$/i.test(f) || !fs.existsSync(f)) throw new Error(`image not found or of an unsupported type: ${f}`);
      projectsApi.checkImages(images);
      const team = loadTeam(teamName);
      // Solo nella cartella di lavoro del team, mai nei progetti dell'utente.
      if (team.teamsSnapshot && fs.realpathSync(project) === fs.realpathSync(documentsProject(teamName))) teamSnapshots(project);
      // La scelta del design si congela nel task: cambiare team.json non tocca i task in corso.
      const chosen = design !== undefined || team.design?.types ? designApi.taskDesign(teamName, team.design, design ?? {}) : undefined;
      if (chosen?.choice?.url) {
        try {
          await designApi.publicUrl(chosen.choice.url);
        } catch {
          throw new Error("invalid design.url: a public https address is required");
        }
      }
      const available = team.playbooks ?? [team.playbook];
      // Team da correggere, voce sana: sono guasti d'ambiente (v27, B).
      if (wanted && !available.includes(wanted)) throw envError(new Error(`team ${teamName} does not have playbook ${wanted} (${available.join(", ")})`));
      const playbook = loadPlaybook(wanted ?? team.playbook, teamName);
      // L'app e i suoi ambienti si derivano dal progetto: un `app` passato da fuori non li sceglie (t67, F).
      const appsState = appsApi.load();
      const target = appsApi.appOf(project, appsState);
      const appConfigured = Object.keys(appsState.apps).length > 0;
      if (target) {
        // §G1: nessun nome di production in development, nemmeno se concesso.
        const forbidden = appsApi.productionNames(target.app);
        const bad = creds.find((c) => forbidden.includes(c));
        if (bad) throw new Error(`credential ${bad} belongs to production: it is not used in development (use a staging secret or fake data)`);
        const granted = [...(team.secrets ?? []), ...(env.grants()[teamName] ?? [])];
        const leak = granted.find((n) => n === "*" || forbidden.includes(n));
        if (leak) throw envError(new Error(`team ${teamName} has access to ${leak} (production): yano vault deny ${teamName} ${leak === "*" ? "'*'" : leak}`));
      }
      for (const s of playbook.steps) for (const r of [s.role, s.review].filter(Boolean)) if (!team.agents[r]) throw envError(new Error(`team ${teamName} does not have role ${r}`));
      // «Solo backend» lo decide il motore sui file del progetto, mai il piano (contratto v37, B).
      const shape = developmentApi.backendOnlyOf(projectFiles(project), readPackage(project), { brief: `${title ?? ""}\n${description ?? ""}` });
      const active = developmentApi.recipe(playbook, { type: devType, backendOnly: shape.backendOnly });
      for (const s of active.steps) for (const r of [s.role, s.review].filter(Boolean)) if (!team.agents[r]) throw envError(new Error(`team ${teamName} does not have role ${r}`));
      const potential = developmentApi.potential(playbook, { type: devType, backendOnly: shape.backendOnly });
      // Prima il container: i controlli del team si fanno dentro.
      const inBox = boxed(team);
      if (inBox) {
        try {
          // Un team appena importato deve avere il suo accesso al broker.
          await aside(null, "container", async () => {
            await health.startBroker?.();
            await boxes.ensureBox(teamName, { log, busy: () => teamBusy(teamName) });
          });
        } catch (err) {
          // Broker o container non pronti: l'ambiente non è pronto, non la voce.
          throw envError(err);
        }
      }
      const failed = (await aside(null, "controlli", async () => [await health.checkBroker(), await health.checkLlm(), ...(await health.checkTeam(teamName, 5 * 60_000, { probe: true }))])).filter((c) => !c.ok);
      if (failed.length) throw envError(new Error(`services not ready, task not created:\n${health.report(failed)}`));
      // Una sola vista risolta (v32, B-bis): regole, advisor e modelli del task vengono da qui.
      const levels = loadLevels();
      const view = resolveTeam(team, potential, levels);
      const rule = modelRuleErrors(view, potential);
      if (rule.length) throw envError(new Error(`cross check not respected:\n${rule.join("\n")}`));
      let n = 1;
      // Id imposto dalla coda: riservato su file prima della creazione, quindi un doppione è un errore.
      if (wantedId) {
        n = Number(String(wantedId).replace(/^t/, ""));
        if (!Number.isInteger(n) || n < 1) throw new Error(`invalid task id: ${wantedId}`);
        if (tasks.has(wantedId) || branchExists(project, `yano/${wantedId}`)) throw new Error(`a task ${wantedId} already exists`);
      } else {
        // Anche i branch rimasti nel progetto occupano il numero.
        while (tasks.has(`t${n}`) || reserved.has(`t${n}`) || branchExists(project, `yano/t${n}`)) n++;
      }
      const id = wantedId ?? `t${n}`;
      reserved.set(id, null);
      const wt = inBox ? await boxes.createBoxWorktree(teamName, project, id) : createWorktree(project, id);
      // Copia: gli originali (spesso file temporanei incollati in chat) possono sparire.
      const copies = images.map((f, i) => {
        const to = path.join(HOME, "attachments", id, `${i + 1}-${path.basename(f)}`);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(f, to);
        return to;
      });
      const attached = inBox && copies.length ? await boxes.copyIn(teamName, copies, `/work/attachments/${id}`) : copies;
      const advisor = view.advisor;
      // Risorse per task (v17, E): la più piccola 3100+10k libera fra i task vivi, e una cartella
      // temporanea sua. In container il percorso deve valere là dentro: uno del Mac non esisterebbe.
      // Anche un task fermo in attesa tiene la sua porta: quando riparte la ritrova libera.
      const used = new Set([...[...tasks.values()].filter((t) => t.status === "running").map((t) => t.port), ...reserved.values()]);
      let port = 3100;
      while (used.has(port)) port += 10;
      reserved.set(id, port);
      let tmp;
      if (inBox) {
        tmp = boxes.tmpDir(id);
        await boxes.exec(teamName, ["mkdir", "-p", tmp]);
      } else {
        // Fuori da `~/.yano`: risalire con `..` non porta a `secrets.json`. La suite lo usa come TMPDIR.
        tmp = path.join(os.tmpdir(), "yano-tmp", id);
        fs.mkdirSync(tmp, { recursive: true });
      }
      const memoryState = { enabled: memory.enabled(), written: [], deleted: [] };
      const { task, effects } = engine.createTask(active, { id, title, description: description ?? "", team: teamName, requestedBy, advisor, consults: [],
        // Il tipo e la forma si congelano qui: un cambio di playbook non tocca i task già creati.
        development: { type: devType, backendOnly: shape.backendOnly, evidence: shape.evidence, sensitive: false, escalatedAt: null, chosenBy: developmentApi.chosenByOf(development) },
        // I modelli si congelano qui: un cambio di livello vale per i task nuovi, non per questo (v32, B-bis).
        models: snapshotModels(team, potential, levels), manager: { role: active.escalateTo, model: view.manager }, images: attached, port, tmp, memory: memoryState, ...(parallel ? { parallel: true } : {}), box: inBox, onDemand: !!team.onDemand, ...(queueId ? { queueId } : {}), ...(chosen ? { design: chosen } : {}), ...(creds.length ? { credentials: creds } : {}), ...(target ? { app: target.name, project, ...(target.app.disabled?.length ? { disabledEnvs: target.app.disabled } : {}) } : {}), ...(appConfigured ? { enforceApp: true } : {}), ...wt });
      // Preflight deterministico, prima di qualunque agente: sonde a costo zero e baseline della suite.
      task.preflight = await preflight({ root: task.root, worktree: task.worktree ?? project, task, scripts: readPackage(project)?.scripts ?? {}, heavy: (info, fn) => heavy.run({ ...info, kind: "suite", onWait: heavyWait(task, "baseline", "baseline") }, fn) });
      for (const c of task.preflight.checks) {
        engine.record(task, { type: "preflight", id: c.id, ok: c.ok, text: `preflight ${c.id}: ${c.ok ? "ok" : "attenzione"} — ${c.detail}` });
        task.log.push({ at: task.preflight.at, text: `preflight ${c.id}: ${c.ok ? "ok" : "attenzione"} — ${c.detail}` });
      }
      // La baseline rossa è un tentativo fallito come gli altri: senza questo ricordo il primo
      // evento utile è il passaggio a verde e la lezione sul guasto non arriva all'agente.
      if (task.memory?.enabled === true && task.preflight.baseline?.status === "failed") {
        const report = readReport(task.root, task.preflight.baseline.commit) ?? {};
        remember(task, memory.entries.testsFailed(task, { step: "baseline", role: undefined, command: report.command, errors: String(report.errors ?? "").slice(0, 240) }));
      }
      tasks.set(id, task);
      reserved.delete(id);
      save(task);
      // Il registro si aggiorna solo a task nato: un errore dopo non lascia una cartella registrata.
      projectsApi.register(project);
      if (!team.onDemand) for (const role of Object.keys(team.agents)) await spawnAgent(task, role);
      save(task);
      // Divisione: l'originale ricorda i suoi pezzi, così la voce di coda da cui veniva li segue (queue.reconcile).
      const old = replaces ? tasks.get(replaces) : null;
      if (old && old.id !== task.id) { old.replacedBy = [...new Set([...(old.replacedBy ?? []), task.id])]; save(old); log(`[${task.id}] pezzo di ${old.id}`); }
      await run(task, effects);
      const warnings = task.preflight.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`);
      // I server nominati nel brief che il team non può usare si chiedono adesso, non a metà lavoro.
      for (const name of accessGaps(task, `${title}\n${description ?? ""}`, creds)) {
        askAccess({ team: teamName, roles: rolesOf(task), name, taskId: id, why: "citato nel brief: serve solo se il lavoro passa da lì" });
        warnings.push(`access: team ${teamName} cannot use ${name} yet, ${env.owner()} has been asked`);
      }
      return { ...engine.summarize(task), diary: diaryFile(task), ...(warnings.length ? { warnings } : {}) };
    },
    async submit({ taskId, role, result }) {
      const task = need(taskId);
      const payload = result?.oldBugs && !task.frozen
        ? { ...result, suite: (readOr(path.join(task.worktree ?? task.root, "refactor", "suite.json"), { tests: [] }).tests ?? []).map((t) => t.id) }
        : result;
      const a = task.assignments[role];
      const r = engine.submit(task, role, payload);
      if (!r.ok) throw new Error(r.error);
      // Consegnato: le autorizzazioni chieste per questo passo non servono più a nessuno.
      if (a && !["needs_user", "stalled"].includes(result?.verdict)) expireRequests(task, (q) => q.role === role && (!q.step || q.step === a.step), "step delivered");
      // Dopo il lavoro la piramide dei gate: il primo rosso rimanda indietro senza far partire
      // review, gate, visual o revisore. Sulle altre consegne i controlli restano quelli del playbook.
      if (a?.kind === "work" && a.step !== "plan" && result?.verdict === "done") {
        const gate = await pyramid(task, "static", {}, a);
        if (!gate.ok) return { accepted: true, stoppedAt: gate.stage };
      }
      await run(task, r.effects);
      return { accepted: true };
    },
    // Avanzamento dichiarato dall'agente: percentuale fatta e minuti che mancano. Sposta la scadenza dell'incarico.
    // Misura della pagina col browser del Mac (src/browserbridge). La porta è quella del task, decisa qui.
    async browser({ taskId, path: page, measures, label, screenshot }) {
      const task = tasks.get(taskId);
      if (!task || task.status !== "running") throw new Error(`task ${taskId} is not running`);
      const out = await browser({ path: page, measures, label, screenshot }, { port: task.port, container: task.box ? boxApi.boxName(task.team) : undefined });
      const dir = path.join(task.worktree ?? task.root, ".yano", "browser");
      for (const r of out.results ?? []) {
        if (!r.png) continue;
        // Nome fisso, preso dalle misure note: mai un percorso scelto dall'agente.
        const file = path.join(dir, `${path.basename(r.measure)}.png`);
        const data = Buffer.from(r.png, "base64");
        delete r.png;
        // Via un eventuale collegamento messo lì dall'agente: si scrive un file nuovo.
        if (task.box) { await boxes.exec(task.team, ["rm", "-f", file]); await boxes.writeFile(task.team, file, data); }
        else { fs.mkdirSync(dir, { recursive: true }); fs.rmSync(file, { force: true }); fs.writeFileSync(file, data); }
        r.screenshot = file;
      }
      return out;
    },
    async progress({ taskId, role, assignmentId, percent, remainingMin, note: text }) {
      const task = need(taskId);
      const a = task.assignments[role];
      if (!a || a.id !== assignmentId) return { accepted: false, why: "assignment not active" };
      const p = Math.round(Number(percent));
      const r = Math.round(Number(remainingMin));
      if (!Number.isFinite(p) || !Number.isFinite(r) || p < 0 || p > 100 || r < 0) return { accepted: false, why: "percent between 0 and 100 and remainingMin zero or more" };
      a.progress = { at: Date.now(), percent: p, remainingMin: r, note: String(text ?? "").slice(0, 200) };
      save(task);
      return { accepted: true };
    },
    async consult({ taskId, role, assignmentId, reason }) {
      const task = need(taskId);
      const a = task.assignments[role];
      const no = (why) => ({ allowed: false, why });
      if (!a || a.id !== assignmentId) return no("incarico non attivo");
      if (!task.advisor) return no("nessun advisor configurato per questo team");
      if (!engine.advisorEligible(task, a)) return no("chi controlla non si consulta con l'advisor");
      task.consults ??= [];
      const { model } = task.advisor;
      const limit = exhausted(task, a.step);
      if (limit) return no(limit);
      const consult = { id: task.consults.length + 1, step: a.step, role, reason: String(reason).slice(0, 300), model, at: new Date().toISOString(), origin: a.adviseOrigin?.reason === String(reason) ? a.adviseOrigin.origin : "agent" };
      delete a.adviseOrigin;
      task.consults.push(consult);
      delete task.steps[a.step].advise;
      task.log.push({ at: consult.at, text: `advisor chiamato da ${role} su ${a.step}: ${consult.reason}` });
      log(`[${task.id}] advisor <- ${role} (${consult.reason})`);
      save(task);
      return { allowed: true, consultId: consult.id, model, brief: engine.brief(task, a) };
    },
    async consulted({ taskId, consultId, ok, used = true, model, usage, error, advice }) {
      const task = need(taskId);
      const consult = task.consults?.find((c) => c.id === consultId);
      if (!consult) throw new Error("unknown consultation");
      Object.assign(consult, { ok, used: ok && used, served: model, usage, error, ...(advice ? { advice: String(advice).slice(0, 600) } : {}) });
      if (!ok) {
        // Advisor giù: niente richieste ravvicinate, e il «una volta sola» si libera solo se a
        // fallire è stata proprio quella consulenza temporale di quel passo (v35, B).
        task.advisorDown = { error: String(error ?? "").slice(0, 200), at: new Date().toISOString() };
        if (consult.origin === "time") task.steps[consult.step].timeConsulted = false;
      } else delete task.advisorDown;
      // Il consiglio che ha funzionato è una lezione: nel progetto e nel ruolo di chi l'ha chiesto.
      if (ok && used) {
        try {
          remember(task, memory.entries.consult(task, { step: consult.step, role: consult.role, reason: consult.reason, advice: consult.advice ?? "ha risposto" }));
        } catch { /* la memoria non ferma la consulenza */ }
      }
      if (ok && used) {
        const step = task.steps[consult.step];
        step.advisorModels = [...new Set([...(step.advisorModels ?? []), model])];
      } else if (!ok) {
        herdr.alert("yano: advisor non risponde", error ?? "");
      }
      task.log.push({ at: new Date().toISOString(), text: ok ? `advisor ${model}: ${usage?.input ?? "?"} tokens in, ${usage?.output ?? "?"} out${used ? "" : " (arrived late, not used)"}` : `advisor not available: ${error}` });
      log(`[${task.id}] advisor ${ok ? "ha risposto" : `fallito: ${error}`}`);
      save(task);
      return { recorded: true };
    },
    // Un comando rischioso passa solo se chi ha chiesto il lavoro lo ha autorizzato, identico.
    // La richiesta si valida prima di toccare il task (t57): senza comando non c'è niente da autorizzare.
    // Metrica di una chiamata MCP: solo misure, mai argomenti o contenuti. L'agente lo stabilisce il topic.
    async mcpUsage({ record, agent }) {
      mcptools.appendUsage(mcptools.cleanRecord(record, agent), path.join(HOME, "mcp-usage.jsonl"));
      return { ok: true };
    },
    async guard({ taskId, role, server, command, why, missing, detail, access }) {
      const task = need(taskId);
      if (typeof role !== "string" || !role.trim()) throw new Error("invalid request: role must be a non-empty string");
      if (server != null && (typeof server !== "string" || !server.trim())) throw new Error("invalid request: server must be a non-empty string");
      // Ruolo e server arrivano dal container e finiscono in label, pending e coda: una riga sola e corti.
      const name = (value, field) => {
        const v = value?.trim() ?? "";
        if (v.length > 64 || /[\p{Cc}\p{Cf}]/u.test(v)) throw new Error(`invalid request: ${field} must be a one-line name (at most 64 characters)`);
        return v;
      };
      const roleName = name(role, "role");
      const srv = name(server, "server") || undefined;
      // C'è già una decisione in attesa: la stessa richiesta è idempotente, una diversa è un errore.
      // Un pending senza niente da autorizzare (quello che creava il bug di t53) non conta: si sostituisce.
      const open = task.pending?.label || task.pending?.command || task.pending?.names?.length || task.pending?.entries?.length ? task.pending : undefined;
      const busy = () => new Error(`a request is already waiting (${open.label ?? open.kind ?? "request"}): solve it before asking for another`);
      // Credenziale mancante: non c'è niente da autorizzare, il task va in pausa e riprende da solo.
      if (missing != null && (Array.isArray(missing) ? missing.length : String(missing).trim() !== "")) {
        if (!task.assignments[roleName]) throw new Error(`credential request without a valid role: ${roleName} is not a role of the task`);
        // il testo dell'agente non deve arrivare all'utente come comando: solo nomi validi
        const names = normalizeCredentials([].concat(missing).map((x) => String(x).trim()).filter(Boolean));
        // Un comando in attesa non impedisce di chiedere una credenziale: si mette in coda (parkCommand).
        if (open && !isCommand(open)) {
          const key = (list) => [...new Set(list ?? [])].sort().join("\n");
          if (open.kind === "credentials" && key(open.names) === key(names)) return { allowed: false, missing: names };
          throw busy();
        }
        const step = task.assignments[roleName].step;
        const ask = access === true ? { agent: `${task.team}/${roleName}`, known: names.every((x) => vaultServers().some((s) => s.name === x)) } : null;
        const r = engine.credentialsMissing(task, { step, names, server: srv, why, access: ask });
        if (!r.ok) throw new Error(r.error);
        if (ask) for (const x of names) askAccess({ team: task.team, roles: rolesOf(task), name: x, taskId: task.id, why: task.title, known: ask.known });
        save(task);
        await run(task, r.effects);
        return { allowed: false, missing: names };
      }
      if (typeof command !== "string" || !command.trim()) {
        throw new Error("authorization request without a command: a command (non-empty string) and a reason (why) are required; missing credential names go in missing");
      }
      const cmd = command.trim();
      if (cmd.length > 2000) throw new Error("invalid request: command too long (at most 2000 characters)");
      // Il motivo lo scrive l'agente e finisce in coda: una riga sola, salvata ripulita.
      // detail: la richiesta per un server porta anche dove è finito il backup.
      const motivo = engine.cleanWhy(why, detail === true ? 300 : undefined);
      if (!motivo) throw new Error("authorization request without a reason: why is required (one line saying what is lost)");
      // «locale» è il bash dell'agente: nel container non è il Mac, e chi decide deve saperlo.
      const label = srv ? `[${srv === "locale" && task.box ? `container ${task.team}` : srv}] ${cmd}` : cmd;
      const decided = task.approvals?.findLast((a) => (a.server ?? null) === (srv ?? null) && (a.raw ?? a.command) === cmd);
      if (decided) return { allowed: decided.ok, denied: !decided.ok };
      // Più richieste possono aspettare insieme: ognuna ferma solo il suo comando.
      if (task.pending && !open) delete task.pending;
      const asked = openRequest(task, { label, server: srv, command: cmd, why: motivo, role: roleName });
      if (asked.error) throw new Error(asked.error);
      if (!asked.opened) return { allowed: false };
      engine.record(task, { type: "watchdog", role: roleName, text: `Comando fermato in attesa di autorizzazione (${motivo}): ${label}` });
      save(task);
      return { allowed: false };
    },
    async approve({ taskId, request, ok = true, by = "utente", decide, unfreeze: why } = {}) {
      const task = need(taskId);
      // Decisione sui bug: solo l'utente, caso per caso, senza toccare la suite (H6, K13).
      if (decide !== undefined) {
        const r = engine.decisionBugs(task, { decisions: decide, by });
        if (!r.ok) throw new Error(r.error);
        save(task);
        await run(task, r.effects);
        return { decided: r.decided, pending: r.pending ?? null };
      }
      // Sblocco dei file congelati: solo l'utente, con un motivo (E6, K8).
      if (why !== undefined) {
        const r = engine.unfreeze(task, { by, why });
        if (!r.ok) throw new Error(r.error);
        save(task);
        await run(task, r.effects);
        return { unfrozen: r.unfrozen, baseline: "queued" };
      }
      if (request || !task.pending || isCommand(task.pending)) return approveCommand(task, { request, ok, by });
      // Un pending di credenziali non si approva: si lancia il comando nel terminale.
      if (task.pending.kind === "credentials") {
        const what = task.pending.commands?.[0] ?? `yano server check ${task.pending.names?.[0] ?? "…"}`;
        throw new Error(`a credential is missing: ${what} (there is nothing to authorize)`);
      }
      // Le eccezioni alla scansione passano dalla stessa decisione, senza toccare il broker.
      if (task.pending.kind === "scan") {
        const entries = task.pending.entries.length;
        const r = engine.decisionScan(task, { ok, by });
        if (!r.ok) throw new Error(r.error);
        await run(task, r.effects);
        return { suppressions: entries, approved: !!ok };
      }
      // Proposta di rifacimento: ok umano obbligatorio (D4, K16). I kinds staging/production
      // restano gestiti qui se un playbook li usa con pauseBefore; il refactoring usa il broker (I).
      if (["proposal", "staging", "production", "overlap"].includes(task.pending.kind)) {
        const kind = task.pending.kind;
        if (kind === "production") {
          if (task.parity?.verdict !== "equal") throw new Error("production: parity is not equal");
          if ((task.parity?.coverage?.missing ?? []).length) throw new Error("production: coverage is not complete");
          const needed = ["consegne/refactoring/migrazione.md", "consegne/refactoring/rollback.md"];
          const missing = needed.filter((f) => !(task.steps.migration?.files ?? []).includes(f));
          if (missing.length) throw new Error(`production: ${missing.join(", ")} is missing`);
        }
        let blocks;
        if (kind === "proposal") {
          const file = path.join(task.worktree ?? task.root, "consegne", "refactoring", "blocchi.json");
          blocks = readOr(file, null)?.blocks;
        }
        const r = engine.decisionAwait(task, { kind, ok, by, blocks });
        if (!r.ok) throw new Error(r.error);
        save(task);
        await run(task, r.effects);
        return { kind, decided: !!ok };
      }
      throw new Error(`task ${taskId}: nothing to authorize for ${task.pending.kind}`);
    },
    // L'orchestratore chiede un accesso per conto di un team: il sì lo dà solo l'utente, col codice.
    async accessRequest({ team: teamName, server, why, taskId } = {}) {
      const team = loadTeam(teamName);
      const known = vaultServers().find((s) => s.name.toLowerCase() === String(server ?? "").toLowerCase());
      if (!known) throw new Error(`server ${server} is not in the vault: yano server add ${server}`);
      const roles = taskId && tasks.has(taskId) ? rolesOf(need(taskId)) : Object.keys(team.agents);
      const missing = roles.filter((r) => !granted(`${teamName}/${r}`, known.name));
      if (!missing.length) return { granted: true, server: known.name };
      askAccess({ team: teamName, roles: missing, name: known.name, taskId, why });
      return { asked: true, server: known.name, note: `${env.owner()} riceve su Telegram un codice: l'accesso parte solo con la sua risposta. Non fare altro.` };
    },
    // Inventario da terminale: puro, nessun token (J).
    async inventory({ target }) {
      const dir = /^t\d+$/.test(String(target))
        ? (() => {
            const f = path.join(HOME, "tasks", `${target}.json`);
            if (!fs.existsSync(f)) throw new Error(`unknown task: ${target}`);
            const t = readJson(f);
            return t.worktree ?? t.root;
          })()
        : path.resolve(String(target));
      return inventory(dir);
    },
    // Referto di parità già calcolato dal gate (J).
    async parity({ taskId }) {
      const task = need(taskId);
      if (!task.frozen) throw new Error("parity: baseline not frozen");
      if (!task.parity) throw new Error("parity: not computed yet");
      return task.parity;
    },
    // Il giro delle credenziali: appena tutte passano, il task riparte da solo.
    async recheck() {
      const resumed = [];
      for (const task of tasks.values()) {
        if (task.status !== "running" || task.pending?.kind !== "credentials" || busyTasks.has(task.id)) continue;
        const wait = task.pending;
        const names = wait.names ?? [];
        // Accesso: basta guardare i permessi. Credenziali: si prova il server, e può volerci un po'.
        if (wait.access ? !names.every((x) => granted(wait.access, x)) : (await aside(task.id, "credenziali", () => credentials.missing(names))).length) continue;
        if (task.pending !== wait) continue;
        const step = wait.step;
        delete task.pending;
        if (task.steps[step]) delete task.steps[step].blockReason;
        if (wait.access) for (const x of names) accessApi.drop(task.team, x);
        log(`[${task.id}] ${wait.access ? "accesso concesso" : "credenziali pronte"}: ${names.join(", ")}`);
        const r = engine.retry(task, wait.access ? `Accesso a ${names.join(", ")} concesso: riprendi da dove eri, con yano_ssh.` : `credenziali pronte: ${names.join(", ")}`, { only: [step] });
        if (r.ok) await run(task, r.effects);
        else save(task);
        resumed.push(task.id);
      }
      return resumed;
    },
    // Decisione umana sul rilascio (contratto t67, C/E2): approvazione monouso, poi la produzione.
    async releaseDecision({ taskId, ok, note = "", by = env.owner() } = {}) {
      const task = need(taskId);
      const r = engine.releaseDecision(task, { ok, note, by });
      if (!r.ok) throw new Error(r.error);
      const release = task.release ?? {};
      if (task.app && release.commit && release.digest) {
        recordDecision({ controlDir: vault.dir, app: task.app, commit: release.commit, digest: release.digest, ok: !!ok, by, note, taskId: task.id });
      }
      await run(task, r.effects);
      return engine.summarize(task);
    },
    // Gli ambienti di un'app: solo nomi validati e campi di §A, nessun valore di segreto.
    async appEnvironments({ name, config } = {}) {
      if (!name || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("invalid app name");
      const state = appsApi.load();
      const candidate = structuredClone(config ?? {});
      const servers = vault.list().filter((s) => s.kind === "ssh").map((s) => s.name);
      const errors = appsApi.validate(name, candidate, { servers, state });
      if (errors.length) throw new Error(errors.join("; "));
      // Come da `yano server check`: senza un controllo verde il task non nasce, quindi nemmeno l'app.
      for (const where of ["staging", "production"]) {
        const check = await aside(null, "server", () => vault.checkServer(candidate[where].server)).catch((e) => ({ ok: false, reason: e.message }));
        if (!check.ok) throw new Error(`server ${candidate[where].server}: ${check.reason ?? "yano server check does not pass"}`);
      }
      state.apps[name] = candidate;
      appsApi.save(state);
      return { name, app: candidate };
    },
    // L'utente conferma: il task si chiude come prima della v29 (worktree rimosso, branch conservato).
    async ok({ taskId, by = env.owner(), defects, note } = {}) {
      const task = need(taskId);
      if (task.status !== "review_pending") throw new Error(`task ${taskId} is not waiting for your check (status: ${task.status})`);
      const r = engine.okReview(task, { by, defects, note });
      if (!r.ok) throw new Error(r.error);
      await run(task, r.effects);
      return { ...engine.summarize(task), approved: task.approved };
    },
    // Riesuma un agente o il team intero, anche su un task già confermato e chiuso.
    async resume({ taskId, roles = [], note, by = env.owner() } = {}) {
      const task = need(taskId);
      const why = String(note ?? "").trim();
      if (!why) throw new Error(`scrivi cosa cambiare: yano resume ${taskId} "…"`);
      const check = engine.resumeCheck(task, { roles });
      if (!check.ok) throw new Error(check.error);
      const other = [...tasks.values()].find((t) => t.id !== task.id && engine.occupying(t) && queueApi.samePath(t.root, task.root));
      if (other) throw new Error(`project busy with ${other.id}: resumptions respect one task per project`);
      // Prima git, poi lo stato: se il worktree non torna su, il task resta com'era.
      await rework(task);
      const r = engine.resume(task, { steps: check.steps, note: why, by });
      // Si riaprono solo gli agenti dei passi riesumati: gli altri (review, QA, sicurezza) tornano
      // quando il loro incarico arriva, con la sessione del loro passo (vedi `dispatch`).
      await run(task, r.effects);
      return engine.summarize(task);
    },
    // Grant di margine sui limiti (host-only, fuori TEAM_OPS): `by` è sempre
    // deciso qui dal livello — L2 l'orchestratore, L3 il proprietario del
    // canale, L1 il capo (escalateTo, o "lead") — mai dal payload.
    async limitsGrant({ taskId, level, role, field, to, amount, why, closeTask, pendingId, tokens, reason }) {
      const task = tasks.get(taskId);
      if (!task) throw limitError("TASK_NOT_FOUND", `unknown task: ${taskId}`);
      // Contratto: questa op pubblica concede SOLO a L2 (orchestratore). L1 è il
      // giro interno del capo (stepExtra/orchExtend), L3 solo via limitsAnswer dell'utente:
      // fuori contratto si chiude qui, prima di toccare engine o disco.
      if (level !== 2) throw limitError("LIMIT_ROLE_MISMATCH", `limitsGrant grants only to L2 (got L${level})`);
      // Alias legacy tokens/reason normalizzati qui (engine ne gestisce l'XOR); by resta del canale.
      const legacy = tokens !== undefined && amount === undefined && to === undefined;
      return this.applyLimitsGrant(task, { level, role, field, to, amount, why: why ?? reason, by: "orchestrator", closeTask, pendingId, ...(legacy ? { tokens } : {}) });
    },
    // Risposta a un pending limits (host-only): grant/split/postpone/cancel.
    // A L2 il grant è rifiutato (LIMIT_ROLE_MISMATCH): lo concede l'orchestratore
    // con limitsGrant; a L3 solo il proprietario del canale.
    async limitsAnswer({ taskId, action, field, level, to, amount, why, closeTask, pendingId, proposalId, tasks: childSpecs, task: childSpec, by: byIn, channel }) {
      const task = tasks.get(taskId);
      if (!task) throw limitError("TASK_NOT_FOUND", `unknown task: ${taskId}`);
      const open = engine.findOpenLimits?.(task) ?? task.pending;
      const effLevel = level ?? open?.level;
      // Attore mai dal payload a L3 (t162 d): nessun percorso Telegram
      // verso questa op (external.telegram consegna solo all'orchestratore),
      // quindi payload by/channel ignorati sempre: by = owner() pulito.
      void byIn;
      const by = effLevel === 3 ? env.owner() : "orchestrator";
      // (t162 c): grant L3 via primitiva unica applyLimitsGrant, stessa di
      // limitsGrant/extend — proposalId risolto qui sul pending aperto.
      if (action === "grant" && effLevel === 3) {
        const pending = open;
        let proposal = null;
        if (proposalId !== undefined) {
          proposal = (pending?.proposals ?? []).find((p) => p.id === proposalId) ?? null;
          if (!proposal || proposal.action !== "grant") throw limitError("LIMIT_PROPOSAL_INVALID", "proposalId missing or in conflict with action");
        }
        const effTo = to ?? proposal?.to;
        return this.applyLimitsGrant(task, {
          level: 3,
          field: field ?? proposal?.field ?? pending?.field,
          to: effTo,
          amount: effTo === undefined ? (amount ?? proposal?.amount) : undefined,
          why: why ?? proposal?.why ?? "",
          by,
          role: pending?.role,
          pendingId: pendingId ?? pending?.id,
          step: pending?.step,
          closeTask: closeTask ?? proposal?.closeTask,
        });
      }
      const draft = structuredClone(task);
      // proposalId: risolto da engine sul pending (LIMIT_PROPOSAL_INVALID se assente/in conflitto).
      // Inoltriamo come opzione engine, non come campo libero: il daemon non perde la traccia.
      const created = [];
      const makeChild = (pb, meta) => {
        const c = engine.createTask(pb, meta);
        const succ = c.task ?? c;
        // Porta libera (stessa regola di create): la più piccola da 3100+10k non occupata,
        // includendo i successori già creati in questo giro (tasks non ancora aggiornato).
        const used = new Set([...tasks.values(), ...created].filter(engine.occupying).map((t) => t.port));
        let port = 3100;
        while (used.has(port)) port += 10;
        succ.port = port;
        // Worktree reale: senza, il successore non può partire. Se git fallisce, engine compensa.
        const wt = createWorktree(succ.project ?? task.project, succ.id);
        Object.assign(succ, wt);
        created.push(succ);
        return c;
      };
      // onRemove: compensazione se una create successiva fallisce (worktree+branch via).
      const onRemove = (child) => {
        try { removeWorktree(child); } catch { /* best effort */ }
        if (child.branch) { try { git(child.root, "branch", "-D", child.branch); } catch { /* best effort */ } }
      };
      const r = engine.answerLimits(draft, { action, field, level: effLevel, to, amount, why, by, closeTask, pendingId, proposalId, tasks: childSpecs, task: childSpec, onRemove }, { config: limitsConfigSafe(), createTask: makeChild });
      if (!r.ok) throw limitError(r.code ?? "LIMIT_INPUT_INVALID", r.error ?? r.code);
      // Solo dopo il successo: successori in mappa e su disco, poi origine.
      for (const child of created) { tasks.set(child.id, child); save(child); }
      commitDraft(task, draft);
      const out = await apply(task, r);
      save(task);
      notifier?.clear(`limits:${task.id}:`);
      return { ...out, grant: task.grants?.at(-1) };
    },
    // Primitiva unica dei grant limits (t140-C): draft di engine.grantLimits,
    // validazione completa prima di ogni mutazione, commit solo a successo.
    // extend/orchExtend/limitsGrant/limitsAnswer(L3 grant) passano tutti di qui.
    async applyLimitsGrant(task, input) {
      const draft = structuredClone(task);
      const r = engine.grantLimits(draft, input, { config: limitsConfigSafe() });
      if (!r.ok) throw limitError(r.code ?? "LIMIT_INPUT_INVALID", r.error ?? r.code);
      commitDraft(task, draft);
      const out = await apply(task, r);
      save(task);
      notifier?.clear(`limits:${task.id}:`);
      return { ...out, grant: task.grants.at(-1) };
    },
    // Proroga motivata del tetto di token del task (registrata); poi riprende i passi bloccati.
    // Con un pending limits aperto è un grant L3 dell'utente (una voce ledger,
    // niente extraTokens); senza, resta la proroga legacy sul tetto task.
    async extend({ taskId, tokens, reason }) {
      const task = need(taskId);
      const pending = engine.findOpenLimits?.(task) ?? (task.pending?.kind === "limits" ? task.pending : null);
      if (pending) {
        return this.applyLimitsGrant(task, { level: 3, tokens, reason, why: reason, by: env.owner(), role: pending.role, field: pending.field });
      }
      // Task già nel perimetro limits (ledger presente) senza pending: niente
      // fallback legacy mutante, il grant è già stato dato una volta sola.
      if ((task.grants ?? []).length) throw limitError("LIMIT_PENDING_MISSING", "no open limits wait");
      // Primitiva unica (t162): una voce ledger, mai extraTokens.
      const n = Math.round(Number(tokens));
      if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) throw new Error("tokens: da 1 a 10000000");
      if (!String(reason ?? "").trim()) throw new Error("the reason is required");
      const draft = structuredClone(task);
      const obs = Object.values(draft.steps ?? {}).reduce((s, st) => s + consumption.weightedTokens(st.usage ?? {}), 0);
      const r = engine.grantTaskTokens(draft, { tokens: n, by: env.owner(), why: reason, level: 3, observed: obs, config: limitsConfigSafe() });
      if (!r.ok) throw limitError(r.code ?? "LIMIT_INPUT_INVALID", r.error ?? r.code);
      commitDraft(task, draft);
      log(`[${task.id}] proroga di ${formatTokens(n)}: ${reason}`);
      try { remember(task, memory.entries.decision(task, { what: "proroga", text: `${formatTokens(n)}: ${reason}` })); } catch { /* idem */ }
      return apply(task, engine.retry(task, `proroga ${formatTokens(n)}: ${reason}`));
    },
    // Proroga dell'orchestratore: motivata, fino a 10M alla volta e al massimo il doppio del tetto; poi riprende i passi bloccati.
    // Con un pending limits L2 aperto è un grant ledger; senza, proroga legacy.
    async orchExtend({ taskId, tokens, reason }) {
      const task = need(taskId);
      const pending = engine.findOpenLimits?.(task) ?? (task.pending?.kind === "limits" ? task.pending : null);
      if (pending) {
        return this.applyLimitsGrant(task, { level: pending.level, tokens, reason, why: reason, by: "orchestrator", role: pending.role, field: pending.field });
      }
      // Senza attesa: primitiva unica (t162), mai grantExtension diretta.
      const draft = structuredClone(task);
      const obs = Object.values(draft.steps ?? {}).reduce((s, st) => s + consumption.weightedTokens(st.usage ?? {}), 0);
      const r = engine.grantTaskTokens(draft, { tokens, by: "orchestrator", why: reason, level: 2, observed: obs, config: limitsConfigSafe() });
      if (!r.ok) throw new Error(r.error);
      commitDraft(task, draft);
      return apply(task, engine.retry(task, `proroga ${formatTokens(tokens)}: ${reason}`));
    },
    // Rinuncia alla QA visuale bloccata (decisione del proprietario, registrata).
    async skipVisual({ taskId, reason, by }) {
      const task = need(taskId);
      try { remember(task, memory.entries.decision(task, { what: "rinuncia QA visuale", text: String(reason ?? "") })); } catch { /* idem */ }
      return apply(task, engine.waiveVisual(task, { by, reason }));
    },
    // Modalità solo decisa dal proprietario: il controllo di indipendenza non blocca; poi riprende i passi bloccati.
    async solo({ taskId, reason, by }) {
      const task = need(taskId);
      const r = engine.enterSolo(task, { by, reason });
      if (!r.ok) throw new Error(r.error);
      save(task);
      return apply(task, engine.retry(task, `modalità solo: ${reason}`));
    },
    async retry({ taskId, note, steps }) {
      const task = need(taskId);
      if (note) {
        try { remember(task, memory.entries.decision(task, { what: "ripresa", text: note })); } catch { /* idem */ }
      }
      return apply(task, engine.retry(task, note, steps ? { only: steps } : {}));
    },
    // I modelli di controllo di un task già esistente (v38): rapporto, o cambio del solo snapshot.
    // Non è in TEAM_OPS: un agente di un team non la può eseguire.
    async modelTask({ taskId, role, model, by = env.owner() }) {
      const task = need(taskId);
      // Un task legacy senza snapshot lo risolve e lo salva una volta, come fa lo spawn (v38, §A).
      modelsOf(task);
      const team = loadTeam(task.team);
      const managers = [...new Set([task.playbook.escalateTo, ...Object.entries(team.agents ?? {}).filter(([, a]) => a.level === "manager").map(([r]) => r)])];
      const served = await listServed();
      if (!role && !model) return engine.modelTaskReport(task, { managers, served });
      const resolved = pickModel(served, model);
      const check = engine.modelTaskCheck(task, { role, model: resolved, managers });
      if (!check.ok) throw new Error(check.error);
      const probe = await aside(task.id, "modello", () => health.probeModel(resolved));
      if (!probe?.ok) throw new Error(`the model does not answer as required: ${probe?.detail ?? "no answer"}`);
      const applied = engine.applyModelTask(task, { roles: check.roles, model: resolved, by });
      save(task);
      return { ...engine.modelTaskReport(task, { managers, served }), changed: applied.changed, restart: applied.restart };
    },
    async status({ taskId, compact = false }) {
      if (!taskId && compact) {
        // Per l'orchestratore: solo i task vivi, una riga ciascuno. L'elenco intero (centinaia di KB) riempiva il contesto a ogni avviso.
        return oversight.liveSummary([...tasks.values()]);
      }
      if (!taskId) return [...tasks.values()].map(engine.summarize);
      const task = need(taskId);
      return { ...engine.summarize(task), ...(task.description ? { brief: String(task.description).slice(0, 2000) } : {}),
        titles: Object.fromEntries((task.playbook?.steps ?? []).filter((d) => d.title).map((d) => [d.id, d.title])),
        requestedBy: task.requestedBy, diary: diaryFile(task), pending: task.pending, usage: engine.usages(task), consults: (task.consults ?? []).map((c) => ({ ...c, stepStatus: task.steps[c.step].status })), agents: Object.fromEntries(Object.entries(watchdog.snapshot()).filter(([k]) => k.startsWith(`${task.id}.`))), blockReasons: Object.fromEntries(Object.entries(task.steps).filter(([, s]) => s.status === "blocked").map(([k, s]) => [k, s.blockReason])), results: Object.fromEntries(Object.entries(task.steps).filter(([, s]) => s.summary).map(([k, s]) => [k, s.summary])), log: task.log.slice(-15), online: [...online].filter((a) => a.startsWith(`${task.id}.`)) };
    },
    // Comando di avvio della QA visuale quando l'app non ha script npm run dev/start (es. una
    // pagina server-rendered). Lo dichiara il coordinatore; non è in TEAM_OPS: un team in
    // container non lo comanda. La validazione è del motore (pura), qui si salva e basta.
    async app({ taskId, argv, remove = false, by = env.owner() } = {}) {
      const task = need(taskId);
      if (Object.values(task.steps ?? {}).some((s) => s.status === "visual_qa")) throw new Error(`visual QA running on ${taskId}: change the start command later`);
      const r = engine.setStartCommand(task, argv, { by, remove });
      if (!r.ok) throw new Error(r.error);
      save(task);
      return { app: r.app };
    },
    async close({ taskId }) {
      const task = need(taskId);
      // Accettato anche in attesa di una decisione sul rilascio: nessun task appeso (t67, E2.7).
      if (["running", "release_pending", "releasing"].includes(task.status)) task.status = "cancelled";
      try {
        const step = Object.entries(task.steps).find(([, s]) => s.status !== "done" && s.status !== "pending")?.[0] ?? Object.keys(task.steps)[0];
        remember(task, memory.entries.cancelled(task, { step }));
      } catch { /* idem */ }
      await release(task);
      save(task);
      return engine.summarize(task);
    },
    async health() {
      return health.report(await health.checkAll({ probe: true }));
    },
    async request({ text }) {
      return external.request("studio", text);
    },
    // Non è in TEAM_OPS: solo host (CLI/MCP), mai un team.
    async replies({ after = 0, wait = 0 } = {}) {
      if (!Number.isInteger(after) || after < 0) throw new Error("invalid after: use an integer >= 0");
      if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) throw new Error("invalid wait: use a number between 0 and 60 seconds");
      const found = await external.replies(after, Math.min(wait, 60));
      return found.map(({ seq, at, text }) => ({ seq, at, text }));
    },
    async said({ text }) {
      const message = { seq: (outbox.at(-1)?.seq ?? 0) + 1, at: new Date().toISOString(), text: String(text).slice(0, 8000) };
      outbox.push(message);
      outbox.splice(0, outbox.length - 100);
      writeJson(outboxFile, outbox);
      // Non si aspetta Telegram: gli altri messaggi non devono restare in coda.
      if (onTelegram) {
        notifier.clear("question");
        deliver(message.text).catch((err) => log(`telegram: ${err.message}`));
      } else if (isQuestion(message.text)) notifier.raise("question", `yano ha una domanda per te:\n\n${message.text.slice(-3000)}`);
      return { seq: message.seq };
    },
    async answered() {
      onTelegram = false;
      notifier.clear("question");
      return { ok: true };
    },
    async recurring({ action = "list", id, when, text, enabled }) {
      if (action === "add") return recurring.add(when, text);
      if (action === "edit") return recurring.edit(id, { when, text, enabled });
      if (action === "remove") return recurring.remove(id), { removed: id };
      if (action !== "list") throw new Error(`unknown action: ${action}`);
      return recurring.list().map((r) => ({ ...r, next: recurring.nextRun(r)?.toString() }));
    },
    async teams() {
      return listTeams().map((t) => ({ name: t.name, remote: !!t.remote, description: t.description, roles: Object.keys(t.agents), projectRequired: t.workspace !== "documents", playbooks: teamPlaybooks(t).map((p) => ({ name: p.name, title: p.title, useWhen: p.description })) }));
    },
    // Aggiornamento del motore: non è in TEAM_OPS, un team in container non lo legge né lo comanda.
    async selfUpdate({ action = "status" } = {}) {
      const state = selfUpdateApi.load();
      if (action === "status") return selfUpdateApi.status(state, { root: updateRoot });
      if (action === "retry") return selfUpdateApi.status(selfUpdateApi.save(selfUpdateApi.retry(state)), { root: updateRoot });
      throw new Error(`unknown action: ${action}`);
    },
    // L'analista (contratto v20): non è in TEAM_OPS, un container non lo comanda né lo legge.
    async analyst({ action = "status", ...args }) {
      const cfg = analystApi.loadConfig();
      if (action === "status") {
        const registry = analystApi.loadProposals();
        return {
          enabled: cfg.enabled, at: cfg.at, next: analystApi.nextAt(cfg), spend: analystApi.spendOf(cfg), caps: cfg.caps,
          open: registry.items.filter((i) => ["hypothesis", "running", "proposed", "accepted"].includes(i.status)).map((i) => ({ id: i.id, title: i.title, status: i.status })),
          running: analystBusy, lastRun: cfg.lastRun, lastDay: cfg.lastDay,
        };
      }
      if (action === "stats") {
        const day = args.date ?? analystApi.dayBefore();
        return analystApi.stats([...tasks.values()], { ...analystApi.windowOf(day), day, queue: queueApi.load().items });
      }
      if (action === "proposals") return { items: analystApi.loadProposals().items };
      if (action === "run") return runAnalyst({ now: args.now ? new Date(args.now) : new Date() });
      // `action` è il nome dell'operazione: la decisione viaggia in `verdict` (contratto v20, C).
      if (action === "answer") return analystAnswer({ ...args, action: args.verdict ?? args.action });
      if (action === "at") {
        const at = String(args.value ?? "");
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Error(`invalid time: ${at} (HH:MM)`);
        cfg.at = at;
        analystApi.saveConfig(cfg);
        return { at: cfg.at, next: analystApi.nextAt(cfg) };
      }
      if (action === "enabled") {
        if (typeof args.value !== "boolean") throw new Error("a true or false value is required");
        cfg.enabled = args.value;
        analystApi.saveConfig(cfg);
        return { enabled: cfg.enabled };
      }
      if (action === "budget") {
        if (args.value === undefined) return { caps: cfg.caps };
        const caps = analystApi.setBudget(cfg, Number(args.value));
        analystApi.saveConfig(cfg);
        return { caps };
      }
      if (action === "web") {
        if (args.name === undefined) return { web: cfg.web };
        if (args.name === "off") {
          cfg.web = {};
          analystApi.saveConfig(cfg);
          analystRun.prepareAgentDir({});
          return { web: cfg.web };
        }
        if (!/^[a-z0-9-]+$/.test(args.name)) throw new Error(`invalid MCP name: ${args.name}`);
        const web = { ...cfg.web };
        if (args.def === null) delete web[args.name];
        else web[args.name] = args.def ?? {};
        cfg.web = web;
        analystApi.saveConfig(cfg);
        analystRun.prepareAgentDir(web);
        return { web };
      }
      throw new Error(`unknown action: ${action}`);
    },
    // La coda: stato su file, regole in src/queue.mjs. Non è in TEAM_OPS: un container non la tocca.
    // Ogni azione è una transazione sincrona breve: risponde anche mentre docker e la suite lavorano.
    async queue({ action = "list", ...args }) {
      return withQueue((state) => {
        if (action === "add") return { changed: true, value: { item: queueApi.add(state, args) } };
        if (action === "list") {
          // Gli stati che dipendono da altri (after, attesa dell'utente) si ricalcolano: la lista dice il vero.
          const changed = queueApi.refresh(state);
          const up = updateState();
          // Una fonte sola (t146 review): se l'utente ha toccato maxParallelGlobal vale limits.json, altrimenti state.max (quello che pick applica).
          return { changed, value: { max: safeParallel()?.maxParallelGlobal ?? queueApi.setMax(state), items: state.items.map((i) => (waitingOf(i) ? { ...i, waiting: waitingOf(i) } : i)), update: up.phase === "idle" ? null : { phase: up.phase, reason: up.reason ?? null }, blocked: state.blocked ?? null } };
        }
        if (action === "remove") return { changed: true, value: { removed: queueApi.remove(state, args.id), items: state.items } };
        if (action === "start") return { changed: true, value: { item: queueApi.release(state, args.id) } };
        if (action === "after") return { changed: true, value: { item: queueApi.rewire(state, args.id, args.after ?? []) } };
        if (action === "max") {
          // Scorciatoia storica (t146): scrive maxParallelGlobal in limits.json (la fonte, se toccato) e state.max come specchio per chi legge queue.json.
          if (args.value === undefined) return { changed: false, value: { max: safeParallel()?.maxParallelGlobal ?? state.max } };
          const v = Number(args.value);
          if (!Number.isInteger(v) || v < 1 || v > 32) throw new Error("invalid maximum: an integer between 1 and 32 is required");
          setParallelLimit("maxParallelGlobal", v);
          return { changed: true, value: { max: queueApi.setMax(state, v), limits: parallelLimits() } };
        }
        throw new Error(`unknown action: ${action}`);
      });
    },
    // Operazioni fisse al posto della shell: nessun comando o argomento libero (contratto v30, B).
    // Ricerca nella memoria unica (sola lettura): solo per l'orchestratore e l'host, non per i team.
    async memorySearch({ query, about, limit } = {}) {
      return formatHits(await memorySearch({ query, about, limit }));
    },
    async service({ action = "status", name } = {}) {
      const known = ["broker", "vault", "gateway", "memory", "orchestrator", "engine"];
      if (!known.includes(String(name ?? ""))) throw new Error(`unknown service: ${name} (allowed: ${known.join(", ")})`);
      if (!["status", "restart"].includes(action)) throw new Error(`unknown action: ${action}`);
      if (name === "engine" && action === "restart") throw new Error("the engine does not restart itself: yano up in the terminal");
      const check = {
        broker: () => health.checkBroker(),
        vault: () => health.checkVault(),
        gateway: () => health.checkGateway(),
        memory: () => health.checkMemory(),
        engine: async () => ({ ok: true, detail: `pid ${process.pid}` }),
        orchestrator: async () => ({ ok: online.has(ORCH), detail: online.has(ORCH) ? "collegato" : "not connected" }),
      }[name];
      if (action === "restart") {
        if (name === "broker") await health.startBroker();
        else if (name === "vault") await health.restartVault();
        else if (name === "memory") await memory.start({ log });
        else if (name === "orchestrator") {
          if (fs.existsSync(orchFile)) herdr.closeTab(readJson(orchFile));
          spawnOrchestrator();
        } else if (name === "gateway") {
          // shortcut: se il gateway è fermo lo si avvia staccato; se è già vivo non si duplica.
          const c = await health.checkGateway();
          if (!c.ok) spawn(process.execPath, [path.join(ROOT, "src", "gateway.mjs")], { detached: true, stdio: "ignore" }).unref();
        }
      }
      // L'orchestratore riparte in una tab: non c'è un controllo da attendere.
      const c = action === "restart" && name !== "orchestrator" ? await waitOk(check) : await check();
      return { name, ok: !!c.ok, detail: String(c.detail ?? "") };
    },
    async logs({ team, lines = 100 } = {}) {
      const n = Math.min(200, Math.max(1, Number.isFinite(Number(lines)) ? Math.trunc(Number(lines)) : 100));
      const t = loadTeam(String(team ?? ""));
      if (!t.container) throw new Error(`team ${team} does not run in a container`);
      const container = boxes.boxName(t.name);
      if (!(await boxes.running(t.name))) throw new Error(`container ${container} is not running`);
      try {
        return { team: t.name, container, text: String(await boxes.docker(["logs", "--tail", String(n), container])).slice(0, 32 * 1024) };
      } catch (err) {
        throw new Error(`docker: ${String(err.message).slice(0, 300)}`);
      }
    },
    async design({ action = "list", team = "dev", project, name, url } = {}) {
      if (action === "list") return designApi.list(team);
      if (!["brand", "ref"].includes(action)) throw new Error(`unknown action: ${action}`);
      // Si scrive solo dentro un progetto registrato: la cartella è quella vera, dopo realpath.
      if (!project) throw new Error("the project is required (registered folder)");
      const dir = projectsApi.resolveProject(project);
      if (action === "brand") return { file: await designApi.brand({ team, name, project: dir }) };
      if (action === "ref") return { file: await designApi.ref({ team, url, project: dir }) };
      throw new Error(`unknown action: ${action}`);
    },
    // Import di un team solo dopo l'ok dell'utente: teamPlan non scrive, teamImport esegue il piano.
    async teamPlan({ source, names = [], all = false, into } = {}) {
      if (!source) throw new Error("the source is required (file or folder to import)");
      const found = teamsApi.readSource(source);
      if (!found.length) throw new Error(`niente da importare in ${source}`);
      // `outside` non si accetta dallo strumento: un team importato dall'orchestratore non finisce
      // mai nella repo di yano (la CLI, che e la tua shell, resta libera).
      const params = { source: path.resolve(source), names: [...names], all: !!all, into: into ?? null, outside: true };
      const agent = found.length === 1 && found[0].kind === "yano-agent";
      let plan;
      let chosen;
      let variables = [];
      if (agent) {
        const check = teamsApi.importAgent(readJson(found[0].dir), { into, check: true });
        plan = check.plan;
        variables = check.variables;
        chosen = [found[0].name];
      } else if (found.length === 1 && found[0].kind === "yano-file" && existsTeam(found[0].name)) {
        // Il team c'è già: è una modifica consegnata dal creator. Si mostra cosa cambia.
        const diff = teamConfig.planApply(params.source);
        plan = diff.changes.length ? [`modifica il team ${diff.name}:`, ...diff.changes.map((c) => `  ${c.change} ${c.file}`)].join("\n") : `il team ${diff.name} è già aggiornato`;
        chosen = [diff.name];
        params.apply = true;
      } else {
        const wanted = pickPackages(found, names, all);
        plan = wanted.map((p) => `team ${p.name} (${p.agents} agenti) in yano-work/teams, fuori dalla repo di yano`).join("\n");
        chosen = wanted.map((p) => p.name);
      }
      const token = randomUUID();
      // Impronta del contenuto approvato: se la sorgente cambia, il token non vale più.
      teamTokens.set(token, { at: Date.now(), params, fingerprint: fingerprint(found) });
      return { token, plan, names: chosen, variables };
    },
    async teamImport({ token } = {}) {
      const pending = teamTokens.get(String(token ?? ""));
      teamTokens.delete(String(token ?? ""));
      if (!pending || Date.now() - pending.at > 5 * 60_000) throw new Error("autorizzazione scaduta o diversa: rifai teamPlan");
      const { params } = pending;
      const found = teamsApi.readSource(params.source);
      if (!found.length) throw new Error(`niente da importare in ${params.source}`);
      // Quello che si importa deve essere esattamente quello che l'utente ha approvato.
      if (fingerprint(found) !== pending.fingerprint) throw new Error("autorizzazione scaduta o diversa: rifai teamPlan");
      const agent = found.length === 1 && found[0].kind === "yano-agent";
      if (agent) {
        // Un agente aggiunto dall'orchestratore non finisce nella repo di yano: copia locale del team.
        if (params.into) teamConfig.ensureOverride(params.into);
        const r = teamsApi.importAgent(readJson(found[0].dir), { into: params.into ?? undefined });
        return { imported: [r.role], files: r.files, variables: r.variables };
      }
      if (params.apply) {
        const done = teamConfig.applyTeam(params.source);
        return { imported: [done.name], files: done.changes.map((c) => c.file), variables: [] };
      }
      const imported = [];
      for (const p of pickPackages(found, params.names, params.all)) imported.push(teamsApi.importTeam(p, { outside: params.outside }).name);
      return { imported, files: [], variables: [] };
    },
  };
  // Token monouso dell'import: valgono 5 minuti, uno solo per piano approvato.
  const teamTokens = new Map();
  // Impronta del contenuto delle sorgenti di un import (nomi e byte): niente sorprese fra piano e sì.
  const fingerprint = (found) => {
    const h = createHash("sha256");
    for (const p of found) {
      h.update(p.name ?? path.basename(p.dir)).update(p.kind ?? "");
      if (fs.statSync(p.dir).isFile()) {
        h.update(fs.readFileSync(p.dir));
        continue;
      }
      const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const file = path.join(dir, e.name);
          if (e.isDirectory()) walk(file);
          else h.update(path.relative(p.dir, file)).update(fs.readFileSync(file));
        }
      };
      walk(p.dir);
    }
    return h.digest("hex");
  };
  // Un riavvio è asincrono: si aspetta che il servizio risponda, non si guarda subito.
  const waitOk = async (check, ms = 5000) => {
    let c = await check();
    for (const end = Date.now() + ms; !c.ok && Date.now() < end;) {
      await new Promise((r) => setTimeout(r, 250));
      c = await check();
    }
    return c;
  };
  const pickPackages = (found, names, all) => {
    if (!names?.length) {
      if (all || found.length === 1) return found;
      throw new Error(`the source has ${found.length} teams: say which, or all`);
    }
    return names.map((n) => {
      const p = found.find((x) => x.name === n) ?? (found.filter((x) => x.name.endsWith(`-${n}`)).length === 1 ? found.find((x) => x.name.endsWith(`-${n}`)) : undefined);
      if (!p) throw new Error(`"${n}" is not in the source (yano team list)`);
      return p;
    });
  };
  const need = (id) => {
    const t = tasks.get(id);
    if (!t) throw new Error(`unknown task: ${id}`);
    return t;
  };
  // Perché una voce aspetta: il fermo del suo task, oppure un altro task vivo sullo stesso progetto.
  const waitingOf = (item) => {
    const task = item.taskId ? tasks.get(item.taskId) : undefined;
    if (task?.paused) return task.paused;
    if (item.status !== "pending") return null;
    // La voce non parte (t146): il motivo viene dalle stesse regole del lancio (globali / progetto / sovrapposizione).
    try { return queueApi.whyWaiting(item, occupants(), safeParallel()); } catch { return null; }
  };
  const rolesOf = (task) => [...new Set((task.playbook?.steps ?? []).flatMap((s) => [s.role, s.review]).filter(Boolean))];
  const vaultServers = () => { try { return (credentials.servers ?? (() => (vault.initialized() ? vault.list().filter((s) => s.kind === "ssh") : [])))(); } catch { return []; } };
  const granted = (agent, name) => { try { return (credentials.granted ?? vault.granted)(agent, name); } catch { return false; } };
  // La production di un'app non si concede da un messaggio: solo dal terminale.
  const isProduction = (name) => { try { return Object.values(appsApi.load().apps).some((app) => appsApi.productionNames(app).includes(name)); } catch { return true; } };

  // Server nominati nel brief che un team abituato ai server non può ancora usare.
  function accessGaps(task, text, declared = []) {
    const servers = vaultServers().map((s) => s.name);
    if (!servers.length) return [];
    const roles = rolesOf(task);
    const uses = servers.some((s) => roles.some((r) => granted(`${task.team}/${r}`, s)));
    const names = [...new Set([...declared.filter((n) => servers.includes(n)), ...(uses ? accessApi.mentioned(text, servers) : [])])];
    return names.filter((n) => roles.every((r) => !granted(`${task.team}/${r}`, n)));
  }

  // Chiede all'utente un accesso. Il codice va solo a lui: mai nel log, nella chat dell'orchestratore o nell'outbox.
  function askAccess({ team, roles, name, taskId, why, known = true }) {
    const say = (text) => (readNotifyConfig() || credentials.servers ? Promise.resolve(deliver(text)).catch((err) => log(`telegram: ${err.message}`)) : undefined);
    if (!known) {
      notifier.raise(`access:${team}:${name}`, `yano: ${team} cerca il server ${name} (${taskId}), che non è in cassaforte.\nDal terminale: yano server add ${name}`);
      return;
    }
    const full = vaultServers().find((s) => s.name === name)?.management === "full";
    const terminal = accessApi.allowCommands(team, roles, name).join("; ");
    if (isProduction(name)) {
      notifier.raise(`access:${team}:${name}`, `yano: ${team} chiede accesso a ${name} (${taskId}), che è una production: si concede solo dal terminale.\n${terminal}`);
      return;
    }
    const { request, fresh } = accessApi.ask({ team, roles, name, taskId, why });
    if (!fresh) return;
    log(`[${taskId ?? team}] access to ${name} asked for ${team}`);
    try { herdr.alert("yano: accesso a un server", `${team} → ${name}: ${terminal}`); } catch {}
    say(accessApi.askText(request, { full }));
  }

  async function approveCommand(task, { request: id, ok, by }) {
    const taken = takeRequest(task, id);
    if (taken.error) throw new Error(taken.error);
    const { label, server, command, role, step } = taken.request;
    (task.approvals ??= []).push({ command: label, server, raw: command, ok: !!ok, by, at: new Date().toISOString() });
    try { remember(task, memory.entries.decision(task, { what: ok ? "autorizzato" : "negato", text: label })); } catch { /* la memoria non ferma la decisione */ }
    // La decisione arriva al broker, che è l'unico a eseguire sui server: senza, il comando non parte.
    // Solo per i server veri: 'locale' è un comando dell'agente, il broker non c'entra.
    if (server && server !== "locale" && command) vault.recordApproval({ secret: server, command, ok: !!ok, by, taskId: task.id, agent: role ? `${task.team}/${role}` : null });
    const text = ok ? `Autorizzato da ${by}: puoi eseguire esattamente \`${label}\`.` : `${by} NON autorizza \`${label}\`: trova una strada senza perdita di dati, oppure chiudi spiegando cosa resta da fare.`;
    // Riparte solo il passo che ha chiesto, e non se aspetta ancora una credenziale.
    const waitsCred = task.pending?.kind === "credentials" && task.pending.step === step;
    const r = waitsCred ? { ok: false } : engine.retry(task, text, step ? { only: [step] } : {});
    const a = role ? task.assignments?.[role] : null;
    if (r.ok) await run(task, r.effects);
    else {
      save(task);
      // L'agente sta lavorando ad altro: la risposta gli arriva subito, non al prossimo incarico.
      if (a && !waitsCred) await client.send(inbox(agentId(task, role)), { type: "nudge", assignmentId: a.id, taskId: task.id, text: `${text} Continua l'incarico ${a.id}.`, brief: engine.brief(task, a) });
    }
    return { command, request: taken.request.id, approved: !!ok };
  }

  async function apply(task, r) {
    if (!r.ok) throw new Error(r.error);
    await run(task, r.effects);
    return engine.summarize(task);
  }

  const shown = new Map();
  function show(id, busy) {
    const [taskId, role] = id.split(".");
    const task = tasks.get(taskId);
    const status = busy ? "working" : "idle";
    if (!task?.box || !task.tabs?.[role] || shown.get(id) === status) return;
    shown.set(id, status);
    herdr.reportAgent?.(task.tabs[role], role, status);
  }

  // Chi parla da sotto yano/teams/<team> può toccare solo i task del proprio team.
  const parse = (topic) => /^yano\/(?:teams\/([a-z0-9-]+)\/)?(?:agents\/([^/]+)\/(presence|activity)|engine\/inbox)$/.exec(topic) ?? [];
  const owns = (team, id) => {
    const task = tasks.get(id?.split(".")[0]);
    return !team || (!!task?.box && task.team === team);
  };

  const external = {
    async telegram(text) {
      // Il codice di un accesso lo controlla il motore: il messaggio non arriva a nessun modello.
      const code = accessApi.parseCode(text);
      if (code) {
        const r = accessApi.redeem(code);
        if (!r.ok) return void (await deliver(`yano: ${r.error}.`));
        const { team, roles, name, taskId } = r.request;
        try {
          if (isProduction(name) || !vaultServers().some((s) => s.name === name)) throw new Error(`${name} si concede solo dal terminale`);
          const agents = Object.keys(loadTeam(team).agents);
          (credentials.grant ?? vault.grantTeam)(team, roles.filter((x) => agents.includes(x)), name);
          log(`[${taskId ?? team}] access to ${name} granted to ${team} by ${env.owner()} (Telegram)`);
          await deliver(`yano: fatto, ${team} può usare ${name}.${taskId ? ` ${taskId} riparte.` : ""}`);
          queued(() => ops.recheck()).catch((err) => log(`credenziali: ${err.message}`));
        } catch (err) { await deliver(`yano: accesso non concesso: ${err.message}`); }
        return;
      }
      // «Concedi accesso» a parole non basta: si rimanda il messaggio con il codice, poi lo legge anche l'orchestratore.
      if (/\b(conced|autorizz|access)/i.test(text) && text.length < 120) for (const q of accessApi.pending()) await deliver(accessApi.askText(q));
      // Conferma e ripresa: comandi deterministici, prima dell'orchestratore (contratto v29, F).
      const command = engine.parseReviewAnswer(text);
      if (command) {
        try {
          const by = `${env.owner()} da Telegram`;
          // Senza id vale solo se c'è un solo task da verificare: altrimenti si elencano.
          const pending = [...tasks.values()].filter((t) => t.status === "review_pending");
          const taskId = command.taskId ?? (pending.length === 1 ? pending[0].id : null);
          if (!taskId) throw new Error(pending.length ? `quale task? da verificare: ${pending.map((t) => t.id).join(", ")}` : "no task to check");
          const r = command.kind === "ok"
            ? await enqueue(taskId, () => ops.ok({ taskId, by }))
            : await enqueue(taskId, () => ops.resume({ taskId, roles: command.roles, note: command.note, by }));
          await tellUser(command.kind === "ok" ? `yano: ${r.id} confermato e chiuso` : `yano: ${r.id} ripreso: i controlli si rifanno da capo`);
        } catch (err) {
          await tellUser(`yano: ${err.message}`);
        }
        return;
      }
      // Le risposte alle proposte si riconoscono prima di passarle all'orchestratore (contratto v20, E).
      const answer = analystApi.parseAnswer(text);
      if (answer) {
        try {
          await tellUser(analystApi.answerText(await queued(() => analystAnswer(answer))));
        } catch (err) {
          await tellUser(`yano: ${err.message}`);
        }
        return;
      }
      if (!online.has(ORCH)) throw new Error("the orchestrator is not connected, try again shortly");
      onTelegram = true;
      notifier.clear("question");
      await client.send(inbox(ORCH), { type: "telegram", text: text.slice(0, 20_000) });
      log("telegram: messaggio consegnato all'orchestratore");
    },
    status: (taskId, opts = {}) => queued(() => ops.status({ taskId, ...opts })),
    cancel: (taskId) => enqueue(taskId, () => ops.close({ taskId })),
    create: (args) => queued(() => ops.create(args)),
    approve: (args) => enqueue(args?.taskId, () => ops.approve(args)),
    inventory: (args) => queued(() => ops.inventory(args)),
    parity: (args) => queued(() => ops.parity(args)),
    release: (cmd) => enqueue(cmd?.taskId, () => ops.releaseDecision({ taskId: cmd.taskId, ok: cmd.ok, note: cmd.note, by: `${env.owner()} da Telegram` })),
    async request(from, text) {
      if (typeof text !== "string" || !text.trim()) throw new Error("messaggio vuoto");
      if (!online.has(ORCH)) throw new Error("the orchestrator is not connected, try again shortly");
      const after = outbox.at(-1)?.seq ?? 0;
      notifier.clear("question");
      await client.send(inbox(ORCH), { type: "external", from, text: text.slice(0, 20_000) });
      return { sent: true, after, hint: "read the answer with read_replies passing this after value" };
    },
    async replies(after, waitSeconds) {
      const end = Date.now() + waitSeconds * 1000;
      let found = outbox.filter((m) => m.seq > after);
      while (!found.length && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 500));
        found = outbox.filter((m) => m.seq > after);
      }
      return found;
    },
  };
  client.on("connect", () => {
    const roots = ["yano", "yano/teams/+"];
    client.subscribe(roots.flatMap((r) => [`${r}/engine/inbox`, T.presence("+", r), T.activity("+", r)]), { qos: 1 });
    log("yano engine connected");
  });
  client.on("message", (topic, payload) => {
    const [matched, team, id, kind] = parse(topic);
    if (!matched || (id && !owns(team, id))) return;
    // Il battito non passa dalla coda: deve restare fresco anche durante operazioni lunghe.
    if (kind === "activity") {
      if (!payload.length) return;
      const state = JSON.parse(payload);
      beats.set(id, state);
      show(id, state.busy);
      return;
    }
    // Coda, request e replies non passano dalla catena dei task: la coda sono transazioni brevi
    // su queue.json (contratto t64, B); replies aspetta senza tenere fermo il motore, altrimenti
    // un messaggio in arrivo non potrebbe essere scritto nell'outbox mentre si aspetta.
    let early;
    if (kind !== "presence") {
      try { early = JSON.parse(payload); } catch { /* lo dice il ramo normale */ }
      // Anche lo stato (sola lettura) dall'host risponde subito: dietro un merge o una QA lunga
      // la CLI andava in timeout ("il motore non risponde") pur con il motore vivo.
      const readOnly = !team && (early?.op === "status" || (early?.op === "selfUpdate" && (early.action ?? "status") === "status"));
      if (early?.op === "mcpUsage" && team && id) {
        (async () => {
          try { await ops.mcpUsage({ record: early.record, agent: id }); } catch (err) { log(`mcp metrica: ${err.message}`); }
          if (early.reqId) await client.send(T.reply(early.reqId, teamTopics(team)), { ok: true });
        })().catch((err) => log(`error: ${err.stack}`));
        return;
      }
      // Il browser sul Mac è lento e non cambia lo stato dei task: fuori dalla catena. Un team misura solo i suoi task.
      if (early?.op === "browser") {
        (async () => {
          let reply;
          try {
            if (team && !owns(team, early.taskId)) throw new Error(`team ${team} cannot run browser on ${early.taskId}`);
            reply = { ok: true, data: await ops.browser(early) };
          } catch (err) {
            reply = { ok: false, error: err.message };
          }
          if (early.reqId) await client.send(T.reply(early.reqId, team ? teamTopics(team) : "yano"), reply);
        })().catch((err) => log(`error: ${err.stack}`));
        return;
      }
      // La ricerca in memoria è una lettura di rete: non deve aspettare dietro suite e merge.
      if (early?.op === "queue" || early?.op === "request" || early?.op === "replies" || early?.op === "memorySearch" || readOnly) {
        (async () => {
          let reply;
          try {
            if (team) throw new Error(`team ${team} cannot run ${early.op}`);
            reply = { ok: true, data: await ops[early.op](early) };
          } catch (err) {
            reply = { ok: false, error: err.message };
          }
          if (early.reqId) await client.send(T.reply(early.reqId, team ? teamTopics(team) : "yano"), reply);
        })().catch((err) => log(`error: ${err.stack}`));
        return;
      }
    }
    // Autorizzazioni e verifiche dall'host passano dalla catena dietro suite e merge lunghi: la CLI e lo studio
    // andavano in timeout pur con la richiesta ancora valida (e l'utente cliccava di nuovo). Se la catena non
    // arriva in ACK_SLOW_MS si risponde "accodata"; l'operazione resta in coda e si esegue appena tocca a lei.
    const ACK_SLOW_OPS = new Set(["approve", "ok", "reject", "close", "waive", "retry"]);
    const slowAck = { sent: false, timer: null };
    if (!team && kind !== "presence" && early?.reqId && ACK_SLOW_OPS.has(early.op)) {
      slowAck.timer = setTimeout(() => {
        slowAck.sent = true;
        client.send(T.reply(early.reqId, "yano"), { ok: true, data: { queued: true, message: "Queued: the engine is finishing a long job, the operation starts as soon as its turn comes." } }).catch(() => {});
      }, Number(process.env.YANO_ACK_SLOW_MS) || 8000);
      slowAck.timer.unref?.();
    }
    // Un agente di un task con un lavoro lungo in corso: collegato o no si segna subito, il resto aspetta.
    const about = kind === "presence" ? id.split(".")[0] : early?.taskId;
    if (kind === "presence" && busyTasks.has(about)) { let up = false; try { up = payload.length > 0 && !!JSON.parse(payload).online; } catch {} if (up) online.add(id); else online.delete(id); }
    enqueue(about, async () => {
      if (kind === "presence") {
        const [taskId, role] = id.split(".");
        if (!payload.length || !JSON.parse(payload).online) {
          online.delete(id);
          // L'agente non c'è più (caduto, riavviato): quel tempo è una pausa, non lavoro.
          pauseStretch(tasks.get(taskId), role);
          return;
        }
        online.add(id);
        const task = tasks.get(taskId);
        if (task) await dispatch(task, role);
        return;
      }
      const msg = JSON.parse(payload);
      let reply;
      try {
        if (!Object.hasOwn(ops, msg.op)) throw new Error(`unknown operation: ${msg.op}`);
        if (team && !(TEAM_OPS.has(msg.op) && owns(team, msg.taskId))) throw new Error(`team ${team} cannot run ${msg.op}`);
        reply = { ok: true, data: await ops[msg.op](msg) };
      } catch (err) {
        reply = { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) };
      }
      clearTimeout(slowAck.timer);
      if (slowAck.sent) { if (!reply.ok) log(`${msg.op} accodata e poi fallita: ${reply.error}`); return; }
      if (msg.reqId) await client.send(T.reply(msg.reqId, team ? teamTopics(team) : "yano"), reply);
    }).catch((err) => log(`error: ${err.stack}`));
  });
  // Merge interrotti da un riavvio: si ripetono.
  queued(async () => {
    for (const task of tasks.values()) {
      if (task.status !== "running") continue;
      for (const [id, step] of Object.entries(task.steps)) if (step.status === "merging") await merge(task, id);
      await run(task, engine.recoverProofWaits(task));
    }
  }).catch((err) => log(`error: ${err.stack}`));
  client.on("close", () => online.clear());
  // WhatsApp: una voce per tick, avviso di tetto con consegna in proprio (contratto t71, E/G).
  // `deliver`/`away`/`configured` sono gli stessi valori degli altri avvisi, iniettati.
  const whatsappTick = async () => {
    try {
      return await whatsapp.step({
        now: Date.now,
        fetch: globalThis.fetch,
        deliver: (text) => deliver(text),
        away: () => presence().away,
        configured: () => !!readNotifyConfig(),
        emit: async (msg) => { if (client.connected) await client.send(inbox(ORCH), msg); },
        log,
      });
    } catch (err) {
      log(`whatsapp: ${err.message}`);
    }
  };
  // Server in gestione completa e Coolify: un guasto visto due volte diventa un task di riparazione.
  const sources = watched ?? {
    servers: () => vault.list().filter((s) => s.kind === "ssh" && s.management === "full").map((s) => s.name),
    probe: vault.serverFacts,
    resources: vault.coolifyResources,
    grant: (team, name) => vault.grantTeam(team, Object.keys(loadTeam(team).agents), name),
  };
  const repairOpen = (id) => {
    const t = tasks.get(id);
    if (t) return !["done", "cancelled", "review_pending"].includes(t.status);
    const item = queueApi.load().items.find((i) => i.id === id);
    if (!item) return false;
    return item.taskId ? repairOpen(item.taskId) : ["pending", "starting", "waiting_after", "waiting_user"].includes(item.status);
  };
  let watching = false;
  let watchedAt = 0;
  async function serverWatchTick(now = Date.now()) {
    const cfg = serverwatch.config();
    if (watching || !cfg.on || now - watchedAt < cfg.everyMin * 60_000 - 5_000) return null;
    if (!watched && !vault.initialized()) return null;
    const servers = sources.servers();
    if (!servers.length && !cfg.coolify) return null;
    watching = true;
    watchedAt = now;
    try {
      return await serverwatch.tick({
        servers, cfg, now, log,
        probe: sources.probe,
        resources: () => sources.resources(cfg.coolify),
        busy: repairOpen,
        create: async (job) => {
          for (const name of job.credentials) sources.grant(cfg.team, name);
          return serverwatch.createOnce(job, {
            find: (where) => [...tasks.values()].find((t) => t.title.startsWith(where) && repairOpen(t.id))?.id,
            create: (j) => queued(() => ops.create({ ...j, team: cfg.team, requestedBy: "server-watch", overflow: "queue" })),
          });
        },
        notify: (key, text) => {
          log(text);
          notifier.raise(key, text);
          try { herdr.alert("yano: server", text.replace(/^yano: /, "")); } catch {}
        },
      });
    } finally {
      watching = false;
    }
  }

  // Il supervisore passa dalla stessa coda dei messaggi; i controlli lenti no.
  const recheckMs = credentialsRecheckMs();
  // Ogni controllo è isolato: uno che aspetta a lungo o sbaglia non ferma i successivi.
  const steps = [["sblocco aggiornamento", () => unfreezeTick()], ["passi fermi", () => stuckTick()], ["supervisione", supervise], ["guardia", guard], ["coda", promote], ["percorsi", gate], ["verifiche", () => reviewTick()], ["ricorrenti", () => schedule()], ["analista", analystStep], ["whatsapp", whatsappTick]];
  const round = async () => {
    chainAt = Date.now();
    for (const [name, fn] of steps) {
      try { await solo(name, fn); } catch (err) { log(`error: ${name}: ${err.stack}`); }
    }
  };
  // Un giro solo in attesa della corsia: con un lavoro lungo davanti non se ne accumulano decine.
  let roundWaiting = false;
  const nextRound = () => {
    if (roundWaiting) return;
    roundWaiting = true;
    queued(() => { roundWaiting = false; return round(); }).catch((err) => log(`error: ${err.stack}`));
  };
  const timers = tickMs ? [setInterval(() => { nextRound(); notifier.flush(); }, Math.min(tickMs, 10_000)), setInterval(() => monitor().catch((err) => log(err.message)), tickMs), setInterval(() => solo("container inattivi", async () => idleBoxTick()).catch((err) => log(`container inattivi: ${err.message}`)), Math.max(tickMs, 60_000)), setInterval(() => { try { consumptionTick(); } catch (err) { log(`consumi: ${err.message}`); } }, Math.max(tickMs, 60_000)), ...(probe ? [setInterval(() => modelFallback().catch((err) => log(`fallback: ${err.message}`)), fallback.everyMs ?? 3 * 60_000), setInterval(() => liveTick().catch((err) => log(`live failures: ${err.message}`)), fallback.liveMs ?? 10_000), setTimeout(() => modelFallback().catch((err) => log(`fallback: ${err.message}`)), fallback.firstMs ?? 30_000), setInterval(() => serverWatchTick().catch((err) => log(`server watch: ${err.message}`)), 60_000)] : []), setInterval(() => { queued(() => solo("credenziali", () => ops.recheck())).catch((err) => log(`credenziali: ${err.message}`)); }, recheckMs)] : [];
  // Pulizia oraria dei worktree dei task conclusi da oltre 24 h (solo avviso; YANO_GC=apply la esegue da sola, YANO_GC=0 la spegne, YANO_GC_KEEP_HOURS la regola).
  if (tickMs && process.env.YANO_GC !== "0") {
    const sweep = async () => {
      for (const team of boxApi.boxTeams()) {
        try {
          const r = await gcTeam({ team, tasks: [...tasks.values()], apply: process.env.YANO_GC === "apply", keepHours: Number(process.env.YANO_GC_KEEP_HOURS) || undefined, log });
          if (r.removed.length) log(`cleanup ${team}: removed the worktrees of ${r.removed.join(", ")}`);
          else if (r.plan.remove.length && process.env.YANO_GC !== "apply") log(`cleanup ${team}: ${r.plan.remove.length} worktrees of finished tasks can be removed (yano gc --apply, or YANO_GC=apply to do it every hour)`);
        } catch (err) { log(`pulizia ${team}: ${err.message}`); }
      }
    };
    const first = setTimeout(sweep, 5 * 60_000); first.unref?.();
    const every = setInterval(sweep, 60 * 60_000); every.unref?.();
    timers.push(first, every);
  }
  client.on("error", (err) => log(`mqtt: ${err.message}`));
  return { client, tasks, supervise, guard, stuckTick, promote, gate, schedule, reviewTick, settleUpdate, hooks, external, withQueue, recheck: () => queued(() => ops.recheck()), modelFallback, liveFailures, liveTick, failoverTasks, consumptionTick, analystTick, whatsappTick, serverWatchTick, pyramid, stop: () => (timers.forEach(clearInterval), client.endAsync()) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // Un agente di un team (YANO_AGENT impostato) non deve mai avviare un motore: con le credenziali del team si
  // collegherebbe al broker come yano-engine e butterebbe fuori il motore vero (successo il 14/12: t88.qa).
  if (process.env.YANO_AGENT && process.env.YANO_ALLOW_ENGINE_IN_AGENT !== "1") {
    console.error(`yano: the engine is not started by an agent (${process.env.YANO_AGENT}): it would use the broker of the real engine.`);
    process.exit(1);
  }
  const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
  herdrApi.prepareAgentDirs();
  env.migrateVault();
  // Un solo motore alla volta: dopo un aggiornamento il processo nuovo aspetta che il vecchio muoia.
  const engineFile = path.join(HOME, "run", "engine.json");
  const alive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  let previous = null;
  try { previous = readJson(engineFile).pid; } catch {}
  for (let i = 0; previous && previous !== process.pid && alive(previous) && i < 300; i++) await new Promise((r) => setTimeout(r, 100));
  writeJson(engineFile, { pid: process.pid });
  const boxTeams = boxApi.boxTeams();
  let gateway;
  let stopping = false;
  // Il gateway gira sempre: anche gli agenti sul Mac leggono la memoria da lì, col token del team.
  ensureSecrets([...new Set([...boxTeams, ...listTeams().map((t) => t.name)])]);
  const startGateway = () => {
    gateway = spawn(process.execPath, [path.join(ROOT, "src", "gateway.mjs")], { stdio: "inherit" });
    gateway.on("exit", () => !stopping && setTimeout(startGateway, 5000));
  };
  startGateway();
  // Memoria degli agenti: omni-memory dietro le rotte di sempre.
  const omShim = memory.enabled() && omConfig() && yanoScope() ? startOmShim({ log }) : null;
  if (omShim) log("memoria: omni-memory (rotte locali su 127.0.0.1:6767)");
  const daemon = startDaemon({ log });
  const mcp = startMcp(daemon.external, { log });
  const page = startPage({ log });
  const chat = startTelegram(daemon.external, { log });
  const shutdown = () => {
    stopping = true;
    gateway?.kill();
    mcp.stop();
    page.stop();
    chat.stop();
  };
  // Riavvio dell'aggiornamento: motore nuovo staccato, stesso log di `yano up`; il vecchio esce con 0.
  daemon.hooks.restart = () => {
    shutdown();
    const out = fs.openSync(path.join(HOME, "engine.log"), "a");
    spawn(process.execPath, [path.join(ROOT, "src", "daemon.mjs")], { cwd: ROOT, env: process.env, detached: true, stdio: ["ignore", out, out] }).unref();
    daemon.stop();
    setTimeout(() => process.exit(0), 100);
    return new Promise(() => {});
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
    shutdown();
    daemon.stop().finally(() => process.exit(0));
  });
  // Dopo il riavvio: health vitale, rollback guardato o idle (v14, C).
  daemon.settleUpdate().catch((err) => log(`aggiornamento: ${err.message}`));
}
