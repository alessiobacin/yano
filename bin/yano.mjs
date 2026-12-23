#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyFallback, swapText, modeText } from "../src/fallback.mjs";
import { ROOT, HOME, BROKER, OUTSIDE_TEAMS, existsTeam, listTeams, loadPlaybook, loadTeam, teamRuleErrors, loadLevels, levelsFile, readActive, levelsHash, resolveTeam, seedLevels, setModel, teamDir, writeJson, readJson } from "../src/config.mjs";
import * as health from "../src/health.mjs";
import { compactTokens, compactionFor, effectiveThreshold, readModels } from "../src/context.mjs";
import { connect, request } from "../src/bus.mjs";
import * as herdr from "../src/herdr.mjs";
import * as autostart from "../src/autostart.mjs";
import * as persist from "../src/persist.mjs";
import * as studio from "../src/studio.mjs";
import { git } from "../src/git.mjs";
import { shots } from "../src/shots.mjs";
import * as box from "../src/box.mjs";
import * as recurring from "../src/recurring.mjs";
import * as analyst from "../src/analyst.mjs";
import * as queueFile from "../src/queue.mjs";
import { limitsShow, setLimit, setParallelLimit, PARALLEL_FIELDS, PARALLEL_RANGES } from "../src/limits.mjs";
import * as notify from "../src/notify.mjs";
import * as whatsapp from "../src/whatsapp.mjs";
import * as mcp from "../src/mcp.mjs";
import { mcpCommand } from "../src/mcpcli.mjs";
import * as mcpManage from "../src/mcpmanage.mjs";
import * as pendingApi from "../src/pending.mjs";
import * as supervisionApi from "../src/supervision.mjs";
import * as mcptoolsApi from "../src/mcptools.mjs";
import * as apitoolsApi from "../src/apitools.mjs";
import * as statuspage from "../src/statuspage.mjs";
import * as env from "../src/env.mjs";
import * as vault from "../src/vault.mjs";
import * as appsApi from "../src/apps.mjs";
import * as projectsApi from "../src/projects.mjs";
import * as serverCli from "../src/server.mjs";
import * as teams from "../src/teams.mjs";
import * as paperclip from "../src/paperclip.mjs";
import * as diary from "../src/diary.mjs";
import * as memory from "../src/memory.mjs";
import { startCodeMcp } from "../src/codemcp.mjs";
import { scan, writeScan, readTools } from "../src/scan.mjs";
import * as packFile from "../src/pack.mjs";
import * as design from "../src/design.mjs";
import { splitArgs, SPECS, parseTask, parseQueueAdd, parseDesign, parseScan, parseContext, parseResume, parseCeleris, parseAnalystStats, parseMemory, parseApp, parseModelTask, parseChat, parseApprove, parseInventory, parseParity, parseLimits } from "../src/cliargs.mjs";
import { inventory } from "../src/inventory.mjs";
import readline from "node:readline";

const [cmd, ...args] = process.argv.slice(2);

const has = (bin) => spawnSync("/usr/bin/env", ["bash", "-c", `command -v "$1"`, "_", bin]).status === 0;

const USAGE = `yano up                      controlla i servizi e avvia broker, motore e orchestratore
yano autostart on|off|status  avvio automatico al login
yano health                  controlla davvero tutti i servizi
yano usage [--days N] [--all] [--json] [--check]  consumi per ruolo; --check esce con 1 se una soglia è superata
yano requirements [--json]  cosa manca su questo sistema e il comando per installarlo (solo lettura)
yano install [--check]      installa i pacchetti mancanti, una conferma per ognuno (--check: non tocca niente)
yano context [--probe]       soglia di compattazione, sessioni per passo, prova della cache
yano logs                    ultime righe del motore
yano status [task]           stato dei task
yano app list                le app e i loro ambienti
yano app add <nome> <progetto> --config <file.json>   configura sviluppo, staging e production
yano app env <nome> --live|--no-live --label v1.4.2   dichiara che production è già in linea, o che non lo è
yano release                 versione di ogni ambiente, app per app
yano release approve <task>  promuove in production la versione provata in staging
yano release reject <task> --note "…"   rimanda indietro il lavoro (la produzione non si tocca)
yano release rollback <app> [--to <backup>]   riporta production all'ultimo backup (o a quello indicato)
yano gc [--apply] [--keep-hours N]   toglie i worktree dei task annullati/conclusi (prova se manca --apply; i rami restano)
yano queue [list] [--all]    coda dei task: cosa aspetta di partire (--all: anche le concluse)
yano chat send "testo" | read [--after N] [--wait S] [--json]   parla con l'orchestratore e legge le sue risposte
yano queue add <progetto> "titolo" ["brief"] [team] [playbook] [--after qN,qN] [--needs-user] [--parallel] [--dev veloce|medio|approfondito] [--design '<json>'] [--replaces qN]
yano queue remove <id>       toglie una voce non ancora avviata
yano queue after <id> <qN,qN|->  ricollega una voce non partita a nuove dipendenze ("-" = nessuna)
yano queue start <id>        rilascia una voce che aspetta l'utente
yano queue max [n]           quanti task alla volta (1-32, default 8; scorciatoia di maxParallelGlobal)
yano limits show [--json]    soglie e parallelismo configurabile (solo --json; --level/--round/--role/--team valgono per set, --to/--amount/--why/--close-task/--proposal per grant/answer)
yano limits set <campo> <valore> [--level L0|L1|L2|L3] [--round 0|1|2|3] [--role <ruolo>] [--team <team>]  imposta una soglia (campi soglia: contextTokens, compactions, stepInferences, stepTokens, taskTokens, planInferences; campi paralleli: maxParallelGlobal, maxParallelSameProject, maxParallelOverlapping, overlapPolicy)
yano limits grant <task> <campo> (--to <n> | --amount <n>) --why "…" [--role <ruolo>] [--close-task] [--json]  concede margine L2 via motore
yano limits answer <task> <resume|grant|split|postpone|cancel> [<campo>] [--proposal <id>] [--role <ruolo>] [--to <n>] [--amount <n>] [--why "…"] [--close-task] [--json]  risponde a una richiesta di margine via motore
yano analyst                analisi giornaliera dei run: prossima, spesa, proposte aperte
yano analyst run            esegue adesso l'analisi (tetti e una volta al giorno valgono)
yano analyst stats [--date AAAA-MM-GG]   statistiche del giorno, le stesse che legge l'analista
yano analyst proposals      registro con esiti, numeri e risultato misurato
yano analyst accept p3 | reject p3 "nota" | postpone p3
yano analyst at "06:30" | off | on | budget [n]
yano analyst web [nome url|off]   ricerca web dell'analista (MCP)
yano analyst report [AAAA-MM-GG] rapporto del giorno
yano update [status|retry]   aggiornamento del motore: cosa è in sospeso, come riprovare
yano celeris [status|report [--giorni N]|on <uso> [--force]|off <uso>|allow <progetto>|eval <uso> <file>|clear]   decisioni veloci: stato, rapporto, valutazione
yano task <progetto|-> "titolo" ["descrizione"] [team] [playbook] [--dev veloce|medio|approfondito] [--design '<json>'] [--credentials A,B]
yano design list             marchi ammessi, commit fissato, versione dell'estrattore
yano design brand <marchio> [--project <cartella>] [--team dev]
yano design ref <url>       [--project <cartella>] [--team dev]
yano retry <task> ["nota"]   riprende i passi bloccati
yano solo <task> "motivo"   modalità solo: il controllo di indipendenza non blocca il task
yano waive <task> "motivo"   rinuncia alla QA visuale bloccata (resta NON ESEGUITA)
yano extend <task> <NM> "motivo"   proroga il tetto di token del task (registrata) e riprende
yano ok <task> [difetti N] ["nota"]  conferma la verifica e chiude il task; difetti = problemi trovati da te
yano scheda [--days N] [--json]  costo e qualità per task (token, costo, tempi, giri, difetti)
yano no <task> "cosa cambiare"   rifiuta: riapre il team con la nota (come resume)
yano resume <task> [ruolo] "cosa cambiare"   riesuma un agente o il team, anche a task chiuso
yano cancel <task>           annulla il task: chiude gli agenti, lo segna annullato e libera il worktree (alias: close)
yano app <task> [--remove] -- <comando…>   comando di avvio per la QA visuale (quando mancano gli script npm)
yano model                   livelli, modelli risolti di ogni team e modelli disponibili
yano model set orchestrator|manager|advisor <modello>   il livello: vale per tutti i team
yano model set workers <controllori> [<autori> ...]     chi controlla parte dal primo
yano model set <team> <ruolo> <modello>                 eccezione dichiarata per un ruolo
yano model set <team> advisor <modello|off>             consulente per i task che non si chiudono
yano model task <task>       autori, controllori e conflitti di un task già creato
yano model task <task> --control <modello>   cambia i soli controlli in conflitto di quel task
yano model task <task> <ruolo> <modello>     un solo ruolo di controllo di quel task
yano cli add <team> <ruolo> <comando> "a cosa serve"
yano cli list [team]
yano shots <url> [cartella]  screenshot delle 9 misure (desktop, poi telefono e tablet in emulazione touch); chiaro per tutte, scuro per un campione per fase
yano demo <cartella>         crea l'app di prova con errori
yano build [team]            costruisce o aggiorna il container dei team
yano cron                    richieste ricorrenti all'orchestratore
yano cron add "<quando>" "<testo>"    quando: "HH:MM" o cron, es. "0 9 * * 1"
yano cron edit <id> [--when "…"] [--text "…"] [--on|--off]
yano cron rm <id>            elimina
yano cron run <id>           la esegue subito
yano telegram setup|status|test|off|after <minuti>   avvisi e risposte via Telegram
yano whatsapp setup <progetto> --channel evolution|cloud --secret <nome> [--base-url url] [--instance nome] [--phone-number-id id] [--interval n] [--cap n]
yano whatsapp status|list [<progetto>] [--all]   coda e limiti degli invii WhatsApp
yano whatsapp consent <progetto> --phone +39… --source "<come>" [--name …]
yano whatsapp optout <progetto> --phone +39…
yano whatsapp send <progetto> --to +39… --text "…" [--key <chiave>]
yano whatsapp approve <progetto> <id|--all> --by "<chi>" [--code 123456]   il codice arriva su Telegram
yano whatsapp cancel <progetto> <id> | off <progetto>
yano team                    team installati
yano team list [sorgente]    team o agenti disponibili in una cartella o pacchetto
yano team import <file|sorgente> [nome…] [--all] [--as <nome>] [--no-build] [--yes]
yano team import <agente> --into <team> [--check]   aggiunge un agente a un team
yano team import <team> --outside                   installa in ~/yano-work/teams
yano team pack <cartella> [file]     controlla un team e ne fa un file unico
yano agent pack <cartella> [file]    controlla un agente e ne fa un file da importare con --into
yano team diff <team>        differenze con l'origine
yano team update <team> <file…>      riprende dall'origine i file indicati
yano team enable <team> <mcp>        accende un MCP importato
yano team rm <team>          elimina un team importato
yano setup                   prima configurazione guidata
yano env                     variabili di ~/.yano/.env: quali ci sono e chi le usa (mai i valori)
yano env init                scrive il file con tutte le variabili note, da compilare
yano env set <NOME> [--team <team>]   valore chiesto di nascosto
yano env rm <NOME> | yano env apply
yano log [progetto] | yano log <task>   diario di cosa è successo
yano scan <cartella> [--json] [--tools <file>]   scansione deterministica: segreti, dipendenze, statica
yano vault                   gestore segreti: stato, segreti e permessi (mai i valori)
yano vault init              crea la cassaforte e il token del Mac
yano vault add <nome> [--kind ssh|web|api|db|generic|totp …]  aggiunge un segreto (valore chiesto di nascosto)
yano vault mfa <servizio> totp|email|sms|push …   dichiara il secondo fattore del servizio (yano vault mfa <servizio> --clear)
yano vault use <nome> --program … --env VAR   come un generic usa il valore (mcp|exec)
yano vault import-env <NOME>  sposta una variabile da .env alla cassaforte, senza mostrarla
yano projects                cartelle che l'orchestratore può leggere (yano projects add|rm <cartella>)
yano vault list              nomi, destinazioni, usabilità e team autorizzati
yano vault edit <nome> [opzioni] [--password-stdin]   modifica destinazione o credenziale
yano vault rm <nome>         elimina
yano vault allow <team>/<agente> <segreto…|*>  concede (crea il token se manca; un segreto
                                             mcp.agentOnly va solo a team/ruolo)
yano vault deny <team>/<agente> <segreto…|*>   revoca
yano vault web <team> on|off                 concede o nega il login web
yano vault token <team>/<agente> | --host | --rotate  mostra una volta il token del container
yano vault hostkey add <host[:porta]>        host key da stdin (formato known_hosts)
yano server add <nome> [--host …] [--user …] [--auth key|password] [--key-file …] [--sudo password|nopasswd]
                             prepara il server per gli agenti: utente deploy, chiave, sudo chiuso
yano server check <nome>     riparazione e controllo ripetibili (mostra le differenze, chiede conferma)
yano import paperclip --source <segreto-ssh> [--team <team>] [--apply] [--apply-permissions]   segreti, MCP e permessi da Paperclip nella cassaforte (solo host)
yano vault audit [n]         ultime righe del registro del broker
yano approve <task> [--no] [--decide <bug>=copy|fix] [--unfreeze "motivo"]  autorizza, decide un bug, sblocca i file congelati
yano inventory <progetto|task> [--json]  inventario deterministico (exit 2 se incompleto)
yano parity <task> [--json] referto del gate di parità
yano mcp                     indirizzo e chiavi del server MCP (solo Tailscale)
yano mcp key add <nome> [--team <team>] | yano mcp key rm <nome>
yano code-mcp                server MCP stdio del grafo del codice (omni-memory, sola lettura)
yano pending [--json] [--telegram]   cosa aspetta te, con il comando da lanciare
yano supervisione [--json]           situazione dei team in una riga, con blocchi e cause (senza modello)
yano api add <segreto> <openapi.json> [--team t] | list [--team t] [--json] | search <testo> [--team t] [--limit n]   API come catalogo per gli agenti (specifica OpenAPI 3 in JSON)
yano mcptools [--json] [--since ore] modalità MCP e profili per agente, uso degli strumenti MCP (default ultime 24 ore)
yano page                    pagina di stato: accesa/spenta, indirizzo, chiavi
yano page key add <nome> | yano page key rm <nome>
yano page serve [--port N] [--host 127.0.0.1]   primo piano (QA e prove)
yano memory                  memoria degli agenti: stato, indirizzo, ricordi per namespace
yano memory list [--ns N] [--task ID] [--limit N]   cosa ha scritto yano, e cosa non è ancora salvato (indice locale, anche offline)
yano memory search "<testo>" [--ns N] [--limit N]    ricerca vera in omni-memory
yano memory retry [--task ID]                         recupera i testi persi e riscrive i ricordi in attesa
yano memory rm <id> [--ns N]                          cancella a monte (DELETE /v3/documents/<id>) e nell'indice
yano memory stats [--json]                            token e giri con e senza memoria
yano down                    ferma motore, orchestratore e broker`;

const engineFile = path.join(HOME, "run", "engine.json");
const orchFile = path.join(HOME, "run", "orchestrator.json");
const logFile = path.join(HOME, "engine.log");

// Il processo del motore, se è vivo ed è davvero il nostro.
function enginePid() {
  if (!fs.existsSync(engineFile)) return null;
  const { pid } = readJson(engineFile);
  const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return r.stdout.includes("daemon.mjs") ? pid : null;
}

// I team importati (onDemand) si accendono al primo task.
const resident = () => box.boxTeams().filter((t) => !loadTeam(t).onDemand);

async function check({ boxes = true } = {}) {
  const checks = await health.checkAll({ probe: true, boxes });
  console.log(health.report(checks));
  console.log(`${enginePid() ? "ok    " : "FERMO "} motore`);
  console.log((await import("../src/consumption.mjs")).summaryLine((await import("../src/consumption.mjs")).readState()));
  return checks;
}

// Consumi: problemi aperti (file del motore) e token per ruolo. `--check` rilegge i task da disco e
// esce con 1 se una regola scatta: si può mettere in uno script o in CI.
async function scorecardCommand(args = []) {
  const { card, table } = await import("../src/scorecard.mjs");
  const days = Number(args[args.indexOf("--days") + 1]) || 14;
  const dir = path.join(HOME, "tasks");
  let prices = {};
  try { prices = JSON.parse(fs.readFileSync(path.join(HOME, "models.json"), "utf8")).prices ?? {}; } catch { /* senza prezzi niente costo */ }
  const tasks = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return null; } }).filter(Boolean) : [];
  const recent = tasks.filter((t) => t.status !== "cancelled" && Date.now() - (Date.parse(t.createdAt ?? "") || 0) < days * 86400_000)
    .sort((x, y) => (Date.parse(x.createdAt) || 0) - (Date.parse(y.createdAt) || 0));
  const cards = recent.map((t) => card(t, { prices }));
  if (args.includes("--json")) console.log(JSON.stringify(cards, null, 2));
  else console.log(cards.length ? table(cards) : "nessun task negli ultimi giorni");
}

