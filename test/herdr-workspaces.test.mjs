// Workspace dei team residenti sempre aperti in Herdr: una tab "in attesa" che la chiusura dei task
// non tocca, ricreata se Herdr o yano ripartono. Herdr è un finto: nessun comando vero.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-herdr-ws-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
const HOME = process.env.YANO_HOME;

const herdr = await import("../src/herdr.mjs");
const { readJson, writeJson } = await import("../src/config.mjs");

const registryFile = () => path.join(HOME, "workspaces.json");
const registry = () => JSON.parse(fs.readFileSync(registryFile(), "utf8"));

// Herdr finto: workspace, tab e pane in memoria; ogni comando resta nell'elenco delle chiamate.
function fakeHerdr() {
  const s = { workspaces: [], tabs: [], calls: [] };
  let seq = 0;
  const flag = (args, name) => args[args.indexOf(`--${name}`) + 1];
  const newTab = (workspace_id, label, cwd) => {
    const tab = { tab_id: `t${++seq}`, workspace_id, label, cwd };
    s.tabs.push(tab);
    return tab;
  };
  const call = (...args) => {
    s.calls.push(args.join(" "));
    const [cmd, sub, ...rest] = args;
    if (cmd === "workspace" && sub === "list") return { workspaces: s.workspaces.map(({ workspace_id, label }) => ({ workspace_id, label })) };
    if (cmd === "workspace" && sub === "create") {
      const workspace = { workspace_id: `w${++seq}`, label: flag(rest, "label") };
      s.workspaces.push(workspace);
      const tab = newTab(workspace.workspace_id, workspace.label, flag(rest, "cwd"));
      return { workspace, tab, root_pane: { pane_id: `p${seq}`, tab_id: tab.tab_id } };
    }
    if (cmd === "tab" && sub === "get") {
      const tab = s.tabs.find((t) => t.tab_id === rest[0]);
      if (!tab) throw new Error(`tab non trovata: ${rest[0]}`);
      return { tab };
    }
    if (cmd === "tab" && sub === "create") {
      const tab = newTab(flag(rest, "workspace"), flag(rest, "label"), flag(rest, "cwd"));
      return { tab, root_pane: { pane_id: `p${tab.tab_id}`, tab_id: tab.tab_id } };
    }
    if (cmd === "tab" && sub === "rename") {
      const tab = s.tabs.find((t) => t.tab_id === rest[0]);
      tab.label = rest[1];
      return { tab };
    }
    if (cmd === "tab" && sub === "close") {
      s.tabs = s.tabs.filter((t) => t.tab_id !== rest[0]);
      return {};
    }
    if (cmd === "pane" && sub === "run") {
      (s.runs ??= []).push(rest[1]);
      return {};
    }
    throw new Error(`comando non previsto: ${args.join(" ")}`);
  };
  call.state = s;
  call.creates = () => s.calls.filter((c) => /^(workspace|tab) create/.test(c)).length;
  return call;
}

const labels = (call) => call.state.tabs.map((t) => t.label);

test("primo avvio: crea il workspace del team con la tab in attesa e lo registra", () => {
  const call = fakeHerdr();
  const ws = herdr.ensureWorkspace("sviluppo", { call, cwd: "/home/utente" });
  assert.equal(call.state.workspaces.length, 1);
  assert.equal(call.state.workspaces[0].label, "sviluppo");
  assert.deepEqual(labels(call), ["in attesa"]);
  assert.deepEqual(registry(), { sviluppo: { id: ws.id, idle: ws.idle } });
  assert.equal(call.state.tabs[0].cwd, "/home/utente");
});

test("secondo giro a stato invariato: nessuna creazione, un solo workspace", () => {
  const call = fakeHerdr();
  const first = herdr.ensureWorkspace("sviluppo", { call });
  const creates = call.creates();
  const again = herdr.ensureWorkspace("sviluppo", { call });
  assert.deepEqual(again, first);
  assert.equal(call.creates(), creates);
  assert.equal(call.state.workspaces.length, 1);
});

