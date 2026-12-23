import test from "node:test";
import assert from "node:assert/strict";
import * as dev from "../src/development.mjs";
import { loadPlaybook } from "../src/config.mjs";
import * as engine from "../src/engine.mjs";

const pb = () => loadPlaybook("feature");

test("normalizeType: default medio, tipi validi, valore ignoto rifiutato", () => {
  assert.deepEqual(dev.TYPES, ["veloce", "medio", "approfondito"]);
  assert.equal(dev.normalizeType(undefined), "medio");
  assert.equal(dev.normalizeType(null), "medio");
  assert.equal(dev.normalizeType(""), "medio");
  for (const t of dev.TYPES) assert.equal(dev.normalizeType(t), t);
  assert.throws(() => dev.normalizeType("lento"), /invalid development type: lento \(veloce, medio, approfondito\)/);
  assert.throws(() => dev.normalizeType("Medio"), /invalid development type: Medio \(veloce, medio, approfondito\)/);
  assert.equal(dev.chosenByOf(undefined), "predefinito");
  assert.equal(dev.chosenByOf("veloce"), "utente");
});

test("backendOnlyOf: solo backend dai file, interfaccia dai file e dalle dipendenze", () => {
  // Script senza dev/start, nessuna dipendenza UI, brief neutro: html/css non sono un'app avviabile.
  assert.deepEqual(dev.backendOnlyOf(["src/engine.mjs", "src/statuspage/page.html", "src/statuspage/page.css"], { scripts: { test: "node --test" } }, { brief: "Cassaforte: prove post-merge" }), { backendOnly: true, evidence: [] });
  // html senza modo di avviarlo: nessuna QA visuale, nemmeno se il brief nomina la pagina (22/12, t177).
  assert.equal(dev.backendOnlyOf(["src/statuspage/page.html"], { scripts: { test: "x" } }, { brief: "ritocca la pagina" }).backendOnly, true);
  assert.equal(dev.backendOnlyOf(["src/statuspage/page.html"], { scripts: { test: "x", dev: "vite" } }, { brief: "x" }).backendOnly, false);
  assert.deepEqual(dev.backendOnlyOf(["src/engine.mjs", "bin/yano.mjs"], { dependencies: { mqtt: "5" } }), { backendOnly: true, evidence: [] });
  const ui = dev.backendOnlyOf(["src/engine.mjs", "app/page.tsx", "src/index.css"], {});
  assert.equal(ui.backendOnly, false);
  assert.deepEqual(ui.evidence, ["app/page.tsx", "src/index.css"]);
  const html = dev.backendOnlyOf(["index.html"], {});
  assert.equal(html.backendOnly, true);
  const htmlDev = dev.backendOnlyOf(["index.html"], { scripts: { start: "node s.mjs" } });
  assert.equal(htmlDev.backendOnly, false);
  assert.deepEqual(htmlDev.evidence, ["index.html"]);
  const next = dev.backendOnlyOf(["src/engine.mjs"], { dependencies: { next: "15" } });
  assert.equal(next.backendOnly, false);
  assert.deepEqual(next.evidence, ["package.json: next"]);
  // Un progetto senza file e senza dipendenze non ha interfaccia: non si inventa niente.
  assert.equal(dev.backendOnlyOf([], {}).backendOnly, true);
});

test("sensitivePaths: le cinque categorie, per token e non per sottostringa", () => {
  const cats = dev.sensitivePaths([
    "src/auth/session.ts",
    "src/secrets.mjs",
    "src/billing/invoice.ts",
    "src/users/profile.ts",
    "src/rbac/policy.ts",
  ]);
  assert.deepEqual(cats, [
    { file: "src/auth/session.ts", category: "autenticazione" },
    { file: "src/secrets.mjs", category: "segreti" },
    { file: "src/billing/invoice.ts", category: "pagamenti" },
    { file: "src/users/profile.ts", category: "dati_personali" },
    { file: "src/rbac/policy.ts", category: "permessi" },
  ]);
  // Token interi: la sottostringa non conta, la documentazione non conta.
  assert.deepEqual(dev.sensitivePaths(["src/author.ts", "src/authors.md", "docs/authorization.md"]), []);
  // I file di segreti e le migrazioni restano controllati anche sotto una cartella di documentazione.
  assert.deepEqual(dev.sensitivePaths(["docs/.env", "migrations/001.sql", "docs/keys/id_rsa"]), [
    { file: "docs/.env", category: "segreti" },
    { file: "migrations/001.sql", category: "dati_personali" },
    { file: "docs/keys/id_rsa", category: "segreti" },
  ]);
});