async function usageCommand(args = []) {
  const consumption = await import("../src/consumption.mjs");
  const { formatTokens } = await import("../src/usage.mjs");
  const days = Number(args[args.indexOf("--days") + 1]) || 7;
  const dir = path.join(HOME, "tasks");
  const tasks = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return null; } }).filter(Boolean) : [];
  const stamp = (v) => (typeof v === "number" ? v : Date.parse(v ?? "") || 0);
  const recent = args.includes("--all") ? tasks : tasks.filter((t) => t.status === "running" || (t.history ?? []).some((h) => Date.now() - stamp(h.since) < days * 86400_000));
  const lim = consumption.limits();
  const state = args.includes("--check") ? { findings: consumption.checkTasks(recent, lim, consumption.isNoCache) } : consumption.readState();
  const rows = consumption.byRole(recent);
  if (args.includes("--json")) { console.log(JSON.stringify({ limits: lim, findings: state.findings, roles: rows }, null, 2)); }
  else {
    console.log(`soglia di compattazione ${formatTokens(lim.threshold)} token · task considerati: ${recent.length} (ultimi ${args.includes("--all") ? "tutti" : days + " giorni"})`);
    console.log("\nruolo          consegne  inferenze   letti/inferenza   cache   output");
    for (const r of rows) console.log(`${r.role.padEnd(14)} ${String(r.deliveries).padStart(8)} ${String(r.usage.inferences).padStart(10)} ${formatTokens(r.avgReadPerInference).padStart(16)} ${(Math.round(r.cacheRatio * 100) + "%").padStart(7)} ${formatTokens(r.usage.output).padStart(8)}`);
    console.log(state.findings.length ? `\nPROBLEMI APERTI (${state.findings.length}):` : "\nnessun problema aperto");
    for (const f of state.findings) console.log(`  [${f.severity}] ${f.text}`);
  }
  if (args.includes("--check") && state.findings.length) process.exitCode = 1;
}

// Soglia, sessioni e cache: cosa fa yano per non far crescere il contesto (e cosa non si può misurare qui).
async function contextCommand(args = []) {
  const { probe } = parseContext(args);
  const threshold = compactTokens();
  const file = path.join(os.homedir(), ".pi", "agent", "models.json");
  const models = readModels(file);
  const compaction = compactionFor(models, threshold);
  const saved = path.join(HOME, "context.json");
  console.log(`soglia di compattazione: ${threshold} token (YANO_CONTEXT_TOKENS)`);
  if (!models.length) console.log(`modelli: nessuno in ${file} (llmProxy non è configurato qui)`);
  for (const m of models) {
    const override = compaction.modelOverrides?.[`llmproxy/${m.id}`];
    console.log(`  ${m.id}  finestra ${m.contextWindow} → compatta sopra ${effectiveThreshold(m.contextWindow, override)}${override ? ` (reserveTokens ${override.reserveTokens})` : " (default di pi)"}`);
  }
  console.log("sessioni: yano-<task>-<role>-<step>, una per passo e la stessa nei giri di correzione");
  if (probe) {
    const r = await health.checkCache({ file });
    console.log(`cache dei prompt: ${r.ok ? r.cache.line : r.detail}`);
    writeJson(saved, { at: new Date().toISOString(), probe: r.ok ? r.cache : { error: r.detail } });
    if (!r.ok) process.exitCode = 1;
    return;
  }
  const last = fs.existsSync(saved) ? readJson(saved)?.probe : null;
  console.log(`cache dei prompt: ${last?.line ?? last?.error ?? "mai provata (yano context --probe)"}`);
}

async function up({ foreground = false } = {}) {
  if (enginePid()) throw new Error("yano è già attivo (yano health per lo stato, yano down per fermarlo)");
  persist.clearStopped();
  env.migrateVault();
  herdr.prepareAgentDirs();
  // Il file ~/.yano/memory-off spegne la memoria degli agenti per questo processo e per il motore.
  if (process.env.YANO_MEMORY === undefined && fs.existsSync(path.join(os.homedir(), ".yano", "memory-off"))) process.env.YANO_MEMORY = "off";
  await applyEnv({ quiet: true });
  await health.startBroker();
  const secrets = await health.startVault();
  if (secrets.reason) console.log(`segreti: ${secrets.reason}`);
  // Anche dopo un riavvio del Mac: `yano boot` passa da qui.
  const mem = await memory.start({ log: (m) => console.log(m) });
  console.log(`memoria: ${mem.started ? "avviata" : mem.reason}`);
  for (const team of resident()) await box.ensureBox(team);
  // Le immagini dei team già usati si aggiornano adesso: dentro il motore la build fermerebbe tutto.
  for (const team of box.boxTeams()) if (loadTeam(team).onDemand && spawnSync("docker", ["container", "inspect", box.boxName(team)], { stdio: "ignore" }).status === 0) await box.buildImage(team);
  // Modelli esauriti: prima di decidere se partire si calcola il fallback (modalità degradata, ex q86).
  try {
    const fb = await applyFallback({ probe: (m) => health.probeModel(m) });
    if (fb.error) console.log(`modelli: ${fb.error}`);
    else if (fb.mode) console.log(`modelli: ${modeText(fb)}`);
    else if (fb.swaps.length) console.log(`modelli: FALLBACK ATTIVO, ${swapText(fb.swaps)} (modalità degradata)`);
  } catch (err) { console.log(`modelli: fallback non calcolato (${err.message})`); }
  // I team in container si controllano dopo: il loro gateway parte col motore.
  const checks = await check({ boxes: false });
  const vital = health.vitalFails(checks);
  if (vital.length) throw new Error("servizi essenziali guasti (vedi sopra): non avvio");
  fs.mkdirSync(path.dirname(engineFile), { recursive: true });
  // L'orchestratore riparte sempre da una tab nuova (la conversazione viene ripresa).
  if (fs.existsSync(orchFile)) { herdr.closeTab(readJson(orchFile)); fs.rmSync(orchFile); }
  const childEnv = { ...process.env, YANO_HOME: HOME, YANO_BROKER: BROKER };
  delete childEnv.NODE_ENV;
  const daemon = [path.join(ROOT, "src", "daemon.mjs")];
  const out = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, daemon, { cwd: ROOT, env: childEnv, detached: !foreground, stdio: ["ignore", out, out] });
  console.log(`yano avviato (motore in sottofondo, log: ${logFile}). In Herdr apri il workspace "yano".`);
  for (const team of resident()) {
    for (let i = 0; i < 20 && !(await health.checkGateway()).ok; i++) await new Promise((r) => setTimeout(r, 500));
    console.log(health.report(await health.checkTeam(team, 0, { probe: true })));
  }
  if (!foreground) return child.unref();
  // Sotto launchd: si resta in attesa, così un crash del motore lo fa riavviare.
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c ?? 1)));
  process.exitCode = code;
}

async function boot() {
  console.log(`${new Date().toISOString()} avvio automatico`);
  if (enginePid()) return console.log("yano is already running");
  if (persist.stoppedByUser()) return console.log("yano was stopped with yano down: not starting it (yano up)");
  await autostart.prerequisites();
  await up({ foreground: true });
}

// La sentinella (ogni minuto): riaccende ciò che è caduto, mai ciò che l'utente ha fermato.
async function watch() {
  const state = persist.status();
  if (state.boot && !enginePid() && !persist.stoppedByUser() && persist.kick()) console.log(`${new Date().toISOString()} engine down: restarting it`);
  const s = studio.status();
  if (s.wanted && !s.running) {
    console.log(`${new Date().toISOString()} Studio down: restarting it`);
    await studio.start({ port: s.port, dev: s.dev });
  }
}

async function persistCommand(action = "status") {
  if (action === "on") {
    console.log(persist.enable());
    console.log("If yano crashes it is restarted within a minute; if you stop it with yano down it stays stopped until yano up or a reboot.");
  } else if (action === "off") {
    const running = enginePid();
    const stopped = persist.disable();
    console.log("Persistence off.");
    if (running && stopped) {
      for (let i = 0; i < 20 && enginePid(); i++) await new Promise((r) => setTimeout(r, 500));
      if (!enginePid()) await up();
    }
  } else if (action === "status") {
    const s = persist.status();
    console.log(`start at boot/login: ${s.boot ? "on" : "off"}\nrestart after a crash: ${s.watch ? "on" : "off"}`);
    console.log(`engine: ${enginePid() ? "running" : "stopped"} · Studio: ${studio.status().running ? "running" : "stopped"}`);
  } else throw new Error("usage: yano persist on|off|status");
}

async function studioCommand(action = "status", ...rest) {
  const at = rest.indexOf("--port");
  const port = at >= 0 ? Number(rest[at + 1]) : undefined;
  if (at >= 0 && !(port > 0 && port < 65536)) throw new Error("--port wants a number between 1 and 65535");
  const dev = rest.includes("--dev");
  if (action === "start") {
    const s = await studio.start({ port, dev });
    console.log(`Yano Studio ${s.already ? "is already running" : "started"}: ${s.url} (pid ${s.pid}, log ${studio.LOG})`);
  } else if (action === "stop") console.log(studio.stop() ? "Yano Studio stopped" : "Yano Studio was not running (a copy started by hand is not touched)");
  else if (action === "restart") {
    const before = studio.status();
    studio.stop();
    await new Promise((r) => setTimeout(r, 1500));
    const s = await studio.start({ port: port ?? before.port, dev });
    console.log(`Yano Studio restarted: ${s.url}`);
  } else if (action === "status") {
    const s = studio.status();
    console.log(s.running ? `Yano Studio running: ${s.url} (pid ${s.pid})` : "Yano Studio is not running (yano studio start)");
  } else throw new Error("usage: yano studio start|stop|restart|status [--port N] [--dev]");
}

async function autostartCommand(action) {
  if (action === "on") {
    autostart.enable();
    console.log(`Avvio automatico attivato (dal prossimo login): ${autostart.PLIST}`);
    if (!enginePid()) console.log("Per usarlo subito: yano up");
  } else if (action === "off") {
    const running = enginePid();
    const stopped = autostart.disable();
    console.log("Avvio automatico disattivato.");
    // Se yano girava sotto launchd, si è fermato con lui: lo riavvio a mano.
    if (running && stopped) {
      for (let i = 0; i < 20 && enginePid(); i++) await new Promise((r) => setTimeout(r, 500));
      if (!enginePid()) await up();
    }
  } else console.log(fs.existsSync(autostart.PLIST) ? "avvio automatico: attivo" : "avvio automatico: non attivo");
}

// Memoria degli agenti (contratto v19, F): indice locale, ricerca vera, tetti stretti.
async function memoryCommand(...rest) {
  const { action, query, id: removeId, ns, task: onlyTask, limit, json } = parseMemory(rest);
  const tasksDir = path.join(HOME, "tasks");
  const readTasks = () =>
    (fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir).filter((f) => f.endsWith(".json")) : [])
      .flatMap((f) => { try { return [readJson(path.join(tasksDir, f))]; } catch { return []; } });
  const saveTask = (id, task) => writeJson(path.join(tasksDir, `${id}.json`), task);

  if (action === "status") {
    const p = await memory.ping();
    const rows = memory.index({ limit: 100_000 });
    const byNs = rows.reduce((m, r) => ({ ...m, [r.ns]: (m[r.ns] ?? 0) + 1 }), {});
    const count = (s) => rows.filter((r) => r.status === s).length;
    const saved = count("salvato");
    const pending = count("pending");
    const failed = count("failed");
    console.log(`memoria: ${p.ok ? "attiva" : "ferma"} (${memory.baseUrl()})${p.ok ? "" : ` — ${p.detail}`}`);
    console.log(`ricordi: ${rows.length}${rows.length ? "" : " (nessuno scritto finora)"}`);
    for (const [name, n] of Object.entries(byNs).sort()) console.log(`  ${name}: ${n}`);
    console.log(`salvati: ${saved} · in attesa: ${pending} · falliti: ${failed}`);
    // Il guasto non sparisce: si legge l'ultimo motivo sanzionato.
    const bad = rows.find((r) => r.status !== "salvato");
    if (bad) console.log(`ultimo errore: ${bad.ns} ${bad.kind ?? "-"} — ${bad.error ?? "in attesa di scrittura"}`);
    return;
  }
  if (action === "list") {
    const rows = memory.index({ ns, taskId: onlyTask, limit });
    const label = (s) => (s === "salvato" ? "salvato" : s === "failed" ? "fallito" : "in attesa");
    for (const r of rows) console.log(`${r.id ?? r.hash}  ${r.kind ?? "-"}  ${r.ns}  ${r.task}  ${r.at ?? "-"}  ${label(r.status)}${r.error ? ` (${r.error})` : ""}`);
    if (!rows.length) console.log("nessun ricordo nell'indice");
    return;
  }
  if (action === "search") {
    const q = query;
    if (!q) throw new Error('uso: yano memory search "<testo>" [--ns N] [--limit N]');
    const names = ns ? [ns] : [...new Set([...memory.index({ limit: 100_000 }).map((r) => r.ns), "utente"])];
    let found = 0;
    for (const name of names) {
      const r = await memory.search(name, q, { limit });
      if (!r.ok) {
        console.error(`memoria non disponibile: ${r.error}`);
        process.exitCode = 1;
        return;
      }
      for (const m of r.items) {
        found += 1;
        console.log(`[${m.kind ?? "?"}${m.meta?.task ? ` · ${m.meta.task}` : ""}] ${name}  ${String(m.text).replace(/\s+/g, " ").slice(0, 300)}`);
      }
    }
    if (!found) console.log("nessun ricordo trovato");
    return;
  }
  if (action === "retry") {
    const only = onlyTask;
    let recovered = 0;
    let rewritten = 0;
    let unrecoverable = 0;
    for (const task of readTasks()) {
      if (only && task.id !== only) continue;
      if (task.memory?.enabled !== true) continue;
      const r = memory.recover(task);
      recovered += r.recovered;
      unrecoverable += r.unrecoverable;
      // Riprova anche le voci che avevano esaurito i tentativi, se ora hanno un testo.
      for (const q of task.memory.queue ?? []) if (q.text) { q.attempts = 0; q.status = "pending"; delete q.error; }
      saveTask(task.id, task);
      const f = await memory.flush(task, { save: () => saveTask(task.id, task), onError: (reason) => console.error(`memoria non scritta: ${reason}`) });
      rewritten += f.written;
      saveTask(task.id, task);
    }
    console.log(`recuperati: ${recovered} · riscritti: ${rewritten} · non recuperabili: ${unrecoverable}`);
    if (unrecoverable) process.exitCode = 1;
    return;
  }
  if (action === "rm") {
    const id = removeId;
    if (!id) throw new Error("uso: yano memory rm <id> [--ns N]");
    const hits = memory.index({ ns, limit: 100_000 }).filter((r) => r.id === id || r.hash === id);
    if (!hits.length) throw new Error(`ricordo sconosciuto: ${id}`);
    const withId = hits.filter((h) => h.id);
    if (!withId.length) throw new Error(`ricordo senza id a monte: ${id} (non è salvato: usa yano memory retry)`);
    // Prima a monte: se il servizio rifiuta, in locale non cambia niente (niente falso successo).
    for (const hit of withId) {
      const r = await memory.remove({ ns: hit.ns, id: hit.id });
      if (!r.ok) {
        console.error(`non cancellato: ${r.error}`);
        process.exitCode = 1;
        return;
      }
    }
    for (const hit of hits) {
      const task = readTasks().find((t) => t.id === hit.task);
      if (!task?.memory) continue;
      task.memory.written = (task.memory.written ?? []).filter((w) => w.hash !== hit.hash);
      task.memory.queue = (task.memory.queue ?? []).filter((q) => q.hash !== hit.hash);
      if (hit.id) task.memory.deleted = [...new Set([...(task.memory.deleted ?? []), hit.id])];
      saveTask(task.id, task);
    }
    console.log(`cancellato: ${id}`);
    return;
  }
  if (action === "stats") {
    const data = memory.stats(readTasks());
    if (json) return console.log(JSON.stringify(data, null, 2));
    const line = (label, g) => `${label}: ${g.steps} passi, ${g.tokens} token medi, ${g.rounds} giri medi, ${g.chars} caratteri di memoria`;
    console.log(line("con memoria", data.on));
    console.log(line("senza memoria", data.off));
    console.log("confronto: due task uguali, uno lanciato con YANO_MEMORY=off");
    return;
  }
  if (action === "start") {
    const r = await memory.start({ log: (m) => console.log(m) });
    console.log(`memoria: ${r.started ? "avviata" : r.reason}`);
    return;
  }
  throw new Error(`azione sconosciuta: ${action} (status, list, search, retry, rm, stats, start)`);
}

