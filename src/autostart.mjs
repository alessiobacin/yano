// Avvio automatico al login (macOS, LaunchAgent). `yano boot` è ciò che launchd esegue.
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, ROOT } from "./config.mjs";
import * as health from "./health.mjs";

export const LABEL = "dev.yano";
export const PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);

const xml = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function plist({ node, env }) {
  const list = (items) => items.map((i) => `<string>${xml(i)}</string>`).join("");
  const dict = Object.entries(env).filter(([, v]) => v).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("");
  const log = path.join(HOME, "boot.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${list([node, path.join(ROOT, "bin", "yano.mjs"), "boot"])}</array>
  <key>EnvironmentVariables</key><dict>${dict}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

export function enable() {
  if (process.platform !== "darwin") throw new Error("start at login is available on macOS only");
  // Il node del PATH (es. /opt/homebrew/bin/node) sopravvive agli aggiornamenti.
  const node = (process.env.PATH ?? "").split(":").map((d) => path.join(d, "node")).find((f) => fs.existsSync(f) && !f.includes("node_modules")) ?? process.execPath;
  const env = { PATH: process.env.PATH, LANG: process.env.LANG ?? "it_IT.UTF-8", YANO_HOME: process.env.YANO_HOME, YANO_BROKER: process.env.YANO_BROKER };
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(PLIST, plist({ node, env }));
  const lint = spawnSync("plutil", ["-lint", PLIST], { encoding: "utf8" });
  if (lint.status !== 0) {
    fs.rmSync(PLIST);
    throw new Error(`invalid plist: ${lint.stdout}`);
  }
}

const domain = () => `gui/${process.getuid()}`;
export const loaded = () => spawnSync("launchctl", ["print", `${domain()}/${LABEL}`], { stdio: "ignore" }).status === 0;

// Ritorna true se launchd stava eseguendo yano (che quindi si è fermato).
export function disable() {
  const wasLoaded = process.platform === "darwin" && loaded();
  if (wasLoaded) spawnSync("launchctl", ["bootout", `${domain()}/${LABEL}`], { stdio: "ignore" });
  fs.rmSync(PLIST, { force: true });
  return wasLoaded;
}

const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 15_000 }, (err) => resolve(!err)));

async function waitFor(name, check, seconds) {
  for (let waited = 0; waited < seconds; waited += 5) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.log(`${name} still not available after ${seconds}s`);
  return false;
}

// Dopo un riavvio: Docker (broker), Tailscale (se llmProxy è remoto) e server Herdr.
export async function prerequisites() {
  const docker = () => run("docker", ["info"]);
  if (!(await docker())) {
    console.log("starting Docker");
    await run("open", ["-ga", "Docker"]);
    if (!(await waitFor("docker", docker, 240))) throw new Error("Docker does not start");
  }
  const llm = async () => (await health.checkLlm()).ok;
  if (!(await llm())) {
    console.log("llmProxy does not answer: starting Tailscale and waiting");
    await run("open", ["-ga", "Tailscale"]);
    await waitFor("llmproxy", llm, 180);
  }
  const herdr = async () => (await health.checkHerdr()).ok;
  if (!(await herdr())) {
    console.log("starting the Herdr server");
    // Processo a sé: fermare yano non deve chiudere le tue sessioni Herdr.
    spawn("herdr", ["server"], { detached: true, stdio: "ignore", cwd: os.homedir() }).unref();
    if (!(await waitFor("herdr", herdr, 60))) throw new Error("the Herdr server does not start");
  }
}
