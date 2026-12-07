// Il perimetro di un task: i commit del proprio ramo non ancora in main, più i file non committati.
// Git e gitleaks veri: uno strumento finto non dimostrerebbe l'isolamento tra rami.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { scan, readTools } from "../src/scan.mjs";

// Chiave finta costruita a pezzi: il sorgente del test non contiene il valore intero.
const KEY = ["sk_live_", "4eC39Hq", "LyTMb1c1", "aZ1dA9dQx"].join("");

const tools = readTools();
const gitBin = tools.gitleaks.bin;
const version = spawnSync(tools.gitleaks.bin, ["--version"], { encoding: "utf8" });
const skip = version.status !== 0 || !version.stdout.includes(tools.gitleaks.version);

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: ENV });
const commit = (dir, message) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD").trim();
};
const write = (dir, name, body) => fs.writeFileSync(path.join(dir, name), body);
// Solo gitleaks (gli altri strumenti veri sarebbero lenti e non c'entrano); rapporto fuori dal repo.
const run = (dir, scope) => scan(dir, { tools: { gitleaks: tools.gitleaks }, outDir: path.join(os.tmpdir(), "yano-scan-out"), scope }).report;
const leaks = (report) => report.findings.filter((f) => f.tool === "gitleaks");

// main con un commit, poi due rami di task: t34 con il segreto, t35 pulito.
function twoBranches({ own = "yano/t35", removeInOwnBranch = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-branch-"));
  git(dir, "init", "-q", "-b", "main");
  write(dir, "README.md", "main\n");
  commit(dir, "main");
  git(dir, "checkout", "-qb", "yano/t34");
  write(dir, "secret.txt", `key = ${KEY}\n`);
  const add = commit(dir, "add secret");
  if (removeInOwnBranch) {
    fs.rmSync(path.join(dir, "secret.txt"));
    commit(dir, "remove secret");
  }
  git(dir, "checkout", "-q", "main");
  git(dir, "checkout", "-qb", "yano/t35");
  if (own !== "yano/t35") git(dir, "checkout", "-q", own);
  return { dir, add };
}

test("il ramo di un altro task non entra nella scansione del proprio", { skip }, () => {
  const { dir } = twoBranches();
  // Prova che il segreto esiste davvero: senza perimetro gitleaks lo trova (tutta la storia).
  assert.ok(leaks(run(dir, undefined)).some((f) => f.file === "secret.txt"));
  assert.deepEqual(leaks(run(dir, { base: "main" })), []);
});

test("un segreto del proprio ramo si trova anche se un commit successivo lo rimuove", { skip }, () => {
  const { dir, add } = twoBranches({ own: "yano/t34", removeInOwnBranch: true });
  const found = leaks(run(dir, { base: "main" })).find((f) => f.file === "secret.txt");
  assert.ok(found, "il segreto del proprio ramo non si perde");
  assert.equal(found.commit, add);
});

test("i file non committati si controllano sempre, senza commit", { skip }, () => {
  const { dir } = twoBranches();
  write(dir, "secret.txt", `key = ${KEY}\n`);
  const found = leaks(run(dir, { base: "main" })).find((f) => f.file === "secret.txt");
  assert.ok(found);
  assert.equal(found.commit, null);
});

test("base non determinabile: la scansione resta piena, mai più stretta", { skip }, () => {
  const { dir } = twoBranches();
  assert.ok(leaks(run(dir, { base: "ramo-che-non-esiste" })).some((f) => f.file === "secret.txt"));
});

test("gli artefatti in .yano/ non sono progetto: la scansione dei segreti li salta", { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-artefatti-"));
  git(dir, "init", "-q", "-b", "main");
  // Token finto costruito a pezzi: il sorgente del test non contiene il valore intero.
  const body = `{"token": "${"4fd548a6 58ca418c 920e6ddc e4a59db2".split(" ").join("")}"}\n`;
  fs.mkdirSync(path.join(dir, ".yano", "tool-output"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src"));
  write(dir, ".yano/tool-output/call.log", body);
  write(dir, "src/config.js", body);
  // Il controllo in src/ prova che il valore fa scattare gitleaks: l'esclusione è di .yano/, non del caso.
  // Il perimetro serve la seconda passata (cartella di lavoro), dove `.yano/` entrava in gioco.
  assert.deepEqual(leaks(run(dir, { base: "main" })).map((f) => f.file), ["src/config.js"]);
});

test("il sorgente del test costruisce la chiave a pezzi", () => {
  const source = fs.readFileSync(new URL(import.meta.url), "utf8");
  assert.equal(source.includes(KEY), false);
  assert.ok(source.includes('["sk_live_", "4eC39Hq"'));
});

test("nel container la base arriva con --base", { skip }, () => {
  const { dir } = twoBranches();
  const file = path.join(os.tmpdir(), `yano-scan-tools-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ gitleaks: tools.gitleaks }));
  const src = new URL("../src/scan.mjs", import.meta.url).pathname;
  const out = execFileSync("node", [src, dir, "--base", "main"], { encoding: "utf8", env: { ...process.env, YANO_SCAN_TOOLS: file } });
  assert.deepEqual(JSON.parse(out).report.findings, []);
});