async function down() {
  // Fermata voluta: la sentinella di `yano persist` non lo riaccende.
  persist.markStopped();
  const pid = enginePid();
  if (pid) process.kill(pid, "SIGTERM");
  fs.rmSync(engineFile, { force: true });
  if (fs.existsSync(orchFile)) { herdr.closeTab(readJson(orchFile)); fs.rmSync(orchFile); }
  await health.stopVault();
  spawnSync("docker", ["stop", "yano-mqtt"]);
  console.log("yano fermato. Le tab dei task in corso restano; `yano close <task>` a motore attivo le chiude.");
}

// Pulizia dei worktree dei task conclusi: `yano gc` mostra cosa toglierebbe, `yano gc --apply` lo toglie.
async function gcCommand(...args) {
  const { gcTeam, DEFAULT_KEEP_HOURS } = await import("../src/gc.mjs");
  const apply = args.includes("--apply");
  const i = args.indexOf("--keep-hours");
  const keepHours = i >= 0 ? Number(args[i + 1]) : DEFAULT_KEEP_HOURS;
  if (!Number.isFinite(keepHours) || keepHours < 0) throw new Error("--keep-hours vuole un numero di ore (0 o più)");
  const tasks = await engine({ op: "status" }, { print: false });
  for (const team of box.boxTeams()) {
    const r = await gcTeam({ team, tasks, apply, keepHours, log: console.log });
    console.log(`${team}: ${r.plan.remove.length} da togliere, ${r.plan.keep.length} restano${apply ? `, tolti ${r.removed.length}` : " (prova: aggiungi --apply)"}`);
    for (const x of r.plan.remove) console.log(`  ${x.name} (${x.status})`);
  }
}

async function engine(msg, { print = true, timeout } = {}) {
  const client = connect({ reconnectPeriod: 0 });
  try {
    await new Promise((res, rej) => { client.once("connect", res); client.once("error", rej); client.once("close", () => rej(new Error(`broker non raggiungibile (${BROKER})`))); });
    // Creare un task può richiedere la build dell'immagine del team.
    const r = await request(client, msg, timeout ?? (msg.op === "create" ? 900_000 : undefined));
    if (!r.ok) throw new Error(r.error);
    if (print) console.log(JSON.stringify(r.data, null, 2));
    return r.data;
  } finally { client.end(true); }
}

