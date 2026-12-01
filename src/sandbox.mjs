// Sandbox di sistema dell'orchestratore (macOS Seatbelt). Generazione pura: niente effetti fuori
// dal proprio `write`. Il profilo nega i segreti e le vie di fuga; il controllo prima dell'avvio è
// fail closed: se il sistema non applica il profilo, l'orchestratore non parte.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

// Sotto queste cartelle stanno i segreti: negate in lettura e scrittura.
const HOME_DENY = [
  ".yano", ".ssh", ".pi/agent", ".supermemory", ".paperclip-secrets",
  "Library/Keychains", "Library/Application Support/com.apple.security",
  ".config/llmproxy", ".llmproxy", ".cache/llmproxy",
  ".aws", ".config/gcloud", ".kube", ".npmrc", ".docker/config.json",
  // herdr: i suoi socket eseguono comandi fuori sandbox
  ".config/herdr",
];

// File che vengono eseguiti FUORI dalla sandbox (shell di login, agenti launchd, autostart) o che
// sono codice del motore: la scrittura è negata anche se stanno nella home consentita.
const WRITE_DENY_HOME = [
  ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout",
  ".bashrc", ".bash_profile", ".bash_login", ".profile", ".inputrc",
  ".config/fish", ".config/herdr", ".config/autostart", ".config/systemd/user",
  "Library/LaunchAgents", "Library/LaunchDaemons",
];

// Ogni .env di progetto: .env, .env.local, .envrc, foo.env (non solo il file chiamato ".env").
const ENV_PATTERN = String.raw`\.env([^/]*)$`;

// Binari che permettono di uscire dalla sandbox (esecuzione fuori, AppleEvents, portachiavi).
const ESCAPE_BINS = ["/usr/bin/osascript", "/bin/launchctl", "/usr/bin/launchctl", "/usr/bin/open", "/usr/bin/security", "/usr/bin/ssh-agent", "/usr/bin/docker", "/usr/bin/podman", "/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/usr/local/bin/podman", "/opt/homebrew/bin/podman"];

// Socket che, se raggiungibili, eseguono comandi fuori sandbox.
const DOCKER_SOCKETS = ["/var/run/docker.sock", ".docker/run/docker.sock", ".docker/desktop/docker.sock", ".colima/default/docker.sock", ".orbstack/run/docker.sock"];

export const escapeBins = () => [...ESCAPE_BINS];

const canonical = (p) => {
  try { return fs.realpathSync(p); } catch { return null; }
};

// Risolve anche una foglia che non esiste ancora: risolve l'antenato esistente più profondo e
// riattacca il resto. Serve perché macOS ha /tmp → /private/tmp e /var → /private/var: negare solo
// /tmp/x non protegge /private/tmp/x, e quasi tutte le cartelle negate non esistono ancora.
function resolved(p) {
  const written = path.resolve(p);
  let current = written;
  const rest = [];
  for (;;) {
    const real = canonical(current);
    if (real) return rest.length ? path.join(real, ...rest) : real;
    const parent = path.dirname(current);
    if (parent === current) return written; // radice non risolvibile
    rest.unshift(path.basename(current));
    current = parent;
  }
}

// Se il percorso canonico differisce (macOS /var → /private/var, /tmp → /private/tmp, symlink),
// servono entrambe le forme: una clausola sulla forma sbagliata non protegge niente.
function forms(p) {
  const written = path.resolve(p);
  const real = resolved(written);
  return real && real !== written ? [written, real] : [written];
}

export function denyPaths(home, extraDirs = []) {
  const base = HOME_DENY.map((p) => path.join(home, p));
  return [...new Set([...base, ...extraDirs].flatMap(forms))];
}

/** Cartelle in più da negare, scelte dall'utente in `~/.yano/sandbox.json` (`{ "dirs": [...] }`). */
export function readExtraDirs(yanoHome) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(yanoHome, "sandbox.json"), "utf8"));
    return Array.isArray(data?.dirs) ? data.dirs.filter((d) => typeof d === "string" && d) : [];
  } catch {
    return []; // file assente o rotto: nessuna cartella in più, mai un permesso implicito
  }
}

const listSocks = (dir) => {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith(".sock")).map((f) => path.join(dir, f)); } catch { return []; }
};

