// Controlli DOM su una pagina vera servita da un processo figlio su una porta effimera.
// Il server deve stare in un altro processo: execFileSync di playwright-cli blocca l'event loop.
// Se playwright-cli non c'è, i test si saltano.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { newSession, axeFile } from "../src/visual/checks.mjs";

const hasPw = spawnSync("playwright-cli", ["--version"], { encoding: "utf8" }).status === 0;
const SERVER = fileURLToPath(new URL("fixtures/visual/page-server.mjs", import.meta.url));

function serve() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { stdio: ["ignore", "pipe", "inherit"] });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`page-server uscito senza porta (codice ${code})`)));
    child.stdout.on("data", (b) => {
      const m = /READY (\d+)/.exec(String(b));
      if (m) resolve({ child, port: Number(m[1]) });
    });
  });
}

// Due tentativi da 120 s del runner più gli altri controlli: sotto carico un comando può essere lento.
test("i controlli leggono overflow, errore console, axe, rettangolo e hit-test", { timeout: 300_000, skip: hasPw ? false : "playwright-cli non disponibile" }, async (t) => {
  const server = await serve();
  let session;
  try {
    let p, page;
    try {
      session = newSession(`http://127.0.0.1:${server.port}/`, { cwd: os.tmpdir() });
      page = session.page;
      p = await page.probe({ label: "Salva", axe: axeFile() });
    } catch (err) {
      const txt = String(err?.message ?? err) + String(err?.stack ?? "") + String(err?.stderr ?? "") + String(err?.output ?? "");
      if (/is not installed|Executable doesn.t exist/.test(txt)) { t.skip("browser di prova non installato su questa macchina"); return; }
      throw err;
    }
    assert.ok(p.consoleErrors >= 1, JSON.stringify(p));
    assert.ok(p.overflow.some((o) => o.selector.includes("wide")), JSON.stringify(p.overflow));
    assert.equal(p.labelRect.present, true);
    assert.ok(p.labelRect.rect.w > 0 && p.labelRect.rect.h > 0);
    const cx = Math.round(p.labelRect.rect.x + p.labelRect.rect.w / 2);
    const cy = Math.round(p.labelRect.rect.y + p.labelRect.rect.h / 2);
    assert.equal(p.hit.hit, true);
    if (p.axe.status === "ok") assert.ok(p.axe.violations.some((v) => /image-alt/.test(v.rule)), JSON.stringify(p.axe.violations));
    else assert.equal(p.axe.status, "missing");
  } finally {
    session?.close();
    server.child.kill();
  }
});
