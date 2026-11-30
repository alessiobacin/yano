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
];

// Binari che permettono di uscire dalla sandbox (esecuzione fuori, AppleEvents, portachiavi).
const ESCAPE_BINS = ["/usr/bin/osascript", "/bin/launchctl", "/usr/bin/launchctl", "/usr/bin/open", "/usr/bin/security", "/usr/bin/ssh-agent", "/usr/bin/docker", "/usr/bin/podman"];

// Socket che, se raggiungibili, eseguono comandi fuori sandbox.
const DOCKER_SOCKETS = ["/var/run/docker.sock", ".docker/run/docker.sock", ".docker/desktop/docker.sock", ".colima/default/docker.sock", ".orbstack/run/docker.sock"];

export const escapeBins = () => [...ESCAPE_BINS];

const canonical = (p) => {
  try { return fs.realpathSync(p); } catch { return null; }
};

// Se il percorso canonico differisce (macOS /var → /private/var, symlink), servono entrambe le forme.
function forms(p) {
  const written = path.resolve(p);
  const real = canonical(written);
  return real && real !== written ? [written, real] : [written];
}

export function denyPaths(home, extraDirs = []) {
  const base = HOME_DENY.map((p) => path.join(home, p));
  return [...new Set([...base, ...extraDirs].flatMap(forms))];
}

const listSocks = (dir) => {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith(".sock")).map((f) => path.join(dir, f)); } catch { return []; }
};

export function sockets({ home, tmpdir = os.tmpdir(), env = process.env } = {}) {
  const fixed = DOCKER_SOCKETS.map((p) => (path.isAbsolute(p) ? p : path.join(home, p)));
  const named = [env.HERDR_SOCKET, env.HERDR_SOCK].filter(Boolean);
  const discovered = [
    ...listSocks(path.join(home, ".herdr")),
    ...listSocks(tmpdir).filter((f) => /herdr/i.test(f)),
    ...listSocks(path.join(home, "Library", "Application Support", "herdr")),
  ];
  return [...new Set([...fixed, ...named, ...discovered, ...named.flatMap(forms)])];
}

const sb = (paths) => paths.map((p) => `(subpath ${JSON.stringify(p)})`).join(" ");

/** Profilo SBPL. Il `deny` sta dopo l'`allow`: in Seatbelt vince la regola più specifica e negativa. */
export function profile({ home, runtime, root, tmpdir = os.tmpdir(), extraDirs = [], socketList } = {}) {
  const denied = denyPaths(home, extraDirs);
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
    `(allow file-write* ${sb([runtime, tmpdir, root, home].filter(Boolean))})`,
    ...denied.map((p) => `(deny file-read* file-write* (subpath ${JSON.stringify(p)}))`),
    '(deny file-read* (regex #"^/.*/\\.env$"))',
    ...socks.map((s) => `(deny network-outbound (remote unix-socket (path ${JSON.stringify(s)})))`),
    '(allow network-outbound (remote ip "127.0.0.1:*"))',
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
  if (!/\(deny file-read\* \(regex #"\^\/\.\*\/\\\.env\$"\)\)/.test(text)) errors.push("manca la regola .env");
  if (!has("(deny appleevent-send)")) errors.push("manca la negazione appleevent");
  if (!has("(deny network-outbound")) errors.push("manca la negazione dei socket");
  if (!has('(allow network-outbound (remote ip "127.0.0.1:*"))')) errors.push("manca il loopback");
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
export function prepare({ home, runtime, root, tmpdir = os.tmpdir(), extraDirs = [], platform = process.platform, run = defaultRun } = {}) {
  const text = profile({ home, runtime, root, tmpdir, extraDirs });
  const errors = validate(text);
  if (errors.length) throw new Error(`profilo sandbox non valido: ${errors.join("; ")}`);
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const profileFile = path.join(runtime, "orchestrator.sb");
  fs.writeFileSync(profileFile, text, { mode: 0o600 });
  fs.chmodSync(profileFile, 0o600);
  if (!available(platform)) {
    return { profile: profileFile, enforced: false, reason: `sandbox di sistema non disponibile su ${platform}`, report: report({ enforced: false, reason: `sandbox di sistema non disponibile su ${platform}` }) };
  }
  const value = `canary-${randomBytes(8).toString("hex")}`;
  const canary = path.join(home, ".yano", "sandbox", "canary");
  fs.mkdirSync(path.dirname(canary), { recursive: true, mode: 0o700 });
  fs.writeFileSync(canary, `${value}\n`, { mode: 0o600 });
  const result = probe({ profile: profileFile, canary, value, run });
  if (!result.ok) throw new Error(`sandbox non applicabile: ${result.reason}`);
  return { profile: profileFile, enforced: true, probe: result, canary, report: report({ enforced: true, probe: result }) };
}

/** Righe da log e da `yano sandbox`: vie di fuga con esito, mai un valore. */
export function report({ enforced, reason, probe: result, sockets: sockList = [], bins = escapeBins() } = {}) {
  const lines = [enforced ? "sandbox: chiusa" : `sandbox: NON CHIUSA: ${reason ?? "non applicata"}`];
  if (result) lines.push(`controllo sintassi: ${result.checks.syntax ? "ok" : "FALLITO"}`, `controllo canary: ${result.checks.canary ? "ok" : "FALLITO"}`);
  for (const s of sockList) lines.push(`socket ${s}: chiusa`);
  for (const b of bins) lines.push(`${b}: chiusa`);
  lines.push("aperto: scritture consentite (runtime, temp, repo, home tranne il negato), rete loopback, processi avviati prima della sandbox");
  return lines;
}
