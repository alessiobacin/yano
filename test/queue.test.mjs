// La coda dei task, senza motore: dati, regole di scelta, riconciliazione.
// Ogni test usa un YANO_HOME temporaneo: mai ~/.yano vero.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-queue-"));
process.env.YANO_HOME = path.join(tmp, "home");

const queue = await import("../src/queue.mjs");
const { occupying } = await import("../src/engine.mjs");

const dir = (name) => {
  const p = path.join(tmp, name);
  fs.mkdirSync(p, { recursive: true });
  return p;
};
const app = dir("app");
const web = dir("web");
const other = dir("other");
const base = { project: app, title: "le note non si salvano", description: "correggi e aggiungi la spunta" };

test("add scrive la voce completa, con id progressivi mai riusati", () => {
  const state = queue.empty();
  const item = queue.add(state, base);
  assert.deepEqual(
    { id: item.id, project: item.project, title: item.title, brief: item.brief, team: item.team, playbook: item.playbook, status: item.status, taskId: item.taskId, recoverable: item.recoverable },
    { id: "q1", project: app, title: base.title, brief: base.description, team: "dev", playbook: "feature", status: "pending", taskId: null, recoverable: false },
  );
  assert.deepEqual({ design: item.design, images: item.images, after: item.after, needsUser: item.needsUser, parallel: item.parallel }, { design: null, images: [], after: [], needsUser: false, parallel: false });
  assert.ok(Date.parse(item.createdAt), "createdAt è una data");
  assert.equal(queue.add(state, { ...base, title: "seconda" }).id, "q2");
  queue.remove(state, "q1");
  assert.equal(queue.add(state, { ...base, title: "terza" }).id, "q3", "un id tolto non si riusa");
});

test("add: gli input invalidi non scrivono niente", () => {
  const state = queue.empty();
  const err = (extra, re) => {
    const before = JSON.stringify(state);
    assert.throws(() => queue.add(state, { ...base, ...extra }), re);
    assert.equal(JSON.stringify(state), before, "una voce non valida non tocca lo stato");
  };
  err({ project: undefined }, /the absolute path of the project is required/);
  err({ project: "-" }, /the queue wants the project path \(not "-"\)/);
  err({ project: "app" }, /absolute path of the project is required/);
  err({ project: path.join(tmp, "non-esiste") }, /project not allowed: it does not exist/);
  err({ title: "  " }, /a title is required/);
  err({ team: "nope" }, /unknown team: nope/);
  err({ playbook: "nope" }, /team dev has no playbook nope \(feature\)/);
  err({ playbook: "design" }, /team dev has no playbook design \(feature\)/);
  err({ title: "x", after: ["q9"] }, /unknown dependency: q9/);
  err({ title: "x", images: [path.join(tmp, "manca.png")] }, /image not found or of unsupported type:/);
  const txt = path.join(tmp, "nota.txt");
  fs.writeFileSync(txt, "x");
  err({ title: "x", images: [txt] }, /image not found or of unsupported type/);
  assert.equal(state.items.length, 0);
});

test("add accetta design, immagini, after, needsUser, parallel", () => {
  const state = queue.empty();
  const first = queue.add(state, base);
  const img = path.join(tmp, "schermo.png");
  fs.writeFileSync(img, "x");
  const item = queue.add(state, { project: web, title: "la spunta", description: "brief", after: [first.id], needsUser: true, parallel: true, images: [img], design: { type: "brand", brand: "acme" } });
  assert.deepEqual(item.after, ["q1"]);
  assert.equal(item.needsUser, true);
  assert.equal(item.parallel, true);
  assert.deepEqual(item.images, [img]);
  assert.deepEqual(item.design, { type: "brand", brand: "acme" });
});

test("development: salvato sulla voce, tipo ignoto rifiutato, assente resta assente", () => {
  const state = queue.empty();
  const item = queue.add(state, { ...base, development: "veloce" });
  assert.equal(item.development, "veloce");
  assert.equal(queue.add(state, { ...base, title: "senza tipo" }).development, undefined, "la voce senza campo lo applica dopo, alla creazione");
  const before = JSON.stringify(state);
  assert.throws(() => queue.add(state, { ...base, title: "sbagliata", development: "lento" }), /invalid development type: lento/);
  assert.equal(JSON.stringify(state), before, "nessuna scrittura");
});

test("save scrive atomico in 0600 e la rilettura è identica", () => {
  const state = queue.empty();
  queue.add(state, base);
  queue.setMax(state, 3);
  queue.save(state);
  assert.deepEqual(queue.load(), state);
  const mode = fs.statSync(queue.QUEUE_FILE).mode & 0o777;
  assert.equal(mode, 0o600, "queue.json è leggibile solo da te");
  assert.equal(fs.existsSync(`${queue.QUEUE_FILE}.tmp`), false, "nessun file temporaneo rimasto");
  fs.rmSync(queue.QUEUE_FILE);
  assert.deepEqual(queue.load(), { version: 1, max: 2, items: [], blocked: null }, "senza file la coda è vuota, con il massimo di default");
});

