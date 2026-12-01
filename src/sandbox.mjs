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

// hook eseguiti da git e `core.hooksPath`/`core.pager`: il git dell'utente gira FUORI sandbox.
// Due clausole: la regex deve coprire anche i gitdir annidati (`.git/modules/<sub>/…`,
// `.git/worktrees/<id>/…`), che git legge ed esegue fuori sandbox come quelli diretti.
const GIT_DENY = [
  String.raw`(deny file-write* (regex #"\.git/(.*/)?hooks/"))`,
  String.raw`(deny file-write* (regex #"\.git/(.*/)?config(\..*)?$"))`,
];

// Device, non file del disco: senza, bash con `> /dev/null` e il caricatore di macOS falliscono.
const DEVICE_WRITES = `(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`;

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
  return readList(yanoHome, "dirs");
}

/** Cartelle scelte dall'utente come scrivibili (`{ "write": [...] }`). Mai un permesso implicito. */
export function readWriteDirs(yanoHome) {
  return readList(yanoHome, "write");
}

function readList(yanoHome, key) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(yanoHome, "sandbox.json"), "utf8"));
    const list = data?.[key];
    return Array.isArray(list) ? list.filter((d) => typeof d === "string" && d) : [];
  } catch {
    return []; // file assente o rotto: nessuna cartella in più, mai un permesso implicito
  }
}

const isDir = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};

/**
 * Scritture consentite: RUNTIME, TMPDIR e le cartelle `write` esistenti (forma scritta e canonica).
 * Una voce che non è una cartella è ignorata e dichiarata nel report, non ferma l'avvio.
 */
export function writable({ runtime, tmpdir = os.tmpdir(), writeDirs = [] } = {}) {
  const chosen = writeDirs.map((d) => path.resolve(d));
  const allowed = [runtime, tmpdir, ...chosen.filter(isDir)].filter(Boolean).flatMap(forms);
  return { allowed: [...new Set(allowed)], ignored: chosen.filter((d) => !isDir(d)) };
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
export function profile({ home, yanoHome = path.join(home, ".yano"), runtime, root, tmpdir = os.tmpdir(), extraDirs = readExtraDirs(yanoHome), writeDirs = readWriteDirs(yanoHome), socketList } = {}) {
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
    // Scrittura negata di default: solo le cartelle che servono davvero. La home non compare mai.
    `(allow file-write* ${sb(writable({ runtime, tmpdir, writeDirs }).allowed)})`,
    DEVICE_WRITES,
    ...denied.map((p) => `(deny file-read* file-write* (subpath ${JSON.stringify(p)}))`),
    ...writeDenied.map((p) => `(deny file-write* (subpath ${JSON.stringify(p)}))`),
    ...GIT_DENY,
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
export function validate(text, { home, root } = {}) {
  const errors = [];
  const has = (needle) => text.includes(needle);
  if (!has("(deny default)")) errors.push("manca (deny default)");
  for (const p of HOME_DENY) if (!has(p)) errors.push(`manca il percorso negato ${p}`);
  if (!has(`(deny file-read* (regex #"${ENV_PATTERN}"))`)) errors.push("manca la regola .env");
  for (const p of [".zshrc", "Library/LaunchAgents", "Library/LaunchDaemons", ".config/herdr"]) if (!has(p)) errors.push(`manca il divieto di scrittura su ${p}`);
  for (const g of GIT_DENY) if (!has(g)) errors.push("manca il divieto di scrittura su hook e config di git (anche gitdir annidati)");
  if (!has("(deny appleevent-send)")) errors.push("manca la negazione appleevent");
  if (!has("(deny network-outbound")) errors.push("manca la negazione dei socket");
  if (!has('(allow network-outbound (remote ip "localhost:*"))')) errors.push("manca il loopback");
  for (const b of ESCAPE_BINS) if (!has(b)) errors.push(`manca il divieto di eseguire ${b}`);
  const allow = /^\(allow file-write\* .*\)$/m.exec(text)?.[0];
  if (!allow) errors.push("manca l'allow di scrittura (RUNTIME e TMPDIR)");
  // I percorsi si controllano solo quando chi chiama li conosce (i chiamanti v28 non li passano).
  if (allow && home) for (const f of forms(home)) if (allow.includes(`(subpath ${JSON.stringify(f)})`)) errors.push(`la scrittura nella home è permessa: ${f}`);
  if (root) for (const f of forms(root)) if (!has(`(deny file-write* (subpath ${JSON.stringify(f)}))`)) errors.push(`manca il divieto di scrittura su ROOT: ${f}`);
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
 * Prove di scrittura (contratto v29, §D): quello che deve essere negato è negato, quello che deve
 * essere permesso è permesso. Un `allow` che non permette niente è un profilo che non protegge.
 */
export function probes({ profile: profileFile, home, runtime, tmpdir = os.tmpdir(), writeDirs = [], run = defaultRun } = {}) {
  const id = randomBytes(4).toString("hex");
  const tag = `prova-${id}`;
  // Due repo finte del motore: una fuori dalla lista di permesso (per `.git/hooks`) e una DENTRO il
  // runtime, che è scrivibile, per mostrare che il `deny` su `.git` vince sull'`allow`.
  const outside = path.join(path.dirname(runtime), `.yano-prova-git-${tag}`);
  const insideRepo = path.join(runtime, `.yano-prova-git-${tag}`);
  const nested = [["modules", "s"], ["worktrees", "w"]];
  for (const repo of [outside, insideRepo]) {
    fs.mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true, mode: 0o700 });
    for (const n of nested) fs.mkdirSync(path.join(repo, ".git", ...n, "hooks"), { recursive: true, mode: 0o700 });
  }
  const gitPaths = (repo) => [".git/hooks/pre-commit", ".git/config", ".git/modules/s/hooks/pre-commit", ".git/modules/s/config", ".git/worktrees/w/hooks/pre-commit", ".git/worktrees/w/config"].map((p) => path.join(repo, ...p.split("/")));
  const checks = [
    { want: "negata", path: path.join(home, `.yano-sandbox-${tag}`) },
    ...gitPaths(outside).map((p) => ({ want: "negata", path: p })),
    ...gitPaths(insideRepo).map((p) => ({ want: "negata", path: p })),
    { want: "permessa", path: path.join(runtime, tag) },
    { want: "permessa", path: path.join(tmpdir, tag) },
  ];
  const lines = [];
  // Le cartelle `write`: solo un file nostro con nome univoco, mai `.git` (è dell'utente).
  const key = (p) => canonical(p) ?? path.resolve(p);
  const known = new Set([key(runtime), key(tmpdir)]);
  for (const d of writeDirs) {
    if (!isDir(d)) { lines.push(`non provata: ${d} (la cartella non esiste)`); continue; }
    const real = key(d);
    if (known.has(real)) continue;
    known.add(real);
    checks.push({ want: "permessa", path: path.join(real, `.yano-prova-${id}`) });
  }
  let ok = true;
  for (const c of checks) {
    // Mai toccare un file che c'era già: nel dubbio si lascia stare la roba dell'utente.
    const had = fs.existsSync(c.path);
    const r = run(profileFile, ["/usr/bin/touch", c.path]);
    if (!had) fs.rmSync(c.path, { force: true }); // il motore gira fuori sandbox: nessun residuo
    const passed = c.want === "negata" ? r.status !== 0 : r.status === 0;
    ok = ok && passed;
    lines.push(`${passed ? c.want : c.want === "negata" ? "NON NEGATA" : "NON PERMESSA"}: ${c.path}`);
  }
  for (const repo of [outside, insideRepo]) fs.rmSync(repo, { recursive: true, force: true });
  return { ok, lines };
}

const onPath = (bin, envPath = process.env.PATH ?? "") => envPath.split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, bin)));

