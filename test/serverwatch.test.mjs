import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFacts, FACTS_SCRIPT } from "../broker/lib/broker/facts.mjs";
import * as watch from "../src/serverwatch.mjs";

const facts = (over = {}) => ({ disks: [], failed: [], containers: [], memory: 50, complete: true, ...over });
const c = (name, over = {}) => ({ name, state: "running", exit: 0, restart: "always", health: "", restarts: 0, ...over });

test("parseFacts: dischi, unità, container, memoria e fine", () => {
  const out = parseFacts("@disks\n91\t/\t/dev/sda1\n100\t/snap/core/1\t/dev/loop0\n96\t/mnt/storage\t//u1.example/backup\n@failed\nnginx.service\n@containers\n/web\trestarting\t1\talways\t\t7\n@memory\n12\n@end\n");
  assert.equal(out.complete, true);
  assert.deepEqual(out.disks, [{ mount: "/", used: 91, network: false }, { mount: "/mnt/storage", used: 96, network: true }]);
  assert.deepEqual(out.failed, ["nginx.service"]);
  assert.deepEqual(out.containers, [{ name: "web", state: "restarting", exit: 1, restart: "always", health: "", restarts: 7 }]);
  assert.equal(out.memory, 12);
  assert.equal(parseFacts("@disks\n").complete, false);
  assert.match(FACTS_SCRIPT, /docker inspect/);
});

test("serverProblems: solo i guasti veri, non ciò che è stato fermato apposta", () => {
  const found = watch.serverProblems("web1", facts({
    disks: [{ mount: "/", used: 89, network: false }, { mount: "/var", used: 90, network: false }, { mount: "/mnt/storage", used: 92, network: true }],
    failed: ["nginx.service"],
    containers: [c("ok"), c("loop", { state: "restarting" }), c("sick", { health: "unhealthy" }), c("stopped", { state: "exited", exit: 137 }), c("once", { state: "exited", exit: 1, restart: "no" }), c("crashed", { state: "exited", exit: 1 })],
  }));
  assert.deepEqual(found.map((p) => p.id), ["web1|disk:/var", "web1|unit:nginx.service", "web1|container:loop", "web1|container:sick", "web1|container:crashed"]);
});

test("coolifyProblems: una risorsa spenta conta solo se prima funzionava", () => {
  const res = (status, uuid = "u1") => [{ uuid, name: "shop", type: "application", status }];
  assert.equal(watch.coolifyProblems(res("exited:unhealthy")).problems.length, 0);
  const up = watch.coolifyProblems(res("running:healthy"));
  assert.deepEqual(up.known, ["u1"]);
  assert.match(watch.coolifyProblems(res("exited:unhealthy"), up.known).problems[0].text, /"shop" \(uuid u1\) is exited:unhealthy/);
  assert.equal(watch.coolifyProblems(res("running:unhealthy")).problems.length, 1);
  assert.equal(watch.coolifyProblems(res("restarting:unknown")).problems.length, 1);
  assert.equal(watch.coolifyProblems(res("running:unknown")).problems.length, 0);
});

test("decide: conferma al secondo giro, un task per server, attesa, due tentativi, tetto", () => {
  const p = [{ id: "a|unit:x", group: "a", text: "a: unit x has failed" }];
  const checked = new Set(["a"]);
  const cfg = { ...watch.DEFAULTS };
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  const one = watch.decide({}, p, { checked, now: t0, cfg });
  assert.equal(one.create.length, 0);
  const two = watch.decide(one.state, p, { checked, now: t0, cfg });
  assert.deepEqual(two.create.map((j) => j.group), ["a"]);
  Object.assign(two.state.problems["a|unit:x"], { taskId: "t1", at: t0, attempts: 1 });
  // task aperto, oppure appena chiuso: non se ne apre un altro
  assert.equal(watch.decide(two.state, p, { checked, now: t0 + 1000, cfg, busy: () => true }).create.length, 0);
  assert.equal(watch.decide(two.state, p, { checked, now: t0 + 1000, cfg }).create.length, 0);
  const later = t0 + 7 * 3600_000;
  assert.equal(watch.decide(two.state, p, { checked, now: later, cfg }).create.length, 1);
  two.state.problems["a|unit:x"].attempts = 2;
  const stuck = watch.decide(two.state, p, { checked, now: later, cfg });
  assert.equal(stuck.create.length, 0);
  assert.match(stuck.notices[0].text, /needs you/);
  // sparito: si avvisa; non controllato: resta com'era
  assert.match(watch.decide(two.state, [], { checked, cfg }).notices[0].text, /fixed/);
  assert.ok(watch.decide(two.state, [], { checked: new Set(), cfg }).state.problems["a|unit:x"]);
  const full = watch.decide({ ...one.state, day: "2026-01-01", today: cfg.maxTasksPerDay }, p, { checked, now: t0, cfg });
  assert.equal(full.create.length, 0);
  assert.match(full.notices[0].text, /already today/);
});

test("tick: il guasto diventa un task una volta sola; server muto solo avvisato", async () => {
  const made = [];
  const notes = [];
  const run = () => watch.tick({
    servers: ["a", "b"], cfg: { ...watch.DEFAULTS },
    probe: async (n) => (n === "a" ? { ok: true, facts: facts({ failed: ["x.service"] }) } : { ok: false, reason: "ssh timeout" }),
    create: async (job) => (made.push(job), { id: "t7" }),
    notify: (key, text) => notes.push(text),
    busy: (id) => id === "t7",
  });
  await run();
  await run();
  await run();
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].credentials, ["a"]);
  assert.match(made[0].title, /^Repair a: systemd unit x\.service/);
  assert.equal(notes.filter((n) => /cannot check b/.test(n)).length, 1);
  assert.equal(watch.readState().problems["a|unit:x.service"].taskId, "t7");
});

test("createOnce: un task nato con l'avvio rimandato non si ripete", async () => {
  const tasks = [];
  const find = (where) => tasks.find((t) => t.title.startsWith(where))?.id;
  let calls = 0;
  const create = async (job) => {
    calls++;
    tasks.push({ id: `t${calls}`, title: job.title });
    throw new Error("launch of t1.triage postponed");
  };
  const job = { title: "Repair a: systemd unit x.service has failed" };
  assert.deepEqual(await watch.createOnce(job, { find, create }), { id: "t1" });
  assert.deepEqual(await watch.createOnce(job, { find, create }), { id: "t1" });
  assert.equal(calls, 1);
  await assert.rejects(watch.createOnce({ title: "Repair b: y" }, { find: () => undefined, create: async () => { throw new Error("services not ready"); } }), /not ready/);
});
