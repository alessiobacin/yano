// Ambienti obbligatori (contratto t67): configurazione dell'app, regola unica di stato, passi.
// Ogni test usa un YANO_HOME temporaneo: mai ~/.yano vero.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-apps-"));
process.env.YANO_HOME = path.join(tmp, "home");
fs.mkdirSync(process.env.YANO_HOME, { recursive: true });

const apps = await import("../src/apps.mjs");
const { loadPlaybook } = await import("../src/config.mjs");

const project = path.join(tmp, "sito");
fs.mkdirSync(project, { recursive: true });

const good = () => ({
  project,
  deploy: { kind: "files" },
  staging: {
    server: "STAGING",
    url: "https://staging.example.internal",
    access: "tailnet",
    env: { SMTP_HOST: "sandbox", STRIPE_MODE: "test" },
    egressAllow: ["sandbox-mail.example.internal:587"],
  },
  production: { server: "COMMON", url: "https://example.com", live: false },
  integrations: { email: "sandbox", sms: "off", push: "off", webhooks: "off", payments: "sandbox" },
  scheduledJobs: "off",
  database: { engine: "postgres", stagingSecret: "STAGING_DB", productionSecret: "COMMON_DB" },
  personal: { tables: { users: { columns: { email: "email" }, noPersonal: ["id"] } } },
  seed: "npm run seed:fake",
});

const servers = ["STAGING", "COMMON"];
const errorsOf = (app, extra = {}) => apps.validate("sito", app, { servers, state: apps.empty(), ...extra });

test("validate: una configurazione completa passa", () => {
  assert.deepEqual(errorsOf(good()), []);
});

