// Il container di un team ("box"): immagine, avvio, comandi dentro, repository e worktree.
// Si attiva con "container" in team.json. Nessuna cartella del Mac è montata: il codice entra ed esce con git bundle.
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, REPO_TEAMS, ROOT, listTeams, loadTeam, teamDir } from "./config.mjs";
import { run, runOrThrow } from "./child.mjs";
import { ENGINE_ROOT, baseTag, buildArgs } from "./imagetag.mjs";
import { dockerfileFor, withPackages } from "./pack.mjs";
import { extraPackages } from "./teamextras.mjs";
import { agentSettings } from "./context.mjs";
import { ensureSecrets } from "./secrets.mjs";
import { envFor } from "./env.mjs";
import { forPi as providersForPi } from "./providers.mjs";
import { PORT, llmUpstream } from "./gateway.mjs";
import { vaultUrl as vaultBrokerUrl } from "./vault.mjs";
import { neutralGitEnv } from "./git.mjs";

// Un utente di sistema per agente. uid distinti = l'ambiente di un processo non è leggibile dai
// fratelli (/proc/<pid>/environ), e le sessioni di pi restano separate. Slot = ordine alfabetico dei ruoli.
export const AGENTS_MAX = 16;
export const agentSlots = (team) => Object.keys(loadTeam(team).agents ?? {}).sort();
export const slotUid = (slot) => {
  if (slot < 0 || slot >= AGENTS_MAX) throw new Error(`the image allows at most ${AGENTS_MAX} agents per team (one user per agent): this is slot ${slot + 1}`);
  return 2001 + slot;
};
export const agentUid = (team, role) => {
  const slot = agentSlots(team).indexOf(role);
  return slot < 0 ? null : slotUid(slot);
};
export const agentHome = (uid) => `/home/node/agents/a${uid - 2000}`;
export const agentUids = (team) => agentSlots(team).map((_role, slot) => slotUid(slot));
// La configurazione di pi dell'agente: HOME e directory privata (0700, suo uid).
export const agentIdentity = (team, role) => {
  const uid = agentUid(team, role);
  if (!uid) return null;
  return { uid, home: agentHome(uid), agentDir: `${agentHome(uid)}/pi`, gitConfig: "/home/node/agents/.gitconfig" };
};

export const APP = "/opt/yano";
export const AGENT_DIR = "/home/node/yano-agent";
export const RUN_DIR = "/home/node/yano-run";
// Cartella temporanea di un task dentro il container: separata per task come quella sul Mac.
export const TMP_DIR = "/work/tmp";
export const tmpDir = (id) => `${TMP_DIR}/${id}`;
export const boxName = (team) => `yano-${team}`;
export const boxed = (team) => !!loadTeam(team).container;
export const boxTeams = () => listTeams().filter((t) => t.container).map((t) => t.name);

const MAX = 64 * 1024 * 1024;
const tryDocker = (args) => run("docker", args, { encoding: "utf8", maxBuffer: MAX });

// Container inattivi: si fermano dopo un po' senza lavoro (volumi e configurazione restano) e si
// riaccendono da soli al primo comando. `used` è l'ultimo uso visto da questo processo.
export const IDLE_MIN = 15;
const used = new Map();
const nameIn = (args) => args.find((a) => /^yano-[\w-]+$/.test(a));
const touch = (name) => name && used.set(name, Date.now());
const asleep = (text) => /is not running/i.test(String(text ?? ""));
const call = async (args, options) => String((await runOrThrow("docker", args, { encoding: "utf8", maxBuffer: MAX, stdio: ["pipe", "pipe", "pipe"], ...options })) ?? "").trim();
export const docker = async (args, options = {}) => {
  if (args[0] !== "exec") return call(args, options);
  const name = nameIn(args);
  touch(name);
  try { return await call(args, options); }
  catch (err) {
    if (!name || !asleep(`${err.stderr ?? ""} ${err.message}`)) throw err;
    await call(["start", name]);
    return call(args, options);
  }
};

// Ferma i container dei team senza lavoro da `idleMs`. `busy(team)` lo dice il motore.
export async function stopIdle({ busy, idleMs, teams = boxTeams(), now = Date.now(), run: docker_ = tryDocker, log = () => {} }) {
  const stopped = [];
  for (const team of teams) {
    const name = boxName(team);
    if (busy(team)) { used.set(name, now); continue; }
    // Motore appena partito: il conto comincia adesso.
    if (!used.has(name)) { used.set(name, now); continue; }
    if (now - used.get(name) < idleMs) continue;
    const r = await docker_(["inspect", "-f", "{{.State.Running}}", name]);
    if (r.status !== 0 || String(r.stdout).trim() !== "true" || busy(team)) continue;
    if ((await docker_(["stop", "-t", "5", name])).status !== 0) continue;
    stopped.push(team);
    log(`container ${name}: fermo, nessun lavoro da ${Math.round(idleMs / 60_000)} minuti`);
  }
  return stopped;
}

// Comando dentro il container di un team.
export const exec = async (team, args, { cwd, input } = {}) =>
  docker(["exec", ...(input === undefined ? [] : ["-i"]), ...(cwd ? ["-w", cwd] : []), boxName(team), ...args], input === undefined ? {} : { input });
