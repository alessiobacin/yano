import test from "node:test";
import assert from "node:assert/strict";
import { createWatchdog, DEFAULTS } from "../src/watchdog.mjs";

const cfg = { idleMs: 100, nudgeEveryMs: 100, maxNudges: 2, frozenMs: 1000, maxRestarts: 1, restartGraceMs: 300, workedResetMs: 500, unknownStaleMs: 400, blockedRenotifyMs: 1000, maxRenotify: 2 };
const make = () => {
  let t = 10_000;
  const wd = createWatchdog({ now: () => t, cfg });
  return { wd, at: (ms) => (t = 10_000 + ms), advance: (ms) => (t += ms) };
};
const obs = (o = {}) => ({ assignmentId: "a1", status: "idle", activityAt: null, outputHash: "h", ...o });

test("un agente che lavora non viene toccato", () => {
  const { wd, advance } = make();
  assert.equal(wd.observe("t1.cto", obs({ status: "working", activityAt: 10_000 })).action, "none");
  advance(500);
  assert.equal(wd.observe("t1.cto", obs({ status: "working", activityAt: 10_450 })).action, "none");
});

test("fermo con incarico aperto: richiamo dopo idleMs, poi a cadenza, poi riavvio, poi blocco", () => {
  const { wd, at } = make();
  const step = (ms, o) => (at(ms), wd.observe("t1.cto", obs(o)));
  assert.equal(step(0).action, "none");
  assert.equal(step(50).action, "none");
  const first = step(100);
  assert.equal(first.action, "nudge");
  assert.match(first.reason, /idle with the assignment open for 0 s: richiamo 1\/2/);
  assert.equal(step(150).action, "none", "troppo presto per il secondo richiamo");
  assert.equal(step(200).action, "nudge");
  assert.equal(step(300).action, "restart");
  assert.equal(step(400).action, "none", "durante la grazia dopo il riavvio non si fa nulla");
  assert.equal(step(700).action, "none", "ancora in grazia");
  const last = step(2000);
  assert.equal(last.action, "block");
  assert.match(last.reason, /idle with the assignment open for 1 s \(2 reminders and 1 restart witho/);
  assert.match(last.reason, /idle with the assignment open for 1 s \(2 reminders and 1 restart witho/);
});

test("se dopo il richiamo l'agente lavora a lungo, il conto dei richiami riparte", () => {
  const { wd, at } = make();
  const o = (ms, extra) => (at(ms), wd.observe("k", obs(extra)));
  o(0);
  assert.equal(o(100).action, "nudge");
  assert.equal(o(110, { status: "working", activityAt: 10_110, outputHash: "x" }).action, "none");
  assert.equal(o(700, { status: "working", activityAt: 10_700, outputHash: "y" }).action, "none");
  assert.equal(wd.snapshot().k.nudges, 0);
});

test("working ma senza alcuna attività oltre frozenMs: si riavvia", () => {
  const { wd, at } = make();
  at(0);
  wd.observe("k", obs({ status: "working", activityAt: 10_000 }));
  at(900);
  assert.equal(wd.observe("k", obs({ status: "working", activityAt: 10_000 })).action, "none");
  at(1100);
  const r = wd.observe("k", obs({ status: "working", activityAt: 10_000 }));
  assert.equal(r.action, "restart");
  assert.match(r.reason, /shown as working but no activity for 1 s: riavvio 1\/1/);
});

test("senza data di attività si usa l'hash dello schermo", () => {
  const { wd, at } = make();
  at(0);
  wd.observe("k", obs({ status: "working", activityAt: null, outputHash: "a" }));
  at(900);
  assert.equal(wd.observe("k", obs({ status: "working", activityAt: null, outputHash: "b" })).action, "none");
  at(1800);
  assert.equal(wd.observe("k", obs({ status: "working", activityAt: null, outputHash: "b" })).action, "none");
  at(2000);
  assert.equal(wd.observe("k", obs({ status: "working", activityAt: null, outputHash: "b" })).action, "restart");
});

test("pane sparito: riavvio subito", () => {
  const { wd } = make();
  const r = wd.observe("k", obs({ status: "missing" }));
  assert.equal(r.action, "restart");
  assert.match(r.reason, /sparit|non esiste/);
});

test("stato sconosciuto conta come fermo solo se l'attività è vecchia", () => {
  const { wd, at } = make();
  at(0);
  assert.equal(wd.observe("k", obs({ status: "unknown", activityAt: 10_000 })).action, "none");
  at(300);
  assert.equal(wd.observe("k", obs({ status: "unknown", activityAt: 10_000 })).action, "none");
  at(500);
  assert.equal(wd.observe("k", obs({ status: "unknown", activityAt: 10_000 })).action, "nudge");
});

test("agente in attesa di input: nessun richiamo, si blocca subito con la diagnosi", () => {
  const { wd, at } = make();
  at(0);
  wd.observe("k", obs({ status: "blocked" }));
  at(100);
  const r = wd.observe("k", obs({ status: "blocked" }));
  assert.equal(r.action, "block");
  assert.match(r.reason, /attesa di input/);
});

test("un nuovo incarico riparte da zero", () => {
  const { wd, at } = make();
  at(0);
  wd.observe("k", obs());
  at(100);
  assert.equal(wd.observe("k", obs()).action, "nudge");
  at(110);
  assert.equal(wd.observe("k", obs({ assignmentId: "a2" })).action, "none");
  assert.equal(wd.snapshot().k.nudges, 0);
});

test("passi bloccati senza che nessuno li riprenda: nuovo avviso a cadenza, poi allarme una volta sola", () => {
  const { wd, at } = make();
  at(0);
  assert.equal(wd.observeBlocked("t1.s3", { reason: "x" }), "none");
  at(1000);
  assert.equal(wd.observeBlocked("t1.s3", { reason: "x" }), "renotify");
  at(1500);
  assert.equal(wd.observeBlocked("t1.s3", { reason: "x" }), "none");
  at(2000);
  assert.equal(wd.observeBlocked("t1.s3", { reason: "x" }), "renotify");
  at(3000);
  assert.equal(wd.observeBlocked("t1.s3", { reason: "x" }), "alert");
  at(4000);
  assert.equal(wd.observeBlocked("t1.s3", { reason: "x" }), "none");
});

test("sweep dimentica ciò che non è più attivo", () => {
  const { wd } = make();
  wd.observe("k1", obs());
  wd.observe("k2", obs());
  wd.observeBlocked("b1", {});
  wd.sweep(new Set(["k1"]));
  assert.deepEqual(Object.keys(wd.snapshot()), ["k1"]);
});

test("comando appeso: si chiude prima di riavviare, e solo se la sessione è ferma", () => {
  const c = { ...cfg, toolStuckMs: 1000, unstickGraceMs: 300, maxUnsticks: 1 };
  let t = 10_000;
  const wd = createWatchdog({ now: () => t, cfg: c });
  const at = (ms) => (t = 10_000 + ms);
  // Comando partito a 5_000: nessun evento della sessione da allora.
  const beat = (extra = {}) => obs({ status: "working", toolName: "bash", toolSince: 5_000, activityAt: 5_000, ...extra });
  at(0);
  const r = wd.observe("k", beat());
  assert.equal(r.action, "unstick", "non un richiamo e non un riavvio");
  assert.equal(r.kind, "stuck_tool");
  assert.match(r.reason, /appeso da 5 s/);

  // Stesso comando, l'agente non ha reagito: dopo la grazia si riavvia.
  at(200);
  assert.equal(wd.observe("k", beat()).action, "none", "in grazia dopo unstick");
  at(400);
  const restart = wd.observe("k", beat());
  assert.equal(restart.action, "restart");
  assert.equal(wd.snapshot().k.restarts, 1);
});

test("comando appeso: se l'agente ha prodotto qualcosa dopo l'avvio, non si tocca", () => {
  const c = { ...cfg, toolStuckMs: 1000, unstickGraceMs: 300, maxUnsticks: 1 };
  let t = 10_000;
  const wd = createWatchdog({ now: () => t, cfg: c });
  t = 10_000;
  const r = wd.observe("k", obs({ status: "working", toolName: "bash", toolSince: 5_000, activityAt: 9_500 }));
  assert.equal(r.action, "none");
  assert.equal(r.kind, "ok");
});

test("comando appeso: senza unstick concedibile e riavvii finiti si blocca con la diagnosi", () => {
  const c = { ...cfg, toolStuckMs: 1000, unstickGraceMs: 300, maxUnsticks: 0, maxRestarts: 0 };
  let t = 10_000;
  const wd = createWatchdog({ now: () => t, cfg: c });
  const r = wd.observe("k", obs({ status: "working", toolName: "bash", toolSince: 5_000, activityAt: 5_000 }));
  assert.equal(r.action, "block");
  assert.equal(r.kind, "stuck_tool");
});

test("senza comando in corso il watchdog si comporta come prima", () => {
  const { wd, at } = make();
  at(0);
  assert.equal(wd.observe("k", obs({ status: "working", activityAt: 10_000 })).kind, "ok");
  at(2000);
  assert.equal(wd.observe("k", obs({ status: "working", activityAt: 10_000 })).action, "restart", "congelato: come in v3");
});

test("le soglie di default sono ragionevoli", () => {
  assert.ok(DEFAULTS.idleMs >= 60_000 && DEFAULTS.idleMs <= 300_000);
  assert.ok(DEFAULTS.maxNudges >= 2);
  assert.ok(DEFAULTS.frozenMs > DEFAULTS.idleMs);
  assert.ok(DEFAULTS.toolStuckMs >= 600_000, "un comando appeso si vede dopo il limite di bash");
  assert.equal(DEFAULTS.maxUnsticks, 1);
  assert.ok(DEFAULTS.unstickGraceMs >= 60_000);
});

test("errore del fornitore: niente richiami né riavvii, attesa, un tentativo a cadenza, poi blocco", () => {
  let t = 10_000;
  const wd = createWatchdog({ now: () => t, cfg: { ...cfg, providerWaitMs: 1000, maxProviderWaits: 2 } });
  const err = '429 {"error":{"message":"Rate limit exceeded: free-models-per-day"}}';
  const step = (ms, o = {}) => ((t = 10_000 + ms), wd.observe("t1.dev", obs({ error: err, ...o })));
  assert.equal(step(0).action, "none");
  const waiting = step(150);
  assert.deepEqual([waiting.action, waiting.kind], ["none", "provider"]);
  assert.equal(step(600).action, "none", "durante l'attesa nessun richiamo");
  assert.equal(step(1200).action, "retry");
  assert.equal(step(1500).action, "none");
  assert.equal(step(2300).action, "retry");
  const blocked = step(3400);
  assert.deepEqual([blocked.action, blocked.kind], ["block", "provider"]);
  assert.match(blocked.reason, /altro modello/);
});

test("errore del fornitore riconosciuto anche per 502 e servizio a monte; un errore qualsiasi resta un fermo normale", async () => {
  const { isProviderError } = await import("../src/watchdog.mjs");
  assert.ok(isProviderError('502 {"error":{"message":"servizio a monte non raggiungibile"}}'));
  assert.ok(isProviderError("Error: Retry failed after 3 attempts"));
  assert.ok(!isProviderError("TypeError: cannot read properties of undefined"));
  assert.ok(!isProviderError(""));
  const { wd, at } = make();
  at(0); wd.observe("t1.cto", obs({ error: "TypeError: x is undefined" }));
  at(100);
  assert.equal(wd.observe("t1.cto", obs({ error: "TypeError: x is undefined" })).action, "nudge");
});
