// Risultati dei comandi lunghi: quello che il modello legge è corto, l'integrale sta in un file.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveFull, shorten } from "../src/toolout.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
const repo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-toolout-"));
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "primo");
  return dir;
};
const lines = (n, text = (i) => `riga ${i} di output normale`) => Array.from({ length: n }, (_v, i) => text(i + 1)).join("\n");

test("sotto la soglia il risultato non si tocca; oltre, si riduce", () => {
  assert.equal(shorten("ok\nfatto", { failed: false }), null);
  assert.equal(shorten(lines(10), { failed: false }), null);
  // 200 righe corte: sotto i 6000 caratteri ma sopra le 150 righe.
  assert.notEqual(shorten(lines(200), { failed: false }), null);
});

test("un successo lungo: testa, coda e riepilogo, e il testo resta corto", () => {
  const full = lines(1000, (i) => `riga ${i} del test che passa`);
  const out = shorten(full, { failed: false, file: ".yano/tool-output/x.log" });
  assert.ok(out.length < 4000, `testo ${out.length} caratteri`);
  assert.match(out.split("\n")[0], /1000 righe, \d+ byte, esito ok/);
  assert.match(out.split("\n")[0], /\.yano\/tool-output\/x\.log/);
  assert.match(out, /riga 1 del test/);
  assert.match(out, /riga 1000 del test/);
  assert.doesNotMatch(out, /riga 500 del test/);
});

test("un errore lungo: le righe d'errore restano nel testo, la coda pure", () => {
  const full = lines(300, (i) => (i === 10 ? "Error: esploso il caricamento" : i === 200 ? "TS2345: tipo sbagliato" : `riga ${i} di rumore`));
  const out = shorten(full, { failed: true, file: ".yano/tool-output/y.log" });
  assert.match(out.split("\n")[0], /esito errore/);
  assert.match(out, /Error: esploso il caricamento/);
  assert.match(out, /TS2345: tipo sbagliato/);
  assert.match(out, /riga 300 di rumore/);
  assert.doesNotMatch(out, /riga 250 di rumore\n.*riga 250/);
});

test("l'integrale finisce in .yano/tool-output, 0o600 e fuori da git", (t) => {
  const cwd = repo();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const text = lines(1000);
  const saved = saveFull(text, { cwd, toolCallId: "call_1", at: new Date("2026-11-28T15:04:05.123Z") });
  assert.equal(saved.file, path.join(".yano", "tool-output", "2026-11-28T15-04-05-123Z-call_1.log"));
  const file = path.join(cwd, saved.file);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(git(cwd, "status", "--short", "--untracked-files=all").includes(".yano"), false);
  // Seconda volta: la regola nell'exclude non si duplica.
  saveFull(text, { cwd, toolCallId: "call_2" });
  const exclude = fs.readFileSync(path.join(cwd, ".git", "info", "exclude"), "utf8");
  assert.equal(exclude.split("\n").filter((l) => l === ".yano/").length, 1);
});

test("un toolCallId ostile non esce dalla cartella dell'output", (t) => {
  const cwd = repo();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const saved = saveFull("x", { cwd, toolCallId: "../../etc/passwd" });
  const name = path.basename(saved.file);
  assert.equal(saved.file, path.join(".yano", "tool-output", name));
  assert.doesNotMatch(name, /[/\\]|\.\./);
  assert.equal(path.dirname(path.resolve(cwd, saved.file)), path.join(cwd, ".yano", "tool-output"));
  assert.deepEqual(fs.readdirSync(path.join(cwd, ".yano")), ["tool-output"]);
  assert.equal(fs.existsSync(path.join(cwd, "etc")), false);
});

test("in una cartella non versionata il file non si scrive e il testo ridotto lo dice", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "yano-toolout-nogit-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  assert.equal(saveFull("x", { cwd, toolCallId: "c" }), null);
  assert.equal(fs.existsSync(path.join(cwd, ".yano")), false);
  const out = shorten(lines(300), { failed: false, file: null });
  assert.match(out, /integrale non salvato/);
});

test("in un worktree (dove .git è un file) il file resta escluso lo stesso", (t) => {
  const base = repo();
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "yano-t15-wt-")), "wt");
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(path.dirname(wt), { recursive: true, force: true }); });
  git(base, "worktree", "add", "-q", "-b", "ramo-wt", wt);
  assert.equal(fs.statSync(path.join(wt, ".git")).isFile(), true);
  assert.ok(saveFull("integrale", { cwd: wt, toolCallId: "c" }));
  assert.equal(git(wt, "status", "--short", "--untracked-files=all").includes(".yano"), false);
});

test("l'integrale non scrive i valori dei segreti: il nome resta, il valore no", (t) => {
  const cwd = repo();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const secret = ["tok", "finto", "segreto", "12345678"].join("-");
  const env = { MIO_SERVIZIO_TOKEN: secret, PATH: "/usr/bin" };
  const saved = saveFull(`prima\nMIO_SERVIZIO_TOKEN=${secret}\ndopo`, { cwd, toolCallId: "call_9", env });
  const text = fs.readFileSync(path.join(cwd, saved.file), "utf8");
  assert.ok(!text.includes(secret), "valore del segreto in chiaro nel file");
  assert.match(text, /MIO_SERVIZIO_TOKEN/, "il nome aiuta a capire cosa manca");
  assert.match(text, /REDACTED:MIO_SERVIZIO_TOKEN/);
});

test("l'integrale su file non porta i segreti dell'ambiente (un `env` non li scrive)", () => {
  process.env.YANO_TEAM_TOKEN = "token-finto";
  process.env.MIO_SERVIZIO_PASSWORD = "password-finta";
  process.env.YANO_TASK_ID = "t48";
  try {
    const dir = repo();
    const dump = [
      "PATH=/usr/bin:/bin",
      "YANO_TEAM_TOKEN=token-finto",
      "YANO_TASK_ID=t48",
      "MIO_SERVIZIO_PASSWORD=password-finta",
      "il token dentro una frase: token-finto, non solo in una riga NOME=valore",
    ].join("\n");
    const { file } = saveFull(dump, { cwd: dir, toolCallId: "call-1" });
    const saved = fs.readFileSync(path.join(dir, file), "utf8");
    assert.equal(saved.includes("token-finto"), false, "il token non entra nel file, nemmeno dentro un'altra frase");
    assert.equal(saved.includes("password-finta"), false);
    assert.match(saved, /YANO_TEAM_TOKEN=\[REDACTED:YANO_TEAM_TOKEN\]/, "al suo posto resta il nome della variabile");
    assert.match(saved, /MIO_SERVIZIO_PASSWORD=\[REDACTED:MIO_SERVIZIO_PASSWORD\]/);
    assert.match(saved, /YANO_TASK_ID=t48/, "le variabili non segrete restano leggibili");
    assert.match(saved, /PATH=\/usr\/bin/, "il resto dell'output è intatto");
    assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  } finally {
    delete process.env.YANO_TEAM_TOKEN;
    delete process.env.MIO_SERVIZIO_PASSWORD;
    delete process.env.YANO_TASK_ID;
  }
});