// Celeris: stato, rapporto, accensione di un uso solo sopra soglia (contratto t34, G).
async function celerisCommand(...rest) {
  const { sub, arg, file: samplesFile, days, force } = parseCeleris(rest);
  const celeris = await import("../src/celeris.mjs");
  const pct = (n) => (n == null ? "n/d" : `${(n * 100).toFixed(1)}%`);
  if (sub === "status") {
    const s = celeris.status();
    console.log(`Chiave: ${s.key ? "presente" : "assente (CELERIS_API_KEY in ~/.yano/.env)"}`);
    console.log(`Progetto: ${s.project ? "abilitato" : "spento (solo il repo di yano, o: yano celeris allow <progetto>)"}`);
    console.log(`Modalità: ${s.shadow ? "ombra (decide il motore, Celeris registra)" : "vivo"}`);
    for (const [use, u] of Object.entries(s.uses)) console.log(`  ${use.padEnd(8)} ${u.enabled ? "acceso" : "spento "} soglia ${u.threshold}`);
    console.log(`Oggi: ${s.today.calls} chiamate, ${s.today.inputTokens} token, ${s.today.usd.toFixed(6)} USD (tetto ${s.caps.callsPerDay} chiamate / ${s.caps.inputTokensPerDay} token / ${s.caps.usdPerDay} USD)`);
    if (s.fallbacks.length) console.log(`Ultimi ripieghi: ${s.fallbacks.map((f) => `${f.use}:${f.fallback}`).join(", ")}`);
    return;
  }
  if (sub === "report") {
    const rep = celeris.report(days === undefined ? {} : { days: Number(days) || 30 });
    console.log(`Ultimi ${rep.days} giorni · ${rep.price.usdPerMillionInputTokens} USD/M in ingresso (${rep.price.source})`);
    for (const [use, u] of Object.entries(rep.uses)) {
      const score = u.precision != null ? `precisione ${pct(u.precision)} richiamo ${pct(u.recall)}` : `accuratezza ${pct(u.accuracy)}`;
      console.log(`${use.padEnd(8)} casi ${u.cases} · ${score} · Brier ${u.brier == null ? "n/d" : u.brier.toFixed(3)} · ECE ${u.ece == null ? "n/d" : u.ece.toFixed(3)} · p50 ${u.p50 ?? "n/d"} ms · p95 ${u.p95 ?? "n/d"} ms · ${u.inputTokens} token · ${u.costUsd.toFixed(6)} USD · risparmio netto ${u.savingsUsd.toFixed(6)} USD · costo errore ${u.errorCostUsd == null ? "n/d" : `${u.errorCostUsd.toFixed(6)} USD`} · ${u.gate.pass ? "sopra soglia" : "sotto soglia"}${u.gate.pass ? "" : ` (${u.gate.reasons.join("; ")})`}`);
    }
    console.log(`Nota prezzo: ${rep.price.note}`);
    return;
  }
  if (sub === "on") {
    const r = celeris.activate(arg, { force });
    if (!r.ok) {
      process.exitCode = 1;
      console.log(`${arg} resta spento: ${r.reasons.join("; ")}`);
      return;
    }
    console.log(`${arg}: acceso${r.forced ? " (forzato sotto soglia, scritto nel registro)" : ""}`);
    return;
  }
  if (sub === "off") {
    celeris.deactivate(arg);
    console.log(`${arg}: spento`);
    return;
  }
  if (sub === "allow") {
    if (!arg) throw new Error("uso: yano celeris allow <progetto>");
    celeris.allow(path.resolve(arg));
    console.log(`${path.resolve(arg)}: abilitato per Celeris`);
    return;
  }
  if (sub === "eval") {
    if (!arg) throw new Error("uso: yano celeris eval <uso> <campioni.jsonl>");
    const file = samplesFile;
    if (!file) throw new Error("uso: yano celeris eval <uso> <campioni.jsonl>");
    const samples = fs.readFileSync(path.resolve(file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    if (!samples.length || samples.some((s) => typeof s.state !== "string" || s.label === undefined)) throw new Error("ogni riga deve avere state (testo) e label (etichetta vera)");
    const results = await celeris.evaluate(arg, samples, { project: process.cwd() });
    const rep = celeris.report().uses[arg];
    const scored = rep.precision != null ? `precisione ${pct(rep.precision)} richiamo ${pct(rep.recall)}` : `accuratezza ${pct(rep.accuracy)}`;
    console.log(`valutati ${results.length} campioni per ${arg}: ${results.filter((r) => r.fallback === null).length} decisioni, ${results.filter((r) => r.fallback).length} ripieghi`);
    console.log(`${arg}: casi ${rep.cases} · ${scored} · ${rep.gate.pass ? "sopra soglia" : `sotto soglia (${rep.gate.reasons.join("; ")})`}`);
    return;
  }
  if (sub === "clear") {
    console.log(`registro del giorno azzerato (${celeris.clear()} righe di altri giorni restano)`);
    return;
  }
  throw new Error("uso: yano celeris [status|report [--giorni N]|on <uso> [--force]|off <uso>|allow <progetto>|eval <uso> <campioni.jsonl>|clear]");
}

// L'aggiornamento del motore: cosa è in sospeso e come riprovare (contratto v14, D4).
async function updateCommand(...rest) {
  const [action = "status"] = rest;
  if (!enginePid()) throw new Error("il motore non è attivo (yano up)");
  if (action === "retry") {
    const r = await engine({ op: "selfUpdate", action: "retry" }, { print: false });
    console.log(`aggiornamento riprogrammato: fase ${r.phase} — la coda riparte da sola quando la suite passa`);
    return;
  }
  if (action !== "status") throw new Error("uso: yano update [status|retry]");
  // I tre servizi, col commit che eseguono: un gestore segreti vecchio si vede qui (contratto v24, F).
  const services = async () => {
    console.log("servizi:");
    console.log(health.report(await health.checkServices()));
  };
  const s = await engine({ op: "selfUpdate", action: "status" }, { print: false });
  const sha = (v) => String(v ?? "").slice(0, 7);
  if (s.phase === "idle") {
    console.log(`nessun aggiornamento in sospeso (HEAD ${sha(s.head)})`);
    if (s.lastGood) console.log(`ultima versione buona: ${sha(s.lastGood.commit)} (${s.lastGood.at})`);
    await services();
    return;
  }
  console.log(`aggiornamento di yano: ${s.phase}${s.reason ? ` — ${s.reason}` : ""}`);
  if (s.taskId) console.log(`task che l'ha innescato: ${s.taskId}`);
  if (s.commit) console.log(`commit da attivare: ${sha(s.commit)}${s.from ? ` (da ${sha(s.from)})` : ""}`);
  if (s.files?.length) console.log(`file che cambiano il motore: ${s.files.join(", ")}`);
  if (s.images) console.log("immagini dei team da ricostruire: sì");
  console.log(`tentativi di rollback: ${s.attempts}`);
  if (s.lastGood) console.log(`ultima versione buona: ${sha(s.lastGood.commit)} (${s.lastGood.at})`);
  console.log(`HEAD attuale di ${s.root}: ${sha(s.head)}`);
  if (s.phase === "tests_failed" || s.phase === "broken") console.log("per riprovare dopo aver corretto: yano update retry");
  await services();
}

// La coda: umile tabella, una riga per voce, nell'ordine degli id.
async function whatsappCommand(...args) {
  const [action = "status", ...more] = args;
  // Gli stessi flag dichiarati in SPECS.whatsapp (la guardia di test/cli-args.test.mjs li confronta
  // con la riga di USAGE). `splitArgs` conserva i trattini: le chiavi sono `--phone`, `--by`, …
  const { values: flags, positional: rest } = splitArgs(more, SPECS.whatsapp);
  const need = (value, usage) => {
    if (value === undefined || value === true || value === "") throw new Error(`uso: ${usage}`);
    return value;
  };
  if (action === "setup") {
    const project = need(rest[0], "yano whatsapp setup <progetto> --channel evolution|cloud --secret <nome> [--base-url url]");
    const r = await whatsapp.setup(project, {
      channel: flags["--channel"], secret: flags["--secret"], baseUrl: flags["--base-url"], instance: flags["--instance"],
      phoneNumberId: flags["--phone-number-id"], interval: flags["--interval"], cap: flags["--cap"],
    });
    return console.log(r.line);
  }
  if (action === "status") {
    const lines = whatsapp.status(rest[0]);
    if (!lines.length) return console.log("WhatsApp non configurato (yano whatsapp setup <progetto> --channel evolution --secret <nome>)");
    for (const line of lines) console.log(line);
    return;
  }
  if (action === "list") {
    const lines = whatsapp.list(rest[0], { all: !!flags["--all"] });
    if (!lines.length) return console.log("la coda WhatsApp è vuota");
    for (const line of lines) console.log(line);
    return;
  }
  if (action === "consent") {
    const project = need(rest[0], 'yano whatsapp consent <progetto> --phone +39… --source "<come>"');
    const r = await whatsapp.consent(project, need(flags["--phone"], `yano whatsapp consent <progetto> --phone +39… --source "<come>"`), { name: flags["--name"], source: flags["--source"] });
    return console.log(r.line);
  }
  if (action === "optout") {
    const project = need(rest[0], "yano whatsapp optout <progetto> --phone +39…");
    const r = await whatsapp.optout(project, need(flags["--phone"], "yano whatsapp optout <progetto> --phone +39…"));
    return console.log(r.line);
  }
  if (action === "send") {
    const project = need(rest[0], 'yano whatsapp send <progetto> --to +39… --text "…"');
    const r = await whatsapp.enqueue(project, {
      to: need(flags["--to"], 'yano whatsapp send <progetto> --to +39… --text "…"'),
      text: need(flags["--text"], 'yano whatsapp send <progetto> --to +39… --text "…"'),
      key: flags["--key"],
    });
    return console.log(r.line);
  }
  if (action === "approve") {
    const project = need(rest[0], 'yano whatsapp approve <progetto> <id|--all> --by "<chi>" [--code 123456]');
    const target = flags["--all"] ? "--all" : need(rest[1], 'yano whatsapp approve <progetto> <id|--all> --by "<chi>" [--code 123456]');
    // Il codice parte SOLO su Telegram: la consegna è `notify.send`, mai stdout, log o audit.
    const r = await whatsapp.approve(project, target, { by: need(flags["--by"], 'serve --by "<chi>"'), code: flags["--code"] }, { deliver: notify.send });
    return console.log(r.line);
  }
  if (action === "cancel") {
    const project = need(rest[0], "yano whatsapp cancel <progetto> <id>");
    const r = await whatsapp.cancel(project, need(rest[1], "yano whatsapp cancel <progetto> <id>"));
    return console.log(r.line);
  }
  if (action === "off") {
    const project = need(rest[0], "yano whatsapp off <progetto>");
    return console.log(whatsapp.off(project).line);
  }
  throw new Error("uso: yano whatsapp setup|status|list|consent|optout|send|approve|cancel|off");
}

async function chatCommand(...rest) {
  const p = parseChat(rest);
  if (p.action === "send") return engine({ op: "request", text: p.text });
  // Il timeout del bus (60s) non deve anticipare un'attesa vicina al tetto.
  const messages = await engine({ op: "replies", after: p.after, wait: p.wait }, { print: false, timeout: (p.wait + 5) * 1000 });
  if (p.json) return console.log(JSON.stringify(messages, null, 2));
  if (messages.length) console.log(messages.map((m) => `#${m.seq} ${m.at}\n${m.text}`).join("\n\n"));
}

async function queueCommand(...rest) {
  const all = rest.includes("--all");
  const [action = "list", ...more] = rest.filter((a) => a !== "--all");
  if (action === "list") {
    const { max, items, update, blocked } = await engine({ op: "queue", action: "list" }, { print: false });
    console.log(`massimo ${max} task alla volta`);
    // Un aggiornamento in sospeso ferma la coda: la riga dice perché e cosa fare (v14, D2).
    if (update) console.log(`aggiornamento di yano: ${update.phase}${update.reason ? ` — ${update.reason}` : ""} (yano update)`);
    // Coda ferma per un guasto d'ambiente: il motivo intero, multi-riga, e cosa succede (v27, E).
    if (blocked) {
      console.log(`coda ferma: ${blocked.reason}`);
      console.log("le voci restano in attesa; si riprova da sola quando il controllo torna ok");
    }
    if (!items.length) return console.log("la coda è vuota");
    // Le concluse di solito non interessano: si nascondono e la riga finale dice quante sono e come vederle.
    const { lines, concluded } = queueFile.listing(items, { all });
    for (const line of lines) console.log(line);
    if (!all && concluded) console.log(`${concluded} concluse: yano queue list --all`);
    return;
  }
  if (action === "add") {
    const { project, title, brief, team, playbook, after, needsUser, parallel, design: choice, development, replaces } = parseQueueAdd(more);
    const { item } = await engine({ op: "queue", action: "add", project: project === "-" ? "-" : path.resolve(project), title, description: brief, team, playbook, after, needsUser, parallel, ...(choice ? { design: choice } : {}), ...(development ? { development } : {}), ...(replaces ? { replaces } : {}) }, { print: false });
    console.log(`${item.id}: in coda (${item.status})`);
    return;
  }
  if (action === "remove") {
    if (!more[0]) throw new Error("uso: yano queue remove <id>");
    const { removed } = await engine({ op: "queue", action: "remove", id: more[0] }, { print: false });
    console.log(`${removed}: tolta dalla coda`);
    return;
  }
  if (action === "after") {
    if (!more[0] || !more[1]) throw new Error("uso: yano queue after <id> <qN,qN | ->");
    const after = more[1] === "-" ? [] : more[1].split(",").map((s) => s.trim()).filter(Boolean);
    const { item } = await engine({ op: "queue", action: "after", id: more[0], after }, { print: false });
    console.log(`${item.id}: dopo ${item.after.join(", ") || "niente"} (${item.status})`);
    return;
  }
  if (action === "start") {
    if (!more[0]) throw new Error("uso: yano queue start <id>");
    const { item } = await engine({ op: "queue", action: "start", id: more[0] }, { print: false });
    console.log(`${item.id}: rilasciata (${item.status})`);
    return;
  }
  if (action === "max") {
    const { max } = await engine({ op: "queue", action: "max", ...(more[0] === undefined ? {} : { value: more[0] }) }, { print: false });
    console.log(`massimo ${max} task alla volta`);
    return;
  }
  throw new Error("uso: yano queue [list] | add | remove <id> | start <id> | max [n]");
}

// t151: grant/answer passano dal motore (MQTT request); broker assente = errore su stderr, exit 1.
async function daemonCall(op, payload = {}) {
  return engine({ op, ...payload }, { print: false });
}

// Limiti e parallelismo (t146): soglie + tre tetti e politica di sovrapposizione, con descrizione per campo.
async function limitsCommand(...rest) {
  const parsed = parseLimits(rest.length ? rest : ["show"]);
  const { json, action } = parsed;
  if (action === "show") {
    const shown = limitsShow();
    if (json) return console.log(JSON.stringify(shown, null, 2));
    for (const name of Object.keys(shown.fields)) {
      const f = shown.fields[name];
      console.log(`${name}: ${shown.effective[name]} ${f.unit} — ${f.description}`);
      console.log(`  effetto: ${f.effect}`);
    }
    for (const name of PARALLEL_FIELDS) {
      const p = shown.parallel[name];
      console.log(`${name}: ${p.value} — ${p.description}`);
      console.log(`  effetto: ${p.field.effect}`);
    }
    const pol = shown.parallel.overlapPolicy;
    console.log(`overlapPolicy: ${pol.value} — ${pol.description}`);
    for (const v of pol.values) console.log(`  ${v.id}: ${v.description}`);
    return;
  }
  if (action === "set") {
    const { field, value } = parsed;
    limitsShow();
    if (PARALLEL_FIELDS.includes(field) || field === "overlapPolicy") {
      if (field !== "overlapPolicy" && !Number.isSafeInteger(value)) throw new Error(`valore non valido per ${field}: serve un intero tra ${PARALLEL_RANGES[field][0]} e ${PARALLEL_RANGES[field][1]}`);
      setParallelLimit(field, value);
      console.log(json ? JSON.stringify({ field, value: limitsShow().parallel[field].value }, null, 2) : `${field}: ${limitsShow().parallel[field].value}`);
      return;
    }
    const opts = {};
    if (parsed.level !== undefined) opts.level = parsed.level;
    if (parsed.round !== undefined) opts.round = parsed.round;
    if (parsed.role !== undefined) opts.role = parsed.role;
    if (parsed.team !== undefined) opts.team = parsed.team;
    setLimit(field, value, opts);
    console.log(json ? JSON.stringify({ field, value, ...opts }, null, 2) : `${field}: ${value}`);
    return;
  }
  if (action === "grant") {
    const { taskId, field, level, role, to, amount, why, closeTask } = parsed;
    const data = await daemonCall("limitsGrant", { taskId, ...(role !== undefined ? { role } : {}), level, field, ...(to !== undefined ? { to } : {}), ...(amount !== undefined ? { amount } : {}), why, closeTask: closeTask === true });
    if (typeof data !== "object" || !data || !Object.keys(data).length) throw new Error("risposta vuota dal motore per limitsGrant: nessuna conferma");
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (action === "answer") {
    const { taskId, answerAction, field, proposalId, role, to, amount, why, closeTask } = parsed;
    const payload = { taskId, action: answerAction };
    if (proposalId !== undefined) payload.proposalId = proposalId;
    if (answerAction === "grant") {
      if (field !== undefined) payload.field = field;
      if (role !== undefined) payload.role = role;
      if (to !== undefined) payload.to = to;
      if (amount !== undefined) payload.amount = amount;
      if (why !== undefined) payload.why = why;
      if (closeTask) payload.closeTask = true;
    }
    const data = await daemonCall("limitsAnswer", payload);
    if (typeof data !== "object" || !data || !Object.keys(data).length) throw new Error("risposta vuota dal motore per limitsAnswer: nessuna conferma");
    console.log(JSON.stringify(data, null, 2));
    return;
  }
}

// L'analista giornaliero (contratto v20, D): status, stats, proposals e report leggono i file e
// funzionano a motore spento; tutto il resto passa da ops.analyst (un solo scrittore: il motore).
async function analystCommand(...rest) {
  const [action = "status", ...more] = rest;
  const when = (iso) => new Date(iso).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "short" });
  if (action === "status") {
    const cfg = analyst.loadConfig();
    const next = analyst.nextAt(cfg);
    const spend = analyst.spendOf(cfg);
    console.log(`analista: ${cfg.enabled ? "acceso" : "spento"}, alle ${cfg.at}${next ? ` — prossima: ${Date.parse(next) <= Date.now() ? "adesso" : when(next)}` : ""}`);
    console.log(`spesa di oggi: ${spend.input + spend.output} token (${spend.input} in / ${spend.output} out), tetto ${cfg.caps.tokensPerDay}`);
    console.log(`ultima analisi: ${cfg.lastRun ? when(cfg.lastRun) : "mai"}${cfg.lastDay ? ` (giorno ${cfg.lastDay})` : ""}`);
    const open = analyst.loadProposals().items.filter((i) => ["hypothesis", "running", "proposed", "accepted", "postponed"].includes(i.status));
    console.log(open.length ? open.map((i) => `  ${i.id}  ${i.status.padEnd(10)} ${i.title}`).join("\n") : "  nessuna proposta aperta");
    return;
  }
  if (action === "stats") {
    const { day = analyst.dayBefore() } = parseAnalystStats(more);
    console.log(JSON.stringify(analyst.stats(analyst.readTasks(), { ...analyst.windowOf(day), day, queue: queueFile.load().items }), null, 2));
    return;
  }
  if (action === "proposals") {
    const items = analyst.loadProposals().items;
    console.log(items.length
      ? items.map((i) => `${i.id}  ${i.status.padEnd(10)} ${i.title}${i.numbers ? `  (token ${i.numbers.delta?.value ?? 0}%)` : ""}${i.needsApproval?.length ? `  — serve il tuo ok: ${i.needsApproval.join(", ")}` : ""}`).join("\n")
      : "nessuna proposta");
    return;
  }
  if (action === "report") {
    const day = more[0] ?? analyst.dayBefore();
    const file = analyst.reportFile(day);
    if (!fs.existsSync(file)) throw new Error(`nessun rapporto per ${day}`);
    console.log(fs.readFileSync(file, "utf8"));
    return;
  }
  if (action === "web" && !more.length) {
    const web = analyst.loadConfig().web ?? {};
    return console.log(Object.keys(web).length ? Object.entries(web).map(([n, d]) => `${n}  ${d?.url ?? ""}`).join("\n") : "nessuna ricerca web (yano analyst web <nome> <url>)");
  }
  // Le azioni che scrivono passano dal motore: senza motore l'errore è chiaro (contratto v20, D).
  if (!enginePid()) throw new Error("il motore non è attivo (yano up)");
  if (action === "run") {
    const r = await engine({ op: "analyst", action: "run" }, { print: false });
    if (!r.ran) return console.log(`analisi non eseguita: ${r.reason ?? "niente da fare"}`);
    console.log(`analisi del ${r.day}: ${r.proposals.length} proposte, ${r.news} novità, ${r.sent ? "messaggio inviato" : "silenzio"} (costo ${r.cost.input} in / ${r.cost.output} out)`);
    return;
  }
  if (["accept", "reject", "postpone"].includes(action)) {
    if (!more[0]) throw new Error(`uso: yano analyst ${action} p<n> [nota]`);
    const r = await engine({ op: "analyst", action: "answer", id: more[0], verdict: action, note: more.slice(1).join(" ") }, { print: false });
    console.log(analyst.answerText(r));
    return;
  }
  if (action === "at") {
    const r = await engine({ op: "analyst", action: "at", value: more[0] }, { print: false });
    console.log(`analisi alle ${r.at} — prossima: ${when(r.next)}`);
    return;
  }
  if (action === "on" || action === "off") {
    const { enabled } = await engine({ op: "analyst", action: "enabled", value: action === "on" }, { print: false });
    console.log(enabled ? "analisi giornaliera accesa" : "analisi giornaliera spenta");
    return;
  }
  if (action === "budget") {
    const { caps } = await engine({ op: "analyst", action: "budget", ...(more[0] === undefined ? {} : { value: Number(more[0]) }) }, { print: false });
    console.log(`tetto di token al giorno: ${caps.tokensPerDay}`);
    return;
  }
  if (action === "web") {
    const def = more[0] && more[1] ? { url: more[1] } : undefined;
    const r = await engine({ op: "analyst", action: "web", name: more[0], ...(more[0] === "off" ? {} : { def }) }, { print: false });
    const names = Object.keys(r.web ?? {});
    console.log(names.length ? names.map((n) => `${n}  ${r.web[n]?.url ?? ""}`).join("\n") : "nessuna ricerca web (yano analyst web <nome> <url>)");
    return;
  }
  throw new Error("uso: yano analyst [status] | run | stats [--date AAAA-MM-GG] | proposals | accept|reject|postpone p<n> | at \"HH:MM\" | on | off | budget [n] | web [nome url|off] | report [AAAA-MM-GG]");
}

function cli(sub, team = "dev", role, command, note) {
  if (sub === "add") {
    const t = loadTeam(team);
    if (!t.agents[role]) throw new Error(`ruolo sconosciuto: ${role}`);
    if (!command || !note) throw new Error("uso: yano cli add <team> <ruolo> <comando> \"a cosa serve\"");
    (t.agents[role].cli ??= {})[command] = note;
    writeJson(path.join(teamDir(team), "team.json"), t);
    console.log(`${command} aggiunta a ${team}/${role}${has(command) ? "" : " (attenzione: non è installata)"}. Vale per i nuovi task.`);
  } else for (const [r, a] of Object.entries(loadTeam(team).agents)) console.log(`${r}: ${Object.keys(a.cli ?? {}).join(", ")}`);
}

// Livelli (contratto v32): uno sguardo ai modelli risolti, o un cambio che o passa tutto o non scrive.
async function modelCommand(sub, ...rest) {
  if (sub === "set") {
    const message = await setModel(rest, { listModels: health.listModels, probeModel: health.probeModel });
    console.log(`${message}. Vale per i nuovi task.`);
    if (rest[0] === "orchestrator") console.log("l'orchestratore rilegge il livello all'avvio: yano down e up.");
    return;
  }
  // I modelli dei controlli di un task già esistente (v38): il cambio globale non li tocca.
  if (sub === "task") {
    const { taskId, role, control, model } = parseModelTask(rest);
    const r = await engine({ op: "modelTask", taskId, ...(control !== undefined ? { model: control } : role ? { role, model } : {}) });
    if (r.changed?.length) console.log(`cambiati: ${r.changed.join(", ")} (solo questo task)`);
    console.log(`task ${r.taskId} (${r.state}): chi ha lavorato ${r.authors.map((a) => `${a.model} [${a.steps.join(", ")}]`).join("; ") || "(nessuno)"}`);
    for (const c of r.controls) console.log(`  ${c.role.padEnd(12)}${c.kind.padEnd(7)}${c.model ?? "(nessuno)"}  controlla ${c.checks.join(", ") || "(niente)"}${c.conflicts.length ? `  CONFLITTO: ${c.conflicts.join(", ")}` : ""}`);
    console.log(`indipendente: ${r.independent ? "sì" : "no"}`);
    console.log(`candidati: ${r.candidates.map((c) => `${c.model} (${c.per.join(", ")})`).join("; ") || "(nessuno)"}`);
    if (r.restart?.length) console.log(`al prossimo dispatch: ${r.restart.map((x) => `${x.role} su ${x.step}`).join(", ")} — poi yano retry ${r.taskId}`);
    return;
  }
  const levels = loadLevels();
  console.log(`livelli: ${fs.existsSync(levelsFile) ? levelsFile : "valori di partenza, nessun file"}`);
  const active = readActive();
  if (active && active.base === levelsHash()) console.log(`  FALLBACK ATTIVO dal ${active.since}: ${active.swaps.map((x) => `${x.level} ${x.from} → ${x.to}`).join("; ")} (si torna da solo quando i modelli rispondono)`);
  console.log(`  ${"orchestrator".padEnd(13)}${levels.orchestrator}`);
  console.log(`  ${"manager".padEnd(13)}${levels.manager}`);
  console.log(`  ${"workers".padEnd(13)}${levels.workers[0] ?? "-"} (controllori), ${levels.workers.slice(1).join(", ") || "-"} (autori)`);
  console.log(`  ${"advisor".padEnd(13)}${levels.advisor}`);
  for (const t of listTeams()) {
    console.log(`team ${t.name}:`);
    const resolved = new Map();
    for (const name of t.playbooks ?? [t.playbook]) {
      const playbook = loadPlaybook(name, t.name);
      let view;
      try {
        view = resolveTeam(t, playbook, levels);
      } catch (err) {
        console.log(`  ATTENZIONE ${err.message}`);
        continue;
      }
      for (const [role, a] of Object.entries(view.agents)) {
        const declared = t.agents[role] ?? {};
        resolved.set(role, [a.model, declared.model ? "esplicito" : declared.level ?? (role === playbook.escalateTo ? "manager" : "worker")]);
      }
      resolved.set("advisor", [view.advisor?.model ?? "(spento)", t.advisor?.model ? "esplicito" : "livello"]);
    }
    for (const [role, [model, how]] of resolved) console.log(`  ${role.padEnd(13)}${how.padEnd(10)}${model}`);
    for (const e of teamRuleErrors(t)) console.log(`  ATTENZIONE ${e}`);
  }
  console.log(`\ndisponibili su llmProxy:\n  ${(await health.listModels()).join("\n  ")}`);
}

const sourcesFile = path.join(HOME, "sources.json");
// Chiede le variabili che il team usa e che non sono già nel .env.
async function askVariables(name) {
  const missing = env.teamVariables(loadTeam(name)).filter((v) => !env.read()[v.name] && !env.CORE.some((c) => c.name === v.name));
  if (!missing.length) return;
  if (!process.stdin.isTTY) return console.log(`    variabili da impostare: ${missing.map((v) => `yano env set ${v.name}`).join("; ")}`);
  console.log(`    Variabili di ${name} (Invio = salta; restano in ${env.file}):`);
  for (const v of missing) {
    const secret = v.secret ?? /KEY|TOKEN|SECRET|PASS|PWD/.test(v.name);
    const answer = await ask(`    ${v.name}${v.required ? " (necessaria)" : ""}${v.description ? ` — ${v.description}` : ""}${v.example ? ` es. ${v.example}` : ""}: `, { secret });
    if (answer) env.set(v.name, answer);
    else if (v.required) console.log(`    manca ${v.name}: yano env set ${v.name}`);
  }
}

async function teamCommand(sub, ...rest) {
  const lastSource = fs.existsSync(sourcesFile) ? readJson(sourcesFile).last : undefined;
  const where = (name) => (teamDir(name).startsWith(OUTSIDE_TEAMS + path.sep) ? "~/yano-work/teams" : "repo");
  if (!sub) {
    for (const t of listTeams()) console.log(`${t.name.padEnd(32)} ${Object.keys(t.agents).length} agenti${t.onDemand ? ", su richiesta" : ""}${t.origin ? ", importato" : ""} — ${where(t.name)}\n    playbook: ${(t.playbooks ?? [t.playbook]).join(", ")}`);
    return;
  }
  if (sub === "pack") {
    if (!rest[0]) throw new Error("uso: yano team pack <cartella> [file]");
    console.log(`creato: ${packFile.pack(rest[0], rest[1])}`);
  } else if (sub === "list") {
    const source = rest[0] ?? lastSource;
    if (!source) throw new Error("uso: yano team list <cartella o pacchetto>");
    const have = new Set(listTeams().map((t) => t.origin?.pack ?? t.name));
    for (const p of teams.readSource(source)) console.log(`${have.has(p.name) ? "✓" : " "} ${p.name.padEnd(32)} ${p.kind === "yano-agent" ? " 1 agente" : `${String(p.agents).padStart(2)} agenti`}  ${p.description.slice(0, 90)}`);
    writeJson(sourcesFile, { last: path.resolve(source) });
  } else if (sub === "import") {
    const names = [];
    let all = false;
    let as;
    let into;
    let build = true;
    let yes = false;
    let check = false;
    let outside = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--all") all = true;
      else if (rest[i] === "--as" && rest[i + 1]) as = rest[++i];
      else if (rest[i] === "--into" && rest[i + 1]) into = rest[++i];
      else if (rest[i] === "--no-build") build = false;
      else if (rest[i] === "--yes") yes = true;
      else if (rest[i] === "--check") check = true;
      else if (rest[i] === "--outside") outside = true;
      else names.push(rest[i]);
    }
    const source = names[0] && fs.existsSync(names[0]) ? names.shift() : lastSource;
    if (!source) throw new Error("uso: yano team import <sorgente> [nome…] [--all]");
    if (into && outside) throw new Error("--into e --outside si escludono: --into aggiunge un agente a un team, --outside installa un team fuori dalla repo");
    const found = teams.readSource(source);
    writeJson(sourcesFile, { last: path.resolve(source) });
    if (found.length === 1 && found[0].kind === "yano-agent") {
      if (outside) throw new Error("per un agente serve --into <team>");
      const pkg = readJson(found[0].dir);
      // Prima si valida e si mostra cosa porterebbe nel team: MCP, pacchetti, variabili, estensioni.
      const plan = teams.importAgent(pkg, { into, check: true });
      console.log(teams.describeAgent(pkg));
      if (check) {
        console.log(plan.plan);
        return;
      }
      if (!yes) {
        if (!process.stdin.isTTY) throw new Error("conferma necessaria: aggiungi --yes");
        if (!/^s/i.test(await ask("Installo? [s/N] "))) throw new Error("annullato");
      }
      const r = teams.importAgent(pkg, { into });
      console.log(`aggiunto ${r.role} a ${into} (${r.files.length} file)`);
      for (const v of r.variables) console.log(`    nuova variabile: yano env set ${v}`);
      await askVariables(into);
      if (build) {
        try {
          await box.buildImage(into);
        } catch (err) {
          console.log(`    ${err.message} (riprova con: yano build ${into})`);
          process.exitCode = 1;
        }
      }
      return;
    }
    if (into) throw new Error("--into vale per un agente: per un team usa yano team import <file>");
    if (check) {
      for (const p of found) console.log(`piano: team ${p.name} (${p.agents} agenti) (niente scritto)`);
      return;
    }
    let wanted = found;
    if (names.length) {
      wanted = names.map((n) => {
        const p = found.find((x) => x.name === n) ?? (found.filter((x) => x.name.endsWith(`-${n}`)).length === 1 ? found.find((x) => x.name.endsWith(`-${n}`)) : undefined);
        if (!p) throw new Error(`in ${source} non c'è "${n}" (yano team list)`);
        return p;
      });
    } else if (!all && found.length > 1) throw new Error(`la sorgente ha ${found.length} team: indica quali, oppure --all (yano team list)`);
    if (as && wanted.length > 1) throw new Error("--as vale per un team solo");
    const have = new Set(listTeams().map((t) => t.name));
    const hadBoxes = box.boxTeams().length > 0;
    for (const p of wanted) {
      if (all && have.has(p.name)) {
        console.log(`${p.name}: già installato`);
        continue;
      }
      try {
        // Un file arriva da fuori: prima si mostra cosa installa.
        if (p.kind === "yano-file" && !yes) {
          console.log(teams.describe(p));
          if (!process.stdin.isTTY) throw new Error("conferma necessaria: aggiungi --yes");
          if (!/^s/i.test(await ask("Installo? [s/N] "))) throw new Error("annullato");
        }
        const r = teams.importTeam(p, { as, outside });
        console.log(`${r.name}: importato (${r.agents.length} agenti, ${r.playbooks.length} playbook)`);
        for (const n of r.notes) console.log(`    ${n}`);
        if (p.kind !== "paperclip") await askVariables(r.name);
        if (build) {
          try {
            await box.buildImage(r.name);
          } catch (err) {
            console.log(`    ${err.message} (riprova con: yano build ${r.name})`);
            process.exitCode = 1;
          }
        }
      } catch (err) {
        if (wanted.length === 1) throw err;
        console.log(`${p.name}: non importato: ${err.message}`);
        process.exitCode = 1;
      }
    }
    if (!hadBoxes && enginePid()) console.log("Riavvia yano (yano down e up).");
    else console.log("Il container di un team importato si accende al suo primo task.");
  } else if (sub === "diff") {
    const r = teams.diffTeam(rest[0]);
    console.log(`${rest[0]}: importato il ${r.importedAt.slice(0, 10)} da ${r.source}${r.available ? "" : " (non più disponibile)"}`);
    for (const c of r.changes) console.log(`  ${c.change.padEnd(9)} ${c.file}`);
    if (!r.changes.length) console.log("  nessuna differenza");
    else console.log("  tuo = modificato da te; origine = cambiato nella sorgente (yano team update); entrambi = da guardare");
  } else if (sub === "update") {
    if (rest.length < 2) throw new Error("uso: yano team update <team> <file…> (i nomi li mostra yano team diff)");
    teams.updateTeam(rest[0], rest.slice(1));
    console.log(`${rest[0]}: aggiornati ${rest.slice(1).join(", ")}. Vale per i nuovi task.`);
  } else if (sub === "enable") {
    if (!rest[1]) throw new Error("uso: yano team enable <team> <mcp>");
    console.log(`${rest[1]} acceso per: ${teams.enableMcp(rest[0], rest[1], env.envFor).join(", ")}`);
  } else if (sub === "rm") {
    const was = existsTeam(rest[0]) ? teamDir(rest[0]) : "";
    teams.removeTeam(rest[0]);
    spawnSync("docker", ["rm", "-f", box.boxName(rest[0])], { stdio: "ignore" });
    console.log(`team ${rest[0]} eliminato (${was.startsWith(OUTSIDE_TEAMS + path.sep) ? "fuori dalla repo" : "repo"}; i volumi Docker con il suo lavoro restano)`);
  } else throw new Error("uso: yano team [list|import|diff|update|enable|rm]");
}