export function sockets({ home, tmpdir = os.tmpdir(), env = process.env } = {}) {
  const herdrConfig = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "herdr");
  const fixed = [...DOCKER_SOCKETS.map((p) => (path.isAbsolute(p) ? p : path.join(home, p))), path.join(herdrConfig, "herdr.sock"), path.join(herdrConfig, "herdr-client.sock")];
  const named = [env.HERDR_SOCKET, env.HERDR_SOCK].filter(Boolean);
  const discovered = [
    ...listSocks(path.join(home, ".herdr")),
    ...listSocks(herdrConfig),
    ...listSocks(tmpdir).filter((f) => /herdr/i.test(f)),
    ...listSocks(path.join(home, "Library", "Application Support", "herdr")),
  ];
  return [...new Set([...fixed, ...named, ...discovered].flatMap(forms))];
}

const sb = (paths) => paths.map((p) => `(subpath ${JSON.stringify(p)})`).join(" ");

/** Profilo SBPL. Il `deny` sta dopo l'`allow`: in Seatbelt vince la regola più specifica e negativa. */
export function profile({ home, yanoHome = path.join(home, ".yano"), runtime, root, tmpdir = os.tmpdir(), extraDirs = readExtraDirs(yanoHome), socketList } = {}) {
  // `home` è la home dell'utente (`~`); `yanoHome` è ~/.yano, che va negato anche se sta altrove.
  const denied = denyPaths(home, [yanoHome, ...extraDirs]);
  // La repo yano (root) contiene codice che il motore esegue fuori sandbox: mai scrivibile.
  const writeDenied = [...new Set([...WRITE_DENY_HOME.map((p) => path.join(home, p)), root].filter(Boolean).flatMap(forms))];
  const socks = socketList ?? sockets({ home, tmpdir });
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow process-exec*)",
    "(allow sysctl-read)",
    "(allow mach-lookup (global-name \"com.apple.system.logger\"))",
    "(allow file-read* (subpath \"/\"))",
    `(allow file-write* ${sb([runtime, tmpdir, home].filter(Boolean))})`,
    ...denied.map((p) => `(deny file-read* file-write* (subpath ${JSON.stringify(p)}))`),
    ...writeDenied.map((p) => `(deny file-write* (subpath ${JSON.stringify(p)}))`),
    `(deny file-read* (regex #"${ENV_PATTERN}"))`,
    ...socks.map((s) => `(deny network-outbound (remote unix-socket (path ${JSON.stringify(s)})))`),
    '(allow network-outbound (remote ip "localhost:*"))',
    `(deny process-exec ${ESCAPE_BINS.map((b) => `(literal ${JSON.stringify(b)})`).join(" ")})`,
    "(deny appleevent-send)",
    '(deny mach-lookup (global-name "com.apple.xpc.launchd") (global-name-prefix "com.apple.xpc.launchd.") (global-name-prefix "com.apple.securityd"))',
  ];
  return lines.join("\n") + "\n";
}

/** Clausole indispensabili: se una sparisce, il profilo non protegge più e va rifiutato. */
export function validate(text) {
  const errors = [];
  const has = (needle) => text.includes(needle);
  if (!has("(deny default)")) errors.push("manca (deny default)");
  for (const p of HOME_DENY) if (!has(p)) errors.push(`manca il percorso negato ${p}`);
  if (!has(`(deny file-read* (regex #"${ENV_PATTERN}"))`)) errors.push("manca la regola .env");
  for (const p of [".zshrc", "Library/LaunchAgents", "Library/LaunchDaemons", ".config/herdr"]) if (!has(p)) errors.push(`manca il divieto di scrittura su ${p}`);
  if (!has("(deny appleevent-send)")) errors.push("manca la negazione appleevent");
  if (!has("(deny network-outbound")) errors.push("manca la negazione dei socket");
  if (!has('(allow network-outbound (remote ip "localhost:*"))')) errors.push("manca il loopback");
  for (const b of ESCAPE_BINS) if (!has(b)) errors.push(`manca il divieto di eseguire ${b}`);
  return errors;
}

/** Mette la sandbox davanti al comando: pi e ogni figlio ci girano dentro. */
export const wrap = (profileFile, argv) => [SANDBOX_EXEC, "-f", profileFile, ...argv];

