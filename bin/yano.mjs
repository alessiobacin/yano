#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyFallback, swapText, modeText } from "../src/fallback.mjs";
import { ROOT, HOME, BROKER, OUTSIDE_TEAMS, existsTeam, listTeams, loadPlaybook, loadTeam, teamRuleErrors, loadLevels, levelsFile, readActive, levelsHash, resolveTeam, seedLevels, setModel, teamDir, writeJson, readJson } from "../src/config.mjs";
import * as apiGuide from "../src/apiguide.mjs";
import * as apiSource from "../src/apisource.mjs";
import * as providers from "../src/providers.mjs";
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
import { limitsShow, parallelTouched, setLimit, setParallelLimit, PARALLEL_FIELDS, PARALLEL_RANGES } from "../src/limits.mjs";
import * as notify from "../src/notify.mjs";
import * as whatsapp from "../src/whatsapp.mjs";
import * as mcp from "../src/mcp.mjs";
import { help, usage } from "../src/help.mjs";
import { mcpCommand } from "../src/mcpcli.mjs";
import * as mcpManage from "../src/mcpmanage.mjs";
import * as pendingApi from "../src/pending.mjs";
import * as supervisionApi from "../src/supervision.mjs";
import * as mcptoolsApi from "../src/mcptools.mjs";
import * as apitoolsApi from "../src/apitools.mjs";
import * as statuspage from "../src/statuspage.mjs";
import * as env from "../src/env.mjs";
import * as vault from "../src/vault.mjs";
import * as teamConfig from "../src/teamconfig.mjs";
import * as teamExtras from "../src/teamextras.mjs";
import * as appsApi from "../src/apps.mjs";
import * as projectsApi from "../src/projects.mjs";
import * as serverCli from "../src/server.mjs";
import * as teams from "../src/teams.mjs";
import * as paperclip from "../src/paperclip.mjs";
import * as diary from "../src/diary.mjs";
import * as memory from "../src/memory.mjs";
import { omSearch, formatHits } from "../src/omshim.mjs";
import { startCodeMcp } from "../src/codemcp.mjs";
import { scan, writeScan, readTools } from "../src/scan.mjs";
import * as packFile from "../src/pack.mjs";
import * as design from "../src/design.mjs";
import { splitArgs, SPECS, parseTask, parseQueueAdd, parseDesign, parseScan, parseContext, parseResume, parseCeleris, parseAnalystStats, parseMemory, parseApp, parseModelTask, parseChat, parseApprove, parseInventory, parseParity, parseLimits } from "../src/cliargs.mjs";
import { inventory } from "../src/inventory.mjs";
import readline from "node:readline";

const [cmd, ...args] = process.argv.slice(2);

const has = (bin) => spawnSync("/usr/bin/env", ["bash", "-c", `command -v "$1"`, "_", bin]).status === 0;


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
  console.log(health.report(checks).replace(/^(ok|FAILED|GUASTO)(\s+)(segreti|memoria)\b/gm, (_, s, g, n) => `${s}${g}${n === "segreti" ? "vault" : "memory"}`).replace(/non salvati/g, "not saved"));
  console.log(`${enginePid() ? "ok    " : "DOWN  "} engine`);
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
  else console.log(cards.length ? table(cards) : "no task in the last days");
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
    console.log(`compaction threshold ${formatTokens(lim.threshold)} tokens · tasks considered: ${recent.length} (${args.includes("--all") ? "all" : "last " + days + " days"})`);
    console.log("\nrole       deliveries inferences    read/inference   cache   output");
    for (const r of rows) console.log(`${r.role.padEnd(14)} ${String(r.deliveries).padStart(8)} ${String(r.usage.inferences).padStart(10)} ${formatTokens(r.avgReadPerInference).padStart(16)} ${(Math.round(r.cacheRatio * 100) + "%").padStart(7)} ${formatTokens(r.usage.output).padStart(8)}`);
    console.log(state.findings.length ? `\nPROBLEMI APERTI (${state.findings.length}):` : "\nno open problem");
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
  console.log(`compaction threshold: ${threshold} tokens (YANO_CONTEXT_TOKENS)`);
  if (!models.length) console.log(`models: none in ${file} (llmProxy is not configured here)`);
  for (const m of models) {
    const override = compaction.modelOverrides?.[`llmproxy/${m.id}`];
    console.log(`  ${m.id}  window ${m.contextWindow} → compacts above ${effectiveThreshold(m.contextWindow, override)}${override ? ` (reserveTokens ${override.reserveTokens})` : " (pi default)"}`);
  }
  console.log("sessions: yano-<task>-<role>-<step>, one per step and the same one in correction rounds");
  if (probe) {
    const r = await health.checkCache({ file });
    console.log(`prompt cache: ${r.ok ? r.cache.line : r.detail}`);
    writeJson(saved, { at: new Date().toISOString(), probe: r.ok ? r.cache : { error: r.detail } });
    if (!r.ok) process.exitCode = 1;
    return;
  }
  const last = fs.existsSync(saved) ? readJson(saved)?.probe : null;
  console.log(`prompt cache: ${last?.line ?? last?.error ?? "never tested (yano context --probe)"}`);
}

async function up({ foreground = false } = {}) {
  if (enginePid()) throw new Error("yano is already running (yano health for the state, yano down to stop it)");
  persist.clearStopped();
  env.migrateVault();
  herdr.prepareAgentDirs();
  // Il file ~/.yano/memory-off spegne la memoria degli agenti per questo processo e per il motore.
  if (process.env.YANO_MEMORY === undefined && fs.existsSync(path.join(os.homedir(), ".yano", "memory-off"))) process.env.YANO_MEMORY = "off";
  await applyEnv({ quiet: true });
  await health.startBroker();
  const secrets = await health.startVault();
  if (secrets.reason) console.log(`secrets: ${secrets.reason}`);
  // Anche dopo un riavvio del Mac: `yano boot` passa da qui.
  const mem = await memory.start({ log: (m) => console.log(m) });
  console.log(`memory: ${mem.started ? "started" : mem.reason}`);
  for (const team of resident()) await box.ensureBox(team);
  // Le immagini dei team già usati si aggiornano adesso: dentro il motore la build fermerebbe tutto.
  for (const team of box.boxTeams()) if (loadTeam(team).onDemand && spawnSync("docker", ["container", "inspect", box.boxName(team)], { stdio: "ignore" }).status === 0) await box.buildImage(team);
  // Modelli esauriti: prima di decidere se partire si calcola il fallback (modalità degradata, ex q86).
  try {
    const fb = await applyFallback({ probe: (m) => health.probeModel(m) });
    if (fb.error) console.log(`modelli: ${fb.error}`);
    else if (fb.mode) console.log(`modelli: ${modeText(fb)}`);
    else if (fb.swaps.length) console.log(`models: FALLBACK ACTIVE, ${swapText(fb.swaps)} (degraded mode)`);
  } catch (err) { console.log(`models: fallback not computed (${err.message})`); }
  // I team in container si controllano dopo: il loro gateway parte col motore.
  const checks = await check({ boxes: false });
  const vital = health.vitalFails(checks);
  if (vital.length) throw new Error("essential services are failing (see above): not starting");
  fs.mkdirSync(path.dirname(engineFile), { recursive: true });
  // L'orchestratore riparte sempre da una tab nuova (la conversazione viene ripresa).
  if (fs.existsSync(orchFile)) { herdr.closeTab(readJson(orchFile)); fs.rmSync(orchFile); }
  const childEnv = { ...process.env, YANO_HOME: HOME, YANO_BROKER: BROKER };
  delete childEnv.NODE_ENV;
  const daemon = [path.join(ROOT, "src", "daemon.mjs")];
  const out = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, daemon, { cwd: ROOT, env: childEnv, detached: !foreground, stdio: ["ignore", out, out] });
  console.log(`yano started (engine in the background, log: ${logFile}). In Herdr open the "yano" workspace.`);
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
  console.log(`${new Date().toISOString()} automatic start`);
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
    console.log(`Start at login enabled (from the next login): ${autostart.PLIST}`);
    if (!enginePid()) console.log("To use it now: yano up");
  } else if (action === "off") {
    const running = enginePid();
    const stopped = autostart.disable();
    console.log("Start at login disabled.");
    // Se yano girava sotto launchd, si è fermato con lui: lo riavvio a mano.
    if (running && stopped) {
      for (let i = 0; i < 20 && enginePid(); i++) await new Promise((r) => setTimeout(r, 500));
      if (!enginePid()) await up();
    }
  } else console.log(fs.existsSync(autostart.PLIST) ? "start at login: on" : "start at login: off");
}