const diffOf = (file, ...lines) => [
  `diff --git a/${file} b/${file}`,
  `--- a/${file}`,
  `+++ b/${file}`,
  `@@ -1,0 +1,${lines.length} @@`,
  ...lines.map((l) => `+${l}`),
].join("\n");

test("sensitiveDiff: righe aggiunte e rimosse, niente testo, niente documentazione, niente intestazioni", () => {
  const neutral = diffOf("src/handler.ts", "const a = verifyJwt(token);", "const b = passwordHash(pw);");
  assert.deepEqual(dev.sensitiveDiff(neutral), [
    { file: "src/handler.ts", line: 1, category: "autenticazione" },
    { file: "src/handler.ts", line: 2, category: "segreti" },
  ]);
  // Le stesse parole in un .md non contano.
  const md = ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1,0 +1,1 @@", "+verifyJwt e passwordHash: come funzionano"].join("\n");
  assert.deepEqual(dev.sensitiveDiff(md), []);
  // Una riga rimossa sensibile conta come una aggiunta.
  const removed = ["diff --git a/src/api/handler.ts b/src/api/handler.ts", "--- a/src/api/handler.ts", "+++ b/src/api/handler.ts", "@@ -7 +7,0 @@", "-  if (!checkPassword(u, p)) return;", "@@ -1,0 +1,1 @@", "+  return ok();"].join("\n");
  assert.deepEqual(dev.sensitiveDiff(removed), [{ file: "src/api/handler.ts", line: 7, category: "permessi" }].map((f) => (f.category === "permessi" ? { ...f, category: "segreti" } : f)));
  // Le sole intestazioni non producono niente.
  assert.deepEqual(dev.sensitiveDiff(["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/auth.ts", "@@ -1,0 +1,1 @@", "+const x = 1;"].join("\n")), []);
});

test("recipe: sei combinazioni con ruoli, needs, escalateTo e passi latenti", () => {
  const shape = (r) => r.steps.map((s) => s.id);
  const r = (type, backendOnly) => dev.recipe(pb(), { type, backendOnly });

  const veloceUi = r("veloce", false);
  assert.deepEqual(shape(veloceUi), ["plan", "fullstack", "visual", "qa", "scan", "merge"]);
  assert.equal(veloceUi.escalateTo, "qa");
  assert.equal(veloceUi.steps[0].role, "backend", "in veloce il piano lo fa il fullstack");
  assert.equal(veloceUi.steps.at(-1).review, "backend", "il merge lo controlla il fullstack, mai escalateTo");
  assert.deepEqual(veloceUi.latent.map((s) => s.id), ["reviewer", "security"]);

  const veloceBe = r("veloce", true);
  assert.deepEqual(shape(veloceBe), ["plan", "fullstack", "scan", "merge"]);
  assert.equal(veloceBe.escalateTo, "reviewer");
  assert.deepEqual(veloceBe.latent.map((s) => s.id), ["reviewer", "security"], "anche in veloce l'escalation aggiunge i due gate");

  const medioUi = r("medio", false);
  assert.deepEqual(shape(medioUi), ["plan", "backend", "frontend", "visual", "qa", "scan", "merge"]);
  assert.equal(medioUi.escalateTo, "cto");
  assert.equal(medioUi.steps[0].role, "cto");
  assert.equal(medioUi.steps[0].review, "qa");
  assert.deepEqual(medioUi.steps.find((s) => s.id === "merge").needs, ["scan", "qa"]);
  assert.ok(!medioUi.steps.some((s) => s.id === "security"), "security non è attivo in medio");

  const medioBe = r("medio", true);
  assert.deepEqual(shape(medioBe), ["plan", "backend", "scan", "merge"]);
  assert.equal(medioBe.escalateTo, "cto");
  assert.equal(medioBe.steps[1].review, "reviewer");
  assert.deepEqual(medioBe.latent.map((s) => s.id), ["reviewer", "security"]);

  const approUi = r("approfondito", false);
  assert.deepEqual(shape(approUi), ["plan", "backend", "frontend", "visual", "qa", "scan", "security", "merge"]);
  assert.equal(approUi.escalateTo, "cto");
  assert.deepEqual(approUi.latent, [], "in approfondito security c'è già");
  assert.deepEqual(approUi.steps.find((s) => s.id === "merge").needs, ["scan", "qa", "security"]);

  const approBe = r("approfondito", true);
  assert.deepEqual(shape(approBe), ["plan", "backend", "qa", "scan", "security", "merge"]);
  assert.deepEqual(approBe.steps.find((s) => s.id === "qa").needs, ["backend"], "in backend-only il QA prova con script e API");

  // La scansione c'è in ogni ricetta e nessun merge la salta.
  for (const type of dev.TYPES) for (const backendOnly of [true, false]) {
    const one = r(type, backendOnly);
    assert.ok(one.steps.some((s) => s.type === "scan"), `${type}/${backendOnly}: scansione sempre presente`);
    for (const s of one.steps) assert.ok(!(s.needs ?? []).includes("security") || one.steps.some((d) => d.id === "security"));
  }
});

