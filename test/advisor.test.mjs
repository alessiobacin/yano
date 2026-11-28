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
  await assert.rejects(askAdvisor({ model: "kimi", text: "t", command: fake }), /ha risposto forte/);
});
