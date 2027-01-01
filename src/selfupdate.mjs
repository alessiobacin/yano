// Il motore che si aggiorna da solo: riconoscere il proprio repository, lo stato su file e le fasi
// ammesse (contratto v14, A/B/C). Le transizioni sono solo quelle della tabella: il resto non esiste.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOME, ROOT, readJson, writeJson } from "./config.mjs";
import { changedBetween, commitFiles, head } from "./git.mjs";
import { sameRev } from "./rev.mjs";
import { checkAll, staleFails } from "./health.mjs";
import { install } from "./deps.mjs";
import { ensureReport, runTargeted } from "./tests.mjs";

export const UPDATE_FILE = path.join(HOME, "update.json");
const PHASES = ["idle", "pending", "restarting", "tests_failed", "broken"];
export const BLOCKING = new Set(PHASES.filter((p) => p !== "idle"));
const OWN_PATHS = ["bin/", "src/", "extension/", "playbooks/", "teams/", "broker/", "mqtt/"];
const OWN_FILES = ["package.json", "package-lock.json"];
const at = () => new Date().toISOString();
const short = (sha) => String(sha ?? "").slice(0, 7);

// Chiave di arresto: un motore che si riavvia da solo deve avere un interruttore. Letta a ogni giro.
export const enabled = (env = process.env) => String(env.YANO_UPDATE ?? "").trim().toLowerCase() !== "off";

export const idle = () => ({ version: 1, phase: "idle", taskId: null, from: null, commit: null, files: [], images: false, attempts: 0, at: null, reason: null, lastGood: null });

export function load() {
  let state;
  try {
    state = readJson(UPDATE_FILE);
  } catch {
    return idle();
  }
  return PHASES.includes(state?.phase) ? { ...idle(), ...state } : idle();
}

export function save(state) {
  writeJson(UPDATE_FILE, state);
  fs.chmodSync(UPDATE_FILE, 0o600);
  return state;
}

export const blocks = (state) => BLOCKING.has(state?.phase ?? "idle");

