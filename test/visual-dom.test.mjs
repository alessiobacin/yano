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

test("i controlli leggono overflow, errore console, axe, rettangolo e hit-test", { timeout: 60_000, skip: hasPw ? false : "playwright-cli non disponibile" }, async () => {
  const server = await serve();
  let session;
  try {
    session = newSession(`http://127.0.0.1:${server.port}/`, { cwd: os.tmpdir() });
    const page = session.page;
    assert.ok((await page.consoleErrors()) >= 1);
    const overflow = await page.overflow();
    assert.ok(overflow.some((o) => o.selector.includes("wide")), JSON.stringify(overflow));

    page.resize(1280, 800);
    const label = await page.labelRect("Salva");
    assert.equal(label.present, true);
    assert.ok(label.rect.w > 0 && label.rect.h > 0);
    const cx = Math.round(label.rect.x + label.rect.w / 2);
    const cy = Math.round(label.rect.y + label.rect.h / 2);
    assert.equal((await page.hitTest(cx, cy)).hit, true);

    // Con axe-core disponibile trova l'immagine senza alt; se manca lo dice.
    const axe = await page.axe(axeFile());
    if (axe.status === "ok") assert.ok(axe.violations.some((v) => /image-alt/.test(v.rule)), JSON.stringify(axe.violations));
    else assert.equal(axe.status, "missing");
  } finally {
    session?.close();
    server.child.kill();
  }
});