// Comando dentro il container con esito (mai un'eccezione): le prove dichiarate dei task in container.
export const execStatus = async (team, command, { cwd, env = {}, timeoutMs } = {}) => {
  const go = () => run("docker", ["exec", ...(cwd ? ["-w", cwd] : []), ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), boxName(team), ...command], { encoding: "utf8", maxBuffer: MAX, ...(timeoutMs ? { timeout: timeoutMs } : {}) });
  touch(boxName(team));
  const r = await go();
  if (r.status === 0 || !asleep(r.stderr)) return r;
  await tryDocker(["start", boxName(team)]);
  return go();
};
export const writeFile = (team, file, content) => exec(team, ["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", file], { input: content });

// L'immagine cambia solo se cambia ciò che ci finisce dentro. Per un team fuori dalla repo i suoi file
// stanno in teamDir, non in teams/<nome>.
export function imageInputs(team) {
  const walk = (p) => {
    if (!fs.existsSync(p)) return [];
    if (fs.statSync(p).isFile()) return [p];
    return fs.readdirSync(p).filter((f) => f !== ".DS_Store").sort().flatMap((f) => walk(path.join(p, f)));
  };
  const dir = teamDir(team);
  const base = ["package.json", "package-lock.json", "bin", "src", "extension", "playbooks", "teams/advisor.md", "teams/org", "broker/lib/redact.mjs"].map((p) => path.join(ROOT, p));
  return [...base, dir].flatMap((p) => walk(p));
}