test("recipe non tocca un playbook senza passi di sviluppo", () => {
  const other = { name: "doc", escalateTo: "cto", steps: [{ id: "write", role: "backend" }] };
  assert.equal(dev.recipe(other, { type: "veloce", backendOnly: true }), other);
});

test("potential: unione di attivi e latenti per i modelli", () => {
  const p = dev.potential(pb(), { type: "medio", backendOnly: false });
  const ids = p.steps.map((s) => s.id);
  assert.ok(ids.includes("reviewer") && ids.includes("security"), "i ruoli latenti entrano nello snapshot");
  assert.equal(p.latent, undefined);
  assert.deepEqual(p.steps.find((s) => s.id === "merge").needs, ["scan", "qa"], "il merge resta sui gate attivi");
});

test("escalate: idempotente, aggiorna merge.needs e rifà la scansione se il diff sensibile cambia", () => {
  const playbook = dev.recipe(pb(), { type: "medio", backendOnly: false });
  const { task } = engine.createTask(playbook, { id: "t1", title: "x", description: "y", root: "/r", worktree: "/w", base: "main", port: 3100 });
  task.development = { type: "medio", backendOnly: false, evidence: [], sensitive: false, escalatedAt: null, chosenBy: "utente" };
  // La scansione è già passata: un diff sensibile nuovo la riapre.
  task.steps.scan.status = "done";
  const first = dev.escalate(task, { paths: ["src/auth/session.ts"], diff: "" });
  assert.deepEqual(first.added, ["reviewer", "security"]);
  assert.equal(task.development.sensitive, true);
  assert.ok(task.development.escalatedAt);
  assert.deepEqual(task.playbook.steps.find((s) => s.id === "merge").needs, ["scan", "qa", "reviewer", "security"]);
  assert.equal(task.steps.scan.status, "pending");
  assert.ok(task.steps.security && task.steps.security.status === "pending");
  // Stessa valutazione: il merge in corso non si interrompe.
  task.steps.merge.status = "merging";
  dev.escalate(task, { paths: ["src/auth/session.ts"] });
  assert.equal(task.steps.merge.status, "merging", "nessun cambiamento, nessun reset");
  // Idempotente: la stessa valutazione non aggiunge niente.
  const steps = task.playbook.steps.length;
  const again = dev.escalate(task, { paths: ["src/auth/session.ts"], diff: "" });
  assert.deepEqual(again.added, []);
  assert.equal(task.playbook.steps.length, steps);
  assert.deepEqual(again.locations, [{ file: "src/auth/session.ts", category: "autenticazione" }]);
  // Il diff sensibile è cambiato dopo l'ultima scansione: la scansione torna da rifare e il merge aspetta.
  task.steps.scan.status = "done";
  task.development.scannedKey = task.development.sensitiveKey ?? "";
  task.steps.merge.status = "merging";
  dev.escalate(task, { diff: diffOf("src/api/handler.ts", "const ok = verifyJwt(t);") });
  assert.equal(task.steps.scan.status, "pending");
  assert.equal(task.steps.merge.status, "pending", "valutazione nuova: il merge aspetta");
  // Un diff senza segnali non aggiunge niente.
  const quiet = engine.createTask(dev.recipe(pb(), { type: "veloce", backendOnly: true }), { id: "t2", title: "x", description: "y", worktree: "/w", port: 3110 }).task;
  quiet.development = { type: "veloce", backendOnly: true, evidence: [], sensitive: false, escalatedAt: null, chosenBy: "utente" };
  const none = dev.escalate(quiet, { paths: ["src/handler.ts"], diff: diffOf("src/handler.ts", "const x = 1;") });
  assert.deepEqual(none.added, []);
  assert.equal(quiet.development.sensitive, false);
});