// --- App e ambienti (contratto t67): sviluppo, staging, production ---
const parseOpts = (list) => {
  const out = { _: [] };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === "--live") out.live = true;
    else if (a === "--no-live") out.live = false;
    else if (["--config", "--label", "--note", "--to", "--without", "--with"].includes(a) && list[i + 1] !== undefined) out[a.slice(2)] = list[++i];
    else if (a.startsWith("--")) throw new Error(`opzione non valida: ${a}`);
    else out._.push(a);
  }
  return out;
};

const appServers = () => vault.list().filter((s) => s.kind === "ssh").map((s) => s.name);

// Ogni app passa dal controllo dei server, come `yano server check`: senza, il task non nasce (t67, 4).
const checkAppServers = async (config) => {
  for (const where of ["staging", "production"]) {
    const server = config?.[where]?.server;
    if (!server) continue;
    const check = await vault.checkServer(server).catch((e) => ({ ok: false, reason: e.message }));
    if (!check.ok) throw new Error(`server ${server} (${where}): ${check.reason ?? "yano server check non passa"}`);
  }
};

async function appCommand(sub = "list", name, ...rest) {
  const opts = parseOpts(rest);
  const state = appsApi.load();
  if (sub === "list") {
    if (!Object.keys(state.apps).length) return console.log("nessuna app: yano app add <nome> <progetto> --config <file.json>");
    for (const [n, app] of Object.entries(state.apps)) console.log(`${n}: ${app.project} (staging ${app.staging?.server}, production ${app.production?.server}${app.production?.live ? ", live" : ""})`);
    return;
  }
  if (sub !== "add" && sub !== "env") throw new Error("uso: yano app list|add|env");
  if (!name) throw new Error(`uso: yano app ${sub} <nome> …`);
  if (sub === "add") {
    if (!opts._[0]) throw new Error("serve il percorso del progetto: yano app add <nome> <progetto> --config <file.json>");
    if (!opts.config) throw new Error("serve --config <file.json> con la configurazione degli ambienti (vedi docs/api-contract.md §A)");
    const config = JSON.parse(fs.readFileSync(opts.config, "utf8"));
    config.project = path.resolve(opts._[0]);
    const errors = appsApi.validate(name, config, { servers: appServers(), state });
    if (errors.length) throw new Error(errors.join("\n"));
    await checkAppServers(config);
    state.apps[name] = config;
    appsApi.save(state);
    console.log(`app ${name}: ${config.project} (staging ${config.staging.server}, production ${config.production.server})`);
    return;
  }
  const app = state.apps[name];
  if (!app) throw new Error(`app sconosciuta: ${name}`);
  if (opts.without || opts.with) {
    const env = String(opts.without ?? opts.with);
    if (env === "development") throw new Error("development cannot be removed: it is the working copy of each task");
    if (!appsApi.OPTIONAL_ENVS.includes(env)) throw new Error(`unknown environment: ${env} (${appsApi.OPTIONAL_ENVS.join(", ")})`);
    const disabled = new Set(app.disabled ?? []);
    if (opts.without) disabled.add(env);
    else disabled.delete(env);
    app.disabled = [...disabled];
    const errors = appsApi.validate(name, app, { servers: appServers(), state });
    if (errors.length) throw new Error(errors.join("\n"));
    appsApi.save(state);
    console.log(`app ${name}: environments are now ${appsApi.enabledEnvs(app).join(", ")} (applies to new tasks)`);
    if (disabled.has("staging")) console.log("Without staging yano releases nothing automatically: production only receives what was tried in staging. Tasks are merged and wait for yano ok.");
    else if (disabled.has("production")) console.log("Without production the release stops in staging: check it there, then yano ok <task>.");
    return;
  }
  if (opts.live === undefined) throw new Error(`app ${name}: environments ${appsApi.enabledEnvs(app).join(", ")}. Change them with --without staging|production or --with; if production is already online: --live --label v1.4.2 (or --no-live)`);
  app.production = { ...app.production, live: opts.live, ...(opts.label ? { label: opts.label } : {}) };
  const errors = appsApi.validate(name, app, { servers: appServers(), state });
  if (errors.length) throw new Error(errors.join("\n"));
  appsApi.save(state);
  console.log(`app ${name}: production ${opts.live ? `live (${app.production.label ?? "?"})` : "non ancora in linea"}`);
}

async function releaseCommand(sub = "status", taskId, ...rest) {
  if (sub === "status") {
    const state = appsApi.load();
    const names = Object.keys(state.apps);
    if (!names.length) return console.log("nessuna app: yano app add <nome> <progetto> --config <file.json>");
    console.log(names.map((n) => appsApi.environmentLines(state.apps[n], { ...appsApi.loadRelease(n), app: n }).join("\n")).join("\n\n"));
    return;
  }
  if (sub === "rollback") {
    // Un comando solo: il ripristino lo esegue il broker, la CLI glielo chiede (contratto t67, D).
    if (!taskId) throw new Error("uso: yano release rollback <app> [--to <backup>]");
    const opts = parseOpts(rest);
    const out = await vault.call("/v1/release/rollback", { app: taskId, ...(opts.to ? { to: opts.to } : {}) });
    console.log(`rollback ${taskId}: ${out.from} -> production ${out.commit ?? "nessuna versione (greenfield)"}`);
    return;
  }
  if (sub !== "approve" && sub !== "reject") throw new Error(`uso: yano release status | approve <task> | reject <task> --note "…" | rollback <app> [--to <backup>]`);
  const opts = parseOpts(rest);
  if (!taskId) throw new Error(`uso: yano release ${sub} <task>${sub === "reject" ? ' --note "…"' : ""}`);
  await engine({ op: "releaseDecision", taskId, ok: sub === "approve", note: opts.note ?? opts._.join(" "), by: `${env.owner()} da terminale` });
}

function agentCommand(sub, ...rest) {
  if (sub !== "pack" || !rest[0]) throw new Error("uso: yano agent pack <cartella> [file]");
  console.log(`creato: ${packFile.packAgent(rest[0], rest[1])}`);
}

function flags(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "--on") out.enabled = true;
    else if (list[i] === "--off") out.enabled = false;
    else if (["--when", "--text", "--team"].includes(list[i]) && list[i + 1] !== undefined) out[list[i].slice(2)] = list[++i];
    else throw new Error(`opzione non valida: ${list[i]}`);
  }
  return out;
}

function cron(sub = "list", id, ...rest) {
  if (sub === "list") {
    const items = recurring.list();
    console.log(items.length ? items.map(recurring.describe).join("\n") : 'nessuna richiesta ricorrente (yano cron add "09:00" "…")');
  } else if (sub === "add") {
    if (!id || !rest[0]) throw new Error('uso: yano cron add "<quando>" "<testo>"');
    console.log(recurring.describe(recurring.add(id, rest.join(" "))));
  } else if (sub === "edit") {
    const change = flags(rest);
    if (!id || !Object.keys(change).length) throw new Error('uso: yano cron edit <id> [--when "…"] [--text "…"] [--on|--off]');
    console.log(recurring.describe(recurring.edit(id, change)));
  } else if (sub === "rm") {
    recurring.remove(id);
    console.log(`${id} eliminata`);
  } else if (sub === "run") {
    recurring.runNow(id);
    console.log(enginePid() ? `${id}: parte entro pochi secondi` : `${id}: partirà quando yano è attivo`);
  } else throw new Error("uso: yano cron [list|add|edit|rm|run]");
  if (sub !== "list" && sub !== "run" && !enginePid()) console.log("(yano è fermo: yano up)");
}

// Il token non deve comparire sullo schermo né nella cronologia della shell.
// Un lettore a coda per tutto il comando: readline può consegnare più righe insieme e
// `question` ne terrebbe una sola, perdendo le altre (flusso guidato muto dopo la prima risposta).
let prompt = null;
function reader() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true });
  const lines = [];
  const waiters = [];
  let ended = false;
  rl.on('line', (line) => {
    const next = waiters.shift();
    if (next) next(line.trim());
    else lines.push(line.trim());
  });
  // EOF senza risposta (automazione senza --yes) vale come "no": niente attese eterne
  rl.on('close', () => {
    ended = true;
    while (waiters.length) waiters.shift()('');
  });
  return {
    ask(question, { secret = false } = {}) {
      if (ended) return Promise.resolve('');
      process.stdout.write(question);
      if (secret) rl._writeToOutput = () => {};
      else delete rl._writeToOutput;
      if (lines.length) {
        const value = lines.shift();
        process.stdout.write('\n');
        return Promise.resolve(value);
      }
      return new Promise((resolve) => waiters.push((value) => {
        delete rl._writeToOutput;
        resolve(value);
      }));
    },
    close() {
      try { rl.close(); } catch {}
    },
  };
}
const ask = (question, opts) => (prompt ??= reader()).ask(question, opts);

async function setupTelegram(token) {
  const config = notify.readConfig();
  const bot = await notify.telegram(token, "getMe");
  // Stesso bot di prima: la chat è già quella.
  let chatId = config?.token.split(":")[0] === token.split(":")[0] ? config.chatId : undefined;
  if (!chatId) {
    if (!process.stdin.isTTY) throw new Error("il primo collegamento va fatto da un terminale");
    console.log(`Ora apri @${bot.username} in Telegram e mandagli un messaggio. Aspetto…`);
    let chat;
    for (let i = 0, offset = 0; i < 60 && !chat; i++) {
      const updates = await notify.telegram(token, "getUpdates", { offset, timeout: 5 });
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.message?.chat?.type === "private") chat = u.message.chat;
      }
    }
    if (!chat) throw new Error("nessun messaggio ricevuto: riprova");
    const who = [chat.first_name, chat.last_name, chat.username && `@${chat.username}`].filter(Boolean).join(" ");
    if (!/^s/i.test(await ask(`Messaggio ricevuto da ${who}. Sei tu? [s/N] `))) throw new Error("annullato");
    chatId = chat.id;
  }
  notify.writeConfig({ token, chatId, awayMin: config?.awayMin ?? 5 });
  env.set("TELEGRAM_BOT_TOKEN", token);
  await notify.send("yano: Telegram collegato. Ti avviso quando non sei al Mac, e puoi rispondermi qui.");
  console.log("Fatto: ti è arrivato un messaggio di prova. Non serve riavviare.");
}