test("remove toglie le voci senza task vivo", () => {
  const state = queue.empty();
  queue.add(state, base); // q1
  queue.add(state, { ...base, title: "avviata" }); // q2
  queue.add(state, { ...base, title: "unita" }); // q3
  Object.assign(state.items[1], { status: "started", taskId: "t5" });
  Object.assign(state.items[2], { status: "done", taskId: "t6" });
  assert.throws(() => queue.remove(state, "q9"), /unknown entry: q9/);
  assert.throws(() => queue.remove(state, "q2"), /entry q2 already has a task \(t5\): close it with "yano close t5"/);
  // Chiuso il task, la voce si toglie: il messaggio d'errore dice una cosa che funziona davvero.
  Object.assign(state.items[1], { status: "stopped", reason: "task t5 annullato" });
  assert.equal(queue.remove(state, "q2"), "q2");
  // Un task unito non tiene la voce in ostaggio.
  assert.equal(queue.remove(state, "q3"), "q3");
  assert.equal(queue.remove(state, "q1"), "q1");
  assert.deepEqual(state.items, []);
});

test("start rilascia una voce che aspetta l'utente (o una pending senza task: ok overlap t165)", () => {
  const state = queue.empty();
  queue.add(state, base);
  queue.add(state, { ...base, title: "aspetta te", needsUser: true });
  assert.throws(() => queue.release(state, "q9"), /unknown entry: q9/);
  // t165: una pending senza task si rilascia come ok esplicito all'overlap atteso.
  assert.equal(queue.release(state, "q1").overlapApproved, true);
  queue.refresh(state);
  assert.equal(state.items[1].status, "waiting_user");
  const item = queue.release(state, "q2");
  assert.equal(item.status, "pending");
  assert.equal(item.needsUser, false);
  // Appena aggiunta è ancora `pending`, ma il flag dice che aspetta l'utente: si rilascia lo stesso.
  const fresh = queue.add(state, { ...base, title: "appena messa", needsUser: true });
  assert.equal(fresh.status, "pending");
  assert.equal(queue.release(state, fresh.id).status, "pending");
});

test("max fra 1 e 32 (scala limits), e si legge senza valore", () => {
  const state = queue.empty();
  assert.equal(queue.setMax(state), 2, "default 2");
  assert.equal(queue.setMax(state, 3), 3);
  assert.equal(queue.setMax(state, 16), 16, "la scorciatoia copre gli stessi valori di limits set");
  assert.equal(queue.setMax(state), 16);
  for (const v of [0, 33, "abc", 2.5]) assert.throws(() => queue.setMax(state, v), /invalid maximum: an integer between 1 and 32 is required/);
  assert.equal(state.max, 16);
});

test("refresh: after e needsUser cambiano stato da soli", () => {
  const state = queue.empty();
  queue.add(state, base); // q1
  queue.add(state, { ...base, title: "dopo" , after: ["q1"] }); // q2
  queue.add(state, { ...base, title: "aspetta te", needsUser: true }); // q3
  queue.refresh(state);
  assert.equal(state.items[1].status, "waiting_after");
  assert.match(state.items[1].reason, /q1/);
  assert.equal(state.items[2].status, "waiting_user");
  state.items[0].status = "done";
  queue.refresh(state);
  assert.equal(state.items[1].status, "pending", "con la dipendenza fatta la voce torna candidabile");
  assert.equal(state.items[1].reason, null);
});

test("refresh: una dipendenza ferma o sparita ferma la voce", () => {
  const state = queue.empty();
  queue.add(state, base); // q1
  queue.add(state, { ...base, title: "dopo" , after: ["q1"] }); // q2
  queue.add(state, { ...base, title: "dopo q2", after: ["q2"] }); // q3
  state.items[0].status = "stopped";
  state.items[0].reason = "task annullato";
  queue.refresh(state);
  assert.equal(state.items[1].status, "stopped");
  assert.match(state.items[1].reason, /q1/);
  assert.equal(state.items[2].status, "stopped", "la catena si ferma a valle");
  queue.remove(state, "q1");
  state.items[0].status = "pending"; // q2 rimessa a mano
  state.items[0].reason = null;
  queue.refresh(state);
  assert.equal(state.items[0].status, "stopped");
  assert.match(state.items[0].reason, /q1/, "dipendenza rimossa = voce ferma");
});

