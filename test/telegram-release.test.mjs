// Decisioni sul rilascio da Telegram (contratto t67, C): dal codice, mai inoltrate.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-tg-release-"));
process.env.YANO_HOME = path.join(tmp, "home");
const { parseReleaseCommand, handleUpdate } = await import("../src/telegram.mjs");

const CHAT = 4242;
const api = () => ({
  releases: [],
  forwarded: [],
  async release(cmd) {
    this.releases.push(cmd);
    return undefined; // il daemon risponde col riassunto: qui basta che la decisione arrivi
  },
  async telegram(text) {
    this.forwarded.push(text);
  },
});
const update = (text) => ({ message: { chat: { type: "private", id: CHAT }, from: { id: CHAT }, date: Math.floor(Date.now() / 1000), text } });
const run = async (text, ctx = {}) => {
  const a = api();
  const replies = [];
  await handleUpdate(update(text), { chatId: CHAT, api: a, reply: async (t) => replies.push(t), log: () => {}, ...ctx });
  return { a, replies };
};

test("/rilascio ok approva dal codice e non inoltra", async () => {
  const { a, replies } = await run("/rilascio ok t42");
  assert.deepEqual(a.releases, [{ ok: true, taskId: "t42", note: "" }]);
  assert.equal(a.forwarded.length, 0, "mai all'orchestratore");
  assert.match(replies[0], /approvato/i);
});

test("/rilascio no porta la nota, e senza nota non passa", async () => {
  const ok = await run("/rilascio no t42 il totale e' sbagliato");
  assert.deepEqual(ok.a.releases, [{ ok: false, taskId: "t42", note: "il totale e' sbagliato" }]);
  const no = await run("/rilascio no t42");
  assert.equal(no.a.releases.length, 0);
  assert.match(no.replies[0], /note/i);
  const long = await run(`/rilascio no t42 ${"x".repeat(600)}`);
  assert.equal(long.a.releases.length, 0);
  assert.match(long.replies[0], /lunga/i);
});

test("chat estranea ignorata; un testo normale va all'orchestratore", async () => {
  const altre = await run("/rilascio ok t42", { chatId: 999 });
  assert.equal(altre.a.releases.length, 0);
  const normale = await run("come va il task?");
  assert.deepEqual(normale.a.forwarded, ["come va il task?"]);
  assert.equal(normale.a.releases.length, 0);
});

test("il parser riconosce solo la forma esatta", () => {
  assert.deepEqual(parseReleaseCommand("/rilascio ok t42"), { ok: true, taskId: "t42", note: "" });
  assert.match(parseReleaseCommand("/rilascio").error, /Use in the last[\s\S]*hours:[\s\S]*calls, ~[\s\S]*tokens returned to the model \(local estimate\)|Usage: \/rilascio ok <task> \| \/rilascio no <task> <note>/);
  assert.equal(parseReleaseCommand("rilascio ok"), null);
  assert.match(parseReleaseCommand("/rilascio ok 42").error, /Task required|The task is required|needs the task/i);
});
