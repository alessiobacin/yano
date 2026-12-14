// Controlli deterministici della QA visuale sul browser aperto, prima di ogni modello.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT } from "../config.mjs";
import { code, overflowProbe, labelProbe, hitProbe } from "./dom.js";
import { createPw, shotsWith } from "../shots.mjs";
import { MEASURES } from "./measures.mjs";

const TAP = { touch: 44, mouse: 24 };

export const axeFile = (env = process.env) => env.YANO_VISUAL_AXE || path.join(ROOT, "node_modules", "axe-core", "axe.min.js");

// playwright-cli run-code stampa il risultato JSON sulla prima riga, poi il codice eseguito.
function runCode(pw, snippet) {
  const out = pw("run-code", snippet);
  const line = out.split("\n").find((l) => l.trim().startsWith("{") || l.trim().startsWith("["));
  try { return JSON.parse(line); } catch { throw new Error("risposta del browser non leggibile"); }
}

// I controlli deterministici su una misura: la finestra si ridimensiona prima di ognuno.
export function createPage(pw, { mobile = false } = {}) {
  const resize = (w, h) => pw("resize", String(w), String(h));
  const at = (measure = MEASURES[0]) => resize(measure.width, measure.height);
  return {
    mobile,
    resize,
    // Un solo run-code per quattro controlli: i chiamanti leggono gli stessi campi di prima.
    probe: (opts) => runCode(pw, code.probe(opts)),
    consoleErrors: async () => runCode(pw, code.console).count ?? 0,
    async overflow(measure = MEASURES[0]) {
      at(measure);
      return runCode(pw, code.overflow(measure.width, measure.height));
    },
    async hscroll(measure = MEASURES[0]) {
      at(measure);
      const r = runCode(pw, code.hscroll).hscroll ?? {};
      return (r.scrollWidth ?? 0) > measure.width + 1;
    },
    async tapTargets(measure = MEASURES[0], min = TAP[measure.input] ?? TAP.mouse) {
      at(measure);
      return runCode(pw, code.taps(min));
    },
    // Accetta anche la sola pagina axe (misura desktop) per i chiamanti vecchi.
    async axe(measureOrFile = MEASURES[0], file) {
      const [measure, wanted] = typeof measureOrFile === "string" ? [MEASURES[0], measureOrFile] : [measureOrFile, file];
      const axePath = wanted ?? axeFile();
      if (!fs.existsSync(axePath)) return { status: "missing", violations: [] };
      at(measure);
      const violations = runCode(pw, code.axe(path.resolve(axePath)));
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

// Una sessione browser (aperta) con pagina e screenshot sulla stessa finestra. mobile = emulazione
// touch (`open --mobile`): telefono e tablet vanno provati così, non con una finestra stretta.
export function newSession(url, { cwd = ROOT, mobile = false } = {}) {
  fs.mkdirSync(cwd, { recursive: true });
  const p = createPw(cwd, url, { mobile });
  p.open();
  const page = createPage(p.pw, { mobile });
  return {
    page,
    shots: (outDir, measures = MEASURES) => shotsWith(p.pw, outDir, { measures, schemes: ["light"] }),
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