test("pick: massimo, un task per progetto, parallel, ordine di id", () => {
  const state = queue.empty();
  queue.setMax(state, 2);
  queue.add(state, { ...base, title: "uno", project: app }); // q1
  queue.add(state, { ...base, title: "due", project: web }); // q2
  queue.add(state, { ...base, title: "tre", project: other }); // q3
  queue.add(state, { ...base, title: "stesso progetto", project: app, parallel: true }); // q4
  assert.deepEqual(queue.pick(state, []).map((i) => i.id), ["q1", "q2"], "due posti: partono le prime due");

  // Un task già in corsa sullo stesso progetto tiene il posto del suo progetto.
  const rest = { ...state, items: state.items.slice(1) }; // q2 web, q3 other, q4 app
  assert.deepEqual(queue.pick(rest, [{ taskId: "t1", root: web }]).map((i) => i.id), ["q3"], "q2 aspetta: stesso progetto di chi occupa, q4 arriva dopo il massimo");

  // Due voci dello stesso progetto, senza parallel: ne parte una sola.
  const same = { ...state, items: state.items.filter((i) => i.id === "q1") };
  same.items.push({ ...state.items[0], id: "q4", title: "stesso progetto", parallel: false });
  assert.deepEqual(queue.pick(same, []).map((i) => i.id), ["q1"]);

  // parallel convive con un altro task dello stesso progetto.
  const parallel = queue.pick({ ...state, items: state.items.filter((i) => ["q1", "q4"].includes(i.id)) }, []);
  assert.deepEqual(parallel.map((i) => i.id), ["q1", "q4"]);

  // Ordine numerico, non alfabetico: q10 viene dopo q2.
  const many = queue.empty();
  many.max = 8;
  for (let n = 0; n < 11; n++) queue.add(many, { ...base, title: `voce ${n}`, project: dir(`p${n}`) });
  assert.deepEqual(queue.pick(many, []).slice(0, 3).map((i) => i.id), ["q1", "q2", "q3"]);
  assert.equal(queue.pick(many, []).length, 8);
});

test("pick: gli esperimenti vanno in fondo e non partono con voci normali in coda (contratto v20, F)", () => {
  const state = queue.empty();
  const exp = queue.add(state, { ...base, title: "esperimento", project: dir("exp"), experiment: true });
  assert.equal(exp.experiment, true, "il campo si persiste nella voce");
  assert.equal(exp.status, "pending");
  queue.add(state, { ...base, title: "normale", project: dir("normale") });
  assert.deepEqual(queue.pick(state, []).map((i) => i.id), ["q2"], "l'esperimento aspetta i task dell'utente");
  // Con una voce normale pending, l'esperimento non parte nemmeno se c'è posto.
  const room = queue.empty();
  room.max = 4;
  queue.add(room, { ...base, title: "normale", project: dir("n1") });
  queue.add(room, { ...base, title: "esperimento", project: dir("e1"), experiment: true });
  assert.deepEqual(queue.pick(room, []).map((i) => i.id), ["q1"]);
  // Senza voci normali parte, e solo dopo le altre.
  const only = queue.empty();
  only.max = 3;
  queue.add(only, { ...base, title: "esperimento", project: dir("e2"), experiment: true });
  queue.add(only, { ...base, title: "normale", project: dir("n2") });
  assert.deepEqual(queue.pick(only, []).map((i) => i.id), ["q2"]);
  const lone = { ...only, items: only.items.filter((i) => i.experiment) };
  assert.deepEqual(queue.pick(lone, []).map((i) => i.id), ["q1"]);
  assert.equal(queue.setMax(only), 3, "max invariato");
  // Su file il campo resta.
  queue.save(only);
  assert.equal(queue.load().items.find((i) => i.experiment).experiment, true);
});

test("pick: non parte quello che aspetta l'utente o le dipendenze", () => {
  const state = queue.empty();
  queue.add(state, { ...base, title: "aspetta te", needsUser: true });
  queue.add(state, { ...base, title: "dopo", after: ["q1"] });
  queue.refresh(state);
  assert.deepEqual(queue.pick(state, []), []);
});

test("occupying: un task bloccato o con domanda aperta non tiene il posto", () => {
  const task = (steps, extra = {}) => ({ status: "running", steps: Object.fromEntries(steps.map((s, i) => [`s${i}`, { status: s }])), ...extra });
  assert.equal(occupying(task(["done", "working"])), true, "task in corso");
  assert.equal(occupying(task(["done", "blocked"])), false, "task bloccato");
  assert.equal(occupying(task(["done", "done"])), false, "passi finiti: il posto è libero");
  assert.equal(occupying(task(["working"], { pending: { label: "rm -rf" } })), false, "domanda aperta");
  assert.equal(occupying(task(["working"], { status: "cancelled" })), false);
  assert.equal(occupying(task(["working"], { status: "done" })), false);
});

test("reconcile: riavvio senza perdere voci né avviarne due", () => {
  const state = queue.empty();
  for (const title of ["a", "b", "c", "d", "e", "f"]) queue.add(state, { ...base, title });
  const at = (id, status, taskId) => Object.assign(state.items.find((i) => i.id === id), { status, taskId });

  at("q1", "starting", "t1");
  at("q2", "starting", "t2");
  at("q3", "starting", "t3");
  at("q4", "started", "t4");
  at("q5", "started", "t5");
  at("q6", "started", "t6");
  const disk = {
    t1: { id: "t1", status: "running", steps: { plan: { status: "working" } } }, // creazione finita prima del riavvio
    t4: { id: "t4", status: "done", steps: { merge: { status: "done" } } },
    t5: { id: "t5", status: "cancelled", steps: { plan: { status: "blocked", blockReason: "serve il tuo ok" } } },
    t6: { id: "t6", status: "running", steps: { plan: { status: "blocked", blockReason: "serve il tuo ok" } } },
  };
  const changed = queue.reconcile(state, { taskOf: (id) => disk[id], branchOf: (item) => item.taskId === "t3" });
  assert.equal(changed, true);
  const item = (id) => state.items.find((i) => i.id === id);
  assert.equal(item("q1").status, "started", "task su disco: la creazione era finita");
  assert.equal(item("q2").status, "starting", "senza task e senza branch si ritenta con lo stesso id");
  assert.equal(item("q2").taskId, "t2");
  assert.equal(item("q3").status, "stopped");
  assert.match(item("q3").reason, /branch yano\/t3 stays in the project/);
  assert.equal(item("q4").status, "done");
  assert.equal(item("q5").status, "stopped");
  assert.match(item("q5").reason, /annullato/);
  assert.equal(item("q6").status, "stopped", "task bloccato: non si rilancia");
  assert.match(item("q6").reason, /away after[\s\S]*minutes without keyboard and mouse \(or locked screen\)|Telegram: on \(away after[\s\S]*min or locked screen\)|, screen locked|step[\s\S]*blocked:/);
  assert.equal(queue.reconcile(state, { taskOf: (id) => disk[id], branchOf: () => false }), false, "niente da cambiare la seconda volta");
  assert.equal(state.items.length, 6, "nessuna voce cancellata");
});