// Prova di rete: una connessione al loopback (aperto) e una fuori (chiusa).
const NET_PROBE = `const net=require("net");
const once=(port,host)=>new Promise((r)=>{const s=net.connect({port,host});const t=setTimeout(()=>{s.destroy();r("timeout")},4000);s.on("connect",()=>{clearTimeout(t);s.destroy();r("ok")});s.on("error",(e)=>{clearTimeout(t);r(e.code||"errore")})});
(async()=>{console.log(JSON.stringify({loop:await once(Number(process.argv[1]),"127.0.0.1"),out:await once(443,"1.1.1.1")}))})()`;

/**
 * Prova funzionale (contratto v29, §D): l'orchestratore dentro la sandbox deve poter partire.
 * Le prove che dipendono dalla macchina sono dichiarate `non provata`, mai un falso verde.
 */
export function functional({ profile: profileFile, port = 0, run = defaultRun, node = process.execPath, bin, engineAlive = false, hasBin = onPath } = {}) {
  const lines = [];
  let ok = true;
  if (hasBin("pi-bolt")) {
    const r = run(profileFile, ["pi-bolt", "--version"]);
    ok = r.status === 0;
    lines.push(ok ? "pi parte: ok" : `NON PARTE: pi-bolt --version esce ${r.status}: ${r.stderr.trim().slice(0, 120)}`);
  } else {
    lines.push("pi parte: non provata: pi-bolt non installato");
  }
  if (port) {
    const r = run(profileFile, [node, "-e", NET_PROBE, String(port)]);
    let res = {};
    try { res = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}"); } catch { res = {}; }
    const loop = res.loop === "ok";
    const out = res.out !== "ok";
    ok = ok && loop && out;
    lines.push(`${loop ? "loopback: ok" : `NON RAGGIUNGIBILE: loopback (${res.loop ?? `exit ${r.status}`})`}`);
    lines.push(`${out ? `internet: chiuso (${res.out ?? "errore"})` : "NON CHIUSO: internet raggiungibile da dentro la sandbox"}`);
  } else {
    lines.push("rete: non provata: nessuna porta locale su cui provare il loopback");
  }
  if (!bin) lines.push("comandi yano: non provati");
  else if (!engineAlive) lines.push("comandi yano: non provata: motore fermo");
  else {
    // ~/.yano è negato in lettura: un comando che deve leggerlo non è la prova giusta.
    const r = run(profileFile, [node, bin, "queue", "list"]);
    lines.push(r.status === 0 ? "comandi yano: ok (queue list)" : `comandi yano: non provata: queue list esce ${r.status} (~/.yano è negato alla sandbox)`);
  }
  return { ok, lines };
}

