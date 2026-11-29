// Screenshot desktop e mobile, chiaro e scuro, con playwright-cli.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SIZES = { desktop: [1280, 800], mobile: [390, 844] };

// Una sessione playwright-cli in cui si apre il browser: la riusano QA visuale e screenshot.
export function createPw(cwd, url) {
  const session = `-s=yano-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const pw = (...args) => execFileSync("playwright-cli", [session, ...args], { cwd, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  return { pw, open: () => pw("open", url), close: () => pw("close") };
}

// I quattro screenshot sulla pagina già aperta (sessione condivisa).
export function shotsWith(pw, dir) {
  const out = path.resolve(dir);
  fs.mkdirSync(out, { recursive: true });
  const files = [];
  for (const scheme of ["light", "dark"]) {
    pw("run-code", `async page => { await page.emulateMedia({ colorScheme: '${scheme}' }); await page.reload({ waitUntil: 'networkidle' }) }`);
    for (const [name, [w, h]] of Object.entries(SIZES)) {
      pw("resize", String(w), String(h));
      const file = `${name}-${scheme}.png`;
      pw("screenshot", `--filename=${file}`);
      files.push(file);
    }
  }
  return files;
}

export function shots(url, dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-shots-"))) {
  if (!/^https?:\/\//.test(url ?? "")) throw new Error("uso: yano shots <url> [cartella]");
  const out = path.resolve(dir);
  const p = createPw(out, url);
  p.open();
  try {
    return shotsWith(p.pw, out).map((f) => path.join(out, f));
  } finally {
    p.close();
  }
}
