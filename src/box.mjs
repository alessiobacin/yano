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
import { dockerfileFor } from "./pack.mjs";
import { agentSettings } from "./context.mjs";
import { ensureSecrets } from "./secrets.mjs";
import { envFor } from "./env.mjs";
import { PORT, llmUpstream } from "./gateway.mjs";
import { vaultEnv } from "./vault.mjs";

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
export const docker = async (args, options = {}) => String((await runOrThrow("docker", args, { encoding: "utf8", maxBuffer: MAX, stdio: ["pipe", "pipe", "pipe"], ...options })) ?? "").trim();
const tryDocker = (args) => run("docker", args, { encoding: "utf8", maxBuffer: MAX });

// Comando dentro il container di un team.
export const exec = async (team, args, { cwd, input } = {}) =>
  docker(["exec", ...(input === undefined ? [] : ["-i"]), ...(cwd ? ["-w", cwd] : []), boxName(team), ...args], input === undefined ? {} : { input });
// Comando dentro il container con esito (mai un'eccezione): le prove dichiarate dei task in container.
export const execStatus = (team, command, { cwd, env = {}, timeoutMs } = {}) =>
  run("docker", ["exec", ...(cwd ? ["-w", cwd] : []), ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), boxName(team), ...command], { encoding: "utf8", maxBuffer: MAX, ...(timeoutMs ? { timeout: timeoutMs } : {}) });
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
  const base = ["package.json", "package-lock.json", "bin", "src", "extension", "playbooks", "teams/advisor.md", "broker/lib/redact.mjs"].map((p) => path.join(ROOT, p));
  return [...base, dir].flatMap((p) => walk(p));
}

// Il Dockerfile generico copia teams/${TEAM} dal contesto: per un team esterno il contesto è temporaneo.
export function buildContext(team) {
  const dir = teamDir(team);
  if (dir.startsWith(REPO_TEAMS + path.sep)) return { context: ROOT, dockerfile: path.join(dir, "Dockerfile"), cleanup: () => {} };
  const name = path.basename(dir);
  const context = fs.mkdtempSync(path.join(os.tmpdir(), "yano-ctx-"));
  for (const p of ["package.json", "package-lock.json", "bin", "src", "extension", "playbooks"]) fs.cpSync(path.join(ROOT, p), path.join(context, p), { recursive: true });
  fs.mkdirSync(path.join(context, "broker", "lib"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "broker", "lib", "redact.mjs"), path.join(context, "broker", "lib", "redact.mjs"));
  fs.mkdirSync(path.join(context, "teams"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "teams", "advisor.md"), path.join(context, "teams", "advisor.md"));
  fs.cpSync(dir, path.join(context, "teams", name), { recursive: true });
  const dockerfile = path.join(context, "teams", name, "Dockerfile");
  if (!fs.existsSync(dockerfile)) fs.writeFileSync(dockerfile, dockerfileFor(loadTeam(team).dependencies));
  return { context, dockerfile, cleanup: () => fs.rmSync(context, { recursive: true, force: true }) };
}
// Fonte unica dell'impronta: src/imagetag.mjs (direzione box → imagetag, mai il contrario).
export { baseTag };
export function imageTag(team) {
  const h = createHash("sha256").update(baseTag());
  // team.json cambia per modelli e limiti, che non richiedono di ricostruire.
  for (const f of imageInputs(team)) if (!f.endsWith("team.json")) h.update(path.relative(ROOT, f)).update(fs.readFileSync(f));
  return `yano-team-${team}:${h.digest("hex").slice(0, 12)}`;
}
export const hasImage = async (team) => (await tryDocker(["image", "inspect", imageTag(team)])).status === 0;
export async function buildImage(team, { log = console.log } = {}) {
  const tag = imageTag(team);
  if (await hasImage(team)) return tag;
  const base = baseTag();
  if ((await tryDocker(["image", "inspect", base])).status !== 0) {
    log(`costruisco l'immagine comune ${base} (la prima volta richiede qualche minuto)`);
    if ((await run("docker", buildArgs(base, ENGINE_ROOT, ["yano-base:latest"]), { stdio: "inherit" })).status !== 0) throw new Error("immagine comune yano-base non costruita");
  }
  log(`costruisco l'immagine ${tag}`);
  const { context, dockerfile, cleanup } = buildContext(team);
  try {
    const r = await run("docker", ["build", "-f", dockerfile, "-t", tag, "--build-arg", `TEAM=${path.basename(teamDir(team))}`, "--build-arg", `YANO_BASE=${base}`, context], { stdio: "inherit" });
    if (r.status !== 0) throw new Error(`immagine del team ${team} non costruita`);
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
    // I server si raggiungono solo dal broker dei segreti, e solo se il playbook di sicurezza lo concede.
    ...vaultEnv(team),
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
const hasAgents = async (team) => (await tryDocker(["exec", boxName(team), "sh", "-c", "grep -qsz '^YANO_AGENT=' /proc/[0-9]*/environ"])).status === 0;

// settings.json dell'agente nel container: modelli e soglia di compattazione.
export const piSettings = (models) => JSON.stringify(agentSettings({ defaultProvider: "llmproxy", defaultModel: "llmproxy", quietStartup: true }, models), null, 2);

// Modelli e impostazioni di pi: la chiave è la password del team, quella vera resta sul Mac.
async function configure(team, secrets) {
  const host = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "models.json"), "utf8")).providers.llmproxy;
  llmUpstream(); // fallisce subito se manca la configurazione del Mac
  const llmproxy = { api: host.api, baseUrl: `http://host.docker.internal:${PORT}/llm`, apiKey: secrets.gateway[team], models: host.models };
  await writeFile(team, `${AGENT_DIR}/models.json`, JSON.stringify({ providers: { llmproxy } }, null, 2));
  await writeFile(team, `${AGENT_DIR}/settings.json`, piSettings(host.models));
  await writeFile(team, `${AGENT_DIR}/caveman.json`, JSON.stringify({ defaultLevel: "full", showStatus: true }));
}

