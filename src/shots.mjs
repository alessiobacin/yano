// Screenshot delle misure della QA visuale: chiaro per tutte, scuro per i due campioni.
// Telefono e tablet vanno in una sessione in emulazione mobile (`open --mobile`): touch vero.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MEASURES, SAMPLE } from "./visual/measures.mjs";

// Una sessione playwright-cli in cui si apre il browser: la riusano QA visuale e screenshot.
// Il browser del container (chromium, non chrome) si sceglie qui: una suite con ambiente ridotto non lo eredita.
const browserEnv = () => {
  const env = { ...process.env };
  env.PLAYWRIGHT_MCP_BROWSER ??= "chromium";
  if (fs.existsSync("/opt/ms-playwright")) env.PLAYWRIGHT_BROWSERS_PATH ??= "/opt/ms-playwright";
  if (fs.existsSync("/usr/local/bin/chrome")) env.CHROME_PATH ??= "/usr/local/bin/chrome";
  return env;
};
// Sotto carico un comando può essere lento: 120 s e un solo nuovo tentativo, solo sul timeout.
const PW_TIMEOUT_MS = 120_000;

export function createPw(cwd, url, { mobile = false, exec = execFileSync } = {}) {
  const session = `-s=yano-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const once = (...args) => exec("playwright-cli", [session, ...args], { cwd, encoding: "utf8", timeout: PW_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"], env: browserEnv() });
  // Un timeout può essere transitorio; un errore vero (browser, exit status) si rilancia subito.
  const pw = (...args) => {
    try { return once(...args); } catch (e) { if (e?.code !== "ETIMEDOUT") throw e; return once(...args); }
  };
  return { pw, open: () => (mobile ? pw("open", "--mobile", url) : pw("open", url)), close: () => pw("close") };
}

// Gli screenshot della pagina già aperta, un file per misura e tema.
export function shotsWith(pw, dir, { measures = MEASURES, schemes = ["light"] } = {}) {
  const out = path.resolve(dir);
  fs.mkdirSync(out, { recursive: true });
  const files = [];
  for (const scheme of schemes) {
    pw("run-code", `async page => { await page.emulateMedia({ colorScheme: '${scheme}' }); await page.reload({ waitUntil: 'networkidle' }) }`);
    for (const m of measures) {
      pw("resize", String(m.width), String(m.height));
      const file = `${m.id}-${scheme}.png`;
      pw("screenshot", `--filename=${file}`);
      files.push(file);
    }
  }
  return files;
}

export function shots(url, dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-shots-")), { createPw: create = createPw } = {}) {
  if (!/^https?:\/\//.test(url ?? "")) throw new Error("uso: yano shots <url> [cartella]");
  const out = path.resolve(dir);
  fs.mkdirSync(out, { recursive: true });
  const files = [];
  // Desktop con la finestra normale, telefono e tablet in emulazione mobile: due browser.
  for (const phase of ["desktop", "mobile"]) {
    const p = create(out, url, { mobile: phase === "mobile" });
    p.open();
    try {
      const light = MEASURES.filter((m) => m.phase === phase);
      const dark = light.filter((m) => m.id === SAMPLE[phase]);
      files.push(...shotsWith(p.pw, out, { measures: light, schemes: ["light"] }), ...shotsWith(p.pw, out, { measures: dark, schemes: ["dark"] }));
    } finally {
      p.close();
    }
  }
  return files.map((f) => path.join(out, f));
}