test("reconcile: un task sparito ferma la voce", () => {
  const state = queue.empty();
  queue.add(state, base);
  Object.assign(state.items[0], { status: "started", taskId: "t7" });
  queue.reconcile(state, { taskOf: () => undefined, branchOf: () => false });
  assert.equal(state.items[0].status, "stopped");
  assert.equal(state.items[0].recoverable, false, "task sparito: fermo definitivo");
  assert.match(state.items[0].reason, /task t7 not found/);
});

test("un task da verificare libera la voce, il posto e il progetto: la coda va avanti (v29)", () => {
  const state = queue.empty();
  queue.add(state, base);
  const item = state.items[0];
  Object.assign(item, { status: "started", taskId: "t1" });
  // Tutti i passi finiti, in attesa solo dell'ok dell'utente: non occupa niente.
  const waiting = { id: "t1", status: "review_pending", root: base.project, steps: { plan: { status: "done" }, merge: { status: "done" } } };
  assert.equal(queue.reconcile(state, { taskOf: () => waiting, branchOf: () => true }), true);
  assert.equal(item.status, "done", "la voce non resta ferma");
  assert.equal(item.recoverable, false);
  // Il posto è libero: gli occupanti si filtrano con engine.occupying, e un task da verificare non c'è.
  queue.add(state, { ...base, title: "secondo" });
  const occupants = [waiting].filter(occupying);
  assert.deepEqual(occupants, [], "un task da verificare non occupa il progetto");
  const picked = queue.pick(state, occupants);
  assert.deepEqual(picked.map((i) => i.title), ["secondo"], "parte il secondo task sullo stesso progetto");
  // E una voce che aspetta lui parte subito.
  const after = queue.add(state, { ...base, title: "dopo", after: [item.id] });
  queue.refresh(state);
  assert.equal(after.status, "pending");
});

test("reconcile: la voce ferma dice cosa aspetta davvero", () => {
  const state = queue.empty();
  queue.add(state, base);
  const item = state.items[0];
  Object.assign(item, { status: "started", taskId: "t1" });
  const task = (pending) => ({ id: "t1", status: "running", steps: { plan: { status: "working" } }, pending });

  queue.reconcile(state, { taskOf: () => task({ kind: "command", label: "[web1] comando A" }), branchOf: () => true });
  assert.equal(item.status, "stopped");
  assert.equal(item.reason, "waiting for your authorization: [web1] comando A");

  queue.reconcile(state, { taskOf: () => task({ kind: "credentials", label: "servono credenziali: API_KEY" }), branchOf: () => true });
  assert.match(item.reason, /waiting for credentials: servono credenziali: API_KEY/);

  queue.reconcile(state, { taskOf: () => task({ kind: "scan", label: "eccezioni alla scansione: 2 segnalazioni" }), branchOf: () => true });
  assert.match(item.reason, /waiting for your decision on the scan exceptions: eccezioni alla scans/);
});

test("reconcile: il fermo per blocco è temporaneo e segue il task", () => {
  const state = queue.empty();
  queue.add(state, base);
  const item = state.items[0];
  Object.assign(item, { status: "started", taskId: "t1" });
  const running = { id: "t1", status: "running", steps: { plan: { status: "working" } } };
  const blocked = { id: "t1", status: "running", steps: { plan: { status: "blocked", blockReason: "serve il tuo ok" } } };

  assert.equal(queue.reconcile(state, { taskOf: () => blocked, branchOf: () => true }), true);
  assert.equal(item.status, "stopped");
  assert.equal(item.recoverable, true, "il fermo per blocco non è definitivo");
  assert.match(item.reason, /away after[\s\S]*minutes without keyboard and mouse \(or locked screen\)|Telegram: on \(away after[\s\S]*min or locked screen\)|, screen locked|step[\s\S]*blocked:/);

  // Il task viene ripreso: la voce segue il task, non resta ferma.
  assert.equal(queue.reconcile(state, { taskOf: () => running, branchOf: () => true }), true);
  assert.equal(item.status, "started");
  assert.equal(item.recoverable, false);
  assert.equal(item.reason, null);

  // Di nuovo bloccato, poi unito: la voce diventa done.
  queue.reconcile(state, { taskOf: () => blocked, branchOf: () => true });
  assert.equal(item.status, "stopped");
  assert.equal(item.recoverable, true);
  queue.reconcile(state, { taskOf: () => ({ ...running, status: "done" }), branchOf: () => true });
  assert.equal(item.status, "done");
  assert.equal(item.recoverable, false);

  // Un fermo già definitivo non viene toccato, anche se il task gira.
  Object.assign(item, { status: "stopped", recoverable: false, taskId: "t9", reason: "annullato" });
  assert.equal(queue.reconcile(state, { taskOf: () => running, branchOf: () => true }), false);
  assert.equal(item.status, "stopped");
});

