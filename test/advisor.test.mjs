import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askAdvisor, dossier, transcript } from "../src/advisor.mjs";

const msg = (role, content, extra = {}) => ({ type: "message", message: { role, content, ...extra } });

test("il dossier contiene incarico e ultime mosse, tagliando le più vecchie", () => {
  const entries = [msg("user", "VECCHIO " + "x".repeat(5000)), msg("assistant", [{ type: "toolCall", name: "bash", arguments: { command: "npm test" } }]), msg("toolResult", [{ type: "text", text: "TypeError boom" }, { type: "image", data: "AA==", mimeType: "image/png" }], { toolName: "bash", isError: true })];
  const short = transcript(entries, 400);
  assert.equal(short.omitted, 1);
  assert.match(short.text, /npm test[\s\S]*ERRORE\] TypeError boom/);
  assert.equal(short.images.length, 1);
  const d = dossier({ brief: "INCARICO x", reason: "tempo", entries, cwd: os.tmpdir(), question: "perché?" });
  assert.match(d.text, /tempo[\s\S]*perché[\s\S]*INCARICO x[\s\S]*TypeError/);
});

test("se risponde un modello diverso da quello chiesto non è una consulenza", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-fake-"));
  const fake = path.join(dir, "pi");
  const line = JSON.stringify({ type: "message_end", message: { role: "assistant", responseModel: "forte", content: [{ type: "text", text: "[llmp] provider: x | model: forte\\n\\nfai così" }], usage: { input: 10, output: 2 } } });
  fs.writeFileSync(fake, `#!/bin/sh\necho '${line}'\n`, { mode: 0o755 });
  const ok = await askAdvisor({ model: "group:forte", text: "t", command: fake });
  assert.deepEqual([ok.advice, ok.served, ok.usage.input], ["fai così", "forte", 10]);
  await assert.rejects(askAdvisor({ model: "kimi", text: "t", command: fake, retryDelayMs: 10 }), /ha risposto forte/);
});

// --- pi-bolt finto: uno script che conta i tentativi in un file e risponde quello che serve. ---
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "yano-advisor-casi-"));
let casi = 0;
function fakePi(body) {
  const dir = path.join(scratch, `caso-${++casi}`);
  fs.mkdirSync(dir);
  const count = path.join(dir, "n");
  const pi = path.join(dir, "pi");
  // Il contatore dice al finto pi-bolt quale tentativo sta eseguendo.
  fs.writeFileSync(pi, `#!/bin/sh\nn=$(cat '${count}' 2>/dev/null || echo 0)\nn=$((n+1))\necho "$n" > '${count}'\n${body}\n`, { mode: 0o755 });
  return { pi, attempts: () => Number(fs.existsSync(count) ? fs.readFileSync(count, "utf8").trim() : 0) };
}
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const warn = 'Warning: Model "group:forte" not found for provider "llmproxy". Using custom model id.';
const reply = (text, model = "forte") => JSON.stringify({ type: "message_end", message: { role: "assistant", responseModel: model, content: [{ type: "text", text }], usage: { input: 5, output: 3 } } });
const failure = (why) => JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: why, content: [] } });

test("l'avviso sul modello di gruppo è innocuo: consiglio pulito al primo tentativo", async () => {
  const f = fakePi(`echo '${warn}' >&2\necho '${reply("[llmp] provider: x | model: forte\\n\\nfai così")}'`);
  const r = await askAdvisor({ model: "group:forte", text: "t", command: f.pi });
  assert.equal(r.advice, "fai così");
  assert.equal(r.attempts, 1);
  assert.ok(r.ms >= 0);
  assert.equal(f.attempts(), 1);
});

test("errore temporaneo: secondo tentativo, una risposta e attempts 2", async () => {
  const f = fakePi(`if [ "$n" = "1" ]; then exit 1; fi\necho '${reply("ecco il consiglio")}'`);
  const r = await askAdvisor({ model: "group:forte", text: "t", command: f.pi, retryDelayMs: 10 });
  assert.equal(r.advice, "ecco il consiglio");
  assert.equal(r.attempts, 2);
  assert.equal(f.attempts(), 2);
});

test("due 503: errore vero con codice, uscita, tentativi e durata; mai l'avviso", async () => {
  const f = fakePi(`echo '${warn}' >&2\necho '${failure('503 {"error":{"code":"OVERLOADED"}}')}'`);
  const err = await askAdvisor({ model: "group:forte", text: "t", command: f.pi, retryDelayMs: 10 }).then(() => assert.fail("doveva fallire"), (e) => e.message);
  assert.match(err, /503/);
  assert.match(err, /503 \{"error":\{"code":"OVERLOADED"\}\} \(exit 0, 2 attempts, \d+,\d s\)/);
  assert.match(err, /503 \{"error":\{"code":"OVERLOADED"\}\} \(exit 0, 2 attempts, \d+,\d s\)/);
  assert.match(err, /, \d+,\d s\)$/);
  assert.doesNotMatch(err, /Warning: Model/);
  assert.equal(f.attempts(), 2);
});

test("404 UNKNOWN_MODEL_GROUP non è temporaneo: un tentativo, nessuna attesa", async () => {
  const f = fakePi(`echo '${warn}' >&2\necho '${failure('404 {"error":{"code":"UNKNOWN_MODEL_GROUP"}}')}'`);
  const start = Date.now();
  const err = await askAdvisor({ model: "group:forte", text: "t", command: f.pi }).then(() => assert.fail("doveva fallire"), (e) => e.message);
  assert.match(err, /UNKNOWN_MODEL_GROUP/);
  assert.match(err, /404 \{"error":\{"code":"UNKNOWN_MODEL_GROUP"\}\} \(exit 0, 1 attempt, \d+,\d s\)/);
  assert.doesNotMatch(err, /Warning: Model/);
  assert.equal(f.attempts(), 1);
  assert.ok(Date.now() - start < 1400, "nessuna attesa fra i tentativi");
});

test("processo ucciso dal limite di tempo: segnale, secondo tentativo e motivo vero", async () => {
  const f = fakePi(`echo '${warn}' >&2\nsleep 5`);
  // Gatekeeper sul Mac ritarda il primo avvio dello script in /tmp (fino a ~340 ms),
  // quindi 200 ms uccideva il primo tentativo prima del conteggio. Non è semantica retry:
  // il timeout resta stretto rispetto a `sleep 5`.
  const err = await askAdvisor({ model: "group:forte", text: "t", command: f.pi, timeoutMs: 2000, retryDelayMs: 10 }).then(() => assert.fail("doveva fallire"), (e) => e.message);
  assert.match(err, /no answer \(exit signal SIGTERM, 2 attempts, \d+,\d s\)/);
  assert.doesNotMatch(err, /Warning: Model/);
  assert.equal(f.attempts(), 2);
});

test("solo l'avviso su stderr e nessuna risposta: il motivo è 'nessuna risposta', non l'avviso", async () => {
  const f = fakePi(`echo '${warn}' >&2`);
  const err = await askAdvisor({ model: "group:forte", text: "t", command: f.pi, retryDelayMs: 10 }).then(() => assert.fail("doveva fallire"), (e) => e.message);
  assert.match(err, /^no answer \(exit 0, 2 attempts, \d+,\d s\)$/);
  assert.doesNotMatch(err, /Warning: Model/);
});