// Il Dockerfile generico copia teams/${TEAM} dal contesto: per un team esterno il contesto è temporaneo.
export function buildContext(team) {
  const dir = teamDir(team);
  const packages = extraPackages(team);
  if (dir.startsWith(REPO_TEAMS + path.sep)) {
    const own = path.join(dir, "Dockerfile");
    if (!packages.apt.length && !packages.npm.length) return { context: ROOT, dockerfile: own, cleanup: () => {} };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-dockerfile-"));
    fs.writeFileSync(path.join(tmp, "Dockerfile"), withPackages(fs.readFileSync(own, "utf8"), packages));
    return { context: ROOT, dockerfile: path.join(tmp, "Dockerfile"), cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
  }
  const name = path.basename(dir);
  const context = fs.mkdtempSync(path.join(os.tmpdir(), "yano-ctx-"));
  for (const p of ["package.json", "package-lock.json", "bin", "src", "extension", "playbooks"]) fs.cpSync(path.join(ROOT, p), path.join(context, p), { recursive: true });
  fs.mkdirSync(path.join(context, "broker", "lib"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "broker", "lib", "redact.mjs"), path.join(context, "broker", "lib", "redact.mjs"));
  fs.mkdirSync(path.join(context, "teams"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "teams", "advisor.md"), path.join(context, "teams", "advisor.md"));
  fs.cpSync(path.join(ROOT, "teams", "org"), path.join(context, "teams", "org"), { recursive: true });
  fs.cpSync(dir, path.join(context, "teams", name), { recursive: true });
  const dockerfile = path.join(context, "teams", name, "Dockerfile");
  if (!fs.existsSync(dockerfile)) fs.writeFileSync(dockerfile, dockerfileFor(loadTeam(team).dependencies));
  // Un Dockerfile scritto da tempo non copia ciò che il motore ha aggiunto dopo: si completa nella copia del contesto.
  const written = fs.readFileSync(dockerfile, "utf8");
  let text = written;
  if (loadTeam(team).reportsTo && !text.includes("teams/org")) text = text.replace("COPY teams/${TEAM}", "COPY teams/org ./teams/org\nCOPY teams/${TEAM}");
  // src/ importa broker/lib/redact.mjs: senza, l'estensione non si carica e l'agente non parte mai.
  if (!text.includes("broker/lib/redact.mjs")) text = text.replace("COPY src ./src", "COPY src ./src\nCOPY broker/lib/redact.mjs ./broker/lib/redact.mjs");
  text = withPackages(text, packages);
  if (text !== written) fs.writeFileSync(dockerfile, text);
  return { context, dockerfile, cleanup: () => fs.rmSync(context, { recursive: true, force: true }) };
}
// Fonte unica dell'impronta: src/imagetag.mjs (direzione box → imagetag, mai il contrario).
export { baseTag };
export function imageTag(team) {
  const h = createHash("sha256").update(baseTag());
  // team.json cambia per modelli e limiti, che non richiedono di ricostruire.
  for (const f of imageInputs(team)) if (!f.endsWith("team.json")) h.update(path.relative(ROOT, f)).update(fs.readFileSync(f));
  const extra = extraPackages(team);
  if (extra.apt.length || extra.npm.length) h.update(JSON.stringify(extra));
  return `yano-team-${team}:${h.digest("hex").slice(0, 12)}`;
}
export const hasImage = async (team) => (await tryDocker(["image", "inspect", imageTag(team)])).status === 0;
export async function buildImage(team, { log = console.log } = {}) {
  const tag = imageTag(team);
  if (await hasImage(team)) return tag;
  const base = baseTag();
  if ((await tryDocker(["image", "inspect", base])).status !== 0) {
    log(`building the common image ${base} (the first time takes a few minutes)`);
    if ((await run("docker", buildArgs(base, ENGINE_ROOT, ["yano-base:latest"]), { stdio: "inherit" })).status !== 0) throw new Error("common image yano-base not built");
  }
  log(`costruisco l'immagine ${tag}`);
  const { context, dockerfile, cleanup } = buildContext(team);
  try {
    const r = await run("docker", ["build", "-f", dockerfile, "-t", tag, "--build-arg", `TEAM=${path.basename(teamDir(team))}`, "--build-arg", `YANO_BASE=${base}`, context], { stdio: "inherit" });
    if (r.status !== 0) throw new Error(`image of team ${team} not built`);
  } finally {
    cleanup();
  }
  return tag;
}

// Collegamenti e password passano all'avvio, mai dentro l'immagine.
export function boxEnv(team, secrets) {
  const scope = envFor(team).OMNI_YANO_SCOPE;
  return {
    YANO_BROKER: "mqtt://host.docker.internal:1883",
    YANO_MQTT_USER: `team-${team}`,
    YANO_MQTT_PASSWORD: secrets.mqtt[team],
    YANO_TOPICS: `yano/teams/${team}`,
    YANO_HOME: "/home/node/.yano",
    YANO_TEAM: team,
    YANO_MEMORY_URL: `http://host.docker.internal:${PORT}/memory`,
    YANO_TEAM_TOKEN: secrets.gateway[team],
    YANO_CODE_URL: `http://host.docker.internal:${PORT}/code`,
    ...(scope ? { OMNI_YANO_SCOPE: scope } : {}),
    // L'indirizzo del broker dei segreti serve a tutti, il token no: lo riceve solo l'agente.
    ...(vaultBrokerUrl(team) ? { YANO_VAULT_URL: vaultBrokerUrl(team) } : {}),
  };
}

export function runArgs(team, { tag, config, envFile, container = {} }) {
  return ["run", "-d", "--init", "--name", boxName(team), "--restart", "unless-stopped", "--label", `yano.config=${config}`,
    "--cpus", String(container.cpus ?? 4), "--memory", container.memory ?? "6g", "--pids-limit", "4096", "--shm-size", "1g",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--env-file", envFile,
    "-v", `${boxName(team)}-work:/work`, "-v", `${boxName(team)}-home:/home/node`, tag, "sleep", "infinity"];
}

const state = async (team) => {
  const r = await tryDocker(["inspect", "-f", '{{.State.Running}} {{index .Config.Labels "yano.config"}}', boxName(team)]);
  if (r.status !== 0) return null;
  const [running, config] = r.stdout.trim().split(" ");
  return { running: running === "true", config };
};
export const running = async (team) => !!(await state(team))?.running;
// Riaccende un container che esiste ma è fermo: false se non esiste.
export const wake = async (team) => {
  const now = await state(team);
  if (!now) return false;
  touch(boxName(team));
  return now.running || (await tryDocker(["start", boxName(team)])).status === 0;
};
const hasAgents = async (team) => {
  for (const uid of agentUids(team)) {
    if ((await tryDocker(["exec", "--user", String(uid), boxName(team), "sh", "-c", "grep -qsz '^YANO_AGENT=' /proc/[0-9]*/environ"])).status === 0) return true;
  }
  return false;
};

// settings.json dell'agente nel container: modelli e soglia di compattazione.
export const piSettings = (models) => JSON.stringify(agentSettings({ defaultProvider: "llmproxy", defaultModel: "llmproxy", quietStartup: true }, models), null, 2);

// Modelli e impostazioni di pi: la chiave è la password del team, quella vera resta sul Mac.
async function configure(team, secrets) {
  const host = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "models.json"), "utf8")).providers.llmproxy;
  llmUpstream(); // fallisce subito se manca la configurazione del Mac
  const llmproxy = { api: host.api, baseUrl: `http://host.docker.internal:${PORT}/llm`, apiKey: secrets.gateway[team], models: host.models };
  await writeFile(team, `${AGENT_DIR}/models.json`, JSON.stringify({ providers: { llmproxy, ...providersForPi(`http://host.docker.internal:${PORT}`, secrets.gateway[team]) } }, null, 2));
  await writeFile(team, `${AGENT_DIR}/settings.json`, piSettings(host.models));
  await writeFile(team, `${AGENT_DIR}/caveman.json`, JSON.stringify({ defaultLevel: "full", showStatus: true }));
}

/** Riscrive modelli e password del gateway in un container già acceso, senza ricrearlo. */
export const refreshModels = (team) => configure(team, ensureSecrets(boxTeams().concat(team)));