// Memoria degli agenti (contratto v19, F): indice locale, ricerca vera, tetti stretti.
async function memoryCommand(...rest) {
  const { action, query, id: removeId, ns, about, task: onlyTask, limit, json } = parseMemory(rest);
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
    console.log(`memory: ${p.ok ? "active" : "stopped"} (${memory.baseUrl()})${p.ok ? "" : ` — ${p.detail}`}`);
    console.log("backend: omni-memory");
    console.log(`memories: ${rows.length}${rows.length ? "" : " (none written so far)"}`);
    for (const [name, n] of Object.entries(byNs).sort()) console.log(`  ${name}: ${n}`);
    console.log(`saved: ${saved} · waiting: ${pending} · failed: ${failed}`);
    // Il guasto non sparisce: si legge l'ultimo motivo sanzionato.
    const bad = rows.find((r) => r.status !== "salvato");
    if (bad) console.log(`last error: ${bad.ns} ${bad.kind ?? "-"} — ${bad.error ?? "waiting to be written"}`);
    return;
  }
  if (action === "list") {
    const rows = memory.index({ ns, taskId: onlyTask, limit });
    const label = (s) => (s === "salvato" ? "salvato" : s === "failed" ? "fallito" : "in attesa");
    for (const r of rows) console.log(`${r.id ?? r.hash}  ${r.kind ?? "-"}  ${r.ns}  ${r.task}  ${r.at ?? "-"}  ${label(r.status)}${r.error ? ` (${r.error})` : ""}`);
    if (!rows.length) console.log("no memory in the index");
    return;
  }
  if (action === "search") {
    const q = query;
    if (!q) throw new Error('usage: yano memory search "<text>" [--ns N | --about infra|<project>|all] [--limit N]');
    // --about: tutta la memoria om, non solo ciò che ha scritto yano (è la vista dell'orchestratore).
    if (about !== undefined) return console.log(formatHits(await omSearch({ query: q, about, limit })));
    const names = ns ? [ns] : [...new Set([...memory.index({ limit: 100_000 }).map((r) => r.ns), "utente"])];
    let found = 0;
    for (const name of names) {
      const r = await memory.search(name, q, { limit });
      if (!r.ok) {
        console.error(`memory not available: ${r.error}`);
        process.exitCode = 1;
        return;
      }
      for (const m of r.items) {
        found += 1;
        console.log(`[${m.kind ?? "?"}${m.meta?.task ? ` · ${m.meta.task}` : ""}] ${name}  ${String(m.text).replace(/\s+/g, " ").slice(0, 300)}`);
      }
    }
    if (!found) console.log("no memory found");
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
      const f = await memory.flush(task, { save: () => saveTask(task.id, task), onError: (reason) => console.error(`memory not written: ${reason}`) });
      rewritten += f.written;
      saveTask(task.id, task);
    }
    console.log(`recovered: ${recovered} · rewritten: ${rewritten} · not recoverable: ${unrecoverable}`);
    if (unrecoverable) process.exitCode = 1;
    return;
  }
  if (action === "rm") {
    const id = removeId;
    if (!id) throw new Error("usage: yano memory rm <id> [--ns N]");
    const hits = memory.index({ ns, limit: 100_000 }).filter((r) => r.id === id || r.hash === id);
    if (!hits.length) throw new Error(`unknown memory: ${id}`);
    const withId = hits.filter((h) => h.id);
    if (!withId.length) throw new Error(`memory without a remote id: ${id} (it is not saved: use yano memory retry)`);
    // Prima a monte: se il servizio rifiuta, in locale non cambia niente (niente falso successo).
    for (const hit of withId) {
      const r = await memory.remove({ ns: hit.ns, id: hit.id });
      if (!r.ok) {
        console.error(`not deleted: ${r.error}`);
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
    const line = (label, g) => `${label}: ${g.steps} steps, ${g.tokens} average tokens, ${g.rounds} average rounds, ${g.chars} characters of memory`;
    console.log(line("with memory", data.on));
    console.log(line("without memory", data.off));
    console.log("comparison: two identical tasks, one started with YANO_MEMORY=off");
    return;
  }
  if (action === "start") {
    const r = await memory.start({ log: (m) => console.log(m) });
    console.log(`memory: ${r.started ? "started" : r.reason}`);
    return;
  }
  throw new Error(`unknown action: ${action} (status, list, search, retry, rm, stats)`);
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
  console.log("yano stopped. The tabs of running tasks stay open; `yano close <task>` with the engine running closes them.");
}

// Pulizia dei worktree dei task conclusi: `yano gc` mostra cosa toglierebbe, `yano gc --apply` lo toglie.
async function gcCommand(...args) {
  const { gcTeam, DEFAULT_KEEP_HOURS } = await import("../src/gc.mjs");
  const apply = args.includes("--apply");
  const i = args.indexOf("--keep-hours");
  const keepHours = i >= 0 ? Number(args[i + 1]) : DEFAULT_KEEP_HOURS;
  if (!Number.isFinite(keepHours) || keepHours < 0) throw new Error("--keep-hours wants a number of hours (0 or more)");
  const tasks = await engine({ op: "status" }, { print: false });
  for (const team of box.boxTeams()) {
    const r = await gcTeam({ team, tasks, apply, keepHours, log: console.log });
    console.log(`${team}: ${r.plan.remove.length} to remove, ${r.plan.keep.length} stay${apply ? `, removed ${r.removed.length}` : " (dry run: add --apply)"}`);
    for (const x of r.plan.remove) console.log(`  ${x.name} (${x.status})`);
  }
}

async function engine(msg, { print = true, timeout } = {}) {
  const client = connect({ reconnectPeriod: 0 });
  try {
    await new Promise((res, rej) => { client.once("connect", res); client.once("error", rej); client.once("close", () => rej(new Error(`broker not reachable (${BROKER})`))); });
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
    console.log(`Key: ${s.key ? "present" : "missing (CELERIS_API_KEY in ~/.yano/.env)"}`);
    console.log(`Project: ${s.project ? "enabled" : "off (only the yano repo, or: yano celeris allow <project>)"}`);
    console.log(`Mode: ${s.shadow ? "shadow (the engine decides, Celeris records)" : "live"}`);
    for (const [use, u] of Object.entries(s.uses)) console.log(`  ${use.padEnd(8)} ${u.enabled ? "on " : "off"} threshold ${u.threshold}`);
    console.log(`Today: ${s.today.calls} calls, ${s.today.inputTokens} tokens, ${s.today.usd.toFixed(6)} USD (cap ${s.caps.callsPerDay} calls / ${s.caps.inputTokensPerDay} tokens / ${s.caps.usdPerDay} USD)`);
    if (s.fallbacks.length) console.log(`Latest fallbacks: ${s.fallbacks.map((f) => `${f.use}:${f.fallback}`).join(", ")}`);
    return;
  }
  if (sub === "report") {
    const rep = celeris.report(days === undefined ? {} : { days: Number(days) || 30 });
    console.log(`Last ${rep.days} days · ${rep.price.usdPerMillionInputTokens} USD/M input (${rep.price.source})`);
    for (const [use, u] of Object.entries(rep.uses)) {
      const score = u.precision != null ? `precisione ${pct(u.precision)} richiamo ${pct(u.recall)}` : `accuratezza ${pct(u.accuracy)}`;
      console.log(`${use.padEnd(8)} cases ${u.cases} · ${score} · Brier ${u.brier == null ? "n/a" : u.brier.toFixed(3)} · ECE ${u.ece == null ? "n/a" : u.ece.toFixed(3)} · p50 ${u.p50 ?? "n/a"} ms · p95 ${u.p95 ?? "n/a"} ms · ${u.inputTokens} tokens · ${u.costUsd.toFixed(6)} USD · net saving ${u.savingsUsd.toFixed(6)} USD · error cost ${u.errorCostUsd == null ? "n/a" : `${u.errorCostUsd.toFixed(6)} USD`} · ${u.gate.pass ? "above threshold" : "below threshold"}${u.gate.pass ? "" : ` (${u.gate.reasons.join("; ")})`}`);
    }
    console.log(`Nota prezzo: ${rep.price.note}`);
    return;
  }
  if (sub === "on") {
    const r = celeris.activate(arg, { force });
    if (!r.ok) {
      process.exitCode = 1;
      console.log(`${arg} stays off: ${r.reasons.join("; ")}`);
      return;
    }
    console.log(`${arg}: on${r.forced ? " (forced below threshold, recorded in the log)" : ""}`);
    return;
  }
  if (sub === "off") {
    celeris.deactivate(arg);
    console.log(`${arg}: off`);
    return;
  }
  if (sub === "allow") {
    if (!arg) throw new Error("usage: yano celeris allow <project>");
    celeris.allow(path.resolve(arg));
    console.log(`${path.resolve(arg)}: enabled for Celeris`);
    return;
  }
  if (sub === "eval") {
    if (!arg) throw new Error("usage: yano celeris eval <use> <samples.jsonl>");
    const file = samplesFile;
    if (!file) throw new Error("usage: yano celeris eval <use> <samples.jsonl>");
    const samples = fs.readFileSync(path.resolve(file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    if (!samples.length || samples.some((s) => typeof s.state !== "string" || s.label === undefined)) throw new Error("every line needs state (text) and label (true label)");
    const results = await celeris.evaluate(arg, samples, { project: process.cwd() });
    const rep = celeris.report().uses[arg];
    const scored = rep.precision != null ? `precisione ${pct(rep.precision)} richiamo ${pct(rep.recall)}` : `accuratezza ${pct(rep.accuracy)}`;
    console.log(`evaluated ${results.length} samples for ${arg}: ${results.filter((r) => r.fallback === null).length} decisions, ${results.filter((r) => r.fallback).length} fallbacks`);
    console.log(`${arg}: casi ${rep.cases} · ${scored} · ${rep.gate.pass ? "sopra soglia" : `sotto soglia (${rep.gate.reasons.join("; ")})`}`);
    return;
  }
  if (sub === "clear") {
    console.log(`today's log cleared (${celeris.clear()} lines of other days stay)`);
    return;
  }
  throw new Error("usage: yano celeris [status|report [--giorni N]|on <use> [--force]|off <use>|allow <project>|eval <use> <samples.jsonl>|clear]");
}

// L'aggiornamento del motore: cosa è in sospeso e come riprovare (contratto v14, D4).
async function updateCommand(...rest) {
  const [action = "status"] = rest;
  if (!enginePid()) throw new Error("the engine is not running (yano up)");
  if (action === "retry") {
    const r = await engine({ op: "selfUpdate", action: "retry" }, { print: false });
    console.log(`update rescheduled: phase ${r.phase} — the queue restarts by itself when the test suite passes`);
    return;
  }
  if (action !== "status") throw new Error("usage: yano update [status|retry]");
  // I tre servizi, col commit che eseguono: un gestore segreti vecchio si vede qui (contratto v24, F).
  const services = async () => {
    console.log("servizi:");
    console.log(health.report(await health.checkServices()));
  };
  const s = await engine({ op: "selfUpdate", action: "status" }, { print: false });
  const sha = (v) => String(v ?? "").slice(0, 7);
  if (s.phase === "idle") {
    console.log(`no pending update (HEAD ${sha(s.head)})`);
    if (s.lastGood) console.log(`last good version: ${sha(s.lastGood.commit)} (${s.lastGood.at})`);
    await services();
    return;
  }
  console.log(`yano update: ${s.phase}${s.reason ? ` — ${s.reason}` : ""}`);
  if (s.taskId) console.log(`task that triggered it: ${s.taskId}`);
  if (s.commit) console.log(`commit da attivare: ${sha(s.commit)}${s.from ? ` (da ${sha(s.from)})` : ""}`);
  if (s.files?.length) console.log(`files that change the engine: ${s.files.join(", ")}`);
  if (s.images) console.log("team images to rebuild: yes");
  console.log(`tentativi di rollback: ${s.attempts}`);
  if (s.lastGood) console.log(`last good version: ${sha(s.lastGood.commit)} (${s.lastGood.at})`);
  console.log(`HEAD attuale di ${s.root}: ${sha(s.head)}`);
  if (s.phase === "tests_failed" || s.phase === "broken") console.log("to retry after fixing: yano update retry");
  await services();
}

// La coda: umile tabella, una riga per voce, nell'ordine degli id.
async function whatsappCommand(...args) {
  const [action = "status", ...more] = args;
  // Gli stessi flag dichiarati in SPECS.whatsapp (la guardia di test/cli-args.test.mjs li confronta
  // con la riga di USAGE). `splitArgs` conserva i trattini: le chiavi sono `--phone`, `--by`, …
  const { values: flags, positional: rest } = splitArgs(more, SPECS.whatsapp);
  const need = (value, usage) => {
    if (value === undefined || value === true || value === "") throw new Error(`usage: ${usage}`);
    return value;
  };
  if (action === "setup") {
    const project = need(rest[0], "yano whatsapp setup <project> --channel evolution|cloud --secret <name> [--base-url url]");
    const r = await whatsapp.setup(project, {
      channel: flags["--channel"], secret: flags["--secret"], baseUrl: flags["--base-url"], instance: flags["--instance"],
      phoneNumberId: flags["--phone-number-id"], interval: flags["--interval"], cap: flags["--cap"],
    });
    return console.log(r.line);
  }
  if (action === "status") {
    const lines = whatsapp.status(rest[0]);
    if (!lines.length) return console.log("WhatsApp not configured (yano whatsapp setup <project> --channel evolution --secret <name>)");
    for (const line of lines) console.log(line);
    return;
  }
  if (action === "list") {
    const lines = whatsapp.list(rest[0], { all: !!flags["--all"] });
    if (!lines.length) return console.log("the WhatsApp queue is empty");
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
    const r = await whatsapp.approve(project, target, { by: need(flags["--by"], '--by "<who>" is required'), code: flags["--code"] }, { deliver: notify.send });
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
  throw new Error("usage: yano whatsapp setup|status|list|consent|optout|send|approve|cancel|off");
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
    console.log(`at most ${max} tasks at a time`);
    // Un aggiornamento in sospeso ferma la coda: la riga dice perché e cosa fare (v14, D2).
    if (update) console.log(`yano update: ${update.phase}${update.reason ? ` — ${update.reason}` : ""} (yano update)`);
    // Coda ferma per un guasto d'ambiente: il motivo intero, multi-riga, e cosa succede (v27, E).
    if (blocked) {
      console.log(`queue stopped: ${blocked.reason}`);
      console.log("entries stay waiting; the queue retries by itself when the check passes");
    }
    if (!items.length) return console.log("the queue is empty");
    // Le concluse di solito non interessano: si nascondono e la riga finale dice quante sono e come vederle.
    const { lines, concluded } = queueFile.listing(items, { all });
    for (const line of lines) console.log(line);
    if (!all && concluded) console.log(`${concluded} done: yano queue list --all`);
    return;
  }
  if (action === "add") {
    const { project, title, brief, team, playbook, after, needsUser, parallel, design: choice, development, replaces } = parseQueueAdd(more);
    const { item } = await engine({ op: "queue", action: "add", project: project === "-" ? "-" : path.resolve(project), title, description: brief, team, playbook, after, needsUser, parallel, ...(choice ? { design: choice } : {}), ...(development ? { development } : {}), ...(replaces ? { replaces } : {}) }, { print: false });
    console.log(`${item.id}: queued (${item.status})`);
    return;
  }
  if (action === "remove") {
    if (!more[0]) throw new Error("usage: yano queue remove <id>");
    const { removed } = await engine({ op: "queue", action: "remove", id: more[0] }, { print: false });
    console.log(`${removed}: removed from the queue`);
    return;
  }
  if (action === "after") {
    if (!more[0] || !more[1]) throw new Error("usage: yano queue after <id> <qN,qN | ->");
    const after = more[1] === "-" ? [] : more[1].split(",").map((s) => s.trim()).filter(Boolean);
    const { item } = await engine({ op: "queue", action: "after", id: more[0], after }, { print: false });
    console.log(`${item.id}: after ${item.after.join(", ") || "nothing"} (${item.status})`);
    return;
  }
  if (action === "start") {
    if (!more[0]) throw new Error("usage: yano queue start <id>");
    const { item } = await engine({ op: "queue", action: "start", id: more[0] }, { print: false });
    console.log(`${item.id}: released (${item.status})`);
    return;
  }
  if (action === "max") {
    const { max } = await engine({ op: "queue", action: "max", ...(more[0] === undefined ? {} : { value: more[0] }) }, { print: false });
    console.log(`at most ${max} tasks at a time`);
    return;
  }
  throw new Error("usage: yano queue [list] | add | remove <id> | start <id> | max [n]");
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
    // Un campo mai toccato non vale il suo predefinito: il motore usa la regola storica (coda, 1 per progetto, 1 sugli stessi file).
    const touched = parallelTouched();
    const inForce = { maxParallelGlobal: queueFile.setMax(queueFile.load()), maxParallelSameProject: 1, maxParallelOverlapping: 1 };
    for (const [name, value] of Object.entries(inForce)) if (!touched[name]) shown.parallel[name].value = shown.effective[name] = value;
    if (json) return console.log(JSON.stringify(shown, null, 2));
    for (const name of Object.keys(shown.fields)) {
      const f = shown.fields[name];
      console.log(`${name}: ${shown.effective[name]} ${f.unit} — ${f.description}`);
      console.log(`  effect: ${f.effect}`);
    }
    for (const name of PARALLEL_FIELDS) {
      const p = shown.parallel[name];
      console.log(`${name}: ${p.value} — ${p.description}`);
      console.log(`  effect: ${p.field.effect}`);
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
      if (field !== "overlapPolicy" && !Number.isSafeInteger(value)) throw new Error(`invalid value for ${field}: an integer between ${PARALLEL_RANGES[field][0]} and ${PARALLEL_RANGES[field][1]} is required`);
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
    if (typeof data !== "object" || !data || !Object.keys(data).length) throw new Error("empty answer from the engine for limitsGrant: no confirmation");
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
    if (typeof data !== "object" || !data || !Object.keys(data).length) throw new Error("empty answer from the engine for limitsAnswer: no confirmation");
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
    console.log(`analyst: ${cfg.enabled ? "on" : "off"}, at ${cfg.at}${next ? ` — next: ${Date.parse(next) <= Date.now() ? "now" : when(next)}` : ""}`);
    console.log(`today's spending: ${spend.input + spend.output} tokens (${spend.input} in / ${spend.output} out), cap ${cfg.caps.tokensPerDay}`);
    console.log(`last analysis: ${cfg.lastRun ? when(cfg.lastRun) : "never"}${cfg.lastDay ? ` (day ${cfg.lastDay})` : ""}`);
    const open = analyst.loadProposals().items.filter((i) => ["hypothesis", "running", "proposed", "accepted", "postponed"].includes(i.status));
    console.log(open.length ? open.map((i) => `  ${i.id}  ${i.status.padEnd(10)} ${i.title}`).join("\n") : "  no open proposal");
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
      ? items.map((i) => `${i.id}  ${i.status.padEnd(10)} ${i.title}${i.numbers ? `  (tokens ${i.numbers.delta?.value ?? 0}%)` : ""}${i.needsApproval?.length ? `  — needs your ok: ${i.needsApproval.join(", ")}` : ""}`).join("\n")
      : "no proposal");
    return;
  }
  if (action === "report") {
    const day = more[0] ?? analyst.dayBefore();
    const file = analyst.reportFile(day);
    if (!fs.existsSync(file)) throw new Error(`no report for ${day}`);
    console.log(fs.readFileSync(file, "utf8"));
    return;
  }
  if (action === "web" && !more.length) {
    const web = analyst.loadConfig().web ?? {};
    return console.log(Object.keys(web).length ? Object.entries(web).map(([n, d]) => `${n}  ${d?.url ?? ""}`).join("\n") : "no web search configured (yano analyst web <name> <url>)");
  }
  // Le azioni che scrivono passano dal motore: senza motore l'errore è chiaro (contratto v20, D).
  if (!enginePid()) throw new Error("the engine is not running (yano up)");
  if (action === "run") {
    const r = await engine({ op: "analyst", action: "run" }, { print: false });
    if (!r.ran) return console.log(`analysis not run: ${r.reason ?? "nothing to do"}`);
    console.log(`analysis of ${r.day}: ${r.proposals.length} proposals, ${r.news} news, ${r.sent ? "message sent" : "nothing sent"} (cost ${r.cost.input} in / ${r.cost.output} out)`);
    return;
  }
  if (["accept", "reject", "postpone"].includes(action)) {
    if (!more[0]) throw new Error(`usage: yano analyst ${action} p<n> [note]`);
    const r = await engine({ op: "analyst", action: "answer", id: more[0], verdict: action, note: more.slice(1).join(" ") }, { print: false });
    console.log(analyst.answerText(r));
    return;
  }
  if (action === "at") {
    const r = await engine({ op: "analyst", action: "at", value: more[0] }, { print: false });
    console.log(`analysis at ${r.at} — next: ${when(r.next)}`);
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
    console.log(names.length ? names.map((n) => `${n}  ${r.web[n]?.url ?? ""}`).join("\n") : "no web search configured (yano analyst web <name> <url>)");
    return;
  }
  throw new Error("usage: yano analyst [status] | run | stats [--date YYYY-MM-DD] | proposals | accept|reject|postpone p<n> | at \"HH:MM\" | on | off | budget [n] | web [name url|off] | report [YYYY-MM-DD]");
}

function cli(sub, team = "dev", role, command, note) {
  if (sub === "add") {
    const t = loadTeam(team);
    if (!t.agents[role]) throw new Error(`unknown role: ${role}`);
    if (!command || !note) throw new Error("usage: yano cli add <team> <role> <command> \"what it is for\"");
    (t.agents[role].cli ??= {})[command] = note;
    writeJson(path.join(teamDir(team), "team.json"), t);
    console.log(`${command} added to ${team}/${role}${has(command) ? "" : " (warning: it is not installed)"}. Applies to new tasks.`);
  } else for (const [r, a] of Object.entries(loadTeam(team).agents)) console.log(`${r}: ${Object.keys(a.cli ?? {}).join(", ")}`);
}

// Livelli (contratto v32): uno sguardo ai modelli risolti, o un cambio che o passa tutto o non scrive.
async function modelCommand(sub, ...rest) {
  // Provider diretti (OpenAI, Anthropic…): chi è pronto, i loro modelli, quelli aggiunti a mano.
  if (sub === "providers") {
    const list = providers.overview();
    return console.log(rest.includes("--json") ? JSON.stringify(list) : list.map((p) => `${p.ready ? "✓" : " "} ${p.id.padEnd(14)} ${p.label.padEnd(18)} ${p.ready ? "ready" : `yano env set ${p.keyName}`}`).join("\n"));
  }
  if (sub === "list") {
    const json = rest.includes("--json");
    const which = rest.find((a) => !a.startsWith("--")) ?? "llmproxy";
    const models = which === "llmproxy" ? await health.listModels() : (await providers.listModels(which)).map((m) => providers.idOf(which, m));
    return console.log(json ? JSON.stringify(models) : models.join("\n"));
  }
  if (sub === "provider") {
    const { values, positional: [action, id] } = splitArgs(rest, SPECS.model);
    if (action === "rm" && id) { providers.remove(id); return console.log(`provider ${id} removed`); }
    if (action !== "add" || !id || !values["--url"]) throw new Error("usage: yano model provider add <name> --url <https://…/v1> [--api openai|anthropic] [--label text] [--no-key] | rm <name>");
    providers.add(id, { url: values["--url"], api: values["--api"], label: values["--label"], noKey: values["--no-key"] === true });
    return console.log(`provider ${id} added${values["--no-key"] ? "" : `; now its key: yano env set ${providers.keyName(id)}`}`);
  }
  if (sub === "set") {
    const message = await setModel(rest, { listModels: health.listModels, probeModel: health.probeModel });
    console.log(`${message}. Applies to new tasks.`);
    if (rest[0] === "orchestrator") console.log("the orchestrator reads its level at start: yano down and up.");
    return;
  }
  // I modelli dei controlli di un task già esistente (v38): il cambio globale non li tocca.
  if (sub === "task") {
    const { taskId, role, control, model } = parseModelTask(rest);
    const r = await engine({ op: "modelTask", taskId, ...(control !== undefined ? { model: control } : role ? { role, model } : {}) });
    if (r.changed?.length) console.log(`changed: ${r.changed.join(", ")} (this task only)`);
    console.log(`task ${r.taskId} (${r.state}): who worked ${r.authors.map((a) => `${a.model} [${a.steps.join(", ")}]`).join("; ") || "(none)"}`);
    for (const c of r.controls) console.log(`  ${c.role.padEnd(12)}${c.kind.padEnd(7)}${c.model ?? "(none)"}  checks ${c.checks.join(", ") || "(nothing)"}${c.conflicts.length ? `  CONFLITTO: ${c.conflicts.join(", ")}` : ""}`);
    console.log(`independent: ${r.independent ? "yes" : "no"}`);
    console.log(`candidates: ${r.candidates.map((c) => `${c.model} (${c.per.join(", ")})`).join("; ") || "(none)"}`);
    if (r.restart?.length) console.log(`al prossimo dispatch: ${r.restart.map((x) => `${x.role} su ${x.step}`).join(", ")} — poi yano retry ${r.taskId}`);
    return;
  }
  const levels = loadLevels();
  console.log(`levels: ${fs.existsSync(levelsFile) ? levelsFile : "built-in defaults, no file"}`);
  const active = readActive();
  if (active && active.base === levelsHash()) console.log(`  FALLBACK ACTIVE since ${active.since}: ${active.swaps.map((x) => `${x.level} ${x.from} → ${x.to}`).join("; ")} (it goes back by itself when the models answer)`);
  console.log(`  ${"orchestrator".padEnd(13)}${levels.orchestrator}`);
  console.log(`  ${"manager".padEnd(13)}${levels.manager}`);
  console.log(`  ${"workers".padEnd(13)}${levels.workers[0] ?? "-"} (reviewers), ${levels.workers.slice(1).join(", ") || "-"} (authors)`);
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
        console.log(`  WARNING ${err.message}`);
        continue;
      }
      for (const [role, a] of Object.entries(view.agents)) {
        const declared = t.agents[role] ?? {};
        resolved.set(role, [a.model, declared.model ? "explicit" : declared.level ?? (role === playbook.escalateTo ? "manager" : "worker")]);
      }
      resolved.set("advisor", [view.advisor?.model ?? "(off)", t.advisor?.model ? "explicit" : "level"]);
    }
    for (const [role, [model, how]] of resolved) console.log(`  ${role.padEnd(Math.max(13, role.length + 1))}${how.padEnd(10)}${model}`);
    for (const e of teamRuleErrors(t)) console.log(`  WARNING ${e}`);
  }
  console.log(`\navailable on llmProxy:\n  ${(await health.listModels()).join("\n  ")}`);
}