// Container acceso e aggiornato. Se ci sono agenti al lavoro l'aggiornamento aspetta.
export async function ensureBox(team, { log = console.log, build = true, busy } = {}) {
  const secrets = ensureSecrets(boxTeams().concat(team));
  if (build) await buildImage(team, { log });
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
    // I volumi nascono di root: il lavoro dentro gira da utente normale.
    await docker(["run", "--rm", "--user", "0", "-v", `${boxName(team)}-work:/work`, "-v", `${boxName(team)}-home:/home/node`, tag, "chown", "node:node", "/work", "/home/node"]);
    const envFile = path.join(HOME, "run", `${boxName(team)}.env`);
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
    try { await docker(runArgs(team, { tag, config, envFile, container })); }
    finally { fs.rmSync(envFile, { force: true }); }
  } else if (!now.running) await docker(["start", boxName(team)]);
  await configure(team, secrets);
}

// --- Repository e worktree dentro il container ---
const hostGit = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const repoDir = (root) => `/work/repos/${createHash("sha256").update(root).digest("hex").slice(0, 12)}.git`;
// Sincrono per contratto: git dentro il container, un comando da ~100 ms, usato da mergeTask.
export const worktreeGit = (team, worktree) => (...args) => String(execFileSync("docker", ["exec", boxName(team), "git", "-C", worktree, ...args], { encoding: "utf8", maxBuffer: MAX, stdio: ["ignore", "pipe", "pipe"] }) ?? "").trim();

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
  if (!base) throw new Error("il progetto è in detached HEAD: passa su un branch");
  hostGit(root, "rev-parse", "--verify", "HEAD");
  const task = { team, root, base, worktree: `/work/tasks/${id}`, branch: `yano/${id}` };
  const repo = repoDir(root);
  await exec(team, ["git", "init", "-q", "--bare", repo]);
  const setting = (key, fallback) => { try { return hostGit(root, "config", key); } catch { return fallback; } };
  await exec(team, ["git", "-C", repo, "config", "user.name", setting("user.name", "yano")]);
  await exec(team, ["git", "-C", repo, "config", "user.email", setting("user.email", "yano@localhost")]);
  await writeFile(team, `${repo}/info/exclude`, ".yano/\n.playwright-cli/\n*.tsbuildinfo\n");
  await syncBase(task);
  // Un task precedente con lo stesso numero lascia spazio a quello nuovo.
  await tryDocker(["exec", boxName(team), "git", "-C", repo, "worktree", "remove", "--force", task.worktree]);
  await exec(team, ["git", "-C", repo, "worktree", "add", "-q", "-B", task.branch, task.worktree, base]);
  return { root, base, worktree: task.worktree, branch: task.branch };
}

export const removeBoxWorktree = (task) => exec(task.team, ["git", "-C", repoDir(task.root), "worktree", "remove", task.worktree]);

// Ripresa di un task in container: il worktree si rifà dal branch del task unito con la base
// aggiornata. `createBoxWorktree` farebbe `worktree add -B`, azzerando il branch: qui non si ricrea.
export async function resumeBoxWorktree(task) {
  const repo = repoDir(task.root);
  const git_ = (...args) => exec(task.team, ["git", "-C", repo, ...args]);
  await tryDocker(["exec", boxName(task.team), "git", "-C", repo, "worktree", "remove", "--force", task.worktree]);
  await syncBranch(task, task.base);
  await syncBranch(task, task.branch);
  await exec(task.team, ["git", "-C", repo, "worktree", "add", "-q", task.worktree, task.branch]);
  try {
    await exec(task.team, ["git", "-C", task.worktree, "merge", "--no-ff", "-m", `yano: ${task.title}`, task.base]);
  } catch (err) {
    // Niente stato a metà: merge annullato e worktree tolto, il task resta com'era.
    await tryDocker(["exec", boxName(task.team), "git", "-C", task.worktree, "merge", "--abort"]);
    await git_("worktree", "remove", "--force", task.worktree);
    throw new Error(`la base ${task.base} va in conflitto con ${task.branch}: ${String(err.stdout || err.stderr || err.message).slice(0, 600)}`);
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
export const killAgents = (team, match) => tryDocker(["exec", boxName(team), "sh", "-c", KILL, "sh", match]);