// Case, .gitconfig e permessi dei volumi di ogni agente: idempotente, a ogni avvio (nessuna passata ricorsiva su /work/tasks).
// Gira in un container usa-e-getta con le capability predefinite di Docker: il container degli
// agenti resta senza capability (--cap-drop ALL), dove un `docker exec --user 0` non potrebbe
// né fare chown (manca CAP_CHOWN) né toccare i file degli altri utenti (manca CAP_DAC_OVERRIDE).
const PROVISION = `
set -e
# volumi nati da root o da una versione precedente: si riportano a node:agents senza perdere file
chown node:node /work /home/node
mkdir -p /work/repos /work/tasks /work/tmp
# mai ricorsivo su /work/tasks: sono GB di node_modules e il passo superava i 15 min a ogni avvio (21/12: motore fermo, t173.qa)
chgrp -R agents /work/repos
# /work/tmp: oltre 1,2 milioni di file (yano-test-* dei test); mai ricorsivo, solo i primi due livelli (21/12: provisioning oltre 15 min, motore fermo)
find /work/tmp -maxdepth 2 ! -group agents -exec chgrp agents {} +
find /work/tasks -maxdepth 2 ! -group agents -exec chgrp agents {} +
chgrp agents /work
# t171 followup: niente più find 2775/g+rwX su tutto /work (riapriva i worktree vecchi al gruppo):
# solo le radici sotto sono 2755, il contenuto resta dell'uid che lo ha creato.
find /work -maxdepth 1 -type d -exec chmod 2755 {} +
chown node:agents /work/repos /work/tasks /work/tmp
# t171: le radici restano traversabili ma non creano/rinominano entry altrui (2755, non 2775);
# dentro, i worktree sono dell'agente (chown), non del gruppo.
chmod 2755 /work/repos /work/tasks
# repo condivisi già esistenti: hook e config fuori dalla portata del gruppo, root non svuotabile
for repo in /work/repos/*.git; do
  [ -d "$repo" ] || continue
  chmod 2755 "$repo"
  chmod 644 "$repo/config" 2>/dev/null || true
  rm -rf "$repo/hooks"
  mkdir -p "$repo/hooks"
  chmod 755 "$repo/hooks"
  chown node:agents "$repo/hooks"
done
mkdir -p /home/node/agents
chmod 755 /home/node/agents
# la cartella di stato di yano serve all'agente per il contesto del passo: scrivibile dal gruppo
mkdir -p /home/node/.yano/run
chown -R node:agents /home/node/.yano
find /home/node/.yano -type d -exec chmod 2775 {} +
find /home/node/.yano -type f -exec chmod 664 {} +
for slot in $(seq 1 ${AGENTS_MAX}); do
  home=/home/node/agents/a$slot
  mkdir -p "$home/pi"
  cp -a /home/node/yano-agent/. "$home/pi/" 2>/dev/null || true
  chown -R $((2000+slot)):agents "$home"
  chmod 700 "$home"
done
# un worktree creato da un altro utente non è "dubious": ogni agente committa il suo lavoro
printf '[safe]\\n\\tdirectory = *\\n[user]\\n\\tname = yano\\n\\temail = yano@localhost\\n' > /home/node/agents/.gitconfig
chown node:agents /home/node/agents/.gitconfig
chmod 644 /home/node/agents/.gitconfig
# lo stesso per il motore, che gira come node
cp /home/node/agents/.gitconfig /home/node/.gitconfig
chown node:node /home/node/.gitconfig
chmod 644 /home/node/.gitconfig
`;
// I due volumi del box montati in un container nuovo: nessun `exec --user 0` nel container degli agenti.
export const provisionArgs = (team) => ["run", "--rm", "--user", "0",
  "-v", `${boxName(team)}-work:/work`, "-v", `${boxName(team)}-home:/home/node`,
  imageTag(team), "sh", "-c", PROVISION];
// Con un tetto di tempo e un nome: un container usa-e-getta senza nome sopravvive al timeout del client
// docker e il motore resterebbe ad aspettarlo (20/12: oltre un'ora di motore fermo).
// Una sola alla volta per team: il nome del container è fisso e il `rm -f` iniziale di una chiamata
// uccideva quella in corso (uscita 137: "non riavviato col modello nuovo" a raffica, 22/12).
const provisionChain = new Map();
export const provisionAgents = (team, opts = {}) => {
  const prev = provisionChain.get(team) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => provisionAgentsNow(team, opts));
  const tail = run.catch(() => {});
  provisionChain.set(team, tail);
  tail.then(() => { if (provisionChain.get(team) === tail) provisionChain.delete(team); });
  return run;
};
const provisionAgentsNow = async (team, { timeoutMs = Number(process.env.YANO_PROVISION_TIMEOUT_MS || 15 * 60_000) } = {}) => {
  const name = `${boxName(team)}-provision`;
  await tryDocker(["rm", "-f", name]);
  const [, , ...rest] = provisionArgs(team);
  try { return await docker(["run", "--rm", "--name", name, ...rest], { timeout: timeoutMs }); }
  catch (err) { await tryDocker(["rm", "-f", name]); throw err; }
};

// Container acceso e aggiornato. Se ci sono agenti al lavoro l'aggiornamento aspetta.
export async function ensureBox(team, { log = console.log, build = true, busy } = {}) {
  const secrets = ensureSecrets(boxTeams().concat(team));
  touch(boxName(team));
  // Senza l'immagine del tag corrente (il sorgente è cambiato dopo l'ultima costruzione) il lancio dell'agente
  // fallirebbe per sempre con "Unable to find image": build:false non vale se l'immagine manca (t224, 29/12).
  if (build || !(await hasImage(team))) await buildImage(team, { log });
  const tag = imageTag(team);
  const env = boxEnv(team, secrets);
  const container = loadTeam(team).container ?? {};
  const config = createHash("sha256").update(JSON.stringify([tag, env, container])).digest("hex").slice(0, 12);
  let now = await state(team);
  // "Occupato" lo dice il motore (incarichi aperti), se c'è: i processi degli agenti fermi restano vivi per giorni
  // e da soli tenevano il container sull'immagine vecchia (estensione e strumenti non aggiornati).
  const inUse = async () => (busy ? !!(await busy()) : await hasAgents(team));
  if (now && now.config !== config && !(now.running && (await inUse()))) {
    log(`container ${boxName(team)}: immagine o configurazione cambiata, lo ricreo`);
    await docker(["rm", "-f", boxName(team)]);
    now = null;
  }
  if (!now) {
    const envFile = path.join(HOME, "run", `${boxName(team)}.env`);
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
    try { await docker(runArgs(team, { tag, config, envFile, container })); }
    finally { fs.rmSync(envFile, { force: true }); }
  } else if (!now.running) await docker(["start", boxName(team)]);
  await configure(team, secrets);
  // Dopo configure: il template (senza token) è la base della configurazione di ogni agente.
  await provisionAgents(team);
}