const sourcesFile = path.join(HOME, "sources.json");
// Chiede le variabili che il team usa e che non sono già nel .env.
async function askVariables(name) {
  const missing = env.teamVariables(loadTeam(name)).filter((v) => !env.read()[v.name] && !env.CORE.some((c) => c.name === v.name));
  if (!missing.length) return;
  if (!process.stdin.isTTY) return console.log(`    variables to set: ${missing.map((v) => `yano env set ${v.name}`).join("; ")}`);
  console.log(`    Variabili di ${name} (Invio = salta; restano in ${env.file}):`);
  for (const v of missing) {
    const secret = v.secret ?? /KEY|TOKEN|SECRET|PASS|PWD/.test(v.name);
    const answer = await ask(`    ${v.name}${v.required ? " (required)" : ""}${v.description ? ` — ${v.description}` : ""}${v.example ? ` e.g. ${v.example}` : ""}: `, { secret });
    if (answer) env.set(v.name, answer);
    else if (v.required) console.log(`    missing ${v.name}: yano env set ${v.name}`);
  }
}

// Vista, esportazione, aggiornamento e aggiunte a mano (skill). La composizione la cambia il creator.
// Un argomento che è un file: "~/…" si espande e "-" vuol dire "il contenuto arriva su stdin"
// (così Yano Studio passa i file caricati senza scrivere sul disco).
async function fileArgs(args, name) {
  const out = args.map((a) => (a.startsWith("~/") ? path.join(os.homedir(), a.slice(2)) : a));
  const i = out.indexOf("-");
  if (i === -1) return out;
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-stdin-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  out[i] = path.join(dir, typeof name === "function" ? name(text) : name);
  fs.writeFileSync(out[i], text, { mode: 0o600 });
  return out;
}
const packageName = (text) => (text.includes('"yano-agent/v1"') ? "stdin.yano-agent.json" : "stdin.yano-team.json");