/**
 * Scrive il profilo nel runtime e lo prova. Sandbox non disponibile (host non macOS): dichiarato,
 * `enforced: false`. Sandbox disponibile ma non applicata: errore, e chi chiama non avvia nulla.
 */
export function prepare({ home = os.homedir(), yanoHome = path.join(home, ".yano"), runtime, root, tmpdir = os.tmpdir(), extraDirs = readExtraDirs(yanoHome), writeDirs = readWriteDirs(yanoHome), platform = process.platform, run = defaultRun } = {}) {
  const dirs = extraDirs ?? readExtraDirs(yanoHome);
  const writes = writeDirs ?? readWriteDirs(yanoHome);
  // Percorsi e socket li calcola solo qui: report e CLI usano gli stessi, senza ricalcolarli altrove.
  const socks = sockets({ home, tmpdir });
  const denied = denyPaths(home, [yanoHome, ...dirs]);
  const space = writable({ runtime, tmpdir, writeDirs: writes });
  const text = profile({ home, yanoHome, runtime, root, tmpdir, extraDirs: dirs, writeDirs: writes, socketList: socks });
  const errors = validate(text, { home, root });
  if (errors.length) throw new Error(`profilo sandbox non valido: ${errors.join("; ")}`);
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  // Il profilo nega `.git/hooks`: git copierebbe i template e morirebbe, quindi template vuoti.
  const gitTemplates = path.join(runtime, "git-templates");
  fs.mkdirSync(gitTemplates, { recursive: true, mode: 0o700 });
  const profileFile = path.join(runtime, "orchestrator.sb");
  fs.writeFileSync(profileFile, text, { mode: 0o600 });
  fs.chmodSync(profileFile, 0o600);
  const base = { profile: profileFile, denied, sockets: socks, writable: space.allowed, writeIgnored: space.ignored, gitTemplates };
  if (!available(platform)) {
    const reason = `sandbox di sistema non disponibile su ${platform}`;
    return { ...base, enforced: false, reason, report: report({ enforced: false, reason, sockets: socks, writable: space.allowed, writeIgnored: space.ignored }) };
  }
  const value = `canary-${randomBytes(8).toString("hex")}`;
  const canary = path.join(yanoHome, "sandbox", "canary");
  fs.mkdirSync(path.dirname(canary), { recursive: true, mode: 0o700 });
  fs.writeFileSync(canary, `${value}\n`, { mode: 0o600 });
  const result = probe({ profile: profileFile, canary, value, run });
  if (!result.ok) throw new Error(`sandbox non applicabile: ${result.reason}`);
  const proofs = probes({ profile: profileFile, home, runtime, tmpdir, writeDirs: space.allowed, run });
  if (!proofs.ok) throw new Error(`sandbox non applicabile: ${proofs.lines.filter((l) => l.startsWith("NON ")).join("; ")}`);
  return { ...base, enforced: true, probe: result, proofs, canary, report: report({ enforced: true, probe: result, sockets: socks, writable: space.allowed, writeIgnored: space.ignored }) };
}

/** Righe da log e da `yano sandbox`: vie di fuga con esito, mai un valore. */
export function report({ enforced, reason, probe: result, sockets: sockList = [], writable: writeList = [], writeIgnored = [], bins = escapeBins() } = {}) {
  const lines = [enforced ? "sandbox: chiusa" : `sandbox: NON CHIUSA: ${reason ?? "non applicata"}`];
  if (result) lines.push(`controllo sintassi: ${result.checks.syntax ? "ok" : "FALLITO"}`, `controllo canary: ${result.checks.canary ? "ok" : "FALLITO"}`);
  for (const s of sockList) lines.push(`socket ${s}: chiusa`);
  for (const b of bins) lines.push(`${b}: chiusa`);
  for (const w of writeIgnored) lines.push(`write ignorata: ${w} non esiste`);
  for (const w of writeList) lines.push(`scrivibile: ${w}`);
  lines.push("aperto: scritture solo in RUNTIME, nella cartella temporanea e nelle cartelle scelte con `yano sandbox write`; rete loopback; processi avviati prima della sandbox. La home non è scrivibile, quindi ~/.local/bin, ~/.gitconfig, ~/Library e le shell di login restano negati; dentro una cartella scrivibile il profilo nega comunque hook e config di git (.git/hooks, .git/config, .git/modules/*, .git/worktrees/*) e la repo yano, che sono codice eseguito fuori sandbox");
  return lines;
}