// --- Repository e worktree dentro il container ---
const hostGit = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const repoDir = (root) => `/work/repos/${createHash("sha256").update(root).digest("hex").slice(0, 12)}.git`;
// Il repo condiviso non deve eseguire codice di un agente quando ne committa un altro: hook e config
// non sono scrivibili dal gruppo, e il root del repo (dove si potrebbe sostituire la config) nemmeno.
// `objects`, `refs` e `logs` restano del gruppo: servono a chi committa.
// shortcut: `git gc --auto` lanciato da un agente può solo avvisare (root non scrivibile dal gruppo),
//          la manutenzione la fa il motore come `node` (proprietario).
// Preparazione idempotente da eseguire DOPO ogni creazione di repo/worktree (anche su volumi già
// esistenti): crea logs/ (senza, il primo commit fallisce: "unable to create directory for .../logs/")
// e rende objects/refs scrivibili dal gruppo con setgid (servono a chiunque committi). Il worktree
// invece è dell'agente (t171: chown all'uid, mai group-writable) o resta com'è; config/hooks chiusi.
// Il gruppo è lasciato com'è (node:agents alla creazione in container): qui si toccano solo i modi.
export const repoLockScript = (repo, worktree = null, uid = null) => [
  `mkdir -p "${repo}/logs/refs/heads" "${repo}/objects/pack" "${repo}/objects/info" "${repo}/refs/heads" "${repo}/refs/tags" "${repo}/info"`,
  worktree ? `mkdir -p "${worktree}"` : null,
  `chmod 2755 "${repo}" && chmod 2775 "${repo}/logs" "${repo}/logs/refs"`,
  `chmod 2775 "${repo}/objects" "${repo}/objects/pack" "${repo}/objects/info" "${repo}/refs" "${repo}/refs/heads" "${repo}/refs/tags" "${repo}/info"`,
  // sottocartelle objects/xx create dal motore (node, umask 022) restavano 755: un agente non poteva
  // inserirvi oggetti ("insufficient permission for adding an object") e commit_failed ciclava. Si aprono al gruppo.
  `find "${repo}/objects" -mindepth 1 -maxdepth 1 -type d ! -perm -g+w -exec chmod g+ws {} +`,
  `git config --file "${repo}/config" core.sharedRepository group`,
  // refs/heads/yano a 755: il merge dell'agente non creava yano/tN.lock (commit_failed ciclava su t205)
  // Solo dove manca il permesso: su un file di un altro agente `chmod` fallisce e bloccava ogni nuovo task.
  `mkdir -p "${repo}/refs/heads/yano" && find "${repo}/refs/heads" -mindepth 1 -type d ! -perm -g+ws -exec chmod 2775 {} + && find "${repo}/refs/heads/yano" -type f ! -perm -g+w -exec chmod g+w {} +`,
  // t171: il worktree NON va aperto al gruppo (era il vettore di furto token via .git/config):
  // con uid va dell'agente (worktree + gitdir collegata), le sottocartelle restano 755/644.
  // gd dal file .git (scrivibile dall'agente): validare il prefisso prima di ogni chown -R da root.
  worktree && uid ? `gd=$(sed -n 's/^gitdir: //p' "${worktree}/.git" 2>/dev/null | head -1); gd=$(readlink -f -- "$gd" 2>/dev/null || echo "?"); case "$gd" in /work/repos/*/worktrees/*) chown -R ${uid}:agents "${worktree}" "$gd" ;; *) echo "gitdir non valida: $gd" >&2; exit 1;; esac` : null,
  `chmod 2775 "${repo}/logs/refs/heads"`,
  `chmod 644 "${repo}/config"`,
  // hooks: mai rm -rf cieco (un entry hooks piantato da un agente potrebbe essere un symlink a entry altrui):
  // si rimuove solo se è una directory vera; altrimenti si lascia e mkdir -p è no-op/stato esistente.
  `if [ -d "${repo}/hooks" ] && [ ! -L "${repo}/hooks" ]; then rm -rf "${repo}/hooks"; mkdir -p "${repo}/hooks"; chmod 755 "${repo}/hooks"; fi`,
].filter(Boolean).join(" && ");
const LOCK_REPO = repoLockScript("$1");
export const lockRepoArgs = (repo) => ["sh", "-c", repoLockScript(repo), "sh", repo];
export const prepareRepoArgs = (repo, worktree, uid = null) => ["sh", "-c", repoLockScript(repo, worktree, uid), "sh", repo, worktree];
const prepareRepo = (team, repo, worktree, uid = null) => exec(team, prepareRepoArgs(repo, worktree, uid));
const lockRepo = (team, repo) => exec(team, lockRepoArgs(repo));

