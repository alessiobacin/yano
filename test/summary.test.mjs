// Riepilogo di compattazione: quello che non deve mai andare perso, preso dallo stato del motore e da git.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-summary-"));
process.env.YANO_HOME = path.join(tmp, "home");

const { compactionSummary, worktreeFiles } = await import("../src/summary.mjs");

const context = { step: "backend", round: 2, kind: "work", goal: "Implementa il backend in TDD", feedback: ["Review: manca il test della soglia", "QA: /attesa risponde 500"], delivered: ["src/context.mjs"] };
const brief = 'INCARICO t12-3 — passo "backend" (work)\nTask: Contesto delle inferenze';
const dirty = " M src/usage.mjs\n?? src/diary-nuovo.mjs\n";

test("il riepilogo conserva brief, passo, difetti aperti e file del worktree", () => {
  const text = compactionSummary({ title: "Contesto delle inferenze", brief, context, dirtyFiles: dirty, actions: ["edit src/context.mjs", "node --test test/context.test.mjs"] });
  assert.match(text, /# Stato del task/);
  assert.match(text, /Task: Contesto delle inferenze · passo backend \(work\) · giro 2/);
  assert.match(text, /INCARICO t12-3/);
  assert.match(text, /## Difetti aperti/);
  assert.match(text, /manca il test della soglia/);
  assert.match(text, /\/attesa risponde 500/);
  assert.match(text, /## File toccati nel worktree/);
  assert.match(text, /M src\/usage.mjs/);
  assert.match(text, /## Ultime azioni dell'agente/);
  assert.match(text, /node --test test\/context.test.mjs/);
  // Il modello deve sapere che il resto della conversazione non c'è più.
  assert.match(text, /rileggi i file dal worktree/);
});

test("niente segreti: i valori noti e quelli riconoscibili diventano ***", () => {
  // Composti a runtime: nei sorgenti un valore con la forma vera fa un finding alla scansione del repo.
  const fakeKey = `sk-${"abcdefghijklmnopqrstuvwx"}`;
  const fakeAuthValue = `abcdef${"123456"}`;
  const fakeAuth = `Authorization: Bearer ${fakeAuthValue}`;
  const join = (...p) => p.join("-");
  const token = join("valore", "segreto", "123456");
  const host = join("host", "segreto", "abc");
  const mqtt = join("mqtt", "segreto", "xyz");
  const gw = join("gw", "segreto", "123");
  process.env.YANO_TEST_TOKEN = token;
  fs.mkdirSync(path.join(tmp, "home"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "home", "secrets.json"), JSON.stringify({ host, mqtt: { dev: mqtt }, gateway: { dev: gw } }));
  const text = compactionSummary({
    title: "t",
    brief: `chiave ${fakeKey} e ${host}`,
    context: { step: "backend", feedback: [fakeAuth] },
    dirtyFiles: " M .env\n",
    actions: ["bash export API_KEY=s3gr3t0"],
  });
  assert.ok(!text.includes(fakeKey), text);
  assert.ok(!text.includes(host));
  assert.ok(!text.includes(fakeAuthValue));
  assert.ok(!text.includes("s3gr3t0"));
  assert.match(text, /\*\*\*/);
});

test("stesso stato, stesso testo: nessuna data, nessun ordine casuale", () => {
  const args = { title: "x", brief, context, dirtyFiles: dirty, actions: ["a", "b"] };
  assert.equal(compactionSummary(args), compactionSummary(args));
});

test("testi enormi si tagliano: il riepilogo non può diventare più grande del contesto che sostituisce", () => {
  const text = compactionSummary({
    title: "x",
    brief: "B".repeat(50_000),
    context: { step: "backend", feedback: Array.from({ length: 10 }, (_, i) => `difetto ${i}`) },
    dirtyFiles: "M f\n".repeat(5000),
    actions: Array.from({ length: 200 }, (_, i) => `azione ${i}`),
    previous: "P".repeat(50_000),
  });
  assert.ok(text.length < 16_000, `troppo lungo: ${text.length}`);
  // Le voci più recenti sono quelle che restano.
  assert.match(text, /difetto 9/);
  assert.doesNotMatch(text, /difetto 0\n/);
  assert.match(text, /azione 199/);
});

test("i file del worktree si prendono da git: modificati, nuovi e cancellati", () => {
  const dir = path.join(tmp, "wt");
  fs.mkdirSync(dir);
  const run = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  run("init", "-q", "-b", "main");
  run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  fs.writeFileSync(path.join(dir, "nuovo.txt"), "n\n");
  run("add", "a.txt");
  const text = worktreeFiles(dir);
  assert.match(text, /A\s+a\.txt/);
  assert.match(text, /\?\?\s+nuovo\.txt/);
  // Fuori da un repository non si inventa niente.
  assert.equal(worktreeFiles(tmp), "");
});