test("workspace sparito dopo un riavvio di Herdr: ricreato con la stessa etichetta e la tab in attesa", () => {
  const call = fakeHerdr();
  const first = herdr.ensureWorkspace("sviluppo", { call });
  call.state.workspaces = [];
  call.state.tabs = [];
  const ws = herdr.ensureWorkspace("sviluppo", { call });
  assert.notEqual(ws.id, first.id);
  assert.equal(call.state.workspaces.length, 1);
  assert.equal(call.state.workspaces[0].label, "sviluppo");
  assert.deepEqual(labels(call), ["in attesa"]);
  assert.deepEqual(registry().sviluppo, ws);
});

test("workspace vivo ma tab in attesa chiusa: ricrea solo la tab", () => {
  const call = fakeHerdr();
  const first = herdr.ensureWorkspace("sviluppo", { call });
  call("tab", "close", first.idle);
  const wsCreates = call.state.calls.filter((c) => c.startsWith("workspace create")).length;
  const ws = herdr.ensureWorkspace("sviluppo", { call });
  assert.equal(ws.id, first.id);
  assert.equal(call.state.calls.filter((c) => c.startsWith("workspace create")).length, wsCreates);
  assert.deepEqual(labels(call), ["in attesa"]);
  assert.notEqual(ws.idle, first.idle);
  assert.deepEqual(registry().sviluppo, ws);
});

test("id cambiato ma workspace con la nostra etichetta presente: adottato, nessun duplicato", () => {
  const call = fakeHerdr();
  call.state.workspaces = [{ workspace_id: "w9", label: "sviluppo" }];
  writeJson(registryFile(), { sviluppo: { id: "wVECCHIO", idle: "tVECCHIO" } });
  const ws = herdr.ensureWorkspace("sviluppo", { call });
  assert.equal(ws.id, "w9");
  assert.equal(call.state.workspaces.length, 1);
  assert.equal(call.state.calls.some((c) => c.startsWith("workspace create")), false);
  assert.equal(registry().sviluppo.id, "w9");
});

test("workspace con etichetta non nostra: nessun comando lo nomina", () => {
  const call = fakeHerdr();
  call.state.workspaces = [{ workspace_id: "w7", label: "sviluppo" }];
  writeJson(registryFile(), {});
  const ws = herdr.ensureWorkspace("sviluppo", { call });
  assert.equal(ws, null);
  assert.equal(call.state.calls.some((c) => !c.startsWith("workspace list")), false);
  assert.equal(call.state.workspaces.length, 1);
  assert.deepEqual(registry(), {});
});

test("openTab: i residenti tengono la tab in attesa, i team su richiesta no", () => {
  const keep = fakeHerdr();
  const tab = herdr.openTab({ workspace: "sviluppo", tab: "backend t1", cwd: "/lavoro", script: "/tmp/avvio.sh", keep: true, call: keep });
  assert.equal(tab.label, "backend t1");
  assert.deepEqual(labels(keep).sort(), ["backend t1", "in attesa"].sort());
  assert.equal(keep.state.runs.length, 1);

  const demand = fakeHerdr();
  herdr.openTab({ workspace: "team-builder", tab: "backend t2", cwd: "/lavoro", script: "/tmp/avvio.sh", keep: false, call: demand });
  assert.deepEqual(labels(demand), ["backend t2"]);
  assert.equal(demand.state.runs.length, 1);
});

test("openTab residente: la tab in attesa sta nella home, quella dell'agente nel worktree del task", () => {
  const call = fakeHerdr();
  const worktree = path.join(tmp, "worktrees", "t1");
  herdr.openTab({ workspace: "sviluppo", tab: "work t1", cwd: worktree, script: "/tmp/avvio.sh", keep: true, call });
  const wsCreate = call.state.calls.find((c) => c.startsWith("workspace create"));
  assert.ok(wsCreate.endsWith(`--cwd ${os.homedir()} --no-focus`), wsCreate);
  assert.equal(call.state.tabs.find((t) => t.label === "in attesa").cwd, os.homedir());
  assert.equal(call.state.tabs.find((t) => t.label === "work t1").cwd, worktree);

  // Tab in attesa chiusa: quella ricreata sta nella home anche se il task ha un altro cwd.
  call("tab", "close", call.state.tabs.find((t) => t.label === "in attesa").tab_id);
  herdr.openTab({ workspace: "sviluppo", tab: "work t2", cwd: worktree, script: "/tmp/avvio.sh", keep: true, call });
  const idle = call.state.tabs.filter((t) => t.label === "in attesa");
  assert.equal(idle.length, 1);
  assert.equal(idle[0].cwd, os.homedir());
  const tabCreate = call.state.calls.filter((c) => c.includes(`--label ${herdr.IDLE_TAB}`)).at(-1);
  assert.ok(tabCreate.endsWith(`--cwd ${os.homedir()} --no-focus`), tabCreate);
});