test("reconcile: annullamento e scomparsa chiudono il fermo per sempre", () => {
  const state = queue.empty();
  queue.add(state, base);
  const item = state.items[0];
  Object.assign(item, { status: "stopped", taskId: "t2", reason: "passo plan bloccato", recoverable: true });

  queue.reconcile(state, { taskOf: () => ({ id: "t2", status: "cancelled", steps: {} }), branchOf: () => true });
  assert.equal(item.status, "stopped");
  assert.equal(item.recoverable, false, "task annullato: fermo definitivo");
  assert.match(item.reason, /annullato/);

  Object.assign(item, { recoverable: true, reason: "passo plan bloccato" });
  queue.reconcile(state, { taskOf: () => undefined, branchOf: () => true });
  assert.equal(item.status, "stopped");
  assert.equal(item.recoverable, false, "task sparito: fermo definitivo");
  assert.match(item.reason, /not found/);
});

test("refresh: il dipendente di una voce bloccata si sblocca da solo", () => {
  const state = queue.empty();
  queue.add(state, base); // q1
  queue.add(state, { ...base, title: "dopo", after: ["q1"] }); // q2
  const [one, two] = state.items;
  Object.assign(one, { status: "stopped", taskId: "t1", reason: "passo plan bloccato", recoverable: true });

  queue.refresh(state);
  assert.equal(two.status, "stopped");
  assert.equal(two.recoverable, true, "dipendenza recoverable: fermo temporaneo");
  assert.match(two.reason, /q1/);

  // La dipendenza viene ripresa (reconcile l'ha riportata started): il dipendente torna in attesa.
  Object.assign(one, { status: "started", recoverable: false, reason: null });
  queue.refresh(state);
  assert.equal(two.status, "waiting_after");
  assert.equal(two.recoverable, false);

  // La dipendenza finisce: il dipendente è candidabile.
  Object.assign(one, { status: "done" });
  queue.refresh(state);
  assert.equal(two.status, "pending");
  assert.equal(two.reason, null);
});

test("refresh: dipendenza annullata o rimossa ferma la voce per sempre", () => {
  const state = queue.empty();
  queue.add(state, base); // q1
  queue.add(state, { ...base, title: "dopo", after: ["q1"] }); // q2
  const [one, two] = state.items;

  Object.assign(one, { status: "stopped", recoverable: false, reason: "task t1 annullato" });
  queue.refresh(state);
  assert.equal(two.status, "stopped");
  assert.equal(two.recoverable, false, "dipendenza definitivamente ferma: fermo definitivo");
  assert.match(two.reason, /q1/);

  // Rimosso dalla coda: stessa storia, la voce resta ferma.
  queue.remove(state, "q1");
  Object.assign(two, { status: "pending", recoverable: false, reason: null });
  queue.refresh(state);
  assert.equal(two.status, "stopped");
  assert.equal(two.recoverable, false);
  assert.match(two.reason, /q1/);
});

test("pick: un task fermo per sovrapposizione non conta nel tetto, ma il suo progetto resta occupato", () => {
  const quarto = dir("quarto");
  const state = queue.empty();
  queue.setMax(state, 3);
  queue.add(state, { ...base, title: "uno", project: app }); // q1
  queue.add(state, { ...base, title: "due", project: web }); // q2
  queue.add(state, { ...base, title: "tre", project: other }); // q3
  queue.add(state, { ...base, title: "quattro", project: quarto }); // q4
  // Un task vivo occupa un posto e il suo progetto: due posti restano due.
  assert.deepEqual(queue.pick(state, [{ taskId: "t1", root: other }]).map((i) => i.id), ["q1", "q2"]);
  // Un task fermo tiene i suoi file e il suo progetto, non il posto: passano anche q3 e q4.
  assert.deepEqual(queue.pick(state, [{ taskId: "t1", root: other, paused: true }]).map((i) => i.id), ["q1", "q2", "q4"], "il progetto del fermo resta occupato");
});

