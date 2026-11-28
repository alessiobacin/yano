import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkCache, checkCli, checkMcp, parseCacheUsage, servedModels, summarizeProbe } from "../src/health.mjs";
import { plist } from "../src/autostart.mjs";

const server = `process.stdin.on("data", (d) => { for (const l of String(d).split("\\n").filter(Boolean)) { const m = JSON.parse(l); if (m.id) console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{}, {}] } })); } });`;

test("un MCP è sano solo se elenca i suoi strumenti", async () => {
  const good = await checkMcp("finto", { command: process.execPath, args: ["-e", server] }, 5000);
  assert.deepEqual([good.ok, good.detail], [true, "2 strumenti"]);
  assert.equal((await checkMcp("rotto", { command: process.execPath, args: ["-e", "process.exit(1)"] }, 5000)).ok, false);
  assert.equal((await checkMcp("assente", { command: "non-esiste-yano" }, 5000)).ok, false);
});

test("una CLI è sana solo se risponde", async () => {
  assert.equal((await checkCli("git")).ok, true);
  assert.equal((await checkCli("non-esiste-yano")).ok, false);
});

test("il LaunchAgent esegue yano boot, si riavvia solo se cade e protegge i caratteri speciali", () => {
  const out = plist({ node: "/usr/bin/node", env: { PATH: "/a&b", VUOTA: "" } });
  assert.match(out, /<string>boot<\/string>/);
  assert.match(out, /<key>SuccessfulExit<\/key><false\/>/);
  assert.match(out, /\/a&amp;b/);
  assert.doesNotMatch(out, /VUOTA/);
});

test("si legge il modello che ha risposto davvero", () => {
  const out = [JSON.stringify({ type: "message_end", message: { role: "assistant", model: "x:y", responseModel: "y" } }), "rumore"].join("\n");
  assert.deepEqual(servedModels(out), ["y"]);
});

test("la prova della cache legge solo numeri, in tutte e due le forme di usage", () => {
  assert.deepEqual(parseCacheUsage({ usage: { input_tokens: 12, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 5 } }), { input: 12, output: 2, cacheRead: 0, cacheWrite: 5 });
  assert.deepEqual(parseCacheUsage({ usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 8 } } }), { input: 10, output: 1, cacheRead: 8, cacheWrite: 0 });
  assert.deepEqual(parseCacheUsage({}), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("l'esito della prova dice se la cache funziona o se il provider non la riporta", () => {
  const none = summarizeProbe([{ input: 1800, output: 2, cacheRead: 0, cacheWrite: 0 }, { input: 1800, output: 2, cacheRead: 0, cacheWrite: 0 }]);
  assert.equal(none.cached, false);
  assert.match(none.line, /non riporta la cache/);
  const works = summarizeProbe([{ input: 1800, output: 2, cacheRead: 0, cacheWrite: 1800 }, { input: 1800, output: 2, cacheRead: 1790, cacheWrite: 0 }]);
  assert.equal(works.cached, true);
  assert.match(works.line, /riletto 1 790 token dalla cache/);
  // Nessun numero inventato quando il provider non risponde affatto.
  assert.equal(summarizeProbe([]).cached, false);
});

test("senza models.json la cache non si misura e lo dice, senza inventare risultati", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "yano-cache-")), "models.json");
  const r = await checkCache({ file });
  assert.equal(r.ok, false);
  assert.match(r.detail, /non misurabile/);
  assert.doesNotMatch(r.detail, /sk-|key/i);
});
