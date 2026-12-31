// Il browser sul Mac: profilo nuovo e vuoto, unica rete il proxy, comandato da un pipe (nessuna
// porta di debug aperta). Nessuna modalità "stealth".
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CANDIDATES = [
  "/opt/homebrew/bin/chromium",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
];
export function findBrowser(env = process.env) {
  const list = env.YANO_BROWSER_PATH ? [env.YANO_BROWSER_PATH] : CANDIDATES;
  return list.find((p) => fs.existsSync(p)) ?? null;
}

export function flags(profile, proxyPort) {
  return [
    "--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`,
    `--proxy-server=http://127.0.0.1:${proxyPort}`, "--proxy-bypass-list=<-loopback>",
    // Niente DNS e niente UDP per conto suo: QUIC, WebTransport e WebRTC non aggirano il proxy.
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-features=WebTransport,DnsOverHttps,MediaRouter,OptimizationHints,Translate",
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-default-apps",
    "--disable-extensions", "--deny-permission-prompts", "--no-first-run", "--no-default-browser-check",
    "--use-mock-keychain", "--password-store=basic", "--mute-audio", "about:blank",
  ];
}

export async function launch({ proxyPort, executable = findBrowser() }) {
  if (!executable) throw new Error("no browser on this Mac (set YANO_BROWSER_PATH)");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-browser-"));
  // Ambiente vuoto: il browser non vede HOME, token o variabili di yano.
  const child = spawn(executable, flags(path.join(home, "profile"), proxyPort), {
    detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home },
  });
  const pending = new Map();
  const listeners = new Set();
  let next = 1;
  let buf = "";
  let dead = null;
  const die = (why) => { dead ??= new Error(why); for (const p of pending.values()) p.reject(dead); pending.clear(); };
  child.on("error", (e) => die(`browser not started: ${e.message}`));
  child.on("exit", () => die("the browser closed"));
  child.stdio[3].on("error", () => die("the browser closed"));
  child.stdio[4].setEncoding("utf8");
  child.stdio[4].on("data", (chunk) => {
    buf += chunk;
    let end;
    while ((end = buf.indexOf("\0")) >= 0) {
      const msg = JSON.parse(buf.slice(0, end));
      buf = buf.slice(end + 1);
      if (msg.id) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p?.resolve(msg.result);
      } else for (const l of listeners) l(msg);
    }
  });
  const send = (method, params = {}, sessionId, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    if (dead) return reject(dead);
    const id = next++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: no answer from the browser`)); }, timeoutMs);
    pending.set(id, { method, resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
  const close = async () => {
    // Si chiude solo il gruppo di processi avviato qui.
    const gone = new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", r)));
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))]);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return { send, on: (l) => (listeners.add(l), () => listeners.delete(l)), close, pid: child.pid };
}
