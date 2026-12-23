// `yano studio start|stop|status`: la GUI (repo yano-studio) come servizio in sottofondo su 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOME, ROOT, readJson, writeJson } from "./config.mjs";

export const STATE = path.join(HOME, "studio.json");
export const LOG = path.join(HOME, "studio.log");
export const studioDir = () => path.resolve(process.env.YANO_STUDIO_DIR ?? path.join(ROOT, "..", "yano-studio"));
const read = () => (fs.existsSync(STATE) ? readJson(STATE) : {});
const commandOf = (pid) => spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout ?? "";

export function status() {
  const s = read();
  const running = Boolean(s.pid) && /next/.test(commandOf(s.pid));
  return { ...s, running, url: `http://127.0.0.1:${s.port ?? 3100}` };
}

const answers = async (port) => {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000), redirect: "manual" });
    return true;
  } catch { return false; }
};

/** Serve una build nuova se manca o se un sorgente è più recente. */
export function needsBuild(dir) {
  const stamp = path.join(dir, ".next", "BUILD_ID");
  if (!fs.existsSync(stamp)) return true;
  const built = fs.statSync(stamp).mtimeMs;
  const newer = (p) => {
    if (!fs.existsSync(p)) return false;
    const st = fs.statSync(p);
    return st.isDirectory() ? fs.readdirSync(p).some((n) => newer(path.join(p, n))) : st.mtimeMs > built;
  };
  return ["src", "public", "package.json", "next.config.ts", "next.config.mjs"].some((n) => newer(path.join(dir, n)));
}

export async function start({ port, dev = false, log = console.log } = {}) {
  const now = status();
  port = Number(port ?? now.port ?? 3100);
  if (now.running) return { ...now, already: true };
  const dir = studioDir();
  const next = path.join(dir, "node_modules", ".bin", "next");
  if (!fs.existsSync(path.join(dir, "package.json"))) throw new Error(`Yano Studio not found in ${dir} (set YANO_STUDIO_DIR)`);
  if (!fs.existsSync(next)) throw new Error(`Yano Studio dependencies missing: run "pnpm install" in ${dir}`);
  if (await answers(port)) throw new Error(`port ${port} is already in use (another copy of Studio?): stop it or use --port`);
  const env = { ...process.env };
  delete env.NODE_ENV;
  if (!dev && needsBuild(dir)) {
    log("building Yano Studio (only when the sources changed)…");
    const build = spawnSync(next, ["build"], { cwd: dir, env, encoding: "utf8" });
    if (build.status !== 0) throw new Error(`build failed:\n${`${build.stdout}${build.stderr}`.slice(-2000)}`);
  }
  fs.mkdirSync(HOME, { recursive: true });
  const out = fs.openSync(LOG, "a", 0o600);
  const child = spawn(next, [dev ? "dev" : "start", "-H", "127.0.0.1", "-p", String(port)], { cwd: dir, env, detached: true, stdio: ["ignore", out, out] });
  child.unref();
  fs.closeSync(out);
  writeJson(STATE, { wanted: true, pid: child.pid, port, dev, startedAt: new Date().toISOString() });
  for (let i = 0; i < 90; i++) {
    if (await answers(port)) return status();
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Studio did not answer on port ${port}: see ${LOG}`);
}

export function stop() {
  const s = status();
  // Il gruppo intero: next avvia un processo figlio che tiene la porta.
  if (s.running) {
    try { process.kill(-s.pid, "SIGTERM"); } catch { process.kill(s.pid, "SIGTERM"); }
  }
  writeJson(STATE, { wanted: false, port: s.port ?? 3100, dev: s.dev ?? false });
  return s.running;
}