test("idleWaiting: solo voci che aspettano te, quando non gira niente", () => {
  const state = queue.empty();
  const running = [{ taskId: "t1", root: app }];
  queue.add(state, { ...base, title: "aspetta te", needsUser: true }); // q1
  queue.refresh(state);
  assert.equal(state.items[0].status, "waiting_user");
  assert.deepEqual(queue.idleWaiting(state, []).map((i) => i.id), ["q1"], "nessun task in corso: il motore è fermo per una tua decisione");
  assert.deepEqual(queue.idleWaiting(state, running), [], "c'è un task in corso: non è fermo");
  assert.deepEqual(queue.idleWaiting(state, [{ taskId: "t1", root: app, paused: true }]).map((i) => i.id), ["q1"], "un task in pausa non conta come in corso");

  queue.add(state, { ...base, title: "pronta" }); // q2
  assert.deepEqual(queue.idleWaiting(state, []), [], "una voce avviabile: non aspetta l'utente");
  state.items[1].status = "starting";
  assert.deepEqual(queue.idleWaiting(state, []), [], "una voce in avvio: non aspetta l'utente");

  state.items[1].status = "pending";
  queue.remove(state, "q2");
  queue.remove(state, "q1");
  assert.deepEqual(queue.idleWaiting(state, []), [], "empty queue");
});

test("notifiedIdle: scritto da add, letto anche da un file vecchio senza il campo", () => {
  const state = queue.empty();
  assert.equal(queue.add(state, base).notifiedIdle, false);
  queue.save(state);
  assert.equal(queue.load().items[0].notifiedIdle, false);

  // File della v12, senza `notifiedIdle`: vale false, niente avviso già dato.
  const old = { version: 1, max: 2, items: [{ ...state.items[0], id: "q7", status: "waiting_user", reason: "aspetta te: yano queue start q7" }] };
  delete old.items[0].notifiedIdle;
  fs.writeFileSync(queue.QUEUE_FILE, JSON.stringify(old));
  const loaded = queue.load();
  assert.equal(loaded.items[0].notifiedIdle, false);
});

test("blocked: la coda ferma con il motivo intero, e lo sblocco (v27)", () => {
  const state = queue.empty();
  assert.equal(state.blocked, null, "coda libera di default");
  // File scritto prima della v27: il campo manca e vale `null`, come `recoverable` in v15.
  queue.save(queue.empty());
  assert.equal(queue.load().blocked, null);

  const reason = "servizi non pronti, task non creato:\nGUASTO llmproxy  (HTTP 503)\nGUASTO modello opencode-go:muse-spark  (nessuna risposta)";
  const first = Date.parse("2026-11-30T21:00:00.000Z");
  assert.equal(queue.block(state, reason, first), true, "prima volta: episodio nuovo");
  assert.deepEqual(state.blocked, { at: "2026-11-30T21:00:00.000Z", reason }, "il motivo non si tronca alla prima riga");
  queue.save(state);
  assert.deepEqual(queue.load().blocked, state.blocked, "sblocco e motivo restano su file");

  // Un secondo guasto dello stesso episodio non sposta l'istante d'inizio.
  assert.equal(queue.block(state, "altro guasto", first + 30_000), false);
  assert.equal(state.blocked.at, "2026-11-30T21:00:00.000Z");

  assert.equal(queue.unblock(state), true);
  assert.equal(state.blocked, null);
  assert.equal(queue.unblock(state), false, "già libera: niente da fare");
});

test("isBlocked: ferma i lanci finché il ritentativo non è scaduto", () => {
  const state = queue.empty();
  const now = Date.parse("2026-11-30T21:00:00.000Z");
  assert.equal(queue.isBlocked(state, now, now + 60_000), false, "coda libera: si lancia");
  queue.block(state, "GUASTO llmproxy", now);
  assert.equal(queue.isBlocked(state, now, now + 60_000), true, "dentro la finestra: non si lancia");
  assert.equal(queue.isBlocked(state, now + 60_000, now + 60_000), false, "finestra scaduta: si ritenta");
  assert.equal(queue.isBlocked(state, now + 90_000, now + 60_000), false);
});

test("divisione: una voce fermata e sostituita (replaces) non ferma a cascata chi la aspettava", () => {
  const state = queue.empty();
  queue.add(state, { ...base, title: "pezzo grande" }); // q1
  queue.add(state, { ...base, title: "dopo il grande", after: ["q1"] }); // q2
  queue.add(state, { ...base, title: "dopo ancora", after: ["q2"] }); // q3
  Object.assign(state.items[0], { status: "stopped", reason: "task t9 annullato", taskId: "t9" });
  queue.refresh(state);
  assert.equal(state.items[1].status, "stopped", "senza sostituta: fermo a cascata (comportamento di prima)");
  queue.add(state, { ...base, title: "pezzo A", replaces: "q1" }); // q4
  queue.add(state, { ...base, title: "pezzo B", after: ["q4"], replaces: "q1" }); // q5
  assert.deepEqual(state.items[0].replacedBy, ["q4", "q5"]);
  queue.refresh(state);
  const st = (id) => state.items.find((i) => i.id === id);
  assert.equal(st("q2").status, "waiting_after", "ora aspetta i pezzi");
  assert.match(st("q2").reason, /q4, q5/);
  assert.equal(st("q3").status, "waiting_after");
  Object.assign(st("q4"), { status: "done" });
  Object.assign(st("q5"), { status: "done" });
  queue.refresh(state);
  assert.equal(st("q2").status, "pending", "pezzi finiti: parte");
  assert.throws(() => queue.add(state, { ...base, replaces: "q99" }), /unknown/);
});