// Il valore non si passa mai come argomento: finirebbe nella cronologia della shell.
async function readSecret(name) {
  if (process.stdin.isTTY) return ask(`Valore di ${name} (non viene mostrato): `, { secret: true });
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

// Team non ancora installati dell'ultima sorgente: le loro variabili si possono preparare prima.
function sourceTeams() {
  if (!fs.existsSync(sourcesFile)) return [];
  try {
    return teams.variablesOfSource(readJson(sourcesFile).last);
  } catch {
    return [];
  }
}

// Porta i valori del .env dove servono (pi, Telegram).
async function applyEnv({ quiet = false } = {}) {
  const values = env.read();
  const say = (text) => quiet || console.log(text);
  if (values.LLMPROXY_BASE_URL || values.LLMPROXY_API_KEY) {
    try {
      const changed = await env.applyLlmProxy({ url: values.LLMPROXY_BASE_URL, key: values.LLMPROXY_API_KEY });
      if (changed.length) console.log(`llmProxy provato e configurato in: ${changed.join(", ")}`);
      else say("llmProxy: già configurato");
    } catch (err) {
      console.log(`ATTENZIONE llmProxy: ${err.message}`);
    }
  }
  const token = values.TELEGRAM_BOT_TOKEN;
  if (token && notify.readConfig()?.token !== token) {
    if (process.stdin.isTTY) await setupTelegram(token).catch((err) => console.log(`ATTENZIONE Telegram: ${err.message}`));
    else console.log("Telegram: token nuovo, collegalo da un terminale con: yano env apply");
  }
}

async function setVariable(name, value, team) {
  env.checkName(name);
  if (name === "LLMPROXY_API_KEY") {
    const changed = await env.applyLlmProxy({ url: env.read().LLMPROXY_BASE_URL, key: value });
    if (changed.length) console.log(`chiave provata e salvata in: ${changed.join(", ")}`);
  }
  env.set(name, value);
  if (team) env.grant(team, name);
}

async function envCommand(sub = "list", name, ...rest) {
  let team;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--team" && rest[i + 1]) team = rest[++i];
    else throw new Error("il valore non va scritto nel comando: te lo chiede yano (opzione: --team <team>)");
  }
  if (team && team !== "orchestrator" && !existsTeam(team)) throw new Error(`team sconosciuto: ${team}`);
  if (sub === "list") {
    const values = env.read();
    for (const v of env.catalog(sourceTeams())) console.log(`${values[v.name] ? "✓" : " "} ${v.name.padEnd(28)} ${(v.teams.slice(0, 4).join(", ") + (v.teams.length > 4 ? ", …" : "")).padEnd(28)} ${v.description ?? ""}`);
    const known = new Set(env.catalog(sourceTeams()).map((v) => v.name));
    for (const k of Object.keys(values).filter((k) => !known.has(k))) console.log(`✓ ${k.padEnd(28)} aggiunta da te`);
    for (const name of Object.keys(values).filter(env.looksSecret)) console.log(`${name}: sembra un segreto — yano vault import-env ${name}`);
    console.log(`\nFile: ${env.file}   (✓ = impostata; i valori non vengono mai mostrati)`);
  } else if (sub === "init") {
    const known = env.writeTemplate(sourceTeams());
    console.log(`${env.file} pronto con ${known.length} variabili. Compilalo e poi: yano env apply`);
  } else if (sub === "path") console.log(env.file);
  else if (sub === "apply") await applyEnv();
  else if (sub === "set") {
    env.checkName(name);
    await setVariable(name, await readSecret(name), team);
    console.log(`${name} salvata. Vale per gli agenti avviati da ora (orchestratore: yano down e up).`);
    if (name === "TELEGRAM_BOT_TOKEN") await applyEnv({ quiet: true });
  } else if (sub === "rm") {
    if (name === "TELEGRAM_BOT_TOKEN") fs.rmSync(notify.configFile, { force: true });
    env.remove(name);
    console.log(`${name} eliminata`);
  } else throw new Error("uso: yano env [list|init|set|rm|apply|path]");
}

// --- Gestore segreti: solo da terminale. I valori non si passano mai come argomento e non si stampano mai. ---
const SECRET_FLAGS = {
  "--kind": "kind", "--host": "host", "--port": "port", "--user": "user", "--auth": "auth", "--key-file": "keyFile",
  "--origin": "origin", "--login-url": "loginUrl", "--user-selector": "userSelector", "--pass-selector": "passSelector",
  "--submit-selector": "submitSelector", "--username": "username",
  "--header": "header", "--scheme": "scheme", "--query": "query", "--methods": "methods", "--paths": "paths", "--rate": "rate",
  "--engine": "engine", "--database": "database",
  // seed TOTP e secondo fattore: gli stessi flag servono a yano vault add --kind totp e a yano vault mfa
  "--issuer": "issuer", "--account": "account", "--digits": "digits", "--period": "period", "--algorithm": "algorithm",
  "--secret": "secret", "--from": "from", "--mailbox": "mailbox", "--code-pattern": "codePattern",
  "--max-age": "maxAgeSec", "--sender": "sender", "--max-skew": "maxSkewSec", "--ttl": "codeTtlSec",
  "--mcp": "mcp", "--app": "app", "--text": "textPattern", "--timeout": "timeoutSec", "--skew": "clockSkewSec",
  "--approve-action": "approveAction", "--mcp-tools": "mcpTools",
  "--use-program": "useProgram", "--use-env": "useEnv", "--use-mode": "useMode", "--use-args": "useArgs", "--use-cwd": "useCwd", "--allow-args": "allowArgs",
  // yano vault use: gli stessi campi con i nomi brevi del contratto
  "--program": "useProgram", "--env": "useEnv", "--mode": "useMode", "--args": "useArgs", "--cwd": "useCwd",
};
const BOOL_FLAGS = new Set(["--password-stdin", "--rotate", "--host-token", "--allow-private", "--tls", "--no-tls", "--read-only", "--writable", "--seed-stdin", "--key-stdin", "--clear", "--tailnet-only", "--agent-only"]);

function secretFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (BOOL_FLAGS.has(arg)) out[arg.slice(2) === "host-token" ? "host" : arg.slice(2)] = true;
    else if (!SECRET_FLAGS[arg]) throw new Error(`opzione non valida: ${arg}`);
    else if (argv[i + 1] === undefined) throw new Error(`manca il valore di ${arg}`);
    else out[SECRET_FLAGS[arg]] = argv[++i];
  }
  return out;
}

async function secretValueFromStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

const readValue = (f, label) => (f["password-stdin"] ? secretValueFromStdin() : readSecret(label));

const splitList = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

// Il modo d'uso di un generic: comando dichiarato, variabile che pretende, argomenti ammessi.
function useFromFlags(f) {
  if (!f.useProgram) return undefined;
  if (!f.useEnv) throw new Error("manca --use-env <NOME>: la variabile che il programma pretende");
  const use = { type: "program", mode: f.useMode ?? "mcp", command: f.useProgram, env: f.useEnv, args: splitList(f.useArgs), allowArgs: splitList(f.allowArgs) };
  if (f.useCwd) use.cwd = f.useCwd;
  return use;
}

// Il segreto, come lo descrive il broker: solo i campi indicati (per edit si manda solo ciò che cambia).
async function secretDef(f, { partial = false, kind: fallbackKind } = {}) {
  const kind = f.kind ?? fallbackKind ?? (f.origin || f.loginUrl ? "web" : "ssh");
  if (kind === "ssh") {
    const def = { kind, auth: {} };
    if (f.keyFile) {
      def.auth = { type: "key", privateKey: fs.readFileSync(f.keyFile, "utf8") };
    } else if (f.auth === "key") {
      throw new Error("per una chiave privata serve --key-file <file> (mai incollata nel comando)");
    } else if (f.auth === "password" || f["password-stdin"] || !partial) {
      def.auth = { type: "password", password: await readValue(f, "password ssh") };
    }
    for (const key of ["host", "user"]) if (f[key] !== undefined) def[key] = f[key];
    if (f.port !== undefined) def.port = Number(f.port);
    return def;
  }
  if (kind === "web") {
    const def = { kind, fields: {} };
    for (const key of ["origin", "loginUrl", "username"]) if (f[key] !== undefined) def[key] = f[key];
    for (const [key, value] of [["user", f.userSelector], ["pass", f.passSelector], ["submit", f.submitSelector]]) if (value !== undefined) def.fields[key] = value;
    if (f["password-stdin"] || !partial) def.password = await readValue(f, "password del sito");
    return def;
  }
  if (kind === "api") {
    if (f.header && f.query) throw new Error("--header e --query insieme non si possono usare: scegline uno");
    if (!partial && !f.origin) throw new Error("uso: yano vault add <nome> --kind api --origin https://api.example.com");
    const def = { kind };
    if (f.origin !== undefined) def.origin = f.origin;
    if (f.header || f.query) def.auth = f.query ? { type: "query", name: f.query } : { type: "header", name: f.header, scheme: f.scheme ?? "" };
    // parziale: si tocca solo lo schema, nome e tipo restano quelli già custoditi
    else if (f.scheme !== undefined) def.auth = partial ? { scheme: f.scheme } : { type: "header", name: "Authorization", scheme: f.scheme };
    if (f["password-stdin"] || !partial) def.key = await readValue(f, "chiave api");
    if (f.methods !== undefined || f.paths !== undefined) {
      def.allow = {};
      if (f.methods !== undefined) def.allow.methods = splitList(f.methods).map((m) => m.toUpperCase());
      if (f.paths !== undefined) def.allow.paths = splitList(f.paths);
    }
    if (f.rate !== undefined) {
      const [max, windowSec] = String(f.rate).split("/").map(Number);
      def.rate = { max, windowSec };
    }
    if (f["allow-private"]) def.allowPrivate = true;
    // MCP remoto ristretto: elenco chiuso di tool, solo tailnet, solo ruoli autorizzati
    if (f.mcpTools !== undefined || f["tailnet-only"] || f["agent-only"]) {
      def.mcp = {};
      if (f.mcpTools !== undefined) def.mcp.tools = splitList(f.mcpTools);
      if (f["tailnet-only"]) def.mcp.tailnetOnly = true;
      if (f["agent-only"]) def.mcp.agentOnly = true;
    }
    return def;
  }
  if (kind === "db") {
    const def = { kind };
    for (const key of ["engine", "host", "database", "user"]) if (f[key] !== undefined) def[key] = f[key];
    if (f.port !== undefined) def.port = Number(f.port);
    if (f.tls) def.tls = true;
    if (f["no-tls"]) def.tls = false;
    if (f["read-only"]) def.readOnly = true;
    if (f.writable) def.readOnly = false;
    if (f["password-stdin"] || !partial) def.password = await readValue(f, "password del database");
    return def;
  }
  if (kind === "generic") {
    const def = { kind };
    if (f["password-stdin"] || !partial) def.value = await readValue(f, "valore del segreto");
    const use = useFromFlags(f);
    if (use) def.use = use;
    return def;
  }
  if (kind === "totp") {
    const def = { kind };
    for (const key of ["issuer", "account", "algorithm"]) if (f[key] !== undefined) def[key] = f[key];
    for (const key of ["digits", "period"]) if (f[key] !== undefined) def[key] = Number(f[key]);
    // il seed non si passa mai da argv: prompt nascosto, oppure stdin per gli script
    if (f["seed-stdin"] || !partial) def.seed = await readValue({ "password-stdin": f["seed-stdin"] }, "seed TOTP (base32)");
    return def;
  }
  throw new Error(`kind sconosciuto: ${kind}`);
}

const teamOrThrow = (team) => {
  if (!team || (team !== "orchestrator" && !existsTeam(team))) throw new Error(`team sconosciuto: ${team ?? "(nessuno)"}`);
  return team;
};

// `team/ruolo`: il ruolo deve esistere nel team.json, altrimenti si concede a nessuno
const roleOrThrow = (team, role) => {
  teamOrThrow(team);
  const known = Object.keys(loadTeam(team).agents ?? {});
  if (!role || !known.includes(role)) throw new Error(`ruolo sconosciuto: ${team}/${role} (ruoli: ${known.join(", ") || "nessuno"})`);
  return `${team}/${role}`;
};

const orchestratorRuntime = () => path.join(process.env.YANO_WORK || path.join(os.homedir(), "yano-work"), "orchestrator");

// Le cartelle che l'orchestratore può leggere: un registro, un comando. Niente altro.
function projectsCommand(sub, ...rest) {
  if (!sub) {
    const dirs = projectsApi.list();
    if (!dirs.length) console.log("nessun progetto registrato: yano projects add <cartella>");
    for (const d of dirs) console.log(d);
    return;
  }
  if (sub === "add") {
    if (!rest[0]) throw new Error("uso: yano projects add <cartella>");
    console.log(`registrato: ${projectsApi.add(rest[0])}`);
    return;
  }
  if (sub === "rm") {
    if (!rest[0]) throw new Error("uso: yano projects rm <cartella>");
    console.log(projectsApi.remove(rest[0]) ? `tolto: ${rest[0]}` : `non era registrato: ${rest[0]}`);
    return;
  }
  throw new Error("uso: yano projects [add|rm <cartella>]");
}

