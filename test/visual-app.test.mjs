// QA visuale su un'app Node senza script npm: il comando di avvio si dichiara nel task e il runner
// lo esegue con ambiente isolato, porta e log; server di prova vero, nessun browser.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startApp, waitForApp } from "../src/visual/checks.mjs";
import { freePort } from './ports.mjs';
import { migrateStartCommand, startCommandError, setStartCommand, summarize } from "../src/engine.mjs";
import { runVisual } from "../src/visual.mjs";

// Ogni file ha porte effimere: la suite gira in parallelo senza collisioni.
const PORT = await freePort();
const url = () => `http://127.0.0.1:${PORT}/`;
const FIXTURE = new URL("fixtures/visual/app-server.mjs", import.meta.url);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "yano-visual-app-"));
// Chiave finta a pezzi: la storia di git è per sempre e la scansione legge i segreti veri.
const FAKE_TOKEN = ["sk", "finta", "t77"].join("-");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function project(scripts) {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "app", version: "1.0.0", scripts }));
  return dir;
}

// App Node senza script npm: oggi `startApp` non ha niente da avviare.
test("app senza script npm e senza comando: errore che nomina package.json e yano app", () => {
  const dir = project({});
  assert.throws(() => startApp(dir, PORT), (err) => {
    assert.match(err.message, /package\.json/);
    assert.match(err.message, /yano app/);
    assert.match(err.message, /app\.log/);
    assert.doesNotMatch(err.message, /^nessuno script npm run dev\/start da avviare$/);
    return true;
  });
});

test("comando dichiarato: parte, ambiente isolato, log, stop chiude la porta", { timeout: 30_000 }, async () => {
  const dir = project({});
  fs.copyFileSync(FIXTURE, path.join(dir, "server.mjs"));
  const app = startApp(dir, PORT, { argv: ["node", "server.mjs", "--port", "{port}"], env: { ...process.env, YANO_TEAM_TOKEN: FAKE_TOKEN } });
  try {
    assert.equal(await waitForApp(url(), 20_000), true, "la pagina fixture deve rispondere 200");
    const env = await (await fetch(`http://127.0.0.1:${PORT}/env`)).json();
    const inside = (p) => p && path.resolve(p).startsWith(path.resolve(dir, ".yano"));
    assert.equal(env.PORT, String(PORT));
    assert.equal(env.HOST, "127.0.0.1");
    for (const key of ["HOME", "YANO_HOME", "YANO_WORK", "TMPDIR"]) assert.ok(inside(env[key]), `${key} deve stare in <task>/.yano: ${env[key]}`);
    assert.equal(env.YANO_TEAM_TOKEN, null, "le YANO_* del motore non passano al figlio");
    assert.match(fs.readFileSync(app.log, "utf8"), /MARKER app-server/);
  } finally {
    app.stop();
  }
  await sleep(300);
  await assert.rejects(() => fetch(url()), "dopo lo stop la porta è chiusa");
});