test("rewire: ricollega una voce ferma; idleStalled la segnala solo con niente in corso", () => {
  const state = queue.empty();
  queue.add(state, { ...base, title: "a" }); // q1
  queue.add(state, { ...base, title: "b", after: ["q1"] }); // q2
  queue.add(state, { ...base, title: "c" }); // q3
  Object.assign(state.items[0], { status: "stopped", reason: "task t1 annullato", taskId: "t1" });
  Object.assign(state.items[2], { status: "done", taskId: "t3" });
  queue.refresh(state);
  assert.equal(state.items[1].status, "stopped");
  assert.deepEqual(queue.idleStalled(state, []).map((i) => i.id), ["q2"]);
  assert.deepEqual(queue.idleStalled(state, [{ project: app, paused: false }]), [], "con un task in corso non è una coda ferma");
  const item = queue.rewire(state, "q2", ["q3"]);
  assert.equal(item.status, "pending");
  assert.deepEqual(queue.idleStalled(state, []), []);
  assert.throws(() => queue.rewire(state, "q2", ["q2"]), /an entry cannot wait for itself/);
  assert.throws(() => queue.rewire(state, "q2", ["q77"]), /unknown/);
  assert.throws(() => queue.rewire(state, "q3", []), /already started/);
});

test("task diviso (replacedBy): la voce segue i pezzi, finisce quando finiscono tutti", () => {
  const state = queue.empty();
  queue.add(state, { ...base, title: "grande" }); // q1
  queue.add(state, { ...base, title: "dopo", after: ["q1"] }); // q2
  Object.assign(state.items[0], { status: "started", taskId: "t1" });
  const tasks = new Map([["t1", { id: "t1", status: "cancelled", replacedBy: ["t2", "t3"] }], ["t2", { id: "t2", status: "done" }], ["t3", { id: "t3", status: "running" }]]);
  const ctx = { taskOf: (id) => tasks.get(id), branchOf: () => false };
  queue.reconcile(state, ctx);
  queue.refresh(state);
  assert.equal(state.items[0].status, "started");
  assert.equal(state.items[0].taskId, "t3", "segue il pezzo ancora al lavoro");
  assert.equal(state.items[1].status, "waiting_after", "chi aspettava non si ferma");
  tasks.get("t3").status = "review_pending";
  // Il taskId punta ora al pezzo: finito il pezzo, la voce è fatta.
  queue.reconcile(state, ctx);
  queue.refresh(state);
  assert.equal(state.items[0].status, "done");
  assert.equal(state.items[1].status, "pending");
  // Senza pezzi: si ferma come prima.
  const s2 = queue.empty();
  queue.add(s2, { ...base, title: "x" });
  Object.assign(s2.items[0], { status: "started", taskId: "t9" });
  queue.reconcile(s2, { taskOf: () => ({ id: "t9", status: "cancelled" }), branchOf: () => false });
  assert.equal(s2.items[0].status, "stopped");
});

test("pick t165: overlap atteso con wait blocca prima del piano; start-and-review e ok esplicito passano", () => {
  const limWait = { maxParallelGlobal: 4, maxParallelSameProject: 4, maxParallelOverlapping: 1, overlapPolicy: "wait" };
  const two = queue.empty();
  queue.add(two, { ...base, title: "uno", project: app, description: "tocca src/a.mjs" });
  queue.add(two, { ...base, title: "due", project: app, description: "anche src/a.mjs" });
  assert.deepEqual(queue.pick(two, [], limWait).map((i) => i.id), ["q1"], "stessi path attesi, wait cap1: pick ne prende 1");
  assert.deepEqual(queue.pick(two, [], { ...limWait, overlapPolicy: "start-and-review" }).map((i) => i.id), ["q1", "q2"], "start-and-review: entrambi partono");
  const ask = { ...limWait, overlapPolicy: "ask" };
  assert.deepEqual(queue.pick(two, [], ask).map((i) => i.id), ["q1"], "ask senza ok: secondo fermo in pick");
  assert.equal(queue.whyWaiting(two.items[1], [{ taskId: "t1", root: app, paths: ["src/a.mjs"] }], ask).reason, "overlap: needs your ok");
  queue.release(two, "q2");
  assert.deepEqual(queue.pick(two, [], ask).map((i) => i.id), ["q1", "q2"], "dopo yano queue start (release) il secondo parte");
  const cap2 = queue.empty();
  queue.add(cap2, { ...base, title: "uno", project: app, description: "tocca src/a.mjs" });
  queue.add(cap2, { ...base, title: "due", project: app, description: "anche src/a.mjs" });
  queue.add(cap2, { ...base, title: "tre", project: app, description: "pure src/a.mjs" });
  assert.deepEqual(queue.pick(cap2, [], { ...limWait, maxParallelOverlapping: 2 }).map((i) => i.id), ["q1", "q2"], "cap2: terzo fermo");
  const disjoint = queue.empty();
  queue.add(disjoint, { ...base, title: "uno", project: app, description: "tocca src/" });
  queue.add(disjoint, { ...base, title: "due", project: app, description: "tocca src/b.mjs" });
  assert.deepEqual(queue.pick(disjoint, [], limWait).map((i) => i.id), ["q1", "q2"], "overlap solo se paths si incrociano (cartella vs file dentro)");
  const par = queue.empty();
  queue.add(par, { ...base, title: "uno", project: app, description: "tocca src/a.mjs" });
  queue.add(par, { ...base, title: "due", project: app, description: "anche src/a.mjs", parallel: true });
  assert.deepEqual(queue.pick(par, [], limWait).map((i) => i.id), ["q1"], "parallel:true non esenta overlap");
  par.items[1].overlapApproved = true;
  assert.deepEqual(queue.pick(par, [], limWait).map((i) => i.id), ["q1", "q2"], "overlapApproved sblocca anche parallel");
});