async function vaultCommand(sub, ...rest) {
  if (sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) { console.log(USAGE); return; }
  if (sub === "init") {
    const pass = rest.includes("--passphrase") ? await readSecret("Passphrase della cassaforte (non viene mostrata)") : undefined;
    const r = vault.init({ secret: pass });
    console.log(`cassaforte creata: ${r.vault}\nchiave del servizio (0600): ${r.key}\nOra: yano vault add <nome> --kind ssh --host … --user …`);
    return;
  }
  if (sub === "status" || !sub) {
    const running = vault.pid();
    console.log(`cassaforte: ${vault.initialized() ? vault.home : "non inizializzata (yano vault init)"}`);
    console.log(`gestore segreti: ${running ? `attivo (pid ${running}) su ${vault.url()}` : "fermo (yano up)"}`);
    console.log(`permessi: ${path.join(vault.dir, "policy.json")}`);
    if (!vault.initialized()) return;
    const policy = vault.loadPolicy(vault.dir);
    for (const warning of vault.legacyWarnings(policy)) console.log(`  attenzione: ${warning}`);
    for (const [agent, rules] of Object.entries(policy.agents)) console.log(`  ${agent.padEnd(24)} segreti: ${rules.secrets.join(", ") || "-"}${rules.web ? " · login web" : ""}`);
    if (policy.orchestrator) console.log(`  ${"orchestrator".padEnd(24)} segreti: ${policy.orchestrator.secrets.join(", ") || "-"} (niente web)`);
    return;
  }
  if (sub === "add") {
    const [name, ...args] = rest;
    if (!name) throw new Error("uso: yano vault add <nome> [--kind ssh|web|api|db|generic …]");
    const f = secretFlags(args);
    const def = await secretDef(f);
    await vault.checkApiTarget(name, def);
    vault.addSecret(name, def);
    console.log(`${name} salvato. Concedilo a un agente: yano vault allow <team>/<agente> ${name}`);
    return;
  }
  if (sub === "use") {
    const [name, ...args] = rest;
    if (!name) throw new Error("uso: yano vault use <nome> --program <percorso> --env <VARIABILE> [--mode mcp|exec]");
    const use = useFromFlags(secretFlags(args));
    if (!use) throw new Error("uso: yano vault use <nome> --program <percorso> --env <VARIABILE> [--mode mcp|exec]");
    vault.useSecret(name, use);
    console.log(`${name}: uso dichiarato (${use.mode}); gli agenti lo usano tramite il broker, mai il valore.`);
    return;
  }
  if (sub === "import-env") {
    const [name, ...args] = rest;
    if (!name) throw new Error("uso: yano vault import-env <NOME>");
    const use = useFromFlags(secretFlags(args));
    const r = vault.importEnv(name, use ? { use } : {});
    console.log(`${name} spostata in cassaforte (generic). Agenti: ${r.mode ?? "no"}`);
    return;
  }
  if (sub === "list") {
    const items = vault.list();
    if (!items.length) return console.log("nessun segreto: yano vault add <nome>");
    for (const s of items) console.log(`${s.name.padEnd(20)} ${s.kind.padEnd(7)} ${s.target.padEnd(38)} agents: ${s.agents ? "sì" : "no"}   usata da: ${s.usedBy.join(", ") || "-"}${s.agentOnly ? "   (solo per nome)" : ""}`);
    console.log(`\nCassaforte: ${vault.home} (i valori non vengono mai mostrati)`);
    return;
  }
  if (sub === "mfa") {
    const [service, method, ...args] = rest;
    if (!service) throw new Error("uso: yano vault mfa <servizio> totp|email|sms|push … (oppure --clear)");
    if (!vault.secret(service)) throw new Error(`segreto "${service}" non registrato: yano vault add ${service} …`);
    if (rest.includes("--clear") || !method) {
      if (!rest.includes("--clear")) throw new Error("uso: yano vault mfa <servizio> totp|email|sms|push … (oppure --clear)");
      vault.editSecret(service, { mfa: null });
      console.log(`${service}: secondo fattore rimosso`);
      return;
    }
    const f = secretFlags(args);
    const num = (v) => (v === undefined || v === "" ? undefined : Number(v));
    // password IMAP e chiave del gateway: prompt nascosto oppure stdin, mai argv
    const fromStdin = f["key-stdin"] || f["password-stdin"];
    const secretValue = async (label) => (fromStdin ? secretValueFromStdin() : readSecret(label));
    let mfa;
    if (method === "totp") {
      if (!f.secret) throw new Error("manca --secret <nome-segreto-totp>: yano vault add TOTP_X --kind totp");
      mfa = { method, totp: { secret: f.secret } };
    } else if (method === "email") {
      mfa = { method, email: { host: f.host, port: num(f.port), tls: true, user: f.user, mailbox: f.mailbox, from: f.from, codePattern: f.codePattern, maxAgeSec: num(f.maxAgeSec), password: await secretValue("password IMAP") } };
    } else if (method === "sms") {
      mfa = { method, sms: { sender: f.sender, codePattern: f.codePattern, maxSkewSec: num(f.maxSkewSec), codeTtlSec: num(f.codeTtlSec), signingKey: await secretValue("chiave di firma del gateway SMS") } };
    } else if (method === "push") {
      mfa = { method, push: { mcp: f.mcp, app: f.app, textPattern: f.textPattern, timeoutSec: num(f.timeoutSec), clockSkewSec: num(f.clockSkewSec), approveAction: f.approveAction } };
    } else {
      throw new Error(`metodo sconosciuto: ${method} (totp, email, sms, push)`);
    }
    vault.editSecret(service, { mfa });
    console.log(`${service}: secondo fattore ${method} dichiarato (nessun valore mostrato)`);
    return;
  }
  if (sub === "edit") {
    const [name, ...args] = rest;
    if (!name) throw new Error("uso: yano vault edit <nome> [--host …] [--user …] [--password-stdin]");
    const f = secretFlags(args);
    const existing = vault.secret(name);
    const def = await secretDef(f, { partial: true, kind: existing?.kind });
    // valida il candidato completo: il patch da solo non ha i campi già custoditi
    await vault.checkApiTarget(name, def, existing);
    vault.editSecret(name, def);
    console.log(`${name} aggiornato`);
    return;
  }
  if (sub === "rm") {
    const name = rest[0];
    if (!name) throw new Error("uso: yano vault rm <nome>");
    vault.removeSecret(name);
    console.log(`${name} eliminato`);
    return;
  }
  if (sub === "allow" || sub === "deny") {
    const [who, ...names] = rest;
    if (!who || !names.length) throw new Error(`uso: yano vault ${sub} <team>/<agente> <segreto…|*>`);
    const items = vault.list();
    const existing = new Set(items.map((s) => s.name));
    for (const name of names) if (name !== "*" && !existing.has(name)) throw new Error(`segreto sconosciuto: ${name} (yano vault list)`);
    // L'orchestratore resta un'identità speciale, sul Mac: permessi propri.
    if (who === "orchestrator") {
      if (sub === "allow") {
        const policy = vault.grantOrchestrator(vault.dir, names);
        console.log(`orchestrator: ${policy.orchestrator.secrets.join(", ")}`);
        if (!vault.orchestratorToken(vault.dir)) {
          const { token } = vault.addOrchestratorToken(vault.dir);
          console.log(`token dell'orchestratore (mostrato una volta sola, va nel suo runtime):\n\n  ${token}\n`);
        } else console.log("L'orchestratore riceve il permesso al prossimo avvio.");
      } else {
        const policy = vault.revokeOrchestrator(vault.dir, names);
        console.log(`orchestrator: ${policy.orchestrator?.secrets.join(", ") || "-"}`);
      }
      return;
    }
    // Nessun permesso all'intero team: solo la coppia <team>/<agente>.
    if (!who.includes("/")) throw new Error(`il permesso è dell'agente: usa yano vault ${sub} ${who}/<agente> ${names.join(" ")}`);
    const [maybeTeam, role] = who.split("/");
    const agent = roleOrThrow(maybeTeam, role);
    if (sub === "allow") {
      const policy = vault.grant(vault.dir, agent, names);
      console.log(`${agent}: ${policy.agents[agent].secrets.join(", ")}`);
      if (!vault.agentToken(vault.dir, agent)) {
        const { token } = vault.addAgentToken(vault.dir, agent);
        console.log(`token di ${agent} (mostrato una volta, va al suo processo):\n\n  ${token}\n`);
        console.log("Riavvia l'agente perché lo riceva (yano down e up).");
      } else console.log("L'agente riceve il permesso al prossimo avvio.");
    } else {
      const policy = vault.revoke(vault.dir, agent, names);
      console.log(`${agent}: ${policy.agents?.[agent]?.secrets.join(", ") || "-"}`);
    }
    return;
  }
  if (sub === "web") {
    const [who, value] = rest;
    if (!/^(on|off)$/.test(value ?? "")) throw new Error("uso: yano vault web <team>/<agente> on|off");
    if (!who?.includes("/")) throw new Error("il login web si concede all'agente: yano vault web <team>/<agente> on|off");
    const [maybeTeam, role] = who.split("/");
    const agent = roleOrThrow(maybeTeam, role);
    vault.setWeb(vault.dir, agent, value === "on");
    console.log(`${agent}: login web ${value === "on" ? "concesso" : "negato"}`);
    return;
  }
  if (sub === "token") {
    // Qui "--host" è un interruttore (token del Mac), non il valore dell'host ssh di "add/edit".
    const flags = rest.filter((a) => a.startsWith("--"));
    for (const flag of flags) if (!["--host", "--rotate"].includes(flag)) throw new Error(`opzione non valida: ${flag}`);
    if (flags.includes("--host")) {
      const { token } = vault.addHostToken(vault.dir, { rotate: flags.includes("--rotate") });
      console.log(`token del Mac (non entra nei container):\n\n  ${token}`);
      return;
    }
    const f = { rotate: flags.includes("--rotate") };
    const who = rest.find((a) => !a.startsWith("--"));
    // Token della coppia <team>/<agente>: è l'identità che il broker usa per i permessi.
    const [maybeTeam, role] = String(who ?? "").split("/");
    if (role) {
      const agent = roleOrThrow(maybeTeam, role);
      if (vault.agentToken(vault.dir, agent) && !f.rotate) throw new Error(`il token di ${agent} esiste già: per cambiarlo usa --rotate (l'agente va riavviato)`);
      const { token } = vault.addAgentToken(vault.dir, agent);
      console.log(`token di ${agent} (mostrato una volta sola):\n\n  ${token}\n\nRiavvia l'agente (yano down e up).`);
      return;
    }
    const team = teamOrThrow(who);
    if (team === "orchestrator") {
      if (vault.orchestratorToken(vault.dir) && !f.rotate) throw new Error("il token dell'orchestratore esiste già: per cambiarlo usa --rotate (va riavviato)");
      const { token } = vault.addOrchestratorToken(vault.dir);
      console.log(`token dell'orchestratore (mostrato una volta sola):\n\n  ${token}\n\nRiavvia l'orchestratore (yano down e up).`);
      return;
    }
    throw new Error("il token è dell'agente: yano vault token <team>/<agente>");
  }
  if (sub === "hostkey") {
    if (rest[0] !== "add" || !rest[1]) throw new Error("uso: ssh-keyscan -p 22 host | yano vault hostkey add <host[:porta]>");
    console.log(`host key salvata per ${rest[1]}: ${vault.addHostKey(rest[1], await secretValueFromStdin())}`);
    return;
  }
  if (sub === "audit") {
    const entries = vault.readLog(Number(rest[0]) || 20);
    console.log(entries.length ? entries.map((e) => JSON.stringify(e)).join("\n") : "registro vuoto");
    return;
  }
  throw new Error("uso: yano vault [init|status|add|use|import-env|list|edit|rm|allow|deny|web|token|hostkey|audit]");
}

// Prima configurazione: si incollano le variabili di base, Invio salta o tiene il valore.
async function setup(option) {
  env.migrateVault();
  const values = env.read();
  if (option !== "--yes") {
    if (!process.stdin.isTTY) throw new Error("va eseguito in un terminale (oppure: compila il file e usa yano setup --yes)");
    console.log(`Variabili di base (salvate in ${env.file}, leggibile solo da te). Invio = salta o lascia com'è.\n`);
    for (const v of env.CORE) {
      const current = values[v.name] || process.env[v.name];
      const answer = await ask(`${v.name} — ${v.description}${current ? " [già impostata]" : ""}${v.secret ? " (non viene mostrato)" : ""}\n> `, { secret: v.secret });
      if (answer) env.set(v.name, answer);
      else if (!values[v.name] && process.env[v.name]) env.set(v.name, process.env[v.name]);
    }
  } else for (const v of env.CORE) if (!values[v.name] && process.env[v.name]) env.set(v.name, process.env[v.name]);
  env.writeTemplate(sourceTeams());
  herdr.prepareAgentDirs();
  await applyEnv();
  const pi = path.join(os.homedir(), ".pi", "agent", "models.json");
  if (!fs.existsSync(pi) || !readJson(pi).providers?.llmproxy?.apiKey) console.log(`\nATTENZIONE: llmProxy non è configurato, senza gli agenti non partono. Scrivi LLMPROXY_BASE_URL e LLMPROXY_API_KEY in ${env.file}, poi: yano env apply`);
  // I livelli partono dai valori del contratto, ma solo se il file non c'è e solo con i modelli serviti.
  try {
    const { written, missing } = await seedLevels({ listModels: health.listModels });
    if (written) console.log(`livelli: creati in ${levelsFile}`);
    if (missing.length) console.log(`livelli: non disponibili su questo llmProxy: ${[...new Set(missing)].join(", ")} — scegli tu: yano model set manager <modello>`);
  } catch (err) {
    console.log(`livelli: non seminati (${err.message}); yano model per sceglierli a mano`);
  }
  console.log(`\nAltre variabili (MCP, servizi) si possono aggiungere quando vuoi in ${env.file}`);
  if (option === "--yes") return console.log("Poi: yano up");
  if (/^s/i.test(await ask("Avviare yano da solo a ogni accesso al Mac? [s/N] "))) autostart.enable();
  if (!enginePid() && /^s/i.test(await ask("Avviare yano adesso? [s/N] "))) await up();
}

function logCommand(first, second) {
  const taskId = /^t\d+$/.test(first ?? "") ? first : second;
  if (taskId) {
    const file = path.join(HOME, "tasks", `${taskId}.json`);
    if (!fs.existsSync(file)) throw new Error(`task sconosciuto: ${taskId}`);
    return process.stdout.write(diary.render(readJson(file)));
  }
  const index = path.join(diary.dirFor(path.resolve(first ?? ".")), "INDEX.md");
  console.log(fs.existsSync(index) ? `${fs.readFileSync(index, "utf8")}\nCartella: ${path.dirname(index)}` : "nessun diario in questo progetto (yano log <cartella> oppure yano log <task>)");
}

async function telegramCommand(sub = "status", value) {
  const config = notify.readConfig();
  if (sub === "setup") {
    if (!process.stdin.isTTY) throw new Error("va eseguito in un terminale");
    console.log("In Telegram scrivi a @BotFather, /newbot, e copia il token.");
    await setupTelegram(await ask("Token del bot (non viene mostrato): ", { secret: true }));
  } else if (sub === "test") {
    await notify.send("yano: messaggio di prova");
    console.log("inviato");
  } else if (sub === "off") {
    fs.rmSync(notify.configFile, { force: true });
    if (env.read().TELEGRAM_BOT_TOKEN) env.remove("TELEGRAM_BOT_TOKEN");
    console.log("avvisi Telegram spenti");
  } else if (sub === "after") {
    const minutes = Number(value);
    if (!config || !(minutes >= 1)) throw new Error(config ? "uso: yano telegram after <minuti>" : "prima: yano telegram setup");
    notify.writeConfig({ ...config, awayMin: minutes });
    console.log(`assente dopo ${minutes} minuti senza tastiera e mouse (o schermo bloccato)`);
  } else {
    const p = notify.presence();
    console.log(config ? `Telegram: attivo (assente dopo ${config.awayMin} min o schermo bloccato)` : "Telegram: non configurato (yano telegram setup)");
    console.log(`adesso: ${p.away ? "assente" : "al Mac"} (fermo da ${p.idleSeconds}s${p.locked ? ", schermo bloccato" : ""})`);
  }
}