test("fail-closed: shell, percorsi esterni, .. e flag di codice non passano, nessun processo", () => {
  for (const bad of [
    ["sh", "-c", "echo pwned"], ["/etc/passwd"], ["node", "../x.mjs"], ["node", "-e", "1"], [], [42], ["node", ""],
    // Le forme con `=` e le short flag attaccate al codice: node e python le eseguono davvero.
    ["node", "--eval=" + "process.exit(0)"], ["node", "--print=1+1"], ["node", "-e1"], ["python3", "-cprint(1)"], ["node", "--eval", "1"],
    // Caricamento di codice da un argomento: `node --import data:…` esegue davvero.
    ["node", "--import", "data:text/javascript,process.exit(0)"], ["node", "--import=data:text/javascript,1"], ["node", "-r", "./x.mjs"], ["node", "--require", "./x.mjs"],
    // Altre runtime dell'allowlist con la stessa forma: codice preso dagli argomenti.
    ["php", "-r", "system('id')"], ["deno", "eval", "1+1"], ["bun", "eval", "1"], ["php", "-r", "echo 1"],
    // I lanciatori npm: eseguono un programma scelto dagli argomenti (`npm exec -- node -e …`
    // esegue davvero) e npx scarica pacchetti remoti.
    ["npm", "exec", "--", "node", "-e", "process.exit(0)"], ["npm", "x", "--", "node", "-e", "1"], ["npx", "serve", "dist"],
    ["pnpm", "dlx", "qualcosa"], ["yarn", "dlx", "qualcosa"], ["bun", "x", "qualcosa"], ["pnpm", "exec", "node", "-e", "1"],
  ]) {
    assert.ok(startCommandError(bad), `deve essere rifiutato: ${JSON.stringify(bad)}`);
    const dir = project({});
    assert.throws(() => startApp(dir, PORT, { argv: bad }), "il runner rivalida");
    assert.ok(!fs.existsSync(path.join(dir, ".yano", "visual", "app.log")), "nessun processo avviato");
  }
  // Forme legittime che devono restare ammesse: nessun flag prima del programma/comando, oppure
  // flag del runtime in allowlist (i flag dopo il programma sono dell'app, non del runtime).
  for (const good of [
    ["node", "bin/yano.mjs", "page", "serve", "--host", "127.0.0.1", "--port", "{port}"],
    ["npm", "run", "dev", "--", "--port", "{port}"],
    ["npm", "start"], ["pnpm", "run", "dev"], ["yarn", "run", "dev"], ["bun", "run", "main.ts"],
    ["dotnet", "run", "--urls", "http://127.0.0.1:{port}"],
    ["python3", "-m", "http.server", "{port}"],
    ["php", "-S", "127.0.0.1:{port}"],
    ["deno", "run", "--allow-net", "main.ts"],
    ["node", "bin/yano.mjs", "--eval=argomento-dell-app"],
  ]) assert.equal(startCommandError(good), null, `deve essere ammesso: ${JSON.stringify(good)}`);
});

test("engine: setStartCommand scrive, sostituisce, rimuove e summarize lo mostra", () => {
  const task = { id: "t1", log: [], history: [], playbook: { steps: [{ id: "s1" }] }, steps: { s1: { status: "queued" } } };
  assert.equal(summarize(task).appCommand, null);
  assert.ok(setStartCommand(task, ["sh", "-c", "x"], {}).error, "comando non valido rifiutato");
  assert.equal(task.appCommand, undefined, "un comando non valido non scrive niente");

  const one = setStartCommand(task, ["node", "server.mjs", "--port", "{port}"], { by: "utente" });
  assert.deepEqual(one.app, ["node", "server.mjs", "--port", "{port}"]);
  assert.deepEqual(task.appCommand.argv, ["node", "server.mjs", "--port", "{port}"]);
  assert.equal(task.appCommand.by, "utente");
  assert.ok(task.appCommand.at);
  assert.deepEqual(summarize(task).appCommand.argv, ["node", "server.mjs", "--port", "{port}"]);
  assert.ok(task.history.some((h) => h.type === "app"), "la dichiarazione resta nel diario");

  const two = setStartCommand(task, ["npm", "run", "start"], {});
  assert.deepEqual(two.app, ["npm", "run", "start"], "il comando si sostituisce");

  const none = setStartCommand(task, [], { remove: true });
  assert.equal(none.app, null);
  assert.equal(task.appCommand, undefined);
  assert.equal(summarize(task).appCommand, null);
});

test("migrazione: il comando storico in app diventa appCommand; il nome app non si tocca", () => {
  const argv = ["node", "bin/yano.mjs", "page", "serve", "--port", "{port}"];
  const old = { id: "t66", app: argv, log: [], history: [], playbook: { steps: [] }, steps: {} };
  assert.equal(migrateStartCommand(old), true);
  assert.deepEqual(old.appCommand.argv, argv);
  assert.equal(old.app, undefined);
  assert.deepEqual(summarize(old).appCommand.argv, argv);
  assert.ok(old.history.some((h) => h.type === "app" && /start command moved to appCommand:|Old start command moved from app to appCommand/i.test(h.text)));
  assert.equal(migrateStartCommand(old), false, "la migrazione è idempotente");
  const both = { id: "t66b", app: argv, appCommand: { argv: ["npm", "start"] }, log: [], history: [], playbook: { steps: [] }, steps: {} };
  assert.equal(migrateStartCommand(both), true, "anche un doppio campo storico perde app");
  assert.equal(both.app, undefined);
  assert.deepEqual(both.appCommand.argv, ["npm", "start"], "il campo canonico già presente non viene sovrascritto");
  const named = { id: "t9", app: "sito", log: [], history: [], playbook: { steps: [] }, steps: {} };
  assert.equal(migrateStartCommand(named), false);
  assert.equal(named.app, "sito");
  assert.equal(summarize(named).app, "sito");
});