test("un team che Herdr rifiuta non ferma gli altri workspace residenti", () => {
  const call = fakeHerdr();
  const errors = [];
  const failing = (...args) => {
    if (args[0] === "workspace" && args[1] === "create" && args.includes("sviluppo")) throw new Error("workspace non creabile");
    return call(...args);
  };
  herdr.ensureWorkspaces(["sviluppo", "documenti"], { call: failing, onError: (label, err) => errors.push(`${label}: ${err.message}`) });
  assert.deepEqual(errors, ["sviluppo: workspace non creabile"]);
  assert.deepEqual(call.state.workspaces.map((w) => w.label), ["documenti"]);
  assert.equal(registry().documenti.id, call.state.workspaces[0].workspace_id);
  assert.equal(registry().documenti.idle, call.state.tabs.find((t) => t.label === "in attesa").tab_id);
});

test("closeTab non chiude la tab in attesa", () => {
  const call = fakeHerdr();
  const ws = herdr.ensureWorkspace("sviluppo", { call });
  herdr.closeTab({ tab: ws.idle, label: "backend t1", call });
  assert.equal(call.state.tabs.length, 1);
  assert.equal(call.state.calls.some((c) => c.startsWith("tab close")), false);
});

test("il motore assicura i workspace residenti all'avvio e a ogni giro, senza cadere se Herdr sbaglia", { timeout: 30_000 }, async () => {
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  const broker = createServer(aedes.handle);
  await new Promise((r) => broker.listen(0, "127.0.0.1", r));
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${broker.address().port}`;
  const { startDaemon } = await import("../src/daemon.mjs");
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const watch = { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 };
  const seen = [];
  const failing = [];
  const fake = {
    openTab: () => ({ tab: "w:1" }),
    closeTab: () => {},
    alert: () => {},
    ensureWorkspaces: (found, opts) => { seen.push(found); assert.equal(typeof opts?.onError, "function"); if (failing.length) throw new Error("herdr non risponde"); },
  };
  const logs = [];
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, log: (m) => logs.push(String(m)), graceMs: 0, tickMs: 100, watch });
  try {
    assert.deepEqual(seen[0], ["sviluppo"]);
    for (let i = 0; i < 100 && seen.length < 3; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(seen.length >= 3, `giri di ensure: ${seen.length}`);
    assert.ok(seen.every((found) => found.length === 1 && found[0] === "sviluppo"));
    failing.push(1);
    for (let i = 0; i < 100 && !logs.some((m) => /herdr non risponde/.test(m)); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(logs.some((m) => /herdr non risponde/.test(m)), "l'errore di Herdr non è finito nel log");
  } finally {
    await daemon.stop();
    aedes.close();
    broker.close();
  }
});

test("un fake senza ensureWorkspaces resta compatibile", { timeout: 30_000 }, async () => {
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  const broker = createServer(aedes.handle);
  await new Promise((r) => broker.listen(0, "127.0.0.1", r));
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${broker.address().port}`;
  const { startDaemon } = await import("../src/daemon.mjs");
  const ok = async () => ({ name: "x", ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => "", startBroker: async () => {} };
  const watch = { idleMs: 0, nudgeEveryMs: 0, maxNudges: 1, maxRestarts: 0 };
  const fake = { openTab: () => ({ tab: "w:1" }), closeTab: () => {}, alert: () => {} };
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fake, health, log: () => {}, graceMs: 0, tickMs: 0, watch });
  await daemon.stop();
  aedes.close();
  broker.close();
});