test("escalate non tocca un merge in corso se la valutazione non cambia", () => {
  const { task } = engine.createTask(dev.recipe(pb(), { type: "veloce", backendOnly: true }), { id: "t3", title: "x", description: "y", root: "/r", worktree: "/w", base: "main", port: 3100 });
  task.development = { type: "veloce", backendOnly: true, evidence: [], sensitive: false, escalatedAt: null, chosenBy: "utente" };
  task.steps.merge.status = "merging";
  // Un diff senza segnali non aggiunge gate e non deve interrompere il merge in corso.
  const quiet = dev.escalate(task, { paths: ["src/handler.ts"], diff: diffOf("src/handler.ts", "const x = 1;") });
  assert.deepEqual(quiet.added, []);
  assert.equal(task.steps.merge.status, "merging", "il merge in corso resta in corso");
  // Con un segnale nuovo i gate entrano e il merge aspetta.
  const loud = dev.escalate(task, { paths: ["src/auth/session.ts"] });
  assert.deepEqual(loud.added, ["reviewer", "security"]);
  assert.equal(task.steps.merge.status, "pending");
});

test("sensitiveDiff: nessun testo di riga nei risultati, solo file riga e categoria", () => {
  const secret = ["sk", "finta", "t70"].join("-");
  const diff = diffOf("src/config.ts", `const apiKey = "${secret}";`);
  const found = dev.sensitiveDiff(diff);
  assert.equal(found.length, 1);
  assert.deepEqual(Object.keys(found[0]).sort(), ["category", "file", "line"]);
  assert.ok(!JSON.stringify(found).includes(secret));
});

test("varianti di authn/authz: percorsi e righe non sfuggono all'escalation", () => {
  // Percorsi: la forma abbreviata e i verbi non si perdono.
  assert.deepEqual(dev.sensitivePaths(["src/authz.ts"]), [{ file: "src/authz.ts", category: "permessi" }]);
  assert.deepEqual(dev.sensitivePaths(["src/authn.ts"]), [{ file: "src/authn.ts", category: "autenticazione" }]);
  assert.deepEqual(dev.sensitivePaths(["src/auth/signin.ts"]), [{ file: "src/auth/signin.ts", category: "autenticazione" }]);
  assert.deepEqual(dev.sensitivePaths(["src/signup.ts"]), [{ file: "src/signup.ts", category: "autenticazione" }]);
  assert.deepEqual(dev.sensitivePaths(["src/authenticate.ts"]), [{ file: "src/authenticate.ts", category: "autenticazione" }]);
  // Le stesse parole restano fuori quando sono altro: l'autore non è un permesso, la documentazione non conta.
  assert.deepEqual(dev.sensitivePaths(["src/author.ts", "src/authors.md", "docs/authorization.md"]), []);
  // Righe in un file dal nome neutro: la decisione di accesso è sensibile.
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "if (!isAuthenticated(req)) throw new Error('401');")), [
    { file: "src/api/handler.ts", line: 1, category: "autenticazione" },
  ]);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "if (!isAuthorized(u, d)) throw new Error('403');")), [
    { file: "src/api/handler.ts", line: 1, category: "permessi" },
  ]);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const fn = (authn, authz) => authz.ok(authn);")), [
    { file: "src/api/handler.ts", line: 1, category: "autenticazione" },
  ]);
  // Una riga innocua resta innocua: il dizionario si allarga, non diventa cieco.
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const ok = (author) => author.name;")), []);
});

