// La suite del motore gira in un container usa e getta: montato solo il progetto, HOME e TMPDIR
// temporanee, rete chiusa. Se docker non c'è si ripiega sul Mac con HOME temporanea e un avviso nel
// rapporto: un test non eseguito non è mai superato, e chi legge sa in che ambiente è girato.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { run } from "./child.mjs";
import { ENGINE_ROOT, baseTag, buildArgs } from "./imagetag.mjs";
import { gitEnvWithSafe, gitRootFor } from "./git.mjs";

const MAX = 64 * 1024 * 1024;
// L'ambiente del Mac non serve dentro: PATH, HOME e TMPDIR li decide il container.
const NOT_PASSED = new Set(["PATH", "HOME", "TMPDIR", "TMP", "TEMP"]);

export const dockerUp = async () => (await run("docker", ["version"], { stdio: "ignore" })).status === 0;

// Rete chiusa di default; chi ha bisogno di un servizio sul Mac la apre dichiarandolo.
const network = () => process.env.YANO_TESTS_NET?.trim() || "none";

// Cosa vede il container: il progetto (rw), le sue dipendenze (ro), tmp e HOME temporanee. Nient'altro.
export function mountsFor({ projectRoot, suiteDir, tmp, home }) {
  const mounts = ["-v", `${suiteDir}:/work`];
  const modules = path.join(projectRoot, "node_modules");
  if (fs.existsSync(modules)) mounts.push("-v", `${modules}:/work/node_modules:ro`);
  mounts.push("-v", `${tmp}:/tmp/yano-tmp`, "-v", `${home}:/tmp/yano-home`);
  return mounts;
}

// Esecuzione diretta sul Mac: la usa il ripiego senza docker e l'opt-out esplicito dei test.
// L'env passa dall'helper safe.directory (stesso meccanismo del container, nessuna duplicazione):
// la root è quella del cwd reale; un GIT_DIR esterno è rifiutato prima di lanciare.
export function runLocal({ command, cwd, env, timeoutMs }) {
  let safeEnv = env;
  try { safeEnv = gitEnvWithSafe(env ?? {}, cwd); } catch (e) {
    return Promise.resolve({ status: 410, stdout: "", stderr: String(e?.message ?? e), error: e, signal: null, truncated: false });
  }
  return run(command[0], command.slice(1), { cwd, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGTERM", maxBuffer: MAX, env: safeEnv });
}

const tempDirs = () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "yano-suite-"));
  const tmp = path.join(work, "tmp");
  const home = path.join(work, "home");
  fs.mkdirSync(tmp);
  fs.mkdirSync(home);
  return { work, tmp, home };
};

/**
 * Esegue `command` per la suite di `suiteDir`. Ritorna `{ r, isolation }` con `r` come `run`:
 * il rapporto lo formatta tests.mjs, qui si sceglie solo dove si gira.
 */
export async function runIsolated({ command, projectRoot, suiteDir, engineRoot = ENGINE_ROOT, env = {}, timeoutMs, build = true, declared = false }) {
  const work = tempDirs();
  try {
    if (!(await dockerUp())) {
      // Nessun container: le prove dichiarate non girano (rete e filesystem dell'host).
      if (declared && (command[0] === "node" || command[0] === "npm" || command[0] === "curl")) return { r: { status: 1, error: { code: "ENOTSUP" }, stdout: "", stderr: "docker non disponibile: prova non eseguita, servono container con rete chiusa" }, isolation: { mode: "local", image: null, network: "host" } };
      // HOME e TMPDIR temporanee (mai la HOME vera) e l'avviso nel rapporto.
      const r = await runLocal({ command, cwd: suiteDir, env: { ...env, HOME: work.home, TMPDIR: env.TMPDIR ?? work.tmp, TMP: env.TMP ?? work.tmp }, timeoutMs });
      const warning = `docker non disponibile: la suite è girata sul Mac, fuori da un container, con HOME temporanea ${work.home}`;
      return { r, isolation: { mode: "local", image: null, network: "host", warning } };
    }
    const tag = baseTag(engineRoot);
    if ((await run("docker", ["image", "inspect", tag], { stdio: "ignore" })).status !== 0) {
      if (!build) throw new Error(`immagine della suite assente: ${tag}`);
      if ((await run("docker", buildArgs(tag, engineRoot), { stdio: "inherit" })).status !== 0) throw new Error(`immagine della suite non costruita: ${tag}`);
    }
    const name = `yano-suite-${randomUUID().slice(0, 8)}`;
    // La discovery è sull'host (suiteDir), il valore iniettato è esattamente /work (t194-3).
    const containerEnv = gitEnvWithSafe(env, suiteDir, { root: "/work" });
    const args = [
      "run", "--rm", "--init", "--name", name, "--network", network(),
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "4096",
      ...(process.getuid ? ["--user", `${process.getuid()}:${process.getgid()}`] : []),
      ...mountsFor({ projectRoot, suiteDir, tmp: work.tmp, home: work.home }),
      "--workdir", "/work", "-e", "HOME=/tmp/yano-home", "-e", "TMPDIR=/tmp/yano-tmp",
      ...Object.entries(containerEnv).filter(([k]) => !NOT_PASSED.has(k)).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      tag, ...command,
    ];
    const r = await run("docker", args, { timeout: timeoutMs, killSignal: "SIGTERM" });
    // Il limite uccide il client: il container va fermato a mano.
    if (r.error?.code === "ETIMEDOUT") await run("docker", ["rm", "-f", name], { stdio: "ignore" });
    return { r, isolation: { mode: "container", image: tag, network: network(), warning: null } };
  } finally {
    fs.rmSync(work.work, { recursive: true, force: true });
  }
}