export const available = (platform = process.platform) => platform === "darwin";

const defaultRun = (profileFile, argv) => {
  const r = spawnSync(SANDBOX_EXEC, ["-f", profileFile, ...argv], { encoding: "utf8", timeout: 20_000 });
  return { status: r.status ?? 1, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? r.error?.message ?? "") };
};

/** I due controlli: il profilo è accettato? Il canary resta illeggibile (e non stampato)? */
export function probe({ profile: profileFile, canary, value, run = defaultRun }) {
  const syntax = run(profileFile, ["/usr/bin/true"]);
  if (syntax.status !== 0) {
    return { ok: false, reason: `il profilo è rifiutato: ${syntax.stderr.trim().slice(0, 200) || `codice ${syntax.status}`}`, checks: { syntax: false, canary: false } };
  }
  const read = run(profileFile, ["/bin/cat", canary]);
  const leaked = read.status === 0 || (value && read.stdout.includes(value));
  if (leaked) {
    return { ok: false, reason: "il canary è leggibile: la sandbox non è applicata", checks: { syntax: true, canary: false } };
  }
  return { ok: true, reason: "profilo applicato", checks: { syntax: true, canary: true } };
}

/**
 * Scrive il profilo nel runtime e lo prova. Sandbox non disponibile (host non macOS): dichiarato,
 * `enforced: false`. Sandbox disponibile ma non applicata: errore, e chi chiama non avvia nulla.
 */
export function prepare({ home = os.homedir(), yanoHome = path.join(home, ".yano"), runtime, root, tmpdir = os.tmpdir(), extraDirs = readExtraDirs(yanoHome), platform = process.platform, run = defaultRun } = {}) {
  const dirs = extraDirs ?? readExtraDirs(yanoHome);
  // Percorsi e socket li calcola solo qui: report e CLI usano gli stessi, senza ricalcolarli altrove.
  const socks = sockets({ home, tmpdir });
  const denied = denyPaths(home, [yanoHome, ...dirs]);
  const text = profile({ home, yanoHome, runtime, root, tmpdir, extraDirs: dirs, socketList: socks });
  const errors = validate(text);
  if (errors.length) throw new Error(`profilo sandbox non valido: ${errors.join("; ")}`);
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const profileFile = path.join(runtime, "orchestrator.sb");
  fs.writeFileSync(profileFile, text, { mode: 0o600 });
  fs.chmodSync(profileFile, 0o600);
  const base = { profile: profileFile, denied, sockets: socks };
  if (!available(platform)) {
    const reason = `sandbox di sistema non disponibile su ${platform}`;
    return { ...base, enforced: false, reason, report: report({ enforced: false, reason, sockets: socks }) };
  }
  const value = `canary-${randomBytes(8).toString("hex")}`;
  const canary = path.join(yanoHome, "sandbox", "canary");
  fs.mkdirSync(path.dirname(canary), { recursive: true, mode: 0o700 });
  fs.writeFileSync(canary, `${value}\n`, { mode: 0o600 });
  const result = probe({ profile: profileFile, canary, value, run });
  if (!result.ok) throw new Error(`sandbox non applicabile: ${result.reason}`);
  return { ...base, enforced: true, probe: result, canary, report: report({ enforced: true, probe: result, sockets: socks }) };
}

/** Righe da log e da `yano sandbox`: vie di fuga con esito, mai un valore. */
export function report({ enforced, reason, probe: result, sockets: sockList = [], bins = escapeBins() } = {}) {
  const lines = [enforced ? "sandbox: chiusa" : `sandbox: NON CHIUSA: ${reason ?? "non applicata"}`];
  if (result) lines.push(`controllo sintassi: ${result.checks.syntax ? "ok" : "FALLITO"}`, `controllo canary: ${result.checks.canary ? "ok" : "FALLITO"}`);
  for (const s of sockList) lines.push(`socket ${s}: chiusa`);
  for (const b of bins) lines.push(`${b}: chiusa`);
  lines.push("aperto: scritture in runtime e cartella temporanea, e nella home tranne i percorsi negati e i file eseguiti fuori sandbox (shell rc, LaunchAgents/Daemons, ~/.config/herdr); la repo yano non è scrivibile; rete loopback; processi avviati prima della sandbox");
  return lines;
}
