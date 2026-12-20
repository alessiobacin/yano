// Controlli deterministici della QA visuale sul browser aperto, prima di ogni modello.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT } from "../config.mjs";
import { startCommandError } from "../engine.mjs";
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
      // Una pagina con CSP rigida rifiuta lo script di axe: è un controllo non eseguito, non un crash di tutta la QA.
      let violations;
      try { violations = runCode(pw, code.axe(path.resolve(axePath))); }
      catch (err) { return { status: "failed", violations: [], error: String(err?.message ?? err).split("\n")[0].slice(0, 200) }; }
      return { status: "ok", violations: violations.map((v) => ({ rule: v.rule, impact: v.impact, selector: v.target })) };
    },
    async labelRect(label) {
      return runCode(pw, code.label(label));
    },
    async hitTest(x, y) {
      return runCode(pw, code.hit(x, y));
    },
    // Una funzione della feature map: il codice lo costruisce features.mjs con soli letterali JSON.
    async flow(snippet) {
      return runCode(pw, snippet);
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

// Avvia l'app della cartella: prima il comando dichiarato nel task, poi il ripiego sugli script
// npm. Ambienti isolati dentro <dir>/.yano, log catturato, stop per gruppo di processi.
export function startApp(dir, port, { argv, env = process.env } = {}) {
  const logDir = path.join(dir, ".yano", "visual");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "app.log");
  const cmd = runCommand(dir, port, argv);
  const out = fs.openSync(logFile, "w");
  let child;
  try {
    child = spawn(cmd[0], cmd.slice(1), { cwd: dir, env: childEnv(dir, port, env), detached: true, stdio: ["ignore", out, out] });
  } finally {
    fs.closeSync(out);
  }
  // Un runtime sparito (ENOENT) è un guasto dell'ambiente: lo si legge nel log, non nella console.
  child.on("error", (err) => { try { fs.appendFileSync(logFile, `spawn: ${err.code ?? err.message}\n`); } catch {} });
  return { log: logFile, stop: () => {
    if (child.exitCode !== null || child.signalCode) return;
    try { process.kill(-child.pid, "SIGTERM"); } catch { return; }
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 3000);
    timer.unref();
  } };
}

// Il comando da eseguire: il dichiarato (con {port} sostituito) o lo script npm della cartella.
function runCommand(dir, port, argv) {
  if (argv !== undefined && argv !== null) {
    const error = startCommandError(argv);
    if (error) throw new Error(`${error} (log: .yano/visual/app.log)`);
    return argv.map((a) => a.replaceAll("{port}", String(port)));
  }
  const pkgFile = path.join(dir, "package.json");
  const scripts = fs.existsSync(pkgFile) ? JSON.parse(fs.readFileSync(pkgFile, "utf8")).scripts ?? {} : {};
  const script = scripts.dev ? "dev" : scripts.start ? "start" : null;
  if (!script) throw new Error(`nessun comando di avvio: in package.json mancano scripts.dev e scripts.start e il task non dichiara un comando; dichiaralo con "yano app <task> -- node <script> --port {port}" (log: .yano/visual/app.log)`);
  return ["npm", "run", script, "--", "--port", String(port)];
}

// Ambiente del figlio: le YANO_* del motore non passano (il team token è un segreto), HOME,
// YANO_HOME, YANO_WORK e TMPDIR restano dentro la cartella del task.
function childEnv(dir, port, base) {
  const env = {};
  for (const [k, v] of Object.entries({ ...process.env, ...base })) if (!k.startsWith("YANO_")) env[k] = v;
  const own = path.join(dir, ".yano");
  const tmp = path.join(own, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  return { ...env, HOME: own, YANO_HOME: own, YANO_WORK: path.join(own, "work"), TMPDIR: tmp, PORT: String(port), HOST: "127.0.0.1" };
}

export async function waitForApp(url, ms, fetch = globalThis.fetch) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).status === 200) return true; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