async function teamManageCommand(sub, rest) {
  const json = rest.includes("--json");
  const yes = rest.includes("--yes");
  const check = rest.includes("--check");
  const args = rest.filter((a) => !["--json", "--yes", "--check"].includes(a));
  const out = (value, text) => console.log(json ? JSON.stringify(value) : text(value));
  const confirm = async (question) => {
    if (yes) return;
    if (!process.stdin.isTTY) throw new Error("confirmation needed: add --yes");
    if (!/^[ys]/i.test(await ask(`${question} [y/N] `))) throw new Error("cancelled");
  };
  if (sub === "show") {
    if (!args[0]) return out(teamConfig.overview(), (list) => list.map((t) => `${t.name.padEnd(32)} ${String(t.agents).padStart(2)} agents  ${t.kind}`).join("\n"));
    return out(teamConfig.detail(args[0]), (t) => [`${t.name} — ${t.label} (${t.kind})`, ...t.agents.map((a) => [
      `  ${a.role}${a.boss ? ` → reports to ${a.boss}` : ""}`,
      `    model: ${a.model ?? "-"}`,
      `    skills: ${a.skills.map((s) => (s.added ? `${s.name} (added)` : s.name)).join(", ") || "-"}`,
      `    MCP: ${a.mcp.map((m) => (m.added ? `${m.name} (added)` : m.name)).join(", ") || "-"}`,
      `    secrets: ${a.secrets.join(", ") || "-"}`,
    ].join("\n")), ...t.playbooks.map((p) => `  flow ${p.name}: ${p.steps.map((s) => (s.role ? `${s.id} (${s.role}${s.review ? ` / ${s.review}` : ""})` : s.id)).join(" → ")}`)].join("\n"));
  }
  if (sub === "export") {
    if (!args[0]) throw new Error("usage: yano team export <team> [file | -]");
    if (args[1] !== "-") return console.log(`created: ${teamConfig.exportTeam(args[0], args[1])}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-export-"));
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    return void process.stdout.write(fs.readFileSync(teamConfig.exportTeam(args[0], path.join(dir, `${args[0]}.yano-team.json`)), "utf8"));
  }
  if (sub === "apply") {
    if (!args[0]) throw new Error("usage: yano team apply <file> [--check] [--yes]");
    args[0] = (await fileArgs([args[0]], packageName))[0];
    const plan = teamConfig.planApply(args[0]);
    const text = (p) => (p.changes.length ? [`team ${p.name}: ${p.changes.length} files change`, ...p.changes.map((c) => `  ${c.change.padEnd(8)} ${c.file}`), ...(p.agentsAdded.length ? [`  new agents: ${p.agentsAdded.join(", ")}`] : []), ...(p.agentsRemoved.length ? [`  removed agents: ${p.agentsRemoved.join(", ")}`] : [])].join("\n") : `team ${p.name}: nothing to change`);
    if (check) return out(plan, text);
    if (!json) console.log(text(plan));
    if (!plan.changes.length) return json ? console.log(JSON.stringify({ ...plan, applied: false })) : undefined;
    await confirm("Apply these changes?");
    const done = teamConfig.applyTeam(args[0]);
    return out(done, (p) => [`team ${p.name} updated (applies to the next agent started)`, ...p.warnings.map((w) => `  warning: ${w}`)].join("\n"));
  }
  if (sub === "reset") {
    if (!args[0]) throw new Error("usage: yano team reset <team> [--yes]");
    await confirm(`Discard the local changes of ${args[0]}?`);
    teamConfig.resetTeam(args[0]);
    return console.log(`team ${args[0]} is back to the version shipped with yano`);
  }
  if (sub === "proposals") return out(teamConfig.proposals(), (list) => list.map((p) => `${p.status.padEnd(10)} ${p.type.padEnd(6)} ${p.name}${p.into ? ` → ${p.into}` : ""}  ${p.path}`).join("\n") || "No package delivered by the creator team.");
  if (sub === "cli") {
    const [action, team, role, command, ...more] = args;
    const option = (name) => (more.indexOf(name) >= 0 ? more[more.indexOf(name) + 1] : undefined);
    if (action === "rm" && command) {
      teamExtras.removeCli({ team, role, name: command });
      return console.log(`removed the command ${command} from ${team}/${role}`);
    }
    if (action !== "add" || !command) throw new Error('usage: yano team cli add <team> <role> <command> [--apt package | --npm package] [--note "what it is for"] | rm <team> <role> <command>');
    const packages = { apt: option("--apt"), npm: option("--npm") };
    packFile.withPackages("", { apt: [packages.apt].filter(Boolean), npm: [packages.npm].filter(Boolean) }); // stessi controlli dei pacchetti di un team
    teamExtras.addCli({ team, role, name: command, note: option("--note"), ...packages });
    console.log(`added the command ${command} to ${team}/${role}; it applies to the next agent started`);
    if (!packages.apt && !packages.npm) return;
    // L'immagine con il pacchetto nuovo si prepara subito, in sottofondo: il prossimo lavoro la trova pronta.
    const out = fs.openSync(path.join(HOME, "build.log"), "a", 0o600);
    spawn(process.execPath, [import.meta.filename, "build", team], { detached: true, stdio: ["ignore", out, out] }).unref();
    return console.log(`the container of ${team} is being prepared with the new package (a few minutes)`);
  }
  if (sub === "skill") {
    const [action, team, role, what] = args;
    if (action === "list" || !action) return out(teamExtras.skillCatalog().map(({ name, description, source }) => ({ name, description, source })), (list) => list.map((s) => `${s.name.padEnd(34)} ${s.source}`).join("\n"));
    if (action === "add" && what) return console.log(`added skill ${teamExtras.addSkill({ team, role, source: (await fileArgs([what], "SKILL.md"))[0] })} to ${team}/${role}; it applies to the next agent started`);
    if (action === "rm" && what) {
      teamExtras.removeSkill({ team, role, name: what });
      return console.log(`removed skill ${what} from ${team}/${role}`);
    }
    throw new Error("usage: yano team skill list | add <team> <role> <name|folder|SKILL.md> | rm <team> <role> <name>");
  }
}

async function teamCommand(sub, ...rest) {
  if (["show", "export", "apply", "reset", "proposals", "skill", "cli"].includes(sub)) return teamManageCommand(sub, rest);
  const lastSource = fs.existsSync(sourcesFile) ? readJson(sourcesFile).last : undefined;
  const where = (name) => (teamDir(name).startsWith(OUTSIDE_TEAMS + path.sep) ? "~/yano-work/teams" : "repo");
  if (!sub) {
    for (const t of listTeams()) console.log(`${t.name.padEnd(32)} ${Object.keys(t.agents).length} agents${t.onDemand ? ", on demand" : ""}${t.origin ? ", imported" : ""} — ${where(t.name)}\n    playbook: ${(t.playbooks ?? [t.playbook]).join(", ")}`);
    return;
  }
  if (sub === "pack") {
    if (!rest[0]) throw new Error("usage: yano team pack <folder> [file]");
    console.log(`created: ${packFile.pack(rest[0], rest[1])}`);
  } else if (sub === "list") {
    const source = rest[0] ?? lastSource;
    if (!source) throw new Error("usage: yano team list <folder or package>");
    const have = new Set(listTeams().map((t) => t.origin?.pack ?? t.name));
    for (const p of teams.readSource(source)) console.log(`${have.has(p.name) ? "✓" : " "} ${p.name.padEnd(32)} ${p.kind === "yano-agent" ? " 1 agent" : `${String(p.agents).padStart(2)} agents`}  ${p.description.slice(0, 90)}`);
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
    let local = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--all") all = true;
      else if (rest[i] === "--as" && rest[i + 1]) as = rest[++i];
      else if (rest[i] === "--into" && rest[i + 1]) into = rest[++i];
      else if (rest[i] === "--no-build") build = false;
      else if (rest[i] === "--yes") yes = true;
      else if (rest[i] === "--check") check = true;
      else if (rest[i] === "--outside") outside = true;
      else if (rest[i] === "--local") local = true;
      else names.push(rest[i]);
    }
    const given = await fileArgs(names, packageName);
    names.splice(0, names.length, ...given);
    const source = names[0] && fs.existsSync(names[0]) ? names.shift() : lastSource;
    if (!source) throw new Error("usage: yano team import <source> [name…] [--all]");
    if (into && outside) throw new Error("--into and --outside are exclusive: --into adds an agent to a team, --outside installs a team outside the repo");
    const found = teams.readSource(source);
    writeJson(sourcesFile, { last: path.resolve(source) });
    if (found.length === 1 && found[0].kind === "yano-agent") {
      if (outside) throw new Error("an agent needs --into <team>");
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
        if (!/^[ys]/i.test(await ask("Install it? [y/N] "))) throw new Error("cancelled");
      }
      // --local: l'agente entra in una copia locale del team, la repo di yano non cambia.
      if (local) teamConfig.ensureOverride(into);
      const r = teams.importAgent(pkg, { into });
      console.log(`added ${r.role} to ${into} (${r.files.length} files)`);
      for (const v of r.variables) console.log(`    nuova variabile: yano env set ${v}`);
      await askVariables(into);
      if (build) {
        try {
          await box.buildImage(into);
        } catch (err) {
          console.log(`    ${err.message} (retry with: yano build ${into})`);
          process.exitCode = 1;
        }
      }
      return;
    }
    if (into) throw new Error("--into is for an agent: for a team use yano team import <file>");
    if (check) {
      for (const p of found) console.log(`plan: team ${p.name} (${p.agents} agents) (nothing written)`);
      return;
    }
    let wanted = found;
    if (names.length) {
      wanted = names.map((n) => {
        const p = found.find((x) => x.name === n) ?? (found.filter((x) => x.name.endsWith(`-${n}`)).length === 1 ? found.find((x) => x.name.endsWith(`-${n}`)) : undefined);
        if (!p) throw new Error(`"${n}" is not in ${source} (yano team list)`);
        return p;
      });
    } else if (!all && found.length > 1) throw new Error(`the source has ${found.length} teams: say which ones, or --all (yano team list)`);
    if (as && wanted.length > 1) throw new Error("--as works for a single team only");
    const have = new Set(listTeams().map((t) => t.name));
    const hadBoxes = box.boxTeams().length > 0;
    for (const p of wanted) {
      if (all && have.has(p.name)) {
        console.log(`${p.name}: already installed`);
        continue;
      }
      try {
        // Un file arriva da fuori: prima si mostra cosa installa.
        if (p.kind === "yano-file" && !yes) {
          console.log(teams.describe(p));
          if (!process.stdin.isTTY) throw new Error("conferma necessaria: aggiungi --yes");
          if (!/^[ys]/i.test(await ask("Install it? [y/N] "))) throw new Error("cancelled");
        }
        const r = teams.importTeam(p, { as, outside });
        console.log(`${r.name}: imported (${r.agents.length} agents, ${r.playbooks.length} playbooks)`);
        for (const n of r.notes) console.log(`    ${n}`);
        if (p.kind !== "paperclip") await askVariables(r.name);
        if (build) {
          try {
            await box.buildImage(r.name);
          } catch (err) {
            console.log(`    ${err.message} (retry with: yano build ${r.name})`);
            process.exitCode = 1;
          }
        }
      } catch (err) {
        if (wanted.length === 1) throw err;
        console.log(`${p.name}: not imported: ${err.message}`);
        process.exitCode = 1;
      }
    }
    // Il broker deve conoscere i team nuovi: si aggiorna adesso, non al primo task (il riavvio perderebbe la risposta a chi lo crea).
    if (hadBoxes && enginePid()) await health.startBroker().catch((err) => console.log(`    broker: ${err.message}`));
    if (!hadBoxes && enginePid()) console.log("Riavvia yano (yano down e up).");
    else console.log("The container of an imported team starts with its first task.");
  } else if (sub === "diff") {
    const r = teams.diffTeam(rest[0]);
    console.log(`${rest[0]}: imported on ${r.importedAt.slice(0, 10)} from ${r.source}${r.available ? "" : " (no longer available)"}`);
    for (const c of r.changes) console.log(`  ${c.change.padEnd(9)} ${c.file}`);
    if (!r.changes.length) console.log("  no difference");
    else console.log("  tuo = modificato da te; origine = cambiato nella sorgente (yano team update); entrambi = da guardare");
  } else if (sub === "update") {
    if (rest.length < 2) throw new Error("usage: yano team update <team> <file…> (yano team diff shows the names)");
    teams.updateTeam(rest[0], rest.slice(1));
    console.log(`${rest[0]}: updated ${rest.slice(1).join(", ")}. Applies to new tasks.`);
  } else if (sub === "enable") {
    if (!rest[1]) throw new Error("usage: yano team enable <team> <mcp>");
    console.log(`${rest[1]} enabled for: ${teams.enableMcp(rest[0], rest[1], env.envFor).join(", ")}`);
  } else if (sub === "rm") {
    const was = existsTeam(rest[0]) ? teamDir(rest[0]) : "";
    teams.removeTeam(rest[0]);
    spawnSync("docker", ["rm", "-f", box.boxName(rest[0])], { stdio: "ignore" });
    console.log(`team ${rest[0]} deleted (${was.startsWith(OUTSIDE_TEAMS + path.sep) ? "outside the repo" : "repo"}; the Docker volumes with its work stay)`);
  } else throw new Error("usage: yano team [list|import|diff|update|enable|rm]");
}

// --- App e ambienti (contratto t67): sviluppo, staging, production ---
const parseOpts = (list) => {
  const out = { _: [] };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === "--live") out.live = true;
    else if (a === "--no-live") out.live = false;
    else if (["--config", "--label", "--note", "--to", "--without", "--with"].includes(a) && list[i + 1] !== undefined) out[a.slice(2)] = list[++i];
    else if (a.startsWith("--")) throw new Error(`invalid option: ${a}`);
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
    if (!check.ok) throw new Error(`server ${server} (${where}): ${check.reason ?? "yano server check does not pass"}`);
  }
};

async function appCommand(sub = "list", name, ...rest) {
  const opts = parseOpts(rest);
  const state = appsApi.load();
  if (sub === "list") {
    if (!Object.keys(state.apps).length) return console.log("no app: yano app add <name> <project> --config <file.json>");
    for (const [n, app] of Object.entries(state.apps)) console.log(`${n}: ${app.project} (staging ${app.staging?.server}, production ${app.production?.server}${app.production?.live ? ", live" : ""})`);
    return;
  }
  if (sub !== "add" && sub !== "env") throw new Error("usage: yano app list|add|env");
  if (!name) throw new Error(`usage: yano app ${sub} <name> …`);
  if (sub === "add") {
    if (!opts._[0]) throw new Error("the project path is required: yano app add <name> <project> --config <file.json>");
    if (!opts.config) throw new Error("--config <file.json> with the environment configuration is required (see docs/api-contract.md §A)");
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
  if (!app) throw new Error(`unknown app: ${name}`);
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
  console.log(`app ${name}: production ${opts.live ? `live (${app.production.label ?? "?"})` : "not online yet"}`);
}

async function releaseCommand(sub = "status", taskId, ...rest) {
  if (sub === "status") {
    const state = appsApi.load();
    const names = Object.keys(state.apps);
    if (!names.length) return console.log("no app: yano app add <name> <project> --config <file.json>");
    console.log(names.map((n) => appsApi.environmentLines(state.apps[n], { ...appsApi.loadRelease(n), app: n }).join("\n")).join("\n\n"));
    return;
  }
  if (sub === "rollback") {
    // Un comando solo: il ripristino lo esegue il broker, la CLI glielo chiede (contratto t67, D).
    if (!taskId) throw new Error("usage: yano release rollback <app> [--to <backup>]");
    const opts = parseOpts(rest);
    const out = await vault.call("/v1/release/rollback", { app: taskId, ...(opts.to ? { to: opts.to } : {}) });
    console.log(`rollback ${taskId}: ${out.from} -> production ${out.commit ?? "no version (greenfield)"}`);
    return;
  }
  if (sub !== "approve" && sub !== "reject") throw new Error(`usage: yano release status | approve <task> | reject <task> --note "…" | rollback <app> [--to <backup>]`);
  const opts = parseOpts(rest);
  if (!taskId) throw new Error(`usage: yano release ${sub} <task>${sub === "reject" ? ' --note "…"' : ""}`);
  await engine({ op: "releaseDecision", taskId, ok: sub === "approve", note: opts.note ?? opts._.join(" "), by: `${env.owner()} da terminale` });
}

function agentCommand(sub, ...rest) {
  if (sub !== "pack" || !rest[0]) throw new Error("usage: yano agent pack <folder> [file]");
  console.log(`created: ${packFile.packAgent(rest[0], rest[1])}`);
}

function flags(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "--on") out.enabled = true;
    else if (list[i] === "--off") out.enabled = false;
    else if (["--when", "--text", "--team"].includes(list[i]) && list[i + 1] !== undefined) out[list[i].slice(2)] = list[++i];
    else throw new Error(`invalid option: ${list[i]}`);
  }
  return out;
}

function cron(sub = "list", id, ...rest) {
  if (sub === "--json") return cron("list", "--json");
  if (sub === "list" && [id, ...rest].includes("--json")) {
    console.log(JSON.stringify(recurring.list().map((r) => ({ ...r, next: recurring.nextRun(r)?.toISOString() ?? null }))));
  } else if (sub === "list") {
    const items = recurring.list();
    console.log(items.length ? items.map(recurring.describe).join("\n") : 'no recurring request (yano cron add "09:00" "…")');
  } else if (sub === "add") {
    if (!id || !rest[0]) throw new Error('usage: yano cron add "<when>" "<text>"');
    console.log(recurring.describe(recurring.add(id, rest.join(" "))));
  } else if (sub === "edit") {
    const change = flags(rest);
    if (!id || !Object.keys(change).length) throw new Error('usage: yano cron edit <id> [--when "…"] [--text "…"] [--on|--off]');
    console.log(recurring.describe(recurring.edit(id, change)));
  } else if (sub === "rm") {
    recurring.remove(id);
    console.log(`${id} deleted`);
  } else if (sub === "run") {
    recurring.runNow(id);
    console.log(enginePid() ? `${id}: parte entro pochi secondi` : `${id}: it will start when yano is running`);
  } else throw new Error("usage: yano cron [list|add|edit|rm|run]");
  if (sub !== "list" && sub !== "run" && !enginePid()) console.log("(yano is stopped: yano up)");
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
        // l'Invio di un valore nascosto non va a schermo: senza, la domanda dopo resta sulla stessa riga
        if (secret && process.stdin.isTTY) process.stdout.write('\n');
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
    if (!process.stdin.isTTY) throw new Error("the first link must be done from a terminal");
    console.log(`Now open @${bot.username} in Telegram and send it a message. Waiting…`);
    let chat;
    for (let i = 0, offset = 0; i < 60 && !chat; i++) {
      const updates = await notify.telegram(token, "getUpdates", { offset, timeout: 5 });
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.message?.chat?.type === "private") chat = u.message.chat;
      }
    }
    if (!chat) throw new Error("no message received: try again");
    const who = [chat.first_name, chat.last_name, chat.username && `@${chat.username}`].filter(Boolean).join(" ");
    if (!/^[ys]/i.test(await ask(`Message received from ${who}. Is it you? [y/N] `))) throw new Error("cancelled");
    chatId = chat.id;
  }
  notify.writeConfig({ token, chatId, awayMin: config?.awayMin ?? 5 });
  env.set("TELEGRAM_BOT_TOKEN", token);
  await notify.send("yano: Telegram connected. I will notify you when you are away from the Mac, and you can answer me here.");
  console.log("Done: you received a test message. No restart needed.");
}

// Il valore non si passa mai come argomento: finirebbe nella cronologia della shell.
async function readSecret(name) {
  if (process.stdin.isTTY) return ask(`Value of ${name} (not shown): `, { secret: true });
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
      else say("llmProxy: already configured");
    } catch (err) {
      console.log(`WARNING llmProxy: ${err.message}`);
    }
  }
  const token = values.TELEGRAM_BOT_TOKEN;
  if (token && notify.readConfig()?.token !== token) {
    if (process.stdin.isTTY) await setupTelegram(token).catch((err) => console.log(`WARNING Telegram: ${err.message}`));
    else console.log("Telegram: new token, link it from a terminal with: yano env apply");
  }
}

async function setVariable(name, value, team) {
  env.checkName(name);
  if (name === "LLMPROXY_API_KEY") {
    const changed = await env.applyLlmProxy({ url: env.read().LLMPROXY_BASE_URL, key: value });
    if (changed.length) console.log(`key tested and saved in: ${changed.join(", ")}`);
  }
  env.set(name, value);
  if (team) env.grant(team, name);
}

async function envCommand(sub = "list", name, ...rest) {
  // La variabile usa un segreto già in cassaforte, senza copiarne il valore.
  if (sub === "link") {
    if (!rest[0]) throw new Error("usage: yano env link <NAME> <secret>");
    vault.linkEnv(env.checkName(name), rest[0]);
    return console.log(`${name} now uses the secret ${rest[0]} of the vault. Applies to agents started from now on.`);
  }
  let team;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--team" && rest[i + 1]) team = rest[++i];
    else throw new Error("the value must not be written in the command: yano asks for it (option: --team <team>)");
  }
  if (team && team !== "orchestrator" && !existsTeam(team)) throw new Error(`unknown team: ${team}`);
  if (sub === "list") {
    const values = env.read();
    for (const v of env.catalog(sourceTeams())) console.log(`${values[v.name] ? "✓" : " "} ${v.name.padEnd(28)} ${(v.teams.slice(0, 4).join(", ") + (v.teams.length > 4 ? ", …" : "")).padEnd(28)} ${v.description ?? ""}`);
    const known = new Set(env.catalog(sourceTeams()).map((v) => v.name));
    for (const k of Object.keys(values).filter((k) => !known.has(k))) console.log(`✓ ${k.padEnd(28)} added by you`);
    for (const name of Object.keys(values).filter(env.looksSecret)) console.log(`${name}: looks like a secret — yano vault import-env ${name}`);
    console.log(`\nFile: ${env.file}   (✓ = set; values are never shown)`);
  } else if (sub === "init") {
    const known = env.writeTemplate(sourceTeams());
    console.log(`${env.file} ready with ${known.length} variables. Fill it in, then: yano env apply`);
  } else if (sub === "path") console.log(env.file);
  else if (sub === "apply") await applyEnv();
  else if (sub === "set") {
    env.checkName(name);
    await setVariable(name, await readSecret(name), team);
    console.log(`${name} saved. Applies to agents started from now on (orchestrator: yano down and up).`);
    if (name === "TELEGRAM_BOT_TOKEN") await applyEnv({ quiet: true });
  } else if (sub === "rm") {
    if (name === "TELEGRAM_BOT_TOKEN") fs.rmSync(notify.configFile, { force: true });
    env.remove(name);
    console.log(`${name} eliminata`);
  } else throw new Error("usage: yano env [list|init|set|link|rm|apply|path]");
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
    else if (!SECRET_FLAGS[arg]) throw new Error(`invalid option: ${arg}`);
    else if (argv[i + 1] === undefined) throw new Error(`missing value for ${arg}`);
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
  if (!f.useEnv) throw new Error("missing --use-env <NAME>: the variable the program expects");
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
      throw new Error("a private key needs --key-file <file> (never pasted in the command)");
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
    if (f["password-stdin"] || !partial) def.password = await readValue(f, "website password");
    return def;
  }
  if (kind === "api") {
    if (f.header && f.query) throw new Error("--header and --query cannot be used together: choose one");
    if (!partial && !f.origin) throw new Error("usage: yano vault add <name> --kind api --origin https://api.example.com");
    const def = { kind };
    if (f.origin !== undefined) def.origin = f.origin;
    if (f.header || f.query) def.auth = f.query ? { type: "query", name: f.query } : { type: "header", name: f.header, scheme: f.scheme ?? "" };
    // parziale: si tocca solo lo schema, nome e tipo restano quelli già custoditi
    else if (f.scheme !== undefined) def.auth = partial ? { scheme: f.scheme } : { type: "header", name: "Authorization", scheme: f.scheme };
    if (f["password-stdin"] || !partial) def.key = await readValue(f, "api key");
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
    if (f["password-stdin"] || !partial) def.password = await readValue(f, "database password");
    return def;
  }
  if (kind === "generic") {
    const def = { kind };
    if (f["password-stdin"] || !partial) def.value = await readValue(f, "secret value");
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
  throw new Error(`unknown kind: ${kind}`);
}

const teamOrThrow = (team) => {
  if (!team || (team !== "orchestrator" && !existsTeam(team))) throw new Error(`unknown team: ${team ?? "(none)"}`);
  return team;
};

// `team/ruolo`: il ruolo deve esistere nel team.json, altrimenti si concede a nessuno
const roleOrThrow = (team, role) => {
  teamOrThrow(team);
  const known = Object.keys(loadTeam(team).agents ?? {});
  if (!role || !known.includes(role)) throw new Error(`unknown role: ${team}/${role} (roles: ${known.join(", ") || "none"})`);
  return `${team}/${role}`;
};

const orchestratorRuntime = () => path.join(process.env.YANO_WORK || path.join(os.homedir(), "yano-work"), "orchestrator");

// Le cartelle che l'orchestratore può leggere: un registro, un comando. Niente altro.
function projectsCommand(sub, ...rest) {
  if (!sub) {
    const dirs = projectsApi.list();
    if (!dirs.length) console.log("no project registered: yano projects add <folder>");
    for (const d of dirs) console.log(d);
    return;
  }
  if (sub === "add") {
    if (!rest[0]) throw new Error("usage: yano projects add <folder>");
    console.log(`registrato: ${projectsApi.add(rest[0])}`);
    return;
  }
  if (sub === "rm") {
    if (!rest[0]) throw new Error("usage: yano projects rm <folder>");
    console.log(projectsApi.remove(rest[0]) ? `removed: ${rest[0]}` : `it was not registered: ${rest[0]}`);
    return;
  }
  throw new Error("usage: yano projects [add|rm <folder>]");
}

async function vaultCommand(sub, ...rest) {
  if (sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) { console.log(help("limits")); return; }
  if (sub === "init") {
    const pass = rest.includes("--passphrase") ? await readSecret("Vault passphrase (not shown)") : undefined;
    const r = vault.init({ secret: pass });
    console.log(`vault created: ${r.vault}\nservice key (0600): ${r.key}\nNow: yano vault add <name> --kind ssh --host … --user …`);
    return;
  }
  if (sub === "status" || !sub) {
    const running = vault.pid();
    console.log(`vault: ${vault.initialized() ? vault.home : "not initialized (yano vault init)"}`);
    console.log(`secrets broker: ${running ? `running (pid ${running}) on ${vault.url()}` : "stopped (yano up)"}`);
    console.log(`permissions: ${path.join(vault.dir, "policy.json")}`);
    if (!vault.initialized()) return;
    const policy = vault.loadPolicy(vault.dir);
    for (const warning of vault.legacyWarnings(policy)) console.log(`  warning: ${warning}`);
    for (const [agent, rules] of Object.entries(policy.agents)) console.log(`  ${agent.padEnd(24)} secrets: ${rules.secrets.join(", ") || "-"}${rules.web ? " · web login" : ""}`);
    if (policy.orchestrator) console.log(`  ${"orchestrator".padEnd(24)} secrets: ${policy.orchestrator.secrets.join(", ") || "-"} (no web)`);
    return;
  }
  if (sub === "add") {
    const [name, ...args] = rest;
    if (!name) throw new Error("usage: yano vault add <name> [--kind ssh|web|api|db|generic …]");
    const f = secretFlags(args);
    const def = await secretDef(f);
    await vault.checkApiTarget(name, def);
    vault.addSecret(name, def);
    console.log(`${name} saved. Grant it to an agent: yano vault allow <team>/<agent> ${name}`);
    return;
  }
  if (sub === "use") {
    const [name, ...args] = rest;
    if (!name) throw new Error("usage: yano vault use <name> --program <path> --env <VARIABLE> [--mode mcp|exec]");
    const use = useFromFlags(secretFlags(args));
    if (!use) throw new Error("usage: yano vault use <name> --program <path> --env <VARIABLE> [--mode mcp|exec]");
    vault.useSecret(name, use);
    console.log(`${name}: use declared (${use.mode}); agents use it through the broker, never the value.`);
    return;
  }
  if (sub === "import-env") {
    const [name, ...args] = rest;
    if (!name) throw new Error("usage: yano vault import-env <NAME>");
    const use = useFromFlags(secretFlags(args));
    const r = vault.importEnv(name, use ? { use } : {});
    console.log(`${name} moved into the vault (generic). Agents: ${r.mode ?? "no"}`);
    return;
  }
  if (sub === "list") {
    const items = vault.list();
    if (!items.length) return console.log("no secret: yano vault add <name>");
    for (const s of items) console.log(`${s.name.padEnd(20)} ${s.kind.padEnd(7)} ${s.target.padEnd(38)} agents: ${s.agents ? "yes" : "no"}   used by: ${s.usedBy.join(", ") || "-"}${s.agentOnly ? "   (by name only)" : ""}`);
    console.log(`\nVault: ${vault.home} (values are never shown)`);
    return;
  }
  if (sub === "mfa") {
    const [service, method, ...args] = rest;
    if (!service) throw new Error("usage: yano vault mfa <service> totp|email|sms|push … (or --clear)");
    if (!vault.secret(service)) throw new Error(`secret "${service}" is not registered: yano vault add ${service} …`);
    if (rest.includes("--clear") || !method) {
      if (!rest.includes("--clear")) throw new Error("usage: yano vault mfa <service> totp|email|sms|push … (or --clear)");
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
      if (!f.secret) throw new Error("missing --secret <totp-secret-name>: yano vault add TOTP_X --kind totp");
      mfa = { method, totp: { secret: f.secret } };
    } else if (method === "email") {
      mfa = { method, email: { host: f.host, port: num(f.port), tls: true, user: f.user, mailbox: f.mailbox, from: f.from, codePattern: f.codePattern, maxAgeSec: num(f.maxAgeSec), password: await secretValue("password IMAP") } };
    } else if (method === "sms") {
      mfa = { method, sms: { sender: f.sender, codePattern: f.codePattern, maxSkewSec: num(f.maxSkewSec), codeTtlSec: num(f.codeTtlSec), signingKey: await secretValue("signing key of the SMS gateway") } };
    } else if (method === "push") {
      mfa = { method, push: { mcp: f.mcp, app: f.app, textPattern: f.textPattern, timeoutSec: num(f.timeoutSec), clockSkewSec: num(f.clockSkewSec), approveAction: f.approveAction } };
    } else {
      throw new Error(`unknown method: ${method} (totp, email, sms, push)`);
    }
    vault.editSecret(service, { mfa });
    console.log(`${service}: second factor ${method} declared (no value shown)`);
    return;
  }
  if (sub === "edit") {
    const [name, ...args] = rest;
    if (!name) throw new Error("usage: yano vault edit <name> [--host …] [--user …] [--password-stdin]");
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
    if (!name) throw new Error("usage: yano vault rm <name>");
    vault.removeSecret(name);
    console.log(`${name} eliminato`);
    return;
  }
  if (sub === "allow" || sub === "deny") {
    const [who, ...names] = rest;
    if (!who || !names.length) throw new Error(`usage: yano vault ${sub} <team>/<agent> <secret…|*>`);
    const items = vault.list();
    const existing = new Set(items.map((s) => s.name));
    for (const name of names) if (name !== "*" && !existing.has(name)) throw new Error(`unknown secret: ${name} (yano vault list)`);
    // L'orchestratore resta un'identità speciale, sul Mac: permessi propri.
    if (who === "orchestrator") {
      if (sub === "allow") {
        const policy = vault.grantOrchestrator(vault.dir, names);
        console.log(`orchestrator: ${policy.orchestrator.secrets.join(", ")}`);
        if (!vault.orchestratorToken(vault.dir)) {
          const { token } = vault.addOrchestratorToken(vault.dir);
          console.log(`orchestrator token (shown only once, it goes into its runtime):\n\n  ${token}\n`);
        } else console.log("The orchestrator gets the permission at its next start.");
      } else {
        const policy = vault.revokeOrchestrator(vault.dir, names);
        console.log(`orchestrator: ${policy.orchestrator?.secrets.join(", ") || "-"}`);
      }
      return;
    }
    // Nessun permesso all'intero team: solo la coppia <team>/<agente>.
    if (!who.includes("/")) throw new Error(`the permission belongs to the agent: use yano vault ${sub} ${who}/<agent> ${names.join(" ")}`);
    const [maybeTeam, role] = who.split("/");
    const agent = roleOrThrow(maybeTeam, role);
    if (sub === "allow") {
      const policy = vault.grant(vault.dir, agent, names);
      console.log(`${agent}: ${policy.agents[agent].secrets.join(", ")}`);
      if (!vault.agentToken(vault.dir, agent)) {
        const { token } = vault.addAgentToken(vault.dir, agent);
        console.log(`token of ${agent} (shown once, it goes to its process):\n\n  ${token}\n`);
        console.log("Restart the agent so it receives it (yano down and up).");
      } else console.log("The agent gets the permission at its next start.");
    } else {
      const policy = vault.revoke(vault.dir, agent, names);
      console.log(`${agent}: ${policy.agents?.[agent]?.secrets.join(", ") || "-"}`);
    }
    return;
  }
  if (sub === "web") {
    const [who, value] = rest;
    if (!/^(on|off)$/.test(value ?? "")) throw new Error("usage: yano vault web <team>/<agent> on|off");
    if (!who?.includes("/")) throw new Error("web login is granted to an agent: yano vault web <team>/<agent> on|off");
    const [maybeTeam, role] = who.split("/");
    const agent = roleOrThrow(maybeTeam, role);
    vault.setWeb(vault.dir, agent, value === "on");
    console.log(`${agent}: login web ${value === "on" ? "concesso" : "negato"}`);
    return;
  }
  if (sub === "token") {
    // Qui "--host" è un interruttore (token del Mac), non il valore dell'host ssh di "add/edit".
    const flags = rest.filter((a) => a.startsWith("--"));
    for (const flag of flags) if (!["--host", "--rotate"].includes(flag)) throw new Error(`invalid option: ${flag}`);
    if (flags.includes("--host")) {
      const { token } = vault.addHostToken(vault.dir, { rotate: flags.includes("--rotate") });
      console.log(`Mac token (it never enters the containers):\n\n  ${token}`);
      return;
    }
    const f = { rotate: flags.includes("--rotate") };
    const who = rest.find((a) => !a.startsWith("--"));
    // Token della coppia <team>/<agente>: è l'identità che il broker usa per i permessi.
    const [maybeTeam, role] = String(who ?? "").split("/");
    if (role) {
      const agent = roleOrThrow(maybeTeam, role);
      if (vault.agentToken(vault.dir, agent) && !f.rotate) throw new Error(`the token of ${agent} already exists: to change it use --rotate (the agent must be restarted)`);
      const { token } = vault.addAgentToken(vault.dir, agent);
      console.log(`token of ${agent} (shown only once):\n\n  ${token}\n\nRestart the agent (yano down and up).`);
      return;
    }
    const team = teamOrThrow(who);
    if (team === "orchestrator") {
      if (vault.orchestratorToken(vault.dir) && !f.rotate) throw new Error("the orchestrator token already exists: to change it use --rotate (restart required)");
      const { token } = vault.addOrchestratorToken(vault.dir);
      console.log(`orchestrator token (shown only once):\n\n  ${token}\n\nRestart the orchestrator (yano down and up).`);
      return;
    }
    throw new Error("the token belongs to an agent: yano vault token <team>/<agent>");
  }
  if (sub === "hostkey") {
    if (rest[0] !== "add" || !rest[1]) throw new Error("usage: ssh-keyscan -p 22 host | yano vault hostkey add <host[:port]>");
    console.log(`host key saved for ${rest[1]}: ${vault.addHostKey(rest[1], await secretValueFromStdin())}`);
    return;
  }
  if (sub === "audit") {
    const entries = vault.readLog(Number(rest[0]) || 20);
    console.log(entries.length ? entries.map((e) => JSON.stringify(e)).join("\n") : "empty log");
    return;
  }
  throw new Error("usage: yano vault [init|status|add|use|import-env|list|edit|rm|allow|deny|web|token|hostkey|audit]");
}

// Prima configurazione: si incollano le variabili di base, Invio salta o tiene il valore.
async function setup(option) {
  env.migrateVault();
  const values = env.read();
  if (option !== "--yes") {
    if (!process.stdin.isTTY) throw new Error("run it in a terminal (or fill in the file and use yano setup --yes)");
    console.log(`Basic variables (saved in ${env.file}, readable only by you). Enter = skip or keep as is.\n`);
    for (const v of env.CORE) {
      const current = values[v.name] || process.env[v.name];
      const answer = await ask(`${v.name} — ${v.description}${current ? " [already set]" : ""}${v.secret ? " (not shown)" : ""}\n> `, { secret: v.secret });
      if (answer) env.set(v.name, answer);
      else if (!values[v.name] && process.env[v.name]) env.set(v.name, process.env[v.name]);
    }
  } else for (const v of env.CORE) if (!values[v.name] && process.env[v.name]) env.set(v.name, process.env[v.name]);
  env.writeTemplate(sourceTeams());
  herdr.prepareAgentDirs();
  await applyEnv();
  const pi = path.join(os.homedir(), ".pi", "agent", "models.json");
  if (!fs.existsSync(pi) || !readJson(pi).providers?.llmproxy?.apiKey) console.log(`\nWARNING: llmProxy is not configured, agents cannot start without it. Write LLMPROXY_BASE_URL and LLMPROXY_API_KEY in ${env.file}, then: yano env apply`);
  // I livelli partono dai valori del contratto, ma solo se il file non c'è e solo con i modelli serviti.
  try {
    const { written, missing } = await seedLevels({ listModels: health.listModels });
    if (written) console.log(`livelli: creati in ${levelsFile}`);
    if (missing.length) console.log(`levels: not available on this llmProxy: ${[...new Set(missing)].join(", ")} — choose them: yano model set manager <model>`);
  } catch (err) {
    console.log(`levels: not seeded (${err.message}); yano model to choose them by hand`);
  }
  console.log(`\nAltre variabili (MCP, servizi) si possono aggiungere quando vuoi in ${env.file}`);
  if (option === "--yes") return console.log("Poi: yano up");
  if (/^[ys]/i.test(await ask("Start yano by itself at every login? [y/N] "))) autostart.enable();
  if (!enginePid() && /^[ys]/i.test(await ask("Start yano now? [y/N] "))) await up();
}

function logCommand(first, second) {
  const taskId = /^t\d+$/.test(first ?? "") ? first : second;
  if (taskId) {
    const file = path.join(HOME, "tasks", `${taskId}.json`);
    if (!fs.existsSync(file)) throw new Error(`unknown task: ${taskId}`);
    return process.stdout.write(diary.render(readJson(file)));
  }
  const index = path.join(diary.dirFor(path.resolve(first ?? ".")), "INDEX.md");
  console.log(fs.existsSync(index) ? `${fs.readFileSync(index, "utf8")}\nCartella: ${path.dirname(index)}` : "no diary in this project (yano log <folder> or yano log <task>)");
}

async function tasklogCommand(...list) {
  const { values, positional } = splitArgs(list, SPECS.tasklog);
  const tasklog = await import("../src/tasklog.mjs");
  const dir = path.join(HOME, "tasks");
  const load = (id) => {
    const file = path.join(dir, `${id}.json`);
    if (!/^t[\w.-]+$/.test(id ?? "") || !fs.existsSync(file)) throw new Error(`unknown task: ${id ?? "(none)"} (yano tasklog <task> | --all)`);
    return readJson(file);
  };
  if (values["--all"]) {
    let written = 0;
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : []) {
      try {
        await tasklog.saveTaskLog(load(name.slice(0, -5)));
        written++;
      } catch (err) {
        console.log(`${name.slice(0, -5)}: not written (${err.message.split("\n")[0]})`);
      }
    }
    return console.log(`${written} task records in ${tasklog.TASKLOG_DIR}`);
  }
  const { file, log } = await tasklog.saveTaskLog(load(positional[0]));
  if (values["--json"]) return process.stdout.write(`${JSON.stringify(log)}\n`);
  console.log(`${file}\n${log.sessions.length} agent sessions, ${log.totals.inferences} model calls, ${Object.values(log.signals.tools).reduce((n, t) => n + t.calls, 0)} tool calls, ${log.signals.failedCalls.length} recent failed calls`);
}

async function telegramCommand(sub = "status", value) {
  const config = notify.readConfig();
  if (sub === "setup") {
    if (!process.stdin.isTTY) throw new Error("run it in a terminal");
    console.log("In Telegram write to @BotFather, /newbot, and copy the token.");
    await setupTelegram(await ask("Bot token (not shown): ", { secret: true }));
  } else if (sub === "test") {
    await notify.send("yano: test message");
    console.log("inviato");
  } else if (sub === "off") {
    fs.rmSync(notify.configFile, { force: true });
    if (env.read().TELEGRAM_BOT_TOKEN) env.remove("TELEGRAM_BOT_TOKEN");
    console.log("avvisi Telegram spenti");
  } else if (sub === "after") {
    const minutes = Number(value);
    if (!config || !(minutes >= 1)) throw new Error(config ? "usage: yano telegram after <minutes>" : "first: yano telegram setup");
    notify.writeConfig({ ...config, awayMin: minutes });
    console.log(`away after ${minutes} minutes without keyboard and mouse (or locked screen)`);
  } else {
    const p = notify.presence();
    console.log(config ? `Telegram: on (away after ${config.awayMin} min or locked screen)` : "Telegram: not configured (yano telegram setup)");
    console.log(`now: ${p.away ? "away" : "at the Mac"} (idle for ${p.idleSeconds}s${p.locked ? ", screen locked" : ""})`);
  }
}

function pageArgs(list) {
  const { values } = splitArgs(list, SPECS.page);
  const port = values["--port"] === undefined ? statuspage.PORT : Number(values["--port"]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid port");
  return { port, host: values["--host"] };
}

async function apiCommand(...rest) {
  const { values, positional } = splitArgs(rest, SPECS.api);
  const [sub, a, b] = positional;
  if (sub === "mode") {
    if (a) mcpManage.setApiMode(a);
    return console.log(`API mode: ${mcpManage.apiMode()}${a ? " (applies to the next agent started)" : " (progressive: the agent searches the catalogue; classic: every operation listed in the prompt)"}`);
  }
  const team = values["--team"] ?? "dev";
  if (!existsTeam(team)) throw new Error(`unknown team: ${team}`);
  const dir = path.join(teamDir(team), "apis");
  // La specifica sta in ~/.yano, non nella cartella del team (che può essere la repo pubblica); poi l'analisi parte da sé.
  const store = (secret, spec) => {
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(secret ?? "")) throw new Error("the API name has only letters, digits, - and _");
    const { ops, hash } = apitoolsApi.operationsFrom(spec, secret);
    if (!ops.length) throw new Error("the description has no operations");
    const own = teamExtras.userApiDir(team);
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, `${secret}.json`), JSON.stringify(spec));
    apiGuide.analyzeInBackground(team, secret);
    return { ops, hash };
  };
  if (sub === "add") {
    if (!a || !b) throw new Error("usage: yano api add <secret> <openapi.json|yaml|https://…> [--team t]");
    const spec = await apiSource.read(/^https?:/.test(b) ? { url: b } : { text: fs.readFileSync((await fileArgs([b], "spec.json"))[0], "utf8") });
    const { ops, hash } = store(a, spec);
    console.log(`${a}: ${ops.length} operations (fingerprint ${hash}); a model is writing its short guide for the agents (yano api list --team ${team})`);
    if (!vault.initialized() || !vault.list().some((s) => s.name === a)) console.log(`still missing its key: yano vault add ${a} --kind api --origin ${apitoolsApi.connection(apitoolsApi.upgrade(spec)).origin ?? "https://…"}`);
    return;
  }
  // Tutto in una volta, da Yano Studio: specifica, chiave e agenti arrivano in un JSON su stdin (mai negli argomenti).
  if (sub === "new") {
    const input = JSON.parse(await secretValueFromStdin());
    const spec = await apiSource.read(input);
    const found = apitoolsApi.connection(apitoolsApi.upgrade(spec));
    const origin = input.origin || found.origin;
    if (!origin) throw new Error("the description does not say the address of the API: give it");
    const name = input.name;
    const { ops } = apitoolsApi.operationsFrom(spec, name);
    if (vault.list().some((s) => s.name === name)) throw new Error(`a secret "${name}" already exists: choose another name, or use yano api add`);
    const methods = input.write ? [...new Set(["GET", "HEAD", ...ops.map((o) => o.method)])] : ["GET", "HEAD"];
    const def = { kind: "api", origin, auth: found.auth, key: input.key, allow: { methods, paths: ["/*"] } };
    await vault.checkApiTarget(name, def);
    vault.addSecret(name, def);
    store(name, spec);
    vault.grantTeam(team, (input.roles ?? []).filter((r) => loadTeam(team).agents?.[r]), name);
    console.log(`${name}: ${ops.length} operations${input.write ? "" : ", read only"}, key stored in the vault; a model is writing the short guide for the agents`);
    return;
  }
  if (sub === "analyze") {
    if (!a) throw new Error("usage: yano api analyze <secret> [--team t] [--force] [--background]");
    if (values["--background"]) { apiGuide.analyzeInBackground(team, a); return console.log(`${a}: analysis started`); }
    const g = await apiGuide.analyze(team, a, { force: values["--force"] === true, log: (m) => console.log(m) });
    if (g.status !== "ok") throw new Error(`${a}: analysis failed after ${g.done}/${g.total} operations: ${g.error}`);
    return console.log(`${a}: ${g.total} operations described with ${g.model ?? "the previous guide"} (~${g.tokens} tokens)`);
  }
  if (sub === "rm") {
    if (!a) throw new Error("usage: yano api rm <secret> [--team t]");
    const own = path.join(teamExtras.userApiDir(team), `${path.basename(a)}.json`);
    if (!fs.existsSync(own)) throw new Error(`${a} was not added by hand to ${team}`);
    fs.rmSync(own);
    fs.rmSync(apiGuide.guideFile(team, path.basename(a)), { force: true });
    return console.log(`${a}: description removed from ${team} (the key stays in the vault)`);
  }
  const cat = apitoolsApi.loadCatalog(dir);
  const own = apitoolsApi.loadCatalog(teamExtras.userApiDir(team));
  Object.assign(cat.bySecret, own.bySecret);
  cat.ops = [...cat.ops.filter((o) => !own.bySecret[o.secret]), ...own.ops];
  cat.problems.push(...own.problems);
  if (sub === "list") {
    if (values["--json"]) return console.log(JSON.stringify({ team, apis: cat.bySecret, problems: cat.problems }, null, 2));
    for (const [k, v] of Object.entries(cat.bySecret)) {
      const g = apiGuide.guideState(team, k, v.hash);
      console.log(`  ${k.padEnd(20)} ${String(v.operations).padStart(5)} operations  guide: ${g.status}${g.status === "running" ? ` ${g.done}/${g.total}` : ""}${g.purpose ? ` — ${g.purpose}` : ""}`);
    }
    for (const p of cat.problems) console.log(`  ! ${p}`);
    if (!Object.keys(cat.bySecret).length) console.log(`No API in team ${team}. Add one: yano api add <secret> <openapi.json>`);
    return;
  }
  if (sub === "search") {
    if (!a) throw new Error("usage: yano api search <text> [--team t] [--limit n]");
    const hits = apitoolsApi.search(cat.ops, a, { limit: Number(values["--limit"] ?? 5) });
    return console.log(hits.length ? hits.map(apitoolsApi.line).join("\n") : "No operation found.");
  }
  throw new Error("usage: yano api add|list|search|analyze|rm|mode");
}

function mcptoolsCommand(...rest) {
  const { values } = splitArgs(rest, SPECS.mcptools);
  const hours = Number(values["--since"] ?? 24);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error("--since: a number of hours greater than zero");
  const agents = [];
  for (const team of listTeams().map((t) => t.name)) {
    for (const [role, a] of Object.entries(loadTeam(team).agents ?? {})) {
      const policy = mcptoolsApi.normalizePolicy(a.mcpPolicy);
      agents.push({ agent: `${team}/${role}`, mode: mcptoolsApi.normalizeMode(a.mcpMode ?? process.env.YANO_MCP_MODE), servers: Object.keys(a.mcp ?? {}), policy: policy ? { allow: policy.allow.length, deny: policy.deny.length, approve: policy.approve.length } : null });
    }
  }
  const usage = mcptoolsApi.summarize(mcptoolsApi.readUsage(mcptoolsApi.USAGE_FILE(HOME), { since: Date.now() - hours * 3_600_000 }));
  if (values["--json"]) return console.log(JSON.stringify({ since: `${hours}h`, note: "tokens = local estimate (characters/4), not billed tokens", agents, usage }, null, 2));
  console.log("Agents with MCP (modes: classic = all schemas in the prompt, progressive = tool_search, code = codemode)");
  for (const a of agents.filter((x) => x.servers.length)) console.log(`  ${a.agent.padEnd(28)} ${a.mode.padEnd(12)} ${a.servers.join(", ")}${a.policy ? `  profile: allowed ${a.policy.allow}, denied ${a.policy.deny}, with approval ${a.policy.approve}` : ""}`);
  console.log(`\nUse in the last ${hours} hours: ${usage.calls} calls, ~${usage.tokensEst} tokens returned to the model (local estimate)`);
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
  if (data.totals.skipped) console.error(`${data.totals.skipped} unreadable files, skipped`);
  if (values["--json"]) return console.log(JSON.stringify(pendingApi.json(data.waiting, data.generatedAt), null, 2));
  const text = pendingApi.telegramText(data.waiting);
  if (values["--telegram"]) return notify.send(text).then(() => console.log("inviato"));
  console.log(text);
}

async function pageCommand(...rest) {
  const [sub, action, name] = rest;
  const address = () => mcp.tailscaleAddress();
  if (sub === "key" && action === "add") {
    if (!name) throw new Error("usage: yano page key add <name>");
    const key = statuspage.addKey(name);
    console.log(`Key "${name}". Shown only now:\n\n  ${key}\n`);
    console.log(`Indirizzo: http://${address() ?? "<ip-tailscale>"}:${statuspage.PORT}/`);
    return;
  }
  if (sub === "key" && action === "rm") {
    if (!name) throw new Error("usage: yano page key rm <name>");
    statuspage.removeKey(name);
    console.log(`key "${name}" revoked`);
    return;
  }
  if (sub === "serve") {
    const { port, host } = pageArgs(rest.slice(1));
    const bind = statuspage.bindHost({ host });
    if (!bind) throw new Error("Tailscale is not active: for a local test use --host 127.0.0.1");
    // Senza chiavi non c'è pagina da autenticare: su loopback esplicito si serve la demo (dati
    // finti, sola lettura), così la QA visuale parte. Un host Tailscale senza chiavi resta chiuso.
    if (!statuspage.readPage().keys.length) {
      if (host !== "127.0.0.1" && host !== "::1") throw new Error("page closed: no key (yano page key add <name>)");
      await statuspage.listenPage({ port, host: bind, open: true, data: () => statuspage.demoData() });
      console.log(`demo page: http://${bind}:${port}/ (fake data, no key; Ctrl-C to stop it)`);
      return new Promise(() => {});
    }
    await statuspage.listenPage({ port, host: bind });
    console.log(`status page: http://${bind}:${port}/ (Ctrl-C to stop it)`);
    return new Promise(() => {});
  }
  if (sub && sub !== "status") throw new Error("usage: yano page | page key add <name> | page key rm <name> | page serve [--port N] [--host 127.0.0.1]");
  const { keys } = statuspage.readPage();
  if (!keys.length) return console.log("status page: closed (no key: yano page key add <name>)");
  console.log(address() ? `pagina di stato: http://${address()}:${statuspage.PORT}/` : "status page: waiting (Tailscale is not active)");
  for (const k of keys) console.log(`  ${k.name.padEnd(20)} (${k.createdAt.slice(0, 10)})`);
}

function demo(target) {
  if (!target) throw new Error("usage: yano demo <folder>");
  const dir = path.resolve(target);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error("the folder is not empty");
  fs.cpSync(path.join(ROOT, "examples", "notes-app"), dir, { recursive: true, filter: (s) => !/node_modules|\.next/.test(path.relative(ROOT, s)) });
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n.next/\nnext-env.d.ts\n");
  console.log("installing dependencies…");
  execFileSync("npm", ["install", "--include=dev"], { cwd: dir, stdio: "inherit" });
  // La build genera tsconfig.json: così non resta come file non committato nel worktree.
  execFileSync("npm", ["run", "build"], { cwd: dir, stdio: "inherit" });
  git(dir, "init", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "practice notes app");
  console.log(`Practice app ready in ${dir}`);
}

function designCommand(action, ...rest) {
  const { value, team, project } = parseDesign([action, ...rest]);
  if (action === "list") {
    const l = design.list(team);
    console.log(`brands (commit ${l.commit}): ${l.brands.join(", ")}`);
    console.log(`types: ${Object.entries(l.types).map(([k, v]) => `${k}=${v}`).join(", ")}${l.reserve ? `; fallback ${l.reserve}` : ""}`);
    if (l.reference) console.log(`extractor: ${l.reference.tool} ${l.reference.version}`);
    return;
  }
  if (action !== "brand" && action !== "ref") throw new Error("usage: yano design list | brand <brand> | ref <url>");
  const run = action === "brand" ? design.brand({ team, name: value, project }) : design.ref({ team, url: value, project });
  return run.then(
    (file) => console.log(`${file}: written`),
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
        if (!fs.existsSync(file)) throw new Error(`unknown task: ${target}`);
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
    console.log(`\n${res.entries.length} entries, ${res.excluded.length} exclusions${res.hash ? `, hash ${res.hash.slice(0, 12)}` : ""}`);
  }
  if (!res.complete) {
    console.error(`incomplete inventory: ${res.unrecognized.length} constructs not recognized`);
    for (const u of res.unrecognized.slice(0, 10)) console.error(`${u.source}: ${u.reason}`);
    process.exitCode = 2;
  } else process.exitCode = 0;
}

async function parityCommand(...rest) {
  const { taskId, json } = parseParity(rest);
  const data = await engine({ op: "parity", taskId }, { print: false });
  if (json) process.stdout.write(JSON.stringify(data, null, 2) + "\n");
  else console.log(`parity: ${data.verdict} — coverage ${data.coverage?.covered ?? 0}/${data.coverage?.entries ?? 0}${(data.coverage?.missing ?? []).length ? ` (missing: ${data.coverage.missing.join(", ")})` : ""}`);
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
  else console.log(`${result.summary}\nReport: ${path.relative(process.cwd(), files.report)}`);
  const { report } = result;
  const broken = report.errors.length || report.tools.some((t) => t.status === "missing" || t.status === "failed");
  process.exitCode = report.clean ? 0 : broken ? 2 : 1;
}

function printHelp(name) {
  const text = help(name);
  if (!text) throw new Error(`unknown command: ${name} (yano help)`);
  console.log(text);
}

const [a, b] = args;
// `yano <comando> --help`: l'help, senza eseguire niente (dopo "--" gli argomenti sono di un altro programma).
const own = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
if (cmd && help(cmd) && (own.includes("--help") || own.includes("-h"))) {
  console.log(help(cmd));
  process.exit(0);
}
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
    if (cmd !== "env") console.error("note: yano secret is an alias of yano env (variables). The secrets manager is yano vault.");
    await envCommand(...args);
  }
  else if (cmd === "vault") await vaultCommand(...args);
  else if (cmd === "projects") projectsCommand(a, ...args.slice(1));
  else if (cmd === "import") {
    if (a !== "paperclip") throw new Error("usage: yano import paperclip --source <ssh-secret> [--team <team>] [--apply] [--apply-permissions]");
    process.exitCode = (await paperclip.command(args.slice(1))).exit;
  }
  else if (cmd === "storage") {
    process.exitCode = await serverCli.storageCommand(a, args.slice(1), {
      ask, log: console.log, error: console.error, tty: () => process.stdin.isTTY === true,
    });
  }
  else if (cmd === "server") {
    process.exitCode = await serverCli.serverCommand(a, args.slice(1), {
      ask, log: console.log, error: console.error, tty: () => process.stdin.isTTY === true,
    });
    // Un controllo riuscito fa ripartire subito i task in pausa per una credenziale, senza aspettare il timer.
    if (process.exitCode === 0 && enginePid()) await engine({ op: "recheck" }, { print: false }).catch(() => {});
  }
  else if (cmd === "browser") {
    const bridge = await import("../src/browserbridge/index.mjs");
    if (a === "on" || a === "off") bridge.setEnabled(a === "on");
    else if (a && a !== "status") throw new Error("usage: yano browser status|on|off");
    const s = bridge.status();
    console.log(`Mac browser for agent measurements: ${!s.enabled ? "off" : s.browser ? "on" : "on, but no browser found (agents use the one in the container)"}`);
    if (s.browser) console.log(`browser: ${s.browser}`);
  }
  else if (cmd === "setup") await setup(a);
  else if (cmd === "log") logCommand(a, b);
  else if (cmd === "tasklog") await tasklogCommand(...args);
  else if (cmd === "live") {
    const { values } = splitArgs(args, SPECS.live);
    const { live } = await import("../src/live.mjs");
    process.stdout.on("error", () => process.exit(0));
    await live({ once: !!values["--once"] });
  }
  else if (cmd === "scan") scanCommand(...args);
  else if (cmd === "design") await designCommand(a, ...args.slice(1));
  else if (cmd === "approve") {
    const p = parseApprove(args);
    await engine({ op: "approve", ...p, by: `${env.owner()} da terminale` });
  }
  else if (cmd === "inventory") inventoryCommand(...args);
  else if (cmd === "parity") await parityCommand(...args);
  else if (cmd === "mcp") await mcpCommand(args, { setSecret: (name) => envCommand("set", name), readSecret });
  else if (cmd === "pending") await pendingCommand(...args);
  else if (cmd === "supervisione") supervisioneCommand(...args);
  else if (cmd === "mcptools") mcptoolsCommand(...args);
  else if (cmd === "api") await apiCommand(...args);
  else if (cmd === "page") await pageCommand(...args);
  else if (cmd === "memory") await memoryCommand(...args);
  else if (cmd === "code-mcp") startCodeMcp();
  else if (cmd === "help") printHelp(a);
  else if (cmd === "down") await down();
  else if (cmd === "requirements" || cmd === "install") {
    // Un'implementazione sola: l'ingresso senza dipendenze bin/install.mjs (funziona su un clone pulito).
    process.exitCode = spawnSync(process.execPath, [path.join(ROOT, "bin", "install.mjs"), cmd, ...args], { stdio: "inherit" }).status ?? 1;
  }
  else if (cmd === "health" || cmd === "doctor") process.exitCode = (await check()).every((c) => c.ok) ? 0 : 1;
  else if (cmd === "logs") { if (!fs.existsSync(logFile)) console.log("no log yet (yano up starts the engine)"); else process.stdout.write(fs.readFileSync(logFile, "utf8").split("\n").slice(-60).join("\n")); }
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
    if (!a || !b) throw new Error('usage: yano solo <task> "reason"');
    await engine({ op: "solo", taskId: a, reason: args.slice(1).join(" "), by: `${env.owner()} da terminale` });
  } else if (cmd === "waive") {
    if (!a || !b) throw new Error('usage: yano waive <task> "reason"');
    await engine({ op: "skipVisual", taskId: a, reason: args.slice(1).join(" "), by: `${env.owner()} da terminale` });
  } else if (cmd === "extend") {
    const n = Number(String(b ?? "").replace(/m$/i, "")) * (/m$/i.test(String(b ?? "")) ? 1e6 : 1);
    if (!a || !n || !args[2]) throw new Error('usage: yano extend <task> <token|NM> "reason"');
    await engine({ op: "extend", taskId: a, tokens: n, reason: args.slice(2).join(" ") });
  }
  // La verifica dell'utente (contratto v29): conferma, ripresa, rifiuto con nota.
  else if (cmd === "ok") {
    // yano ok t5 [difetti N] ["nota"]: i difetti trovati in verifica misurano la qualità (yano scheda).
    const i = args.indexOf("difetti");
    const defects = i >= 0 ? Number(args[i + 1]) : undefined;
    if (i >= 0 && !(Number.isInteger(defects) && defects >= 0)) throw new Error("usage: yano ok <task> [difetti N] [\"note\"]");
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
    if (!a) throw new Error("usage: yano cancel <task>");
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
  else if (cmd && cmd !== "--help" && cmd !== "-h") throw new Error(`unknown command: ${cmd} (yano help)`);
  else console.log(usage());
} catch (e) {
  console.error(`yano: ${e.message}`);
  process.exitCode = 1;
} finally {
  prompt?.close();
}
