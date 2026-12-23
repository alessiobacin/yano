// `yano persist on|off|status`: yano (e Studio, se avviato) ripartono da soli dopo un crash o un riavvio.
// macOS: il LaunchAgent di autostart.mjs più una sentinella ogni minuto. Linux: unità systemd --user.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, ROOT } from "./config.mjs";
import * as autostart from "./autostart.mjs";

export const WATCH_LABEL = "dev.yano.watch";
export const WATCH_PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${WATCH_LABEL}.plist`);
export const STOPPED = path.join(HOME, "stopped");
const unitDir = () => path.join(os.homedir(), ".config", "systemd", "user");
const bin = path.join(ROOT, "bin", "yano.mjs");
const xml = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const markStopped = () => { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(STOPPED, new Date().toISOString()); };
export const clearStopped = () => fs.rmSync(STOPPED, { force: true });
/** Fermato a mano da `yano down` dopo l'ultimo avvio della macchina: la sentinella lo lascia fermo. */
export const stoppedByUser = () => fs.existsSync(STOPPED) && fs.statSync(STOPPED).mtimeMs > Date.now() - os.uptime() * 1000;

export function watchPlist({ node, env }) {
  const dict = Object.entries(env).filter(([, v]) => v).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${WATCH_LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(bin)}</string><string>watch</string></array>
  <key>EnvironmentVariables</key><dict>${dict}</dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xml(path.join(HOME, "watch.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(HOME, "watch.log"))}</string>
</dict></plist>
`;
}

export function units({ node, env }) {
  const vars = Object.entries(env).filter(([, v]) => v).map(([k, v]) => `Environment="${k}=${v}"`).join("\n");
  return {
    "yano.service": `[Unit]\nDescription=yano engine\n\n[Service]\n${vars}\nExecStart=${node} ${bin} boot\nRestart=on-failure\nRestartSec=60\nKillMode=process\n\n[Install]\nWantedBy=default.target\n`,
    "yano-watch.service": `[Unit]\nDescription=yano watchdog\n\n[Service]\nType=oneshot\n${vars}\nExecStart=${node} ${bin} watch\nKillMode=process\n`,
    "yano-watch.timer": `[Unit]\nDescription=yano watchdog every minute\n\n[Timer]\nOnBootSec=60\nOnUnitActiveSec=60\n\n[Install]\nWantedBy=timers.target\n`,
  };
}

const environment = () => ({ PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8", YANO_HOME: process.env.YANO_HOME, YANO_BROKER: process.env.YANO_BROKER, YANO_STUDIO_DIR: process.env.YANO_STUDIO_DIR });
const systemctl = (...args) => spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

export function enable() {
  clearStopped();
  if (process.platform === "darwin") {
    autostart.enable();
    fs.writeFileSync(WATCH_PLIST, watchPlist({ node: process.execPath, env: environment() }));
    const domain = `gui/${process.getuid()}`;
    for (const [label, file] of [[autostart.LABEL, autostart.PLIST], [WATCH_LABEL, WATCH_PLIST]]) {
      if (spawnSync("launchctl", ["print", `${domain}/${label}`], { stdio: "ignore" }).status !== 0) spawnSync("launchctl", ["bootstrap", domain, file], { stdio: "ignore" });
    }
    return "macOS: yano is supervised now and starts again at every login (after a reboot, as soon as you log in).";
  }
  if (process.platform === "linux") {
    fs.mkdirSync(unitDir(), { recursive: true });
    for (const [name, text] of Object.entries(units({ node: process.execPath, env: environment() }))) fs.writeFileSync(path.join(unitDir(), name), text);
    systemctl("daemon-reload");
    const r = systemctl("enable", "--now", "yano.service", "yano-watch.timer");
    if (r.status !== 0) throw new Error(`systemctl failed: ${r.stderr}`);
    return "Linux: systemd user units installed. To start at boot without logging in: sudo loginctl enable-linger $USER";
  }
  throw new Error(`persistence is supported on macOS and Linux, not ${process.platform}`);
}

/** Toglie la supervisione senza fermare il motore avviato a mano. Ritorna true se launchd lo eseguiva. */
export function disable() {
  if (process.platform === "linux") {
    systemctl("disable", "--now", "yano-watch.timer");
    systemctl("disable", "yano.service");
    for (const name of ["yano.service", "yano-watch.service", "yano-watch.timer"]) fs.rmSync(path.join(unitDir(), name), { force: true });
    return false;
  }
  spawnSync("launchctl", ["bootout", `gui/${process.getuid()}/${WATCH_LABEL}`], { stdio: "ignore" });
  fs.rmSync(WATCH_PLIST, { force: true });
  return autostart.disable();
}

export function status() {
  if (process.platform === "linux") return { boot: fs.existsSync(path.join(unitDir(), "yano.service")), watch: systemctl("is-active", "yano-watch.timer").status === 0 };
  return { boot: fs.existsSync(autostart.PLIST), watch: fs.existsSync(WATCH_PLIST) };
}

export function kick() {
  if (process.platform === "linux") return systemctl("start", "--no-block", "yano.service").status === 0;
  return spawnSync("launchctl", ["kickstart", `gui/${process.getuid()}/${autostart.LABEL}`], { stdio: "ignore" }).status === 0;
}