// Sincrono per contratto: git dentro il container, un comando da ~100 ms, usato da mergeTask.
// L'uid dell'agente è opzionale: senza, il commit lo fa l'utente di default (root), utile al merge.
export const worktreeGit = (team, worktree, uid = null) => (...args) => {
  const go = () => String(execFileSync("docker", ["exec", ...(uid ? ["--user", String(uid)] : []), ...Object.entries(neutralGitEnv()).flatMap(([k, v]) => ["-e", `${k}=${v}`]), boxName(team), "git", "-C", worktree, ...args], { encoding: "utf8", maxBuffer: MAX, stdio: ["ignore", "pipe", "pipe"] }) ?? "").trim();
  touch(boxName(team));
  try { return go(); }
  catch (err) {
    if (!asleep(`${err.stderr ?? ""} ${err.message}`)) throw err;
    execFileSync("docker", ["start", boxName(team)], { stdio: "ignore" });
    return go();
  }
};

// Ritrasferimento ownership worktree+gitdir a un nuovo uid (handoff tra agenti, t171):
// nel container degli agenti manca CAP_CHOWN e node non tocca file altrui, quindi gira
// come provisioning: container usa-e-getta root con i soli volumi del box.
// A handoff la config del gitdir va ripulita dalle chiavi che l'env non può vincere
// (filter/diff-driver/textconv/diff.external/include sono a nome libero o multivalore):
// un agente precedente potrebbe averle piantate e il git del successore le eseguerebbe.
// Sanifica OGNI file di config che git legge per questo worktree: la common dir (config di repo,
// dove stanno filter/merge/diff/include piantati) e config.worktree (se extensions.worktreeConfig).
// Risolvere via git stesso (commondir), mai indovinare "$gd/config" che in un worktree collegato
// può non esistere. Pattern: chiavi a nome libero o eseguibili, non vincibili via env GIT_CONFIG_*.
const SANITIZE_CFG = (file) => `for k in $(git config --file "${file}" --list --name-only 2>/dev/null | grep -E '^(filter\\.|merge\\..*\\.(driver|recursive)$|diff\\..*\\.(textconv|command|binary)$|diff\\.external$|include\\.|includeif\\.|alias\\.|pager\\.|core\\.(fsmonitor|pager|sshcommand|gitproxy|askpass|editor)$|sequence\\.editor$|credential\\.helper$|credential\\..*\\.helper$)' || true); do git config --file "${file}" --unset-all "$k" 2>/dev/null || true; done`; // includeIf/pager.<cmd>/credential.<url>.helper/editor eseguibili: senza, rientrano dalla finestra (t171-76).
// Sanifica la SOLA common config del repo bare PRIMA di ogni checkout (create/resume):
// -c col wildcard smudge NON copre i filtri a nome libero (filter.evil.smudge) — provato.
const sanitizeRepoConfig = (team, repo) => exec(team, ["sh", "-c", SANITIZE_CFG(`${repo}/config`)]);
const SANITIZE_GIT = `common=$(cat "$gd/commondir" 2>/dev/null || echo "$gd"); case "$common" in /*) ;; *) common="$gd/$common" ;; esac; ${SANITIZE_CFG("$common/config")}; ${SANITIZE_CFG("$gd/config")}; ${SANITIZE_CFG("$gd/config.worktree")}`;
export const chownBoxWorktree = (team, worktree, uid) => docker(["run", "--rm", "--user", "0",
  "-v", `${boxName(team)}-work:/work`, imageTag(team), "sh", "-c",
  // gd viene dal file .git (scrivibile dall'agente precedente): validare il prefisso prima di chown -R da root.
  `gd=$(sed -n 's/^gitdir: //p' "${worktree}/.git" 2>/dev/null | head -1); gd=$(readlink -f -- "$gd" 2>/dev/null || echo "?"); case "$gd" in /work/repos/*/worktrees/*) ${SANITIZE_GIT} ;; *) echo "gitdir non valida: $gd" >&2; exit 1 ;; esac; chown -R ${uid}:agents "${worktree}" "${worktree}/.git" "$gd"`]);

// Un branch del Mac entra nel container (la base all'avvio, il branch del task quando si riesuma).
async function syncBranch(task, branch) {
  const tmp = path.join(os.tmpdir(), `yano-${randomUUID()}.bundle`);
  const inside = `/tmp/${path.basename(tmp)}`;
  try {
    hostGit(task.root, "bundle", "create", tmp, branch);
    await writeFile(task.team, inside, fs.readFileSync(tmp));
    await exec(task.team, ["git", "-C", repoDir(task.root), "fetch", "-q", inside, `+refs/heads/${branch}:refs/heads/${branch}`]);
  } finally {
    fs.rmSync(tmp, { force: true });
    await tryDocker(["exec", boxName(task.team), "rm", "-f", inside]);
  }
}

// Il branch di partenza del Mac entra nel container.
export const syncBase = (task) => syncBranch(task, task.base);

// Il branch del task esce dal container e arriva nel progetto, senza eseguire hook.
export async function publishBranch(task) {
  const tmp = path.join(os.tmpdir(), `yano-${randomUUID()}.bundle`);
  const inside = `/tmp/${path.basename(tmp)}`;
  try {
    await exec(task.team, ["git", "-C", task.worktree, "bundle", "create", inside, task.branch]);
    fs.writeFileSync(tmp, await runOrThrow("docker", ["exec", boxName(task.team), "cat", inside], { encoding: null }), { mode: 0o600 });
    hostGit(task.root, "-c", "core.hooksPath=/dev/null", "-c", "fetch.fsckObjects=true", "fetch", "-q", tmp, `+refs/heads/${task.branch}:refs/heads/${task.branch}`);
  } finally {
    fs.rmSync(tmp, { force: true });
    await tryDocker(["exec", boxName(task.team), "rm", "-f", inside]);
  }
}

