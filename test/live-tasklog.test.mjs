// La diretta dello Studio e il registro per task: fatti dai file, senza Herdr né Docker veri.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { snapshot, screens } = await import("../src/live.mjs");
const { parseSession, buildTaskLog } = await import("../src/tasklog.mjs");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-live-"));
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const task = (id, status, extra = {}) => ({ id, title: `Task ${id}`, team: "dev", status, root: "/x/app", createdAt: "2026-01-01T00:00:00.000Z", steps: { plan: { status: "working", round: 1 } }, assignments: { backend: { step: "plan", kind: "work" } }, tabs: { backend: { tab: "w1:t2", label: `backend ${id}`, step: "plan" } }, history: [{ at: "2026-01-02T00:00:00.000Z", type: "assign", role: "backend", step: "plan" }], ...extra });
write(path.join(home, "tasks", "t1.json"), task("t1", "running"));
write(path.join(home, "tasks", "t2.json"), task("t2", "done"));
write(path.join(home, "queue.json"), { items: [{ id: "q1", title: "dopo", project: "/x/app", status: "pending" }, { id: "q2", status: "done" }], blocked: null });

test("l'elenco separa i task aperti dai conclusi e mostra solo la coda in attesa", () => {
  const view = snapshot({ home });
  assert.deepEqual(view.tasks.map((t) => t.id), ["t1"]);
  assert.deepEqual(view.recent.map((t) => t.id), ["t2"]);
  assert.deepEqual(view.queue.map((q) => q.id), ["q1"]);
  assert.equal(view.tasks[0].agents[0].role, "backend");
  assert.equal(view.tasks[0].agents[0].busy, true);
});

test("si legge solo la scheda di yano, col nome ancora suo, e senza segreti", async () => {
  const read = [];
  const call = (label) => async (...args) => {
    if (args[1] === "list") return { panes: [{ pane_id: "p9", tab_id: "w1:t2", agent_status: "working" }, { pane_id: "p1", tab_id: "w9:t9" }] };
    if (args[1] === "get") return { tab: { label } };
    read.push(args[2]);
    return "leggo il file\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz012345\n";
  };
  const ok = await screens("t1", { home, call: call("backend t1"), secrets: [] });
  assert.equal(ok.length, 1);
  assert.equal(ok[0].role, "backend");
  assert.doesNotMatch(ok[0].text, /abcdefghijklmnopqrstuvwxyz012345/);
  assert.deepEqual(read, ["p9"]);
  assert.deepEqual(await screens("t1", { home, call: call("un'altra scheda"), secrets: [] }), []);
  assert.deepEqual(await screens("../x", { home, call: call("backend t1"), secrets: [] }), []);
});

const session = [
  { type: "session", id: "yano-t1-backend-plan" },
  { type: "model_change", modelId: "group:m" },
  { type: "message", timestamp: "2026-01-02T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "INCARICO" }] } },
  ...[1, 2, 3].flatMap((n) => [
    { type: "message", timestamp: `2026-01-02T00:00:0${n + 1}.000Z`, message: { role: "assistant", usage: { input: 10, output: 2 }, content: [{ type: "toolCall", id: `c${n}`, name: "bash", arguments: { command: "npm test" } }] } },
    { type: "message", timestamp: `2026-01-02T00:00:0${n + 1}.500Z`, message: { role: "toolResult", toolCallId: `c${n}`, isError: n === 3, durationMs: 90_000, content: [{ type: "text", text: "rosso" }] } },
  ]),
].map((row) => JSON.stringify(row)).join("\n");

test("il registro riporta ogni chiamata con esito, durata e gli sprechi evidenti", async () => {
  assert.equal(parseSession(session).inferences, 3);
  const log = await buildTaskLog(task("t1", "done"), { texts: [{ role: "backend", file: "a.jsonl", text: session }] });
  assert.equal(log.totals.input, 30);
  assert.equal(log.signals.tools.bash.calls, 3);
  assert.equal(log.signals.tools.bash.errors, 1);
  assert.equal(log.signals.repeatedCalls[0].times, 3);
  assert.equal(log.signals.failedCalls[0].output, "rosso");
  assert.equal(log.signals.slowCalls.length, 3);
});
