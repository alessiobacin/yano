// Preflight deterministico, prima degli agenti: nessun LLM, nessuna rete verso servizi esterni.
import fs from "node:fs";
import { connect } from "node:net";
import { git, head } from "./git.mjs";
import { ensureReport, isSecretName, redact, suiteEnv } from "./tests.mjs";

// Una porta occupata si riconosce dal connect: timeout ed errori valgono "libera".
export function portBusy(port, { host = "127.0.0.1", timeout = 200 } = {}) {
  return new Promise((resolve) => {
    const socket = connect({ host, port: Number(port) });
    let done = false;
    const finish = (busy) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(busy);
    };
    socket.on("connect", () => finish(true));
    socket.on("timeout", () => finish(false));
    socket.on("error", () => finish(false));
    socket.setTimeout(timeout);
  });
}

const baseCommit = (worktree, base) => {
  if (base) {
    try { return git(worktree, "merge-base", base, "HEAD"); } catch {}
  }
  try { return head(worktree); } catch { return null; }
};

/**
 * Quattro sonde a costo zero e la baseline della suite sul commit di partenza.
 * `ensure`/`probePort` sono iniettabili per i test del motore; in produzione sono i veri.
 */
export async function preflight({ root, worktree = root, task = {}, scripts = {}, base, env = process.env, ensure = ensureReport, probePort = portBusy, heavy = null, now = () => new Date().toISOString() } = {}) {
  const at = now();
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok, detail: redact(String(detail)) });
  const visual = !!task.playbook?.steps?.some((s) => s.id === "visual");
  const declared = Array.isArray(task.appCommand?.argv) && task.appCommand.argv.length > 0;
  const started = !!scripts.dev || !!scripts.start || declared || !visual;
  add("dev-start", started,
    started ? "script dev/start presente o comando di avvio dichiarato" : `la QA visuale non ha uno script npm run dev/start: dichiara il comando con \`yano app ${task.id ?? ""} -- <comando>\` prima del passo visual`);

  const port = Number(task.port);
  let busy = false;
  try { busy = Number.isFinite(port) && await probePort(port); } catch {}
  add("port", !busy && Number.isFinite(port), `porta ${Number.isFinite(port) ? port : "non assegnata"} ${busy ? "occupata" : "libera"}`);

  const tmp = task.tmp;
  let writable = false;
  if (tmp) {
    try { fs.accessSync(tmp, fs.constants.W_OK); writable = true; } catch {}
  }
  const childEnv = suiteEnv(env);
  const noSecrets = !Object.keys(childEnv).some(isSecretName);
  add("env", !!childEnv.HOME && writable && noSecrets,
    `HOME ${childEnv.HOME ? "presente" : "mancante"}, TMPDIR ${writable ? "scrivibile" : "non scrivibile"}, figli ${noSecrets ? "senza segreti" : "con variabili sensibili"}`);

  let baseline = null;
  const sha = base ?? baseCommit(worktree, task.base);
  try {
    // La baseline è una suite completa: passa dal semaforo delle prove pesanti (t91), come le
    // suite dei task. Senza `heavy` (test e chiamate isolate) esegue come prima.
    const run = () => ensure({ projectRoot: root, suiteDir: worktree, env: tmp ? { TMPDIR: tmp } : undefined });
    const r = sha ? await (heavy ? heavy({ taskId: task.id ?? null, step: "baseline" }, run) : run()) : null;
    baseline = r ? { commit: r.report.commit, status: r.report.status, file: r.file, cached: !!r.cached } : null;
    add("baseline", !!r && r.report.status !== "not_run" && r.report.status !== "timeout",
      baseline ? `baseline ${baseline.status} sul commit ${String(baseline.commit).slice(0, 7)}${baseline.cached ? " (rapporto riusato)" : ""}` : "baseline non disponibile");
  } catch (err) {
    add("baseline", false, `baseline non eseguita: ${err.message}`);
  }
  return { at, ok: checks.every((c) => c.ok), checks, baseline };
}