export async function createBoxWorktree(team, project, id) {
  const root = hostGit(project, "rev-parse", "--show-toplevel");
  const base = hostGit(root, "branch", "--show-current");
  if (!base) throw new Error("the project is in detached HEAD: move to a branch");
  hostGit(root, "rev-parse", "--verify", "HEAD");
  const task = { team, root, base, worktree: `/work/tasks/${id}`, branch: `yano/${id}` };
  const repo = repoDir(root);
  await exec(team, ["git", "init", "-q", "--bare", repo]);
  const setting = (key, fallback) => { try { return hostGit(root, "config", key); } catch { return fallback; } };
  await exec(team, ["git", "-C", repo, "config", "user.name", setting("user.name", "yano")]);
  await exec(team, ["git", "-C", repo, "config", "user.email", setting("user.email", "yano@localhost")]);
  await exec(team, ["git", "-C", repo, "config", "core.hooksPath", "/dev/null"]);
  await writeFile(team, `${repo}/info/exclude`, ".yano/\n.playwright-cli/\n*.tsbuildinfo\n");
  // il repo è appena nato (dopo la preparazione): si chiude subito, non al prossimo avvio.
  // Idempotente e rieseguibile dopo il worktree add: crea logs/ e apre objects/refs al gruppo.
  await prepareRepo(team, repo, `/work/tasks`);
  await syncBase(task);
  // Un task precedente con lo stesso numero lascia spazio a quello nuovo.
  await releaseWorktree(team, task.worktree);
  await tryDocker(["exec", boxName(team), "git", "-C", repo, "worktree", "remove", "--force", task.worktree]);
  // --no-checkout, sanitize della common config, poi checkout: un filter a nome libero piantato
  // nel bare condiviso eseguirebbe come node al checkout (-c col wildcard smudge non lo copre).
  await exec(team, ["git", "-C", repo, "worktree", "add", "--no-checkout", "-q", "-B", task.branch, task.worktree, base]);
  await sanitizeRepoConfig(team, repo);
  await exec(team, ["git", "-C", task.worktree, "checkout", "-q", "-f", "HEAD"]);
  // worktree nato adesso come node: resta di node finché daemon non lo passa all'agente (spawn).
  await prepareRepo(team, repo, task.worktree);
  return { root, base, worktree: task.worktree, branch: task.branch };
}

// Prima di rimuovere un worktree dell'agente, l'ownership torna a node: da solo non
// potrebbe cancellare file dentro directory 755 di un altro uid (t171).
const releaseWorktree = async (team, worktree) => {
  await tryDocker(["run", "--rm", "--user", "0", "-v", `${boxName(team)}-work:/work`, imageTag(team), "sh", "-c", `gd=$(sed -n 's/^gitdir: //p' "${worktree}/.git" 2>/dev/null | head -1); gd=$(readlink -f -- "$gd" 2>/dev/null || echo "?"); case "$gd" in /work/repos/*/worktrees/*) chown -R node:agents "${worktree}" "$gd" ;; *) echo "gitdir non valida: $gd" >&2; exit 1;; esac`]);
};
export const removeBoxWorktree = async (task) => { await releaseWorktree(task.team, task.worktree); return exec(task.team, ["git", "-C", repoDir(task.root), "worktree", "remove", task.worktree]); };

// Ripresa di un task in container: il worktree si rifà dal branch del task unito con la base
// aggiornata. `createBoxWorktree` farebbe `worktree add -B`, azzerando il branch: qui non si ricrea.
export async function resumeBoxWorktree(task) {
  const repo = repoDir(task.root);
  const git_ = (...args) => exec(task.team, ["git", "-C", repo, ...args]);
  await releaseWorktree(task.team, task.worktree);
  await tryDocker(["exec", boxName(task.team), "git", "-C", repo, "worktree", "remove", "--force", task.worktree]);
  await syncBranch(task, task.base);
  await syncBranch(task, task.branch);
  // --no-checkout + sanitize prima del checkout: come in create, un filter piantato nel giro
  // precedente non deve eseguire al checkout di resume (prima merge/sanitize erano a valle).
  await exec(task.team, ["git", "-C", repo, "worktree", "add", "--no-checkout", "-q", task.worktree, task.branch]);
  await sanitizeRepoConfig(task.team, repo);
  await exec(task.team, ["git", "-C", task.worktree, "checkout", "-q", "-f", "HEAD"]);
  await prepareRepo(task.team, repo, task.worktree, task.agentUid ?? null);
  // La config potrebbe portare driver/filter piantati dal giro precedente: sanificarla prima
  // del merge e girare il merge con l'env neutralizzato (probe11: merge driver eseguito a resume).
  await chownBoxWorktree(task.team, task.worktree, task.agentUid ?? 2000);
  try {
    const r = await execStatus(task.team, ["git", "-C", task.worktree, "merge", "--no-ff", "-m", `yano: ${task.title}`, task.base], { env: neutralGitEnv() });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "merge fallito");
  } catch (err) {
    // Niente stato a metà: merge annullato e worktree tolto, il task resta com'era.
    await tryDocker(["exec", boxName(task.team), "git", "-C", task.worktree, "merge", "--abort"]);
    await git_("worktree", "remove", "--force", task.worktree);
    throw new Error(`base ${task.base} conflicts with ${task.branch}: ${String(err.stdout || err.stderr || err.message).slice(0, 600)}`);
  }
}

