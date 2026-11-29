// Albero dei processi dell'host: serve a chiudere un comando appeso senza mai cercare per nome comando.
// Linux: /proc. macOS: ps. Se non sono leggibili si restituisce vuoto e chi chiama salta la pulizia.
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const envMs = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const DEFAULT_TOOL_TIMEOUT_MS = 600_000;
// Tetto di un comando bash degli agenti: un comando appeso non deve fermare un task.
export const toolTimeoutMs = () => envMs("YANO_BASH_TIMEOUT_MS", DEFAULT_TOOL_TIMEOUT_MS);

export const DEFAULT_TEST_TIMEOUT_MS = 180_000;
// Comandi che lanciano test: se sono sani finiscono in secondi, se non chiudono non devono pesare 10 minuti.
// Il min evita che il limite breve allunghi la vita di un comando.
export const testTimeoutMs = () => Math.min(envMs("YANO_TEST_TIMEOUT_MS", DEFAULT_TEST_TIMEOUT_MS), toolTimeoutMs());

// pid -> { ppid, pgid }. Vuota se la piattaforma non collabora: nessun fallback distruttivo.
export function readTree() {
  try {
    const out = new Map();
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
        // Dopo ")" restano: stato, ppid, pgid, ...
        const [, ppid, pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        out.set(Number(entry), { ppid: Number(ppid), pgid: Number(pgid) });
      } catch { /* processo sparito mentre lo si legge */ }
    }
    if (out.size) return out;
  } catch { /* non è Linux */ }
  const out = new Map();
  try {
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 10_000 }).split("\n")) {
      const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
      if (pid) out.set(pid, { ppid, pgid });
    }
  } catch { /* nemmeno ps: si resta senza albero */ }
  return out;
}

export function descendants(root, tree, out = []) {
  for (const [pid, { ppid }] of tree) {
    if (ppid === root && pid !== root) {
      out.push(pid);
      descendants(pid, tree, out);
    }
  }
  return out;
}

const signalOf = (pid, sig) => { try { process.kill(pid, sig); } catch { /* già morto */ } };

export async function killTree(root, { tree = readTree, signal = signalOf, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), graceMs = 3000 } = {}) {
  const t = tree();
  const pids = descendants(root, t).filter((pid) => pid !== process.pid);
  // I figli che si sono messi in un gruppo proprio si chiudono col gruppo: mai quello di pi.
  const mine = new Set([t.get(process.pid)?.pgid, t.get(root)?.pgid]);
  const groups = new Set(pids.map((pid) => t.get(pid)?.pgid).filter((g) => g > 0 && !mine.has(g)));
  for (const pid of pids) signal(pid, "SIGTERM");
  for (const g of groups) signal(-g, "SIGTERM");
  if (!pids.length) return [];
  await sleep(graceMs);
  const left = descendants(root, tree());
  for (const pid of left) signal(pid, "SIGKILL");
  if (left.length) for (const g of groups) signal(-g, "SIGKILL");
  return pids;
}

// L'ambiente di un processo: /proc se c'è (esatto, nessun processo lanciato). null = non leggibile.
export function envOf(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    const out = new Map();
    for (const kv of raw.split("\0")) {
      const i = kv.indexOf("=");
      if (i > 0) out.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return out;
  } catch { return null; }
}

// macOS: `ps eww` stampa comando e ambiente sulla stessa riga, senza separatore. L'ambiente è la coda
// della riga, fatta di NAME=valore; una coda di un solo NAME=valore è un argomento che ci somiglia.
export function psEnviron(text) {
  const out = new Map();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const tokens = m[2].trim().split(/\s+/);
    const env = new Map();
    let i = tokens.length - 1;
    while (i >= 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
      const kv = tokens[i];
      const j = kv.indexOf("=");
      env.set(kv.slice(0, j), kv.slice(j + 1));
      i -= 1;
    }
    // Ogni processo ha almeno PATH: due voci sono il minimo per parlare di ambiente.
    if (env.size >= 2) out.set(Number(m[1]), env);
  }
  return out;
}

// Un solo `ps` per tutta la pulizia, non uno per pid.
function psReader() {
  let all = new Map();
  try {
    all = psEnviron(execFileSync("ps", ["eww", "-A", "-o", "pid=,command="], { encoding: "utf8", timeout: 10_000 }));
  } catch { /* niente ps: nessun processo riconosciuto, nessuna uccisione */ }
  return (pid) => all.get(pid) ?? null;
}

// Pid il cui <name> è esattamente <value>. Mai il processo corrente.
export function findByEnv(name, value, { tree = readTree, readEnv = null } = {}) {
  const env = readEnv ?? (fs.existsSync("/proc/self/environ") ? envOf : psReader());
  const out = [];
  for (const pid of tree().keys()) {
    if (pid === process.pid) continue;
    if (env(pid)?.get(name) === value) out.push(pid);
  }
  return out;
}

// Chiude i processi rimasti da un passo: quelli marcati YANO_AGENT=<id>, nessun nome comando.
export async function killMarked(id, opts = {}) {
  const { signal = signalOf, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), graceMs = 3000 } = opts;
  const pids = findByEnv("YANO_AGENT", id, opts);
  for (const pid of pids) signal(pid, "SIGTERM");
  if (!pids.length) return pids;
  await sleep(graceMs);
  const tree = (opts.tree ?? readTree)();
  for (const pid of pids) if (tree.has(pid)) signal(pid, "SIGKILL");
  return pids;
}
