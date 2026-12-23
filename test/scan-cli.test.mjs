// `yano scan`: codici di uscita, --json, nessun valore di segreto in output.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));
const FIX = fileURLToPath(new URL("fixtures/scan/", import.meta.url));
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/lodash": { version: "4.17.11" } } }) + "\n";
// Valore finto, senza la forma di un segreto: gitleaks scansiona anche i test di yano stesso.
const SECRET = "valore finto, non un segreto";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-scan-cli-"));

// Progetto di prova: il lockfile rende applicabili i controlli sulle dipendenze.
const project = (name) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package-lock.json"), LOCK);
  fs.writeFileSync(path.join(dir, "src/app.js"), "export const x = 1;\n");
  return dir;
};

const yano = (args, fixture) =>
  spawnSync(process.execPath, [bin, "scan", ...args], {
    encoding: "utf8",
    env: { ...process.env, YANO_HOME: path.join(tmp, "home"), YANO_SCAN_FAKE: path.join(FIX, "cases", fixture ?? "clean") },
  });

const toolsFile = (name, mutate) => {
  const file = path.join(tmp, `${name}.json`);
  const tools = JSON.parse(fs.readFileSync(path.join(FIX, "tools.json"), "utf8"));
  for (const t of Object.values(tools)) t.bin = path.resolve(path.dirname(path.join(FIX, "tools.json")), t.bin);
  mutate?.(tools);
  fs.writeFileSync(file, JSON.stringify(tools));
  return file;
};

test("esito grave: uscita 1, rapporto grave, nessun valore del segreto", () => {
  const dir = project("grave");
  const r = yano([dir, "--tools", toolsFile("tools")], "grave");
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /Scan SEVERE: 3 findings, 0 suppressed/);
  assert.equal(r.stdout.includes(SECRET), false);
  assert.equal(r.stderr.includes(SECRET), false);
  const report = JSON.parse(fs.readFileSync(path.join(dir, ".yano/scan/report.json"), "utf8"));
  assert.equal(report.grave, true);
  assert.equal(report.clean, false);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  assert.equal(fs.readFileSync(path.join(dir, ".yano/scan/summary.md"), "utf8").includes(SECRET), false);
});

test("pulito: uscita 0; --json scrive il rapporto su stdout", () => {
  const dir = project("clean");
  const ok = yano([dir, "--tools", toolsFile("tools")], "clean");
  assert.equal(ok.status, 0, ok.stderr);
  const json = yano([dir, "--tools", toolsFile("tools"), "--json"], "clean");
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.clean, true);
  assert.deepEqual(report.findings, []);
});

test("strumento assente: uscita 2, niente è pulito", () => {
  const dir = project("missing");
  const file = toolsFile("tools-missing", (t) => (t.gitleaks.bin = path.join(tmp, "non-esiste")));
  const r = yano([dir, "--tools", file], "clean");
  assert.equal(r.status, 2, r.stdout);
  const report = JSON.parse(fs.readFileSync(path.join(dir, ".yano/scan/report.json"), "utf8"));
  assert.equal(report.clean, false);
  assert.equal(report.tools.find((t) => t.name === "gitleaks").status, "missing");
  assert.match(r.stdout, /Scan not concluded: 0 findings, 0 suppressed/);
});

test("cartella inesistente: uscita 2, messaggio su stderr", () => {
  const r = yano([path.join(tmp, "non-c-e"), "--tools", toolsFile("tools")], "clean");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /yano:/);
});