export async function copyIn(team, files, dir) {
  const copies = [];
  for (const f of files) {
    const to = `${dir}/${path.basename(f)}`;
    await writeFile(team, to, fs.readFileSync(f));
    copies.push(to);
  }
  return copies;
}

// Chiudere la tab non basta: il processo resta vivo nel container. Si fermano lui e i suoi figli
// (server di sviluppo compresi), riconosciuti dalla variabile YANO_AGENT che ereditano.
const KILL = `
for sig in TERM KILL; do
  found=
  for p in /proc/[0-9]*; do
    if tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -q -- "^YANO_AGENT=$1"; then kill -$sig \${p#/proc/} 2>/dev/null && found=1; fi
  done
  [ -n "$found" ] || exit 0
  sleep 2
done
`;
// match: "t3\\.qa$" un agente, "t3\\." tutti quelli del task.
// Ogni agente ha il suo uid e gruppo 2000: un exec come node (1000) non può né leggere l'ambiente né fermare i loro
// processi, quindi la pulizia non faceva nulla e ogni rilancio lasciava una copia viva nel container (11 reviewer di
// t173 che si rubavano il collegamento MQTT, 20/12). Si esegue una volta per ogni uid del team, con gid 2000 (altrimenti
// /proc/<pid>/environ resta illeggibile anche allo stesso uid), più una come node per i processi senza utente proprio.
export const killArgs = (team, match, uid = null) => ["exec", ...(uid ? ["--user", `${uid}:2000`] : []), boxName(team), "sh", "-c", KILL, "sh", match];
export const killAgents = async (team, match) => {
  let uids = [];
  try { uids = agentUids(team); } catch { uids = []; }
  const results = [];
  for (const uid of [null, ...uids]) results.push(await tryDocker(killArgs(team, match, uid)));
  return results[0];
};

// Supervisione (20/12): i processi pi-bolt degli agenti, uno per riga "pid agente avvio", letti come l'uid di ciascun agente
// (con gruppo 2000: altrimenti /proc/<pid>/environ resta illeggibile). Servono a trovare le copie duplicate.
const PROCS = `for p in /proc/[0-9]*; do
  c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null)
  case "$c" in pi-bolt*) a=$(tr '\\0' '\\n' < $p/environ 2>/dev/null | sed -n 's/^YANO_AGENT=//p'); s=$(awk '{print $22}' $p/stat 2>/dev/null); echo "\${p#/proc/} $a $s";; esac
done`;
export async function agentProcs(team) {
  const out = [];
  for (const uid of agentUids(team)) {
    const r = await tryDocker(["exec", "--user", `${uid}:2000`, boxName(team), "sh", "-c", PROCS]);
    if (r.status !== 0) continue;
    for (const line of String(r.stdout ?? "").split("\n")) {
      const [pid, agent, start] = line.trim().split(/\s+/);
      if (/^\d+$/.test(pid ?? "") && /^t\d+\.\w+/.test(agent ?? "") && /^\d+$/.test(start ?? "")) out.push({ uid, pid: Number(pid), agent: agent || "", start: start ?? "0" });
    }
  }
  return out;
}
// Ferma i processi indicati e i loro figli (server MCP, dev server), come l'uid che li possiede.
const STOP = `kids() { for q in /proc/[0-9]*; do pp=$(awk '{print $4}' $q/stat 2>/dev/null); [ "$pp" = "$1" ] && { kids \${q#/proc/}; echo \${q#/proc/}; }; done; }
for pid in "$@"; do for k in $(kids $pid) $pid; do kill -TERM $k 2>/dev/null; done; done; sleep 2
for pid in "$@"; do for k in $(kids $pid) $pid; do kill -KILL $k 2>/dev/null; done; done; true`;
export const stopProcs = (team, uid, pids) => tryDocker(["exec", "--user", `${uid}:2000`, boxName(team), "sh", "-c", STOP, "sh", ...pids.map(String)]);
// Permessi: i file creati dagli agenti (uid proprio, gruppo 2000) devono essere scrivibili dal motore (node). Con node nel gruppo agents
// (immagine dal 20/12) basta g+rwX; finché il container è vecchio serve anche o+rwX. Si lavora come proprietario di ogni file.
export async function repairPermissions(team, taskId) {
  const paths = ["/work/repos", ...(taskId ? [`/work/tasks/${taskId}`] : [])].join(" ");
  let ok = 0;
  for (const uid of agentUids(team)) {
    // Escluso il .git dei worktree: g/o+rwX riaprirebbe .git/config dei fratelli (furto token t171).
    const r = await tryDocker(["exec", "--user", `${uid}:2000`, boxName(team), "sh", "-c", `find ${paths} -user ${uid} ! -type l ! -path '*/.git/*' ! -name .git -exec chmod g+rwX,o+rwX {} + 2>/dev/null; true`]);
    if (r.status === 0) ok += 1;
  }
  return ok;
}