test("controllo del proprietario (owner/ownerId): il diff non sfugge all'escalation", () => {
  // Riga rimossa in un file dal nome neutro: la decisione di accesso sul proprietario è un permesso.
  const removed = [
    "diff --git a/src/api/handler.ts b/src/api/handler.ts",
    "--- a/src/api/handler.ts",
    "+++ b/src/api/handler.ts",
    // Hunk di sola rimozione, come lo scrive git: la riga tolta è la 11 del file vecchio.
    "@@ -11 +10,0 @@",
    "-  if (req.user.id !== doc.ownerId) throw new Forbidden();",
  ].join("\n");
  assert.deepEqual(dev.sensitiveDiff(removed), [{ file: "src/api/handler.ts", line: 11, category: "permessi" }]);
  // Anche aggiunta (letto dal proprietario) e percorso dedicato.
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/items.ts", "const mine = item.owner === user.id;")), [
    { file: "src/api/items.ts", line: 1, category: "permessi" },
  ]);
  assert.deepEqual(dev.sensitivePaths(["src/owner.ts"]), [{ file: "src/owner.ts", category: "permessi" }]);
  assert.deepEqual(dev.sensitivePaths(["src/owners.ts"]), [{ file: "src/owners.ts", category: "permessi" }]);
  // L'autore non è il proprietario, e la documentazione non conta.
  assert.deepEqual(dev.sensitivePaths(["src/author.ts", "authors.md", "docs/authorization.md"]), []);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const name = author.name;")), []);
});

test("verifica token generica: la rimozione di un controllo non sfugge al gate", () => {
  // PoC della revisione: nessun segnale specifico (verifyToken, non verifyJwt) in un percorso neutro.
  const removed = [
    "diff --git a/src/api/handler.ts b/src/api/handler.ts",
    "--- a/src/api/handler.ts",
    "+++ b/src/api/handler.ts",
    "@@ -11 +10,0 @@",
    "-  const u = await verifyToken(req);",
  ].join("\n");
  assert.deepEqual(dev.sensitiveDiff(removed), [{ file: "src/api/handler.ts", line: 11, category: "autenticazione" }]);
  // Percorso e riga con `token`/`account`: autenticazione, così l'escalation aggiunge reviewer e security.
  assert.deepEqual(dev.sensitivePaths(["src/token.ts"]), [{ file: "src/token.ts", category: "autenticazione" }]);
  assert.deepEqual(dev.sensitivePaths(["src/account/account.ts"]), [{ file: "src/account/account.ts", category: "autenticazione" }]);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const acct = await loadAccount(user);")), [
    { file: "src/api/handler.ts", line: 1, category: "autenticazione" },
  ]);
  // L'autore resta innocuo e la documentazione non conta: nessun falso positivo nuovo.
  assert.deepEqual(dev.sensitivePaths(["src/author.ts", "docs/authorization.md"]), []);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const name = author.name;")), []);
  // La decisione di accesso sul proprietario continua a scattare (nessuna regressione).
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "if (doc.ownerId !== user.id) throw new Error('403');")), [
    { file: "src/api/handler.ts", line: 1, category: "permessi" },
  ]);
});

test("autenticazione generica (getAuth/getSession): il diff non passa il gate", () => {
  // PoC della revisione: hunk coerente di due righe rimosse (10 e 11 del file vecchio).
  const removed = [
    "diff --git a/src/api/handler.ts b/src/api/handler.ts",
    "--- a/src/api/handler.ts",
    "+++ b/src/api/handler.ts",
    "@@ -10,2 +11,0 @@",
    "-  const u = await getAuth(req);",
    "-  if (!u) throw new Unauthorized();",
  ].join("\n");
  assert.deepEqual(dev.sensitiveDiff(removed), [
    { file: "src/api/handler.ts", line: 10, category: "autenticazione" },
    { file: "src/api/handler.ts", line: 11, category: "autenticazione" },
  ]);
  // Anche le forme vicine: sessione e verifica.
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const s = await getSession(req);")), [
    { file: "src/api/handler.ts", line: 1, category: "autenticazione" },
  ]);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const ok = await verifyAuth(t);")), [
    { file: "src/api/handler.ts", line: 1, category: "autenticazione" },
  ]);
  // Nomi innocui restano fuori: niente caccia alle streghe su author/getUser della cache.
  assert.deepEqual(dev.sensitivePaths(["src/author.ts", "docs/authorization.md"]), []);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const name = author.name;")), []);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const cache = get(key);")), []);
});

