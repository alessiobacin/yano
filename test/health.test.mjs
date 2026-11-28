import test from "node:test";
import assert from "node:assert/strict";
import { checkCli, checkMcp, servedModels } from "../src/health.mjs";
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