test("validate: niente default silenziosi, ogni campo di §A è obbligatorio", () => {
  const cases = [
    [(a) => delete a.staging.access, /staging deve essere privato \(tailnet o auth\)/],
    [(a) => (a.staging.access = "public"), /staging deve essere privato/],
    [(a) => delete a.staging.egressAllow, /serve l'elenco delle destinazioni esterne ammesse \(staging\.egressAllow\)/],
    [(a) => delete a.production.live, /serve sapere se production è già in linea \(production\.live: true\|false\)/],
    [(a) => ((a.production.live = true), delete a.production.label), /production è live: serve l'etichetta della versione in linea/],
    [(a) => (a.staging.server = a.production.server), /staging e production non possono stare sullo stesso server/],
    [(a) => (a.integrations.payments = "live"), /integrazione payments non è off\|sandbox/],
    [(a) => delete a.scheduledJobs, /job schedulati di staging devono essere off/],
    [(a) => delete a.seed, /serve il comando dei dati finti \(seed\)/],
    [(a) => (a.database.stagingSecret = a.database.productionSecret), /stesso segreto del database/],
    [(a) => (a.personal.tables.users.columns.email = "boh"), /manca la classificazione della colonna users\.email/],
    [(a) => delete a.staging.env, /serve staging\.env/],
    [(a) => (a.staging.url = "http://localhost:3000"), /staging\.url deve essere https e non localhost/],
    [(a) => (a.staging.server = "ASSENTE"), /server non registrato: ASSENTE/],
    [(a) => delete a.production, /serve il target di production/],
  ];
  for (const [mutate, re] of cases) {
    const app = good();
    mutate(app);
    assert.ok(errorsOf(app).some((e) => re.test(e)), `atteso ${re}: ${errorsOf(app).join("; ")}`);
  }
});

test("validate: progetto già associato a un'altra app", () => {
  const state = { version: 1, apps: { altra: { project } } };
  assert.ok(errorsOf(good(), { state }).some((e) => /progetto già associato all'app altra/.test(e)));
});

test("save/load: 0600 e l'app si ritrova dal percorso del progetto", () => {
  const state = apps.empty();
  state.apps.sito = good();
  apps.save(state);
  const file = apps.appsFile();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(apps.load().apps.sito.production.live, false);
  assert.equal(apps.appOf(project).name, "sito");
  assert.equal(apps.appOf(path.join(tmp, "altro")), null);
});

test("liveNow: il record di rilascio prevale sulla dichiarazione, in un verso e nell'altro", () => {
  const app = good();
  assert.equal(apps.liveNow(app, { environments: {} }), false, "greenfield: nessun record, live false");
  assert.equal(apps.liveNow(good(), { environments: { production: { commit: "aaa1111" } } }), true, "rilasciata da yano");
  const adopted = good();
  adopted.production.live = true;
  adopted.production.label = "v1.4.2";
  assert.equal(apps.liveNow(adopted, { environments: {} }), true, "adottata: in linea da prima di yano");
});

test("criterio 29: greenfield → promozione → scrive solo il record → rollback initial", () => {
  const home = fs.mkdtempSync(path.join(tmp, "c29-"));
  const state = apps.empty();
  state.apps.sito = good();
  apps.save(state, home);
  const before = fs.readFileSync(apps.appsFile(home), "utf8");
  let release = { app: "sito", environments: {} };
  const stagingMode = () => (apps.liveNow(apps.load(home).apps.sito, release) ? "anonymized" : "fake");
  assert.equal(stagingMode(), "fake");
  // prima promozione riuscita: il broker scrive environments.production, apps.json non si tocca
  release = { app: "sito", environments: { production: { commit: "def5678", digest: "sha256:x", origin: "yano", backup: "b1", backupKind: "initial" } } };
  apps.saveRelease(release, home);
  assert.equal(stagingMode(), "anonymized", "dopo la promozione il record basta");
  assert.equal(fs.readFileSync(apps.appsFile(home), "utf8"), before, "apps.json resta com'era");
  // rollback initial: record rimosso, si torna greenfield
  release = { app: "sito", environments: {} };
  apps.saveRelease(release, home);
  assert.equal(stagingMode(), "fake");
});

test("passi di rilascio: fixes derivati dal playbook, mai fissi", () => {
  const feature = loadPlaybook("feature");
  assert.equal(feature.app, true, "feature rilascia");
  assert.deepEqual(apps.releaseFixes(feature), ["backend", "frontend"]);
  const composed = apps.withRelease(feature);
  assert.deepEqual(composed.steps.slice(-3).map((s) => s.id), ["staging", "approve", "release"]);
  assert.deepEqual(composed.steps.find((s) => s.id === "approve").fixes, ["backend", "frontend"]);
  assert.equal(composed.steps.find((s) => s.id === "approve").kind, undefined, "approve non è un gate");
  const incidentCode = { app: true, steps: [{ id: "repair", fixes: ["repair"] }, { id: "merge", type: "merge" }] };
  assert.deepEqual(apps.releaseFixes(incidentCode), ["repair"]);
  assert.throws(() => apps.withRelease({ app: true, steps: [{ id: "repair" }] }), /playbook app senza merge/);
  assert.throws(() => apps.withRelease({ app: true, steps: [{ id: "merge", type: "merge" }] }), /playbook app senza passi correggibili/);
  assert.throws(() => apps.withRelease({ app: true, steps: [{ id: "merge", type: "merge", fixes: ["repair"] }, { id: "repair", fixes: ["repair"] }, { id: "staging", role: "deployer" }] }), /passo "staging": il rilascio lo aggiunge il motore/);
  assert.equal(apps.withRelease({ steps: [{ id: "x" }] }).steps.length, 1, "senza app:true resta com'era");
});

test("vista per gli agenti: versioni e pending, nessun indirizzo", () => {
  const release = { app: "sito", environments: { staging: { commit: "def5678" }, production: { commit: "aaa1111" } }, pending: { commit: "def5678" } };
  assert.deepEqual(apps.environmentsOf(good(), release), { staging: "def5678", production: "aaa1111", pending: true });
});

test("yano release: adottata fuori yano, poi la versione del record", () => {
  const app = good();
  app.production.live = true;
  app.production.label = "v1.4.2";
  assert.match(apps.environmentLines(app, { app: "sito", environments: {} }).join("\n"), /production: v1\.4\.2 \(fuori yano\)/);
  assert.match(apps.environmentLines(app, { app: "sito", environments: { production: { commit: "def5678", digest: "sha256:x" } } }).join("\n"), /production: def5678 \(yano\)/);
});

test("consegna all'umano: URL, checklist e i due comandi, senza segreti", () => {
  const task = { id: "t42", title: "le note non si salvano", steps: { backend: { files: ["src/notes.mjs"] }, plan: { frontendKind: "app" } } };
  const text = apps.releaseText(task, { app: "sito", commit: "def5678", digest: "sha256:abc", stagingUrl: "https://staging.example.internal", dataMode: "anonymized", protections: { private: true, egressDenied: true, jobsOff: true, envProof: true } });
  for (const needle of ["Task t42", "App sito", "def5678", "dati anonimizzati", "protezioni verificate", "https://staging.example.internal", "yano release approve t42", "yano release reject t42", "/rilascio ok t42"]) {
    assert.ok(text.includes(needle), `manca ${needle}`);
  }
  assert.ok(!/PRIVATE KEY|password/i.test(text));
});

test("ambienti tolti: senza production ci si ferma allo staging, senza staging non si rilascia", async () => {
  const { withRelease, enabledEnvs } = await import("../src/apps.mjs");
  const playbook = { app: true, steps: [{ id: "backend", fixes: ["backend"] }, { id: "merge", type: "merge" }] };
  const ids = (p) => p.steps.map((s) => s.id);
  assert.deepEqual(ids(withRelease(playbook, ["production"])), ["backend", "merge", "staging"]);
  assert.deepEqual(ids(withRelease(playbook, ["staging"])), ["backend", "merge"]);
  assert.deepEqual(enabledEnvs({ disabled: ["staging"] }), ["development", "production"]);
});
