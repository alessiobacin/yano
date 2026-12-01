// La suite del motore gira in un container usa e getta: montato solo il progetto, HOME e TMPDIR
// temporanee, rete chiusa. Se docker non c'è si ripiega sul Mac con HOME temporanea e un avviso nel
// rapporto: un test non eseguito non è mai superato, e chi legge sa in che ambiente è girato.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ENGINE_ROOT, baseTag, buildArgs } from "./imagetag.mjs";

const MAX = 64 * 1024 * 1024;
// L'ambiente del Mac non serve dentro: PATH, HOME e TMPDIR li decide il container.
const NOT_PASSED = new Set(["PATH", "HOME", "TMPDIR", "TMP", "TEMP"]);

const run = (cmd, args, options = {}) => spawnSync(cmd, args, { encoding: "utf8", maxBuffer: MAX, ...options });
export const dockerUp = () => run("docker", ["version"], { stdio: "ignore" }).status === 0;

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
export function runLocal({ command, cwd, env, timeoutMs }) {
  return spawnSync(command[0], command.slice(1), { cwd, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGTERM", maxBuffer: MAX, env });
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
 * Esegue `command` per la suite di `suiteDir`. Ritorna `{ r, isolation }` con `r` come spawnSync:
 * il rapporto lo formatta tests.mjs, qui si sceglie solo dove si gira.
 */
export function runIsolated({ command, projectRoot, suiteDir, engineRoot = ENGINE_ROOT, env = {}, timeoutMs, build = true }) {
  const work = tempDirs();
  try {
    if (!dockerUp()) {
      // Nessun container: HOME e TMPDIR temporanee (mai la HOME vera) e l'avviso nel rapporto.
      const r = runLocal({ command, cwd: suiteDir, env: { ...env, HOME: work.home, TMPDIR: env.TMPDIR ?? work.tmp, TMP: env.TMP ?? work.tmp }, timeoutMs });
      const warning = `docker non disponibile: la suite è girata sul Mac, fuori da un container, con HOME temporanea ${work.home}`;
      return { r, isolation: { mode: "local", image: null, network: "host", warning } };
    }
    const tag = baseTag(engineRoot);
    if (run("docker", ["image", "inspect", tag], { stdio: "ignore" }).status !== 0) {
      if (!build) throw new Error(`immagine della suite assente: ${tag}`);
      if (run("docker", buildArgs(tag, engineRoot), { stdio: "inherit" }).status !== 0) throw new Error(`immagine della suite non costruita: ${tag}`);
    }
    const name = `yano-suite-${randomUUID().slice(0, 8)}`;
    const args = [
      "run", "--rm", "--init", "--name", name, "--network", network(),
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "4096",
      ...(process.getuid ? ["--user", `${process.getuid()}:${process.getgid()}`] : []),
      ...mountsFor({ projectRoot, suiteDir, tmp: work.tmp, home: work.home }),
      "--workdir", "/work", "-e", "HOME=/tmp/yano-home", "-e", "TMPDIR=/tmp/yano-tmp",
      ...Object.entries(env).filter(([k]) => !NOT_PASSED.has(k)).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      tag, ...command,
    ];
    const r = run("docker", args, { timeout: timeoutMs, killSignal: "SIGTERM" });
    // Il limite uccide il client: il container va fermato a mano.
    if (r.error?.code === "ETIMEDOUT") run("docker", ["rm", "-f", name], { stdio: "ignore" });
    return { r, isolation: { mode: "container", image: tag, network: network(), warning: null } };
  } finally {
    fs.rmSync(work.work, { recursive: true, force: true });
  }
}
