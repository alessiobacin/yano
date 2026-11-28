// Screenshot desktop e mobile, chiaro e scuro, con playwright-cli.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SIZES = { desktop: [1280, 800], mobile: [390, 844] };

export function shots(url, dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-shots-"))) {
  if (!/^https?:\/\//.test(url ?? "")) throw new Error("uso: yano shots <url> [cartella]");
  const out = path.resolve(dir);
  fs.mkdirSync(out, { recursive: true });
  const session = `-s=yano-shots-${process.pid}`;
  // playwright-cli scrive solo sotto la cartella corrente.
  const pw = (...args) => execFileSync("playwright-cli", [session, ...args], { cwd: out, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  const files = [];
  pw("open", url);
  try {
    for (const scheme of ["light", "dark"]) {
      pw("run-code", `async page => { await page.emulateMedia({ colorScheme: '${scheme}' }); await page.reload({ waitUntil: 'networkidle' }) }`);
      for (const [name, [w, h]] of Object.entries(SIZES)) {
        pw("resize", String(w), String(h));
        const file = `${name}-${scheme}.png`;
        pw("screenshot", `--filename=${file}`);
        files.push(path.join(out, file));
      }
    }
  } finally {
    pw("close");
  }
  return files;
}