function pageArgs(list) {
  const { values } = splitArgs(list, SPECS.page);
  const port = values["--port"] === undefined ? statuspage.PORT : Number(values["--port"]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("porta non valida");
  return { port, host: values["--host"] };
}

function apiCommand(...rest) {
  const { values, positional } = splitArgs(rest, SPECS.api);
  const [sub, a, b] = positional;
  if (sub === "mode") {
    if (a) mcpManage.setApiMode(a);
    return console.log(`API mode: ${mcpManage.apiMode()}${a ? " (applies to the next agent started)" : " (progressive: the agent searches the catalogue; classic: every operation listed in the prompt)"}`);
  }
  const team = values["--team"] ?? "dev";
  if (!existsTeam(team)) throw new Error(`team sconosciuto: ${team}`);
  const dir = path.join(teamDir(team), "apis");
  if (sub === "add") {
    if (!a || !b) throw new Error("uso: yano api add <segreto> <openapi.json> [--team t]");
    if (!/^[A-Za-z0-9_-]+$/.test(a)) throw new Error("il nome del segreto ha solo lettere, cifre, - e _");
    const spec = JSON.parse(fs.readFileSync(b, "utf8"));
    const { ops, hash } = apitoolsApi.operationsFrom(spec, a);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${a}.json`), JSON.stringify(spec));
    console.log(`${a}: ${ops.length} operazioni (impronta ${hash}) in ${path.join(dir, a + ".json")}\nIl segreto "${a}" deve esistere in cassaforte, di tipo api e concesso al team (yano server).`);
    return;
  }
  const cat = apitoolsApi.loadCatalog(dir);
  if (sub === "list") {
    if (values["--json"]) return console.log(JSON.stringify({ team, apis: cat.bySecret, problems: cat.problems }, null, 2));
    for (const [k, v] of Object.entries(cat.bySecret)) console.log(`  ${k.padEnd(20)} ${String(v.operations).padStart(5)} operazioni  ${v.hash}`);
    for (const p of cat.problems) console.log(`  ! ${p}`);
    if (!Object.keys(cat.bySecret).length) console.log(`Nessuna API nel team ${team}. Aggiungi: yano api add <segreto> <openapi.json>`);
    return;
  }
  if (sub === "search") {
    if (!a) throw new Error("uso: yano api search <testo> [--team t] [--limit n]");
    const hits = apitoolsApi.search(cat.ops, a, { limit: Number(values["--limit"] ?? 5) });
    return console.log(hits.length ? hits.map(apitoolsApi.line).join("\n") : "Nessuna operazione trovata.");
  }
  throw new Error("uso: yano api add|list|search");
}

function mcptoolsCommand(...rest) {
  const { values } = splitArgs(rest, SPECS.mcptools);
  const hours = Number(values["--since"] ?? 24);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error("--since: un numero di ore maggiore di zero");
  const agents = [];
  for (const team of listTeams().map((t) => t.name)) {
    for (const [role, a] of Object.entries(loadTeam(team).agents ?? {})) {
      const policy = mcptoolsApi.normalizePolicy(a.mcpPolicy);
      agents.push({ agent: `${team}/${role}`, mode: mcptoolsApi.normalizeMode(a.mcpMode ?? process.env.YANO_MCP_MODE), servers: Object.keys(a.mcp ?? {}), policy: policy ? { allow: policy.allow.length, deny: policy.deny.length, approve: policy.approve.length } : null });
    }
  }
  const usage = mcptoolsApi.summarize(mcptoolsApi.readUsage(mcptoolsApi.USAGE_FILE(HOME), { since: Date.now() - hours * 3_600_000 }));
  if (values["--json"]) return console.log(JSON.stringify({ since: `${hours}h`, note: "token = stima locale (caratteri/4), non token fatturati", agents, usage }, null, 2));
  console.log("Agenti con MCP (modalità: classic = tutti gli schemi nel prompt, progressive = tool_search, code = codemode)");
  for (const a of agents.filter((x) => x.servers.length)) console.log(`  ${a.agent.padEnd(28)} ${a.mode.padEnd(12)} ${a.servers.join(", ")}${a.policy ? `  profilo: consentiti ${a.policy.allow}, vietati ${a.policy.deny}, con approvazione ${a.policy.approve}` : ""}`);
  console.log(`\nUso nelle ultime ${hours} ore: ${usage.calls} chiamate, ~${usage.tokensEst} token restituiti al modello (stima locale)`);
  for (const [k, v] of Object.entries(usage.byServer)) console.log(`  server ${k.padEnd(16)} ${String(v.calls).padStart(5)} chiamate  ${v.errors} errori  ${v.denied} negate  ${v.avgMs} ms medi  ~${v.tokensEst} token`);
  for (const [k, v] of Object.entries(usage.byAgent)) console.log(`  agente ${k.padEnd(18)} ${String(v.calls).padStart(5)} chiamate  ${v.viaCode} da codemode  ~${v.tokensEst} token`);
}

function supervisioneCommand(...rest) {
  const { values } = splitArgs(rest, SPECS.supervisione);
  const d = supervisionApi.digest(supervisionApi.loadTasks(), { now: Date.now() });
  console.log(values["--json"] ? JSON.stringify(d, null, 2) : supervisionApi.render(d));
}

function pendingCommand(...rest) {
  const { values } = splitArgs(rest, SPECS.pending);
  const data = pendingApi.collect();
  if (data.totals.skipped) console.error(`${data.totals.skipped} file non leggibili, saltati`);
  if (values["--json"]) return console.log(JSON.stringify(pendingApi.json(data.waiting, data.generatedAt), null, 2));
  const text = pendingApi.telegramText(data.waiting);
  if (values["--telegram"]) return notify.send(text).then(() => console.log("inviato"));
  console.log(text);
}

async function pageCommand(...rest) {
  const [sub, action, name] = rest;
  const address = () => mcp.tailscaleAddress();
  if (sub === "key" && action === "add") {
    if (!name) throw new Error("uso: yano page key add <nome>");
    const key = statuspage.addKey(name);
    console.log(`Chiave "${name}". La vedi solo ora:\n\n  ${key}\n`);
    console.log(`Indirizzo: http://${address() ?? "<ip-tailscale>"}:${statuspage.PORT}/`);
    return;
  }
  if (sub === "key" && action === "rm") {
    if (!name) throw new Error("uso: yano page key rm <nome>");
    statuspage.removeKey(name);
    console.log(`chiave "${name}" revocata`);
    return;
  }
  if (sub === "serve") {
    const { port, host } = pageArgs(rest.slice(1));
    const bind = statuspage.bindHost({ host });
    if (!bind) throw new Error("Tailscale non è attivo: per una prova locale usa --host 127.0.0.1");
    // Senza chiavi non c'è pagina da autenticare: su loopback esplicito si serve la demo (dati
    // finti, sola lettura), così la QA visuale parte. Un host Tailscale senza chiavi resta chiuso.
    if (!statuspage.readPage().keys.length) {
      if (host !== "127.0.0.1" && host !== "::1") throw new Error("pagina chiusa: nessuna chiave (yano page key add <nome>)");
      await statuspage.listenPage({ port, host: bind, open: true, data: () => statuspage.demoData() });
      console.log(`pagina demo: http://${bind}:${port}/ (dati finti, nessuna chiave; Ctrl-C per fermarla)`);
      return new Promise(() => {});
    }
    await statuspage.listenPage({ port, host: bind });
    console.log(`pagina di stato: http://${bind}:${port}/ (Ctrl-C per fermarla)`);
    return new Promise(() => {});
  }
  if (sub && sub !== "status") throw new Error("uso: yano page | page key add <nome> | page key rm <nome> | page serve [--port N] [--host 127.0.0.1]");
  const { keys } = statuspage.readPage();
  if (!keys.length) return console.log("pagina di stato: chiusa (nessuna chiave: yano page key add <nome>)");
  console.log(address() ? `pagina di stato: http://${address()}:${statuspage.PORT}/` : "pagina di stato: in attesa (Tailscale non è attivo)");
  for (const k of keys) console.log(`  ${k.name.padEnd(20)} (${k.createdAt.slice(0, 10)})`);
}

function demo(target) {
  if (!target) throw new Error("uso: yano demo <cartella>");
  const dir = path.resolve(target);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error("la cartella non è vuota");
  fs.cpSync(path.join(ROOT, "examples", "notes-app"), dir, { recursive: true, filter: (s) => !/node_modules|\.next/.test(path.relative(ROOT, s)) });
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n.next/\nnext-env.d.ts\n");
  console.log("installo le dipendenze…");
  execFileSync("npm", ["install", "--include=dev"], { cwd: dir, stdio: "inherit" });
  // La build genera tsconfig.json: così non resta come file non committato nel worktree.
  execFileSync("npm", ["run", "build"], { cwd: dir, stdio: "inherit" });
  git(dir, "init", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "app note di prova");
  console.log(`App di prova pronta in ${dir}`);
}

function designCommand(action, ...rest) {
  const { value, team, project } = parseDesign([action, ...rest]);
  if (action === "list") {
    const l = design.list(team);
    console.log(`marchi (commit ${l.commit}): ${l.brands.join(", ")}`);
    console.log(`tipi: ${Object.entries(l.types).map(([k, v]) => `${k}=${v}`).join(", ")}${l.reserve ? `; riserva ${l.reserve}` : ""}`);
    if (l.reference) console.log(`estrattore: ${l.reference.tool} ${l.reference.version}`);
    return;
  }
  if (action !== "brand" && action !== "ref") throw new Error("uso: yano design list | brand <marchio> | ref <url>");
  const run = action === "brand" ? design.brand({ team, name: value, project }) : design.ref({ team, url: value, project });
  return run.then(
    (file) => console.log(`${file}: scritto`),
    (err) => {
      console.error(`yano: ${err.message}`);
      process.exitCode = 1;
    },
  );
}

// yano inventory: inventario deterministico, exit 2 se incompleto (contratto v36, C).
function inventoryCommand(...rest) {
  const { target, json } = parseInventory(rest);
  const dir = /^t\d+$/.test(target)
    ? (() => {
        const file = path.join(HOME, "tasks", `${target}.json`);
        if (!fs.existsSync(file)) throw new Error(`task sconosciuto: ${target}`);
        const t = readJson(file);
        return t.worktree ?? t.root;
      })()
    : path.resolve(target);
  if (!fs.existsSync(dir)) {
    console.error(`yano: percorso inesistente: ${dir}`);
    process.exitCode = 1;
    return;
  }
  let res;
  try {
    res = inventory(dir);
  } catch (err) {
    console.error(`yano: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (json) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  else {
    for (const e of res.entries) console.log(`${e.kind.padEnd(12)} ${e.id}`);
    console.log(`\n${res.entries.length} voci, ${res.excluded.length} esclusioni${res.hash ? `, hash ${res.hash.slice(0, 12)}` : ""}`);
  }
  if (!res.complete) {
    console.error(`inventario incompleto: ${res.unrecognized.length} costrutti non riconosciuti`);
    for (const u of res.unrecognized.slice(0, 10)) console.error(`${u.source}: ${u.reason}`);
    process.exitCode = 2;
  } else process.exitCode = 0;
}

async function parityCommand(...rest) {
  const { taskId, json } = parseParity(rest);
  const data = await engine({ op: "parity", taskId }, { print: false });
  if (json) process.stdout.write(JSON.stringify(data, null, 2) + "\n");
  else console.log(`parità: ${data.verdict} — copertura ${data.coverage?.covered ?? 0}/${data.coverage?.entries ?? 0}${(data.coverage?.missing ?? []).length ? ` (mancanti: ${data.coverage.missing.join(", ")})` : ""}`);
}

/** Le cose che `yano scan` sa trovare per nome: app configurate e progetti autorizzati. */
function scanTargets() {
  const apps = Object.entries(appsApi.load().apps).map(([name, app]) => ({ kind: "app", name, dir: app.project }));
  const dirs = projectsApi.load().dirs.map((dir) => ({ kind: "project", name: path.basename(dir), dir }));
  return [...apps, ...dirs];
}

function scanCommand(...rest) {
  if (rest[0] === "--list") {
    const all = scanTargets();
    return console.log(all.length ? all.map((t) => `${t.kind.padEnd(8)} ${t.name.padEnd(28)} ${t.dir}`).join("\n") : "no apps or projects registered: pass a folder");
  }
  const { target, json, tools: toolsFile } = parseScan(rest);
  let dir = path.resolve(target);
  // Una cartella esistente vince; altrimenti è il nome di un'app o di un progetto.
  if (!fs.existsSync(dir)) {
    const found = scanTargets().filter((t) => t.name === target);
    const dirs = [...new Set(found.map((t) => t.dir))];
    if (dirs.length === 1) dir = dirs[0];
    else {
      console.error(dirs.length ? `yano: "${target}" matches more than one folder: ${dirs.join(", ")}` : `yano: no folder, app or project called "${target}" (yano scan --list)`);
      process.exitCode = 2;
      return;
    }
  }
  const tools = toolsFile ? readTools(toolsFile) : undefined;
  const result = scan(dir, tools ? { tools } : {});
  const files = writeScan(path.join(dir, ".yano", "scan"), result);
  if (json) process.stdout.write(JSON.stringify(result.report, null, 2) + "\n");
  else console.log(`${result.summary}\nRapporto: ${path.relative(process.cwd(), files.report)}`);
  const { report } = result;
  const broken = report.errors.length || report.tools.some((t) => t.status === "missing" || t.status === "failed");
  process.exitCode = report.clean ? 0 : broken ? 2 : 1;
}

const [a, b] = args;
try {
  if (cmd === "up") await up();
  else if (cmd === "boot") await boot();
  else if (cmd === "autostart") await autostartCommand(a);
  else if (cmd === "persist") await persistCommand(...args);
  else if (cmd === "studio") await studioCommand(...args);
  else if (cmd === "watch") await watch();
  else if (cmd === "build") {
    for (const team of a ? [a] : resident()) {
      await box.ensureBox(team);
      console.log(`${box.boxName(team)} pronto (${box.imageTag(team)})`);
    }
  } else if (cmd === "cron") cron(...args);
  else if (cmd === "telegram") await telegramCommand(a, b);
  else if (cmd === "whatsapp") await whatsappCommand(...args);
  else if (cmd === "team" || cmd === "teams") await teamCommand(...args);
  else if (cmd === "agent") agentCommand(...args);
  else if (cmd === "env" || cmd === "secret" || cmd === "secrets") {
    if (cmd !== "env") console.error("nota: yano secret è un alias di yano env (variabili). Il gestore dei segreti è yano vault.");
    await envCommand(...args);
  }
  else if (cmd === "vault") await vaultCommand(...args);
  else if (cmd === "projects") projectsCommand(a, ...args.slice(1));
  else if (cmd === "import") {
    if (a !== "paperclip") throw new Error("uso: yano import paperclip --source <segreto-ssh> [--team <team>] [--apply] [--apply-permissions]");
    process.exitCode = (await paperclip.command(args.slice(1))).exit;
  }
  else if (cmd === "server") {
    process.exitCode = await serverCli.serverCommand(a, args.slice(1), {
      ask, log: console.log, error: console.error, tty: () => process.stdin.isTTY === true,
    });
    // Un controllo riuscito fa ripartire subito i task in pausa per una credenziale, senza aspettare il timer.
    if (process.exitCode === 0 && enginePid()) await engine({ op: "recheck" }, { print: false }).catch(() => {});
  }
  else if (cmd === "setup") await setup(a);
  else if (cmd === "log") logCommand(a, b);
  else if (cmd === "scan") scanCommand(...args);
  else if (cmd === "design") await designCommand(a, ...args.slice(1));
  else if (cmd === "approve") {
    const p = parseApprove(args);
    await engine({ op: "approve", ...p, by: `${env.owner()} da terminale` });
  }
  else if (cmd === "inventory") inventoryCommand(...args);
  else if (cmd === "parity") await parityCommand(...args);
  else if (cmd === "mcp") await mcpCommand(args, { setSecret: (name) => envCommand("set", name) });
  else if (cmd === "pending") await pendingCommand(...args);
  else if (cmd === "supervisione") supervisioneCommand(...args);
  else if (cmd === "mcptools") mcptoolsCommand(...args);
  else if (cmd === "api") apiCommand(...args);
  else if (cmd === "page") await pageCommand(...args);
  else if (cmd === "memory") await memoryCommand(...args);
  else if (cmd === "code-mcp") startCodeMcp();
  else if (cmd === "down") await down();
  else if (cmd === "requirements" || cmd === "install") {
    // Un'implementazione sola: l'ingresso senza dipendenze bin/install.mjs (funziona su un clone pulito).
    process.exitCode = spawnSync(process.execPath, [path.join(ROOT, "bin", "install.mjs"), cmd, ...args], { stdio: "inherit" }).status ?? 1;
  }
  else if (cmd === "health" || cmd === "doctor") process.exitCode = (await check()).every((c) => c.ok) ? 0 : 1;
  else if (cmd === "logs") process.stdout.write(fs.readFileSync(logFile, "utf8").split("\n").slice(-60).join("\n"));
  else if (cmd === "demo") demo(a);
  else if (cmd === "cli") cli(...args);
  else if (cmd === "model") await modelCommand(...args);
  else if (cmd === "shots") console.log(shots(...args).join("\n"));
  else if (cmd === "limits") await limitsCommand(...args);
  else if (cmd === "gc") await gcCommand(...args);
  else if (cmd === "status") await engine({ op: "status", taskId: a });
  else if (cmd === "queue") await queueCommand(...args);
  else if (cmd === "chat") await chatCommand(...args);
  else if (cmd === "analyst") await analystCommand(...args);
  else if (cmd === "update") await updateCommand(...args);
  else if (cmd === "celeris") await celerisCommand(...args);
  else if (cmd === "context") await contextCommand(args);
  else if (cmd === "usage") await usageCommand(args);
  else if (cmd === "task") {
    const t = parseTask(args);
    await engine({ op: "create", project: t.project === "-" ? undefined : path.resolve(t.project), title: t.title, description: t.description, team: t.team, playbook: t.playbook, ...(t.design ? { design: t.design } : {}), ...(t.development ? { development: t.development } : {}), ...(t.credentials ? { credentials: t.credentials } : {}), requestedBy: `${env.owner()} da terminale` });
  } else if (cmd === "retry") await engine({ op: "retry", taskId: a, note: b });
  else if (cmd === "solo") {
    if (!a || !b) throw new Error('uso: yano solo <task> "motivo"');
    await engine({ op: "solo", taskId: a, reason: args.slice(1).join(" "), by: `${env.owner()} da terminale` });
  } else if (cmd === "waive") {
    if (!a || !b) throw new Error('uso: yano waive <task> "motivo"');
    await engine({ op: "skipVisual", taskId: a, reason: args.slice(1).join(" "), by: `${env.owner()} da terminale` });
  } else if (cmd === "extend") {
    const n = Number(String(b ?? "").replace(/m$/i, "")) * (/m$/i.test(String(b ?? "")) ? 1e6 : 1);
    if (!a || !n || !args[2]) throw new Error('uso: yano extend <task> <token|NM> "motivo"');
    await engine({ op: "extend", taskId: a, tokens: n, reason: args.slice(2).join(" ") });
  }
  // La verifica dell'utente (contratto v29): conferma, ripresa, rifiuto con nota.
  else if (cmd === "ok") {
    // yano ok t5 [difetti N] ["nota"]: i difetti trovati in verifica misurano la qualità (yano scheda).
    const i = args.indexOf("difetti");
    const defects = i >= 0 ? Number(args[i + 1]) : undefined;
    if (i >= 0 && !(Number.isInteger(defects) && defects >= 0)) throw new Error("uso: yano ok <task> [difetti N] [\"nota\"]");
    const note = args.slice(1).filter((x, k) => i < 0 || (k + 1 !== i && k + 1 !== i + 1)).join(" ").trim();
    await engine({ op: "ok", taskId: a, by: `${env.owner()} da terminale`, ...(defects !== undefined ? { defects } : {}), ...(note ? { note } : {}) });
  }
  else if (cmd === "scheda") await scorecardCommand(args);
  else if (cmd === "no") await engine({ op: "resume", taskId: a, roles: [], note: b, by: `${env.owner()} da terminale` });
  else if (cmd === "resume") {
    const r = parseResume(args);
    await engine({ op: "resume", taskId: r.taskId, roles: r.roles, note: r.note, by: `${env.owner()} da terminale` });
  }
  else if (cmd === "close" || cmd === "cancel") {
    if (!a) throw new Error("uso: yano cancel <task>");
    await engine({ op: "close", taskId: a });
  }
  // `yano app` ha due funzioni diverse: ambienti (t67: list|add|env) e comando di avvio della
  // QA visuale (t77: <task> [--remove] -- <argv>, mai passato da una shell). Gli id dei task
  // (t66…) non sono mai list/add/env, quindi la prima parola basta a distinguerle; senza
  // argomenti vale come `list`, come su main.
  else if (cmd === "app") {
    if (!a || ["list", "add", "env"].includes(a)) await appCommand(a ?? "list", b, ...args.slice(2));
    else {
      const r = parseApp(args);
      await engine({ op: "app", taskId: r.taskId, argv: r.argv, remove: r.remove, by: `${env.owner()} da terminale` });
    }
  }
  else if (cmd === "release") await releaseCommand(a, b, ...args.slice(2));
  else if (cmd) throw new Error(`comando sconosciuto: ${cmd} (yano --help)`);
  else console.log(USAGE);
} catch (e) {
  console.error(`yano: ${e.message}`);
  process.exitCode = 1;
} finally {
  prompt?.close();
}