const toplevel = (dir) => {
  try {
    // safe.directory mirato: il toplevel può essere un antenato di dir, quindi li elenco tutti.
    const dirs = []; for (let d = path.resolve(dir); !dirs.includes(d); d = path.dirname(d)) dirs.push(d);
    return fs.realpathSync(execFileSync("git", [...dirs.flatMap((d) => ["-c", `safe.directory=${d}`]), "rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return null;
  }
};

// Il task lavora sul repository da cui gira il motore? Confronto di realpath, mai un'eccezione.
export function isOwnRepo(project, { root = ROOT } = {}) {
  if (!project) return false;
  const mine = toplevel(root);
  const theirs = toplevel(project);
  return !!mine && !!theirs && mine === theirs;
}

export const affectsEngine = (files = []) => files.some((f) => OWN_FILES.includes(f) || OWN_PATHS.some((p) => f.startsWith(p)));

// Dopo un merge riuscito sul proprio repository: la coda si ferma finché non gira il codice nuovo.
export function mark(state, { taskId, from, commit, files = [], images = false }) {
  if (!enabled() || !from || !commit || !affectsEngine(files)) return state;
  return { ...state, phase: "pending", taskId, from, commit, files, images: !!images, attempts: 0, at: at(), reason: null };
}

export const restarting = (state) => ({ ...state, phase: "restarting", at: at() });
export const testsFailed = (state, reason) => ({ ...state, phase: "tests_failed", reason, at: at() });
export const broken = (state, reason) => ({ ...state, phase: "broken", reason, at: at() });
export const done = (state, commit) => ({ ...state, phase: "idle", reason: null, at: at(), attempts: 0, lastGood: { commit, at: at() } });

export function retry(state) {
  if (state.phase !== "tests_failed" && state.phase !== "broken") throw new Error("no update to retry");
  return { ...state, phase: "pending", reason: null, attempts: 0, at: at() };
}

// `git status --porcelain` vuoto, o null se git non risponde (una cartella che non è un repo).
export function cleanTree(root) {
  try {
    return execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

// `reset --hard` è distruttivo: tutte le guardie, altrimenti nessun comando git.
export function rollbackAllowed(state, { root = ROOT } = {}) {
  if (!state.from || state.from !== state.lastGood?.commit) return false;
  if ((state.attempts ?? 0) >= 1) return false;
  return cleanTree(root) === "";
}

const tryHead = (root) => {
  try {
    return head(root);
  } catch {
    return null;
  }
};

export function status(state, { root = ROOT } = {}) {
  const meta = { head: tryHead(root), pid: process.pid, root };
  if (state.phase === "idle") return { phase: "idle", reason: null, taskId: null, from: null, commit: null, files: null, images: false, attempts: 0, at: null, lastGood: state.lastGood ?? null, ...meta };
  return { phase: state.phase, reason: state.reason ?? null, taskId: state.taskId ?? null, from: state.from ?? null, commit: state.commit ?? null, files: state.files ?? [], images: !!state.images, attempts: state.attempts ?? 0, at: state.at ?? null, lastGood: state.lastGood ?? null, ...meta };
}

const advise = (phase) => (phase === "tests_failed" || phase === "broken" ? ' Fix it and run "yano update retry".' : "");

// La suite del self-update (contratto v14, C): `main` è la punta del motore e il retry non la sposta,
// quindi un verdetto rosso in cache non si riusa: altrimenti `yano update retry` non rieseguirebbe mai
// la suite e la coda resterebbe in `tests_failed` anche ad ambiente corretto.
export const updateSuite = async (dir) => retryFlaky(dir, (await ensureReport({ projectRoot: dir, suiteDir: dir, reuseFailed: false })).report);

// Test instabili sotto carico (timeout con due agenti e la suite insieme): prima di fermare
// l'aggiornamento si rieseguono da soli i file dei test caduti (pochi, solo test, nessun controllo).
// Se passano, la suite vale verde e i nomi restano nel rapporto come instabili; se cadono ancora è rossa.
export function failedNames(errors) {
  const text = String(errors ?? "");
  const at = text.lastIndexOf("failing tests:");
  if (at < 0) return [];
  const names = [];
  for (const line of text.slice(at).split("\n").slice(1)) {
    const m = /^\s*\u2716 (.+?)(?: \([\d.]+ms\))?\s*$/.exec(line);
    if (m && !names.includes(m[1])) names.push(m[1]);
  }
  return names;
}
export function filesFor(root, names) {
  const dir = path.join(root, "test");
  let list = [];
  try { list = fs.readdirSync(dir).filter((f) => f.endsWith(".test.mjs")); } catch { return []; }
  const out = new Set();
  for (const name of names) {
    if (/^test\/[\w.-]+\.test\.mjs$/.test(name)) { out.add(name); continue; }
    const hit = list.find((f) => fs.readFileSync(path.join(dir, f), "utf8").includes(name));
    if (!hit) return [];
    out.add(`test/${hit}`);
  }
  return [...out];
}
export async function retryFlaky(dir, report, { run = runTargeted } = {}) {
  if (report?.status !== "failed") return report;
  const names = failedNames(report.errors);
  if (!names.length || names.length > 5 || names.some((n) => n.startsWith("check:"))) return report;
  const files = filesFor(dir, names);
  if (!files.length || files.length > 3) return report;
  let again;
  try { again = await run(dir, ["--import", "./test/scrub-env.mjs", "--test-force-exit", ...files]); } catch { return report; }
  if (again?.status !== "passed") return report;
  return { ...report, status: "passed", flaky: names, flakyRerun: { files, durationMs: again.durationMs ?? null } };
}

// Dipendenze prima della suite: il codice nuovo deve girare con le sue dipendenze (contratto v24, D).
const depReason = (err) => (/^dipendenze non installate/.test(err.message) ? err.message : `dipendenze non installate: ${err.message}`);

// Suite, immagini e servizi PRIMA del riavvio: se qualcosa non passa non si riavvia niente e si resta
// sul codice che sta girando (l'ultima versione funzionante). Ordine: deps → suite → immagini → servizi → riavvio.
export async function execute(state, { root = ROOT, deps = (files) => install(files, { root }), suite = updateSuite, images, services, restart, notify = () => {}, log = () => {} } = {}) {
  if (state.phase !== "pending" || !enabled()) return state;
  // Senza un repository la suite non ha senso: è un esito, non un'eccezione (contratto B).
  try {
    head(root);
  } catch (err) {
    const reason = `the engine folder is not a git repository (${err.message})`;
    const next = save(testsFailed(state, reason));
    await notify(next, `yano is not updating: ${reason}. The queue is stopped.${advise(next.phase)}`);
    return next;
  }
  const tested = tryHead(root);
  let report;
  try {
    await deps(state.files ?? []);
  } catch (err) {
    const reason = depReason(err);
    const next = save(testsFailed(state, reason));
    await notify(next, `yano is not updating: ${reason}. The engine stays on the working code and the queue is stopped.${advise(next.phase)}`);
    return next;
  }
  try {
    report = (await suite(root)) ?? {};
  } catch (err) {
    // Una suite che non parte non è un test superato: la coda si ferma e l'utente lo sa.
    const reason = `the suite on main cannot run: ${err.message}`;
    const next = save(testsFailed(state, reason));
    await notify(next, `yano is not updating: ${reason}. The engine stays on the working code and the queue is stopped.${advise(next.phase)}`);
    return next;
  }
  log(`aggiornamento: suite ${report.status} su main (${short(state.commit)})${report.flaky?.length ? ` — instabili, ripassati da soli: ${report.flaky.join("; ")}` : ""}`);
  if (report?.status !== "passed") {
    const reason = `the suite on main does not pass (${report?.status ?? "not_run"}) on commit ${short(state.commit)}`;
    const next = save(testsFailed(state, reason));
    await notify(next, `yano is not updating: ${reason}. The engine stays on the working code and the queue is stopped.${advise(next.phase)}`);
    return next;
  }
  // La suite gira mentre il resto del motore lavora: se intanto main è cambiato, il verde è di un altro commit.
  const moved = tryHead(root);
  if (moved && tested && !sameRev(moved, tested)) {
    log(`update: main moved to ${short(moved)} during the suite, checking again`);
    let files = state.files ?? [];
    try { files = changedBetween(root, state.from, moved); } catch { /* restano i file noti */ }
    return save({ ...state, commit: moved, files, at: at() });
  }
  // La suite può scrivere in main file dell'update: senza commit bloccherebbero il prossimo merge.
  // Si committano solo i file dichiarati dall'update (mai quelli dell'utente) e solo se sono cambiati.
  try {
    const files = state.files ?? [];
    if (files.length && commitFiles(root, files, `yano(self-update): modifiche della suite su ${short(state.commit)}${state.taskId ? ` (${state.taskId})` : ""}`)) {
      state = { ...state, commit: head(root), at: at() };
      log(`update: suite changes committed in ${short(state.commit)}`);
    }
  } catch (err) {
    const reason = `committing the suite changes failed: ${err.message}`;
    const next = save(testsFailed(state, reason));
    await notify(next, `yano is not updating: ${reason}. The queue is stopped.${advise(next.phase)}`);
    return next;
  }
  if (state.images && images) {
    try {
      await images();
    } catch (err) {
      // Un'immagine vecchia non deve far girare gli agenti sul codice nuovo del motore.
      const next = save(testsFailed(state, `team images not built: ${err.message}`));
      await notify(next, `yano is not updating: team images not built (${err.message}). The queue is stopped.${advise(next.phase)}`);
      return next;
    }
  }
  if (services) {
    try {
      // Gestore segreti (processo staccato) e broker: senza questo il motore nuovo troverebbe i vecchi.
      await services();
    } catch (err) {
      const reason = `services not restarted: ${err.message}`;
      const next = save(testsFailed(state, reason));
      await notify(next, `yano is not updating: ${reason}. The engine stays on the working code and the queue is stopped.${advise(next.phase)}`);
      return next;
    }
  }
  save(restarting(state));
  log("update: restarting the engine with the new code");
  // Da qui in poi parla il processo nuovo: questo esce con codice 0.
  try {
    await restart();
  } catch (err) {
    // Un riavvio che non parte lascerebbe la coda ferma per sempre: si dice e si può riprovare.
    const next = save(broken(state, `restart failed: ${err.message}`));
    await notify(next, `yano could not restart: ${err.message}. The queue is stopped.${advise(next.phase)}`);
    return next;
  }
  return load();
}

// Quanto si aspetta che i servizi vitali tornino su dopo il riavvio: default 2 minuti, minimo 5 secondi
// (contratto v14, G).
export const healthWaitMs = (env = process.env) => {
  const raw = Number(env.YANO_UPDATE_HEALTH_WAIT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.max(5_000, raw) : 120_000;
};

// Nel processo nuovo: health vitale. `restart` di nuovo solo per il rollback (si torna al codice
// che stava funzionando), una volta sola.
export async function settle(state, { root = ROOT, health = () => checkAll({ probe: true, boxes: false }), deps = (files) => install(files, { root }), restart, notify = () => {}, log = () => {}, waitMs = healthWaitMs(), pollMs = 2_000 } = {}) {
  if (state.phase !== "restarting" || !enabled()) return state;
  let fails;
  try {
    // Un servizio rimasto sul codice vecchio (stale) è un guasto come gli altri.
    fails = staleFails(await health());
    // Il gateway e il broker possono metterci qualche secondo a rispondere: si riprova fino al limite.
    for (const end = Date.now() + waitMs; fails.length && Date.now() < end; ) {
      await new Promise((r) => setTimeout(r, pollMs));
      fails = staleFails(await health());
    }
  } catch (err) {
    // Un controllo che lancia non è un servizio sano. Nessun comando git: non si sa cosa sia guasto.
    const next = save(broken(state, `health after the restart cannot run: ${err.message}`));
    log(`update: health cannot run (${err.message})`);
    await notify(next, `yano updated but the service check cannot run (${err.message}). The queue is stopped.${advise(next.phase)}`);
    return next;
  }
  if (!fails.length) {
    const next = save(done(state, tryHead(root) ?? state.commit));
    await notify(next, `yano aggiornato: il motore gira sul commit ${short(next.lastGood.commit)} e i servizi vitali rispondono.`);
    return next;
  }
  const reason = `health after the restart not passed: ${fails.join("; ")}`;
  if (!rollbackAllowed(state, { root })) {
    const next = save(broken(state, reason));
    log(`update: ${reason} (no rollback)`);
    await notify(next, `yano updated but ${reason}. No automatic rollback: the queue is stopped.${advise(next.phase)}`);
    return next;
  }
  try {
    execFileSync("git", ["reset", "--hard", state.from], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    // Un rollback che non riesce non deve lasciare la coda appesa su "restarting" per sempre.
    const next = save(broken(state, `${reason}: rollback not run (${err.message})`));
    log(`update: rollback not executed (${err.message})`);
    await notify(next, `yano updated but ${reason}. Automatic rollback failed (${err.message}): the queue is stopped.${advise(next.phase)}`);
    return next;
  }
  const next = save({ ...state, attempts: (state.attempts ?? 0) + 1, reason: `${reason}: tornato al commit ${short(state.from)}`, at: at() });
  log(`update: rollback to ${short(state.from)} and a new attempt on the old code`);
  // `git reset --hard` ha riportato indietro il codice, non `node_modules`: le dipendenze si rifanno.
  try {
    await deps(state.files ?? []);
  } catch (err) {
    const depErr = depReason(err);
    const failed = save(broken(next, `${depErr} dopo il rollback`));
    log(`update: ${depErr} after the rollback`);
    await notify(failed, `rollback eseguito ma ${depErr}: the queue is stopped.${advise(failed.phase)}`);
    return failed;
  }
  await notify(next, `rollback: yano went back to commit ${short(state.from)} which worked, because ${reason}. Retrying: if this fails too the queue resta ferma.${advise("broken")}`);
  await restart?.();
  return next;
}