test("helper di autorizzazione (access/policy/allow): la rimozione non sfugge al gate", () => {
  const removed = [
    "diff --git a/src/api/handler.ts b/src/api/handler.ts",
    "--- a/src/api/handler.ts",
    "+++ b/src/api/handler.ts",
    "@@ -10,4 +11,0 @@",
    "-  if (!userCanAccess(user, doc)) return deny();",
    "-  assertAccess(req, doc);",
    "-  enforcePolicy(ACTIONS.read, doc);",
    "-  return hasAccess(doc);",
  ].join("\n");
  assert.deepEqual(dev.sensitiveDiff(removed), [
    { file: "src/api/handler.ts", line: 10, category: "permessi" },
    { file: "src/api/handler.ts", line: 11, category: "permessi" },
    { file: "src/api/handler.ts", line: 12, category: "permessi" },
    { file: "src/api/handler.ts", line: 13, category: "permessi" },
  ]);
  // Percorso dedicato.
  assert.deepEqual(dev.sensitivePaths(["src/access.ts"]), [{ file: "src/access.ts", category: "permessi" }]);
  // Nomi innocui restano fuori: `can` da solo non è un segnale (troppe righe comuni), `author` nemmeno.
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const canRender = true;")), []);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const name = author.name;")), []);
  assert.deepEqual(dev.sensitivePaths(["src/author.ts", "docs/authorization.md"]), []);
  // Non regressione: autenticazione e proprietario continuano a scattare.
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "const u = await getAuth(req);")), [
    { file: "src/api/handler.ts", line: 1, category: "autenticazione" },
  ]);
  assert.deepEqual(dev.sensitiveDiff(diffOf("src/api/handler.ts", "if (doc.ownerId !== user.id) throw new Error('403');")), [
    { file: "src/api/handler.ts", line: 1, category: "permessi" },
  ]);
});

test("eccezioni del progetto: le parole ignorate non scattano, quelle forti sì, il file stesso è sensibile", async () => {
  const dev = await import("../src/development.mjs");
  const diff = "diff --git a/src/x.mjs b/src/x.mjs\n@@ -1 +1,2 @@\n+const token = usage.tokens;\n+const role = a.role;\n";
  assert.ok(dev.sensitiveDiff(diff).length > 0);
  const ignore = new Set(dev.ignoreListOf(JSON.stringify({ ignora: ["token", "role", "password"] })));
  assert.equal(ignore.has("password"), false, "le parole forti non si ignorano mai");
  assert.deepEqual(dev.sensitiveDiff(diff, ignore), []);
  assert.ok(dev.sensitiveDiff("diff --git a/a.mjs b/a.mjs\n@@ -1 +1 @@\n+const password = x;\n", ignore).length);
  assert.equal(dev.sensitivePaths([dev.IGNORE_FILE], ignore)[0]?.category, "permessi");
  assert.deepEqual(dev.ignoreListOf("non json"), []);
});

test("progetto nuovo e vuoto: il brief con un'interfaccia lo rende non solo backend; con codice decidono i file", async () => {
  const dev = await import("../src/development.mjs");
  assert.equal(dev.backendOnlyOf(["README.md"], undefined, { brief: "pannello web Next.js con dashboard" }).backendOnly, false);
  assert.equal(dev.backendOnlyOf(["README.md"], undefined, { brief: "script che sincronizza due database" }).backendOnly, true);
  assert.equal(dev.backendOnlyOf(["src/a.mjs"], undefined, { brief: "aggiungi una dashboard" }).backendOnly, true, "con codice decidono i file");
});

test("escalate: una scansione già partita (scanning) torna da rifare invece di restare appesa", () => {
  const playbook = dev.recipe(pb(), { type: "medio", backendOnly: false });
  const { task } = engine.createTask(playbook, { id: "t1", title: "x", description: "y", root: "/r", worktree: "/w", base: "main", port: 3100 });
  task.development = { type: "medio", backendOnly: false, evidence: [], sensitive: false, escalatedAt: null, chosenBy: "utente" };
  task.steps.scan.status = "scanning";
  const r = dev.escalate(task, { paths: ["src/auth/session.ts"], diff: "" });
  assert.deepEqual(r.added, ["reviewer", "security"]);
  assert.equal(r.reset, true);
  assert.equal(task.steps.scan.status, "pending", "la scansione non resta in scanning mentre reviewer e security aspettano");
});

test("escalate: node_modules e node_modules.stale-* non contano come diff sensibile", () => {
  const task = { playbook: pb(), steps: {}, development: undefined };
  const r = dev.escalate(task, { paths: ["broker/node_modules.stale-1797879159955/ssh2/lib/protocol/crypto.js", "broker/node_modules/ssh2/lib/auth.js"], diff: "" });
  assert.equal(r.sensitive, false);
  assert.deepEqual(r.locations, []);
});