test("pick t165: overlap vs occupante vivo/paused in whyWaiting e listing", () => {
  const limWait = { maxParallelGlobal: 4, maxParallelSameProject: 4, maxParallelOverlapping: 1, overlapPolicy: "wait" };
  const state = queue.empty();
  queue.add(state, { ...base, title: "stessi", project: app, description: "modifica src/a.mjs" });
  const live = [{ taskId: "t1", root: app, paths: ["src/a.mjs"] }];
  assert.deepEqual(queue.pick(state, live, limWait).map((i) => i.id), [], "occupante vivo sugli stessi file: pick vuoto");
  assert.deepEqual(queue.whyWaiting(state.items[0], live, limWait), { by: "t1", paths: ["src/a.mjs"], reason: "sovrapposizione" });
  const paused = [{ taskId: "t9", root: app, paused: true, touched: ["src/a.mjs"] }];
  assert.deepEqual(queue.pick(state, paused, limWait).map((i) => i.id), [], "occupante paused sui touched: conta");
  assert.equal(queue.whyWaiting(state.items[0], paused, limWait).reason, "sovrapposizione");
  const line = queue.listing([{ ...state.items[0], waiting: queue.whyWaiting(state.items[0], live, limWait) }]).lines[0];
  assert.match(line, /waiting: sovrapposizione with t1 \(src\/a\.mjs\)/, "listing mostra chi e file");
});

test("pick t146: tetti globale e stesso progetto; la sovrapposizione non si guarda qui (D4)", () => {
  const state = queue.empty();
  queue.add(state, { ...base, title: "uno", project: app, description: "tocca src/a.mjs" });
  queue.add(state, { ...base, title: "due", project: app, description: "tocca src/b.mjs, file diversi" });
  queue.add(state, { ...base, title: "tre", project: app, description: "anche src/a.mjs" });
  const lim = { maxParallelGlobal: 4, maxParallelSameProject: 4, maxParallelOverlapping: 1, overlapPolicy: "wait" };
  assert.deepEqual(queue.pick(state, [], lim).map((i) => i.id), ["q1", "q2"], "t165: q3 stessi file di q1 fermo in pick con wait cap1; gate resta barriera vera");

  const same1 = { ...lim, maxParallelSameProject: 1 };
  assert.deepEqual(queue.pick(state, [], same1).map((i) => i.id), ["q1"], "stesso progetto a 1: comportamento storico");

  const withParallel = queue.empty();
  queue.add(withParallel, { ...base, title: "uno", project: app });
  queue.add(withParallel, { ...base, title: "due", project: app, parallel: true });
  assert.deepEqual(queue.pick(withParallel, [], same1).map((i) => i.id), ["q1", "q2"], "parallel esenta solo il cap stesso-progetto in pick");

  const glob1 = { ...lim, maxParallelGlobal: 1 };
  const twoProjects = queue.empty();
  queue.add(twoProjects, { ...base, title: "a", project: app });
  queue.add(twoProjects, { ...base, title: "b", project: web });
  assert.deepEqual(queue.pick(twoProjects, [], glob1).map((i) => i.id), ["q1"], "limite globale a 1: uno alla volta ovunque");
});

test("pick t146/t165: occupante sugli stessi file ferma la voce in pick e whyWaiting dice sovrapposizione", () => {
  const state = queue.empty();
  queue.add(state, { ...base, title: "stessi", project: app, description: "modifica src/a.mjs" });
  const lim = { maxParallelGlobal: 4, maxParallelSameProject: 4, maxParallelOverlapping: 1, overlapPolicy: "wait" };
  const occupants = [{ taskId: "t1", root: app, paths: ["src/a.mjs"] }];
  assert.deepEqual(queue.pick(state, occupants, lim).map((i) => i.id), [], "t165: overlap atteso vs occupante ferma in pick");
  assert.deepEqual(queue.whyWaiting(state.items[0], occupants, lim), { by: "t1", paths: ["src/a.mjs"], reason: "sovrapposizione" });
  const same1 = { ...lim, maxParallelSameProject: 1 };
  const disjoint = [{ taskId: "t1", root: app, paths: ["src/b.mjs"] }];
  assert.equal(queue.whyWaiting(state.items[0], disjoint, same1).reason, "progetto occupato", "file disgiunti: resta motivo progetto occupato");
});