test("engine: il comando di avvio non tocca il nome dell'app in modalità rilascio", () => {
  // t67 scrive in `task.app` il NOME dell'app in rilascio (stringa); t77 usa `task.appCommand`:
  // dichiarare o rimuovere il comando non deve rompere né il gate né la promozione.
  const task = { id: "t9", app: "sito", log: [], history: [], playbook: { steps: [{ id: "s1" }] }, steps: { s1: { status: "queued" } } };
  const one = setStartCommand(task, ["node", "server.mjs", "--port", "{port}"], { by: "utente" });
  assert.deepEqual(one.app, ["node", "server.mjs", "--port", "{port}"]);
  assert.equal(task.app, "sito", "il nome dell'app resta una stringa");
  assert.deepEqual(task.appCommand.argv, ["node", "server.mjs", "--port", "{port}"]);
  const none = setStartCommand(task, [], { remove: true });
  assert.equal(none.app, null);
  assert.equal(task.app, "sito", "--remove non cancella la modalità rilascio");
  assert.equal(task.appCommand, undefined);
});

// Le misure passano con pagine e modelli finti: qui conta che il runner usi il comando dichiarato.
function fakeSession() {
  const page = {
    resize() {},
    async consoleErrors() { return 0; },
    async overflow() { return []; },
    async hscroll() { return false; },
    async axe() { return { status: "ok", violations: [] }; },
    async tapTargets() { return []; },
    async labelRect() { return { present: false }; },
    async hitTest() { return { hit: true }; },
  };
  return () => ({
    page,
    shots: (outDir, measures) => (fs.mkdirSync(outDir, { recursive: true }), measures.map((m) => {
      fs.writeFileSync(path.join(outDir, `${m.id}-light.png`), m.id);
      return `${m.id}-light.png`;
    })),
    close() {},
  });
}

test("runVisual: senza comando fallisce; il comando storico app migrato avvia l'app e fa le misure", { timeout: 40_000 }, async () => {
  const dir = project({});
  fs.copyFileSync(FIXTURE, path.join(dir, "server.mjs"));
  const deps = {
    env: {},
    models: { maxCalls: 16, timeoutMs: 5000, models: [{ id: "m1", coords: { space: "normalized", max: 1000 } }] },
    target: () => ({ base: "http://127.0.0.1:1", key: "k" }),
    ask: async ({ labels }) => ({ calls: 1, used: ["m1"], errors: [], results: labels.map((label) => ({ label, answer: { absent: true } })) }),
    session: fakeSession(),
    axePath: fileAxe(),
    fetch: globalThis.fetch,
  };
  const first = await runVisual({ dir, port: PORT, plan: "", deps });
  assert.equal(first.status, "failed");
  assert.match(first.errors.join("\n"), /yano app/);

  const legacy = { id: "t66", app: ["node", "server.mjs", "--port", "{port}"], log: [], history: [], playbook: { steps: [] }, steps: {} };
  assert.equal(migrateStartCommand(legacy), true);
  const report = await runVisual({ dir, port: PORT, plan: "", app: legacy.appCommand.argv, deps });
  assert.equal(legacy.app, undefined);
  assert.equal(report.status, "ok", JSON.stringify(report.errors));
  const passed = report.measures.filter((m) => m.status === "passed").map((m) => m.id);
  assert.equal(passed.filter((id) => id.startsWith("desktop-")).length, 3);
  assert.equal(passed.filter((id) => !id.startsWith("desktop-")).length, 6);
});

// axe finto: il file deve esistere (lo script c'è, ma non lo leggiamo).
function fileAxe() {
  const file = path.join(tmpDir(), "axe.min.js");
  fs.writeFileSync(file, "/* */");
  return file;
}
