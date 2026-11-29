// Controlli deterministici della QA visuale sul browser aperto, prima di ogni modello.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT } from "../config.mjs";
import { code } from "./dom.js";
import { createPw, shotsWith } from "../shots.mjs";

const SIZES = { mobile: [390, 844], desktop: [1280, 800] };

export const axeFile = (env = process.env) => env.YANO_VISUAL_AXE || path.join(ROOT, "node_modules", "axe-core", "axe.min.js");

// playwright-cli run-code stampa il risultato JSON sulla prima riga, poi il codice eseguito.
function runCode(pw, snippet) {
  const out = pw("run-code", snippet);
  const line = out.split("\n").find((l) => l.trim().startsWith("{") || l.trim().startsWith("["));
  try { return JSON.parse(line); } catch { throw new Error("risposta del browser non leggibile"); }
}

export function createPage(pw) {
  const resize = (w, h) => pw("resize", String(w), String(h));
  return {
    resize,
    consoleErrors: async () => runCode(pw, code.console).count ?? 0,
    async overflow() {
      const found = [];
      for (const [viewport, [w, h]] of Object.entries(SIZES)) {
        resize(w, h);
        for (const o of runCode(pw, code.overflow(w, h))) {
          found.push({ ...o, viewport });
          if (found.length >= 5) return found;
        }
      }
      return found;
    },
    async axe(file = axeFile()) {
      if (!fs.existsSync(file)) return { status: "missing", violations: [] };
      resize(1280, 800);
      const violations = runCode(pw, code.axe(path.resolve(file)));
      return { status: "ok", violations: violations.map((v) => ({ rule: v.rule, impact: v.impact, selector: v.target })) };
    },
    async labelRect(label) {
      return runCode(pw, code.label(label));
    },
    async hitTest(x, y) {
      return runCode(pw, code.hit(x, y));
    },
  };
}

// Una sessione browser (aperta) con pagina e screenshot sulla stessa finestra.
export function newSession(url, { cwd = ROOT } = {}) {
  fs.mkdirSync(cwd, { recursive: true });
  const p = createPw(cwd, url);
  p.open();
  const page = createPage(p.pw);
  return {
    page,
    shots: (outDir) => shotsWith(p.pw, outDir),
    close: () => { try { p.close(); } catch {} },
  };
}

// Avvia l'app della cartella sulla porta riservata, poi la ferma per gruppo di processi.
export function startApp(dir, port) {
  const pkgFile = path.join(dir, "package.json");
  const scripts = fs.existsSync(pkgFile) ? JSON.parse(fs.readFileSync(pkgFile, "utf8")).scripts ?? {} : {};
  const script = scripts.dev ? "dev" : scripts.start ? "start" : null;
  if (!script) throw new Error("nessuno script npm run dev/start da avviare");
  const child = spawn("npm", ["run", script, "--", "--port", String(port)], { cwd: dir, env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" }, detached: true, stdio: "ignore" });
  return {
    stop: () => {
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
    },
  };
}

export async function waitForApp(url, ms, fetch = globalThis.fetch) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).status === 200) return true; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
