// Tipi di sviluppo (contratto v37): veloce, medio, approfondito. Modulo puro, nessun I/O e nessun
// LLM: la ricetta, la forma «solo backend» e il diff sensibile si decidono qui, uguale per tutti.

export const TYPES = ["veloce", "medio", "approfondito"];
export const DEFAULT_TYPE = "medio";
export const DEV_STEPS = ["fullstack", "backend", "frontend"];

/** Tipo assente → `medio` (predefinito); valore ignoto → errore, il task non nasce. */
export function normalizeType(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_TYPE;
  if (typeof value !== "string" || !TYPES.includes(value)) throw new Error(`tipo di sviluppo non valido: ${value} (veloce, medio, approfondito)`);
  return value;
}

export const chosenByOf = (value) => (value === undefined || value === null || value === "" ? "predefinito" : "utente");

// --- «solo backend», deciso dai file del progetto ---
// Lo stesso regex della QA visuale: se vale per una pagina, vale anche qui.
const UI_FILE = [/^(app|pages|src)\/.+\.(tsx|jsx|vue|svelte|astro|html)$/, /\.(css|scss|sass|less)$/, /^public\//];
const UI_DEPS = ["react", "react-dom", "next", "vue", "nuxt", "svelte", "@sveltejs/kit", "astro", "vite", "@angular/core", "solid-js", "preact"];

// Progetto nuovo (nessun file di codice): i file non dicono niente, decide il brief dell'utente.
const UI_BRIEF = /\b(gui|interfacc[ia]a|pagin[ae]|schermat[ae]|dashboard|frontend|front-end|next\.?js|react|shadcn|pannello web|sito web|app web|web app)\b/i;
const CODE_FILE = /\.(m?[jt]sx?|cjs|py|go|rs|rb|php|java|kt|swift|vue|svelte)$/i;
export function backendOnlyOf(files = [], pkg, { brief = "" } = {}) {
  if (!files.some((f) => CODE_FILE.test(String(f))) && !pkg && UI_BRIEF.test(String(brief))) return { backendOnly: false, evidence: ["brief: progetto nuovo con interfaccia"] };
  const evidence = [];
  for (const raw of files) {
    const file = String(raw).replace(/^\.\//, "").replace(/\\/g, "/");
    // I materiali delle skill degli agenti (esempi, CSS di riferimento) non sono l'interfaccia del prodotto.
    if (/(^|\/)skills\//.test(file)) continue;
    if (/^[^/]+\.html$/.test(file) || UI_FILE.some((re) => re.test(file))) evidence.push(file);
  }
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  for (const d of UI_DEPS) if (deps[d]) evidence.push(`package.json: ${d}`);
  // Progetto node con script ma senza dev/start, senza dipendenze UI e brief senza interfaccia: i file
  // html/css trovati (es. la pagina di stato del motore) non sono un'app avviabile, la QA visuale
  // bloccherebbe il task con «nessun comando di avvio» senza poter mai partire.
  // Regola ferma (22/12): la QA visuale parte solo se l'app si può avviare davvero, cioè dipendenze UI o script
  // dev/start. File html/css da soli (pagina di stato, documenti) o un brief che nomina una «pagina» non bastano:
  // il passo visivo si bloccava con «nessun comando di avvio» e costava tempo e soldi per niente (t177).
  const scripts = pkg?.scripts ?? {};
  const startable = !!scripts.dev || !!scripts.start || UI_DEPS.some((x) => deps[x]);
  // I componenti (tsx, jsx, vue, svelte, astro) sono interfaccia di per sé; html/css/public no, se non c'è come avviarli.
  const component = evidence.some((f) => /\.(tsx|jsx|vue|svelte|astro)$/.test(f));
  if (!startable && !component) return { backendOnly: true, evidence: [] };
  return { backendOnly: evidence.length === 0, evidence: evidence.slice(0, 5) };
}

// --- diff sensibile: autenticazione, segreti, pagamenti, dati personali, permessi ---
const PATH_TOKENS = {
  auth: "autenticazione", authn: "autenticazione", authenticated: "autenticazione", login: "autenticazione", logout: "autenticazione", signin: "autenticazione", signup: "autenticazione", authenticate: "autenticazione", session: "autenticazione", oauth: "autenticazione", oidc: "autenticazione", saml: "autenticazione", jwt: "autenticazione",
  token: "autenticazione", account: "autenticazione", password: "segreti", passwd: "segreti", secret: "segreti", secrets: "segreti", credential: "segreti", credentials: "segreti", crypto: "segreti", apikey: "segreti",
  access: "permessi", allow: "permessi", payment: "pagamenti", payments: "pagamenti", billing: "pagamenti", invoice: "pagamenti", checkout: "pagamenti", stripe: "pagamenti", paypal: "pagamenti", wallet: "pagamenti", refund: "pagamenti",
  authz: "permessi", authorized: "permessi", owner: "permessi", owners: "permessi", permission: "permessi", permissions: "permessi", permessi: "permessi", role: "permessi", roles: "permessi", rbac: "permessi", acl: "permessi", policy: "permessi", policies: "permessi", admin: "permessi", authorization: "permessi", authorize: "permessi", tenant: "permessi", tenants: "permessi",
  user: "dati_personali", users: "dati_personali", profile: "dati_personali", profiles: "dati_personali", customer: "dati_personali", customers: "dati_personali", privacy: "dati_personali", gdpr: "dati_personali", consent: "dati_personali", personal: "dati_personali", anagrafica: "dati_personali",
};
const LINE_TOKENS = {
  token: "autenticazione", account: "autenticazione", password: "segreti", passwd: "segreti", bcrypt: "segreti", argon2: "segreti", private_key: "segreti", api_key: "segreti", access_token: "segreti", refresh_token: "segreti", secret: "segreti",
  auth: "autenticazione", session: "autenticazione", unauthorized: "autenticazione", jwt: "autenticazione", jose: "autenticazione", oauth: "autenticazione", oidc: "autenticazione", saml: "autenticazione", csrf: "autenticazione", authenticate: "autenticazione", authentication: "autenticazione", authenticated: "autenticazione", authn: "autenticazione", signin: "autenticazione", signup: "autenticazione", login: "autenticazione",
  payment: "pagamenti", charge: "pagamenti", refund: "pagamenti", invoice: "pagamenti", checkout: "pagamenti", stripe: "pagamenti", paypal: "pagamenti", paddle: "pagamenti",
  email: "dati_personali", phone: "dati_personali", tax_id: "dati_personali", iban: "dati_personali", ssn: "dati_personali", birth: "dati_personali", gdpr: "dati_personali", consent: "dati_personali",
  authorization: "permessi", authorize: "permessi", authorized: "permessi", authz: "permessi", forbidden: "permessi", owner: "permessi", access: "permessi", allow: "permessi", policy: "permessi", policies: "permessi", role: "permessi", permission: "permessi", rbac: "permessi", acl: "permessi", is_admin: "permessi", tenant: "permessi",
};
const DOC = /\.(md|mdx|rst|txt|adoc)$/i;
const SECRET_FILE = /^(\.env(\..*)?|secrets\..*|credentials\..*|id_rsa.*|.*\.(pem|key))$/i;
const MIGRATIONS = /^(migrations|migrate)\//;

// Token di un testo: separatori e camelCase, minuscolo. `verifyJwt` → verify, jwt; `author` → author.
export const tokens = (text) => String(text)
  .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  .split(/[^A-Za-z0-9]+/)
  .filter(Boolean)
  .map((t) => t.toLowerCase());

/** Categoria di un percorso, per token e per forma del nome. Niente altro esce da qui. */
// Il file delle eccezioni del progetto: chi lo tocca è sempre sensibile (non si allarga da solo il perimetro).
export const IGNORE_FILE = ".yano-sensitive.json";

export function sensitivePaths(paths = [], ignore = new Set()) {
  const out = [];
  const seen = new Set();
  for (const raw of paths) {
    const file = String(raw).replace(/^\.\//, "").replace(/\\/g, "/");
    const base = file.split("/").pop();
    const category = file === IGNORE_FILE ? "permessi"
      : SECRET_FILE.test(base) ? "segreti"
      : MIGRATIONS.test(file) ? "dati_personali"
      : DOC.test(base) ? null // la documentazione si nomina, non si esegue
      : tokens(file).filter((t) => !ignore.has(t)).map((t) => PATH_TOKENS[t]).find(Boolean) ?? null;
    if (!category || seen.has(file)) continue;
    seen.add(file);
    out.push({ file, category });
  }
  return out;
}

const categoryOfLine = (line, ignore = new Set()) => {
  const list = tokens(line);
  for (const [i, t] of list.entries()) {
    if (LINE_TOKENS[t] && !ignore.has(t)) return LINE_TOKENS[t];
    const pair = `${t}_${list[i + 1] ?? ""}`;
    if (LINE_TOKENS[pair]) return LINE_TOKENS[pair];
  }
  return null;
};

/**
 * Righe aggiunte e rimosse di un diff unificato (`git diff -U0`): file, numero di riga e categoria.
 * Le intestazioni `+++`/`---` non sono righe, i file di documentazione non si leggono.
 */
export function sensitiveDiff(diff = "", ignore = new Set()) {
  const out = [];
  let file = null;
  let oldLine = 0;
  let newLine = 0;
  for (const line of String(diff).split("\n")) {
    const head = /^diff --git a\/(.+?) b\//.exec(line);
    if (head) {
      file = head[1];
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      continue;
    }
    if (!file || line.startsWith("+++ ") || line.startsWith("--- ") || /^\\/.test(line)) continue;
    const added = line.startsWith("+");
    if (!added && !line.startsWith("-")) continue;
    const body = line.slice(1);
    const at = added ? newLine++ : oldLine++;
    if (!body.trim() || DOC.test(file.split("/").pop())) continue;
    const category = categoryOfLine(body, ignore);
    if (category) out.push({ file, line: at, category });
  }
  return out;
}

// --- ricette: chi lavora, chi controlla (contratto v37, C) ---
const isDev = (playbook) => !!playbook?.steps?.some((s) => s.id === "backend" || s.id === "frontend");
// Un playbook a ricette ha i passi che il motore sa comporre: piano, un passo di sviluppo, scansione e
// merge. Un playbook di un altro team che ne tocca solo uno non è una ricetta.
const isRecipe = (playbook) => isDev(playbook) && ["plan", "scan", "merge"].every((id) => playbook.steps.some((s) => s.id === id));
// Un fix si restringe ai passi di sviluppo attivi, ma non si inventa: ciò che il playbook dichiara
// resta dichiarato (una correzione sbagliata la vede il controllo delle regole).
const fixesOf = (step, dev) => [...new Set((step.fixes ?? []).flatMap((f) => {
  if (!DEV_STEPS.includes(f) || dev.includes(f)) return [f];
  // In veloce il passo unico `fullstack` fa il lavoro di backend e frontend.
  return dev.includes("fullstack") ? ["fullstack"] : [];
}))];
const FULLSTACK_GOAL = "Fai tu tutto il lavoro di questo passo, backend e interfaccia insieme: implementa in TDD secondo il piano (un test che fallisce, il codice minimo, ripulisci). Se il task ha un'interfaccia, seguila con la skill di design; se non ne ha, resta sul codice server. Esegui solo i test dei file che tocchi (la suite intera la esegue il motore).";
const REVIEWER_GATE = {
  id: "reviewer", title: "revisione", limitMin: 15, role: "reviewer", kind: "gate", needs: ["scan"],
  goal: "Controlla il diff del task: difetti riproducibili, criteri mancati, codice non richiesto. Non correggere il codice. Vale il rapporto del motore sul commit corrente: non rilanciare la suite.",
};

/**
 * Playbook materializzato: solo i passi della ricetta, con `needs`, `escalateTo` e review aggiornati.
 * Con `latent: true` i gate dell'escalation restano nell'elenco (servono ai modelli), spenti.
 */
export function recipe(playbook, { type = DEFAULT_TYPE, backendOnly = false, latent = false } = {}) {
  if (!isRecipe(playbook)) return playbook;
  const b = Object.fromEntries(playbook.steps.map((s) => [s.id, s]));
  const checker = backendOnly || type === "approfondito" ? "reviewer" : "qa";
  // Solo i passi che il playbook dichiara: un template assente non si inventa.
  const steps = [{ ...b.plan, role: type === "veloce" ? "backend" : "cto", review: checker }];
  if (type === "veloce") steps.push({ ...b.backend, id: "fullstack", title: "sviluppo", optional: false, allowSkip: false, role: "backend", review: checker, goal: FULLSTACK_GOAL });
  // L'ordine è quello dichiarato dal playbook: i messaggi del motore (ruoli riesumabili, priorità di
  // incarico) non cambiano con la ricetta.
  else for (const d of playbook.steps) {
    if (d.id === "backend" || (d.id === "frontend" && !backendOnly)) steps.push({ ...d, review: checker });
  }
  const dev = steps.map((s) => s.id).filter((id) => DEV_STEPS.includes(id));
  if (!backendOnly && b.visual) steps.push({ ...b.visual, needs: [...dev] });
  if ((!backendOnly || type === "approfondito") && b.qa) steps.push({ ...b.qa, needs: [...dev, ...(backendOnly ? [] : ["visual"])], fixes: fixesOf(b.qa, dev) });
  steps.push({ ...b.scan, needs: [...dev], fixes: fixesOf(b.scan, dev) });
  const security = b.security ? { ...b.security, needs: ["scan"], fixes: fixesOf(b.security, dev) } : null;
  if (type === "approfondito" && security) steps.push(security);
  const gates = steps.filter((s) => s.kind === "gate").map((s) => s.id);
  // Il merge non parte mai senza la scansione (contratto v37, I.7).
  steps.push({ ...b.merge, needs: ["scan", ...gates], review: type === "veloce" ? "backend" : checker });
  const unavailable = type === "approfondito" ? [] : [REVIEWER_GATE, security].filter(Boolean);
  const latents = unavailable.filter((s) => !steps.some((d) => d.id === s.id)).map((s) => ({ ...s, fixes: s.fixes ? fixesOf(s, dev) : [...dev] }));
  const out = { ...playbook, escalateTo: type === "veloce" ? checker : "cto", steps: latent ? [...steps, ...latents] : steps };
  if (!latent) out.latent = latents;
  return out;
}

/** Unione attivi + latenti: è il playbook su cui si risolvono e si congelano i modelli. */
export const potential = (playbook, development = {}) =>
  recipe(playbook, { type: development.type ?? DEFAULT_TYPE, backendOnly: !!development.backendOnly, latent: true });

export const developmentOf = (task) => (task.development ??= { type: DEFAULT_TYPE, backendOnly: false, evidence: [], sensitive: false, escalatedAt: null, chosenBy: "predefinito" });

// I gate dell'escalation si aggiungono una volta sola, prima del merge.
function addGates(task) {
  const pb = task.playbook;
  const merge = pb.steps.find((s) => s.type === "merge");
  const dev = pb.steps.filter((s) => DEV_STEPS.includes(s.id)).map((s) => s.id);
  const added = [];
  for (const tpl of pb.latent ?? []) {
    if (pb.steps.some((s) => s.id === tpl.id)) continue;
    const def = { ...tpl, fixes: tpl.fixes ? fixesOf(tpl, dev) : [...dev] };
    const at = merge ? pb.steps.indexOf(merge) : pb.steps.length;
    pb.steps.splice(at, 0, def);
    task.steps[def.id] = { status: "pending", round: 0, escalations: 0, feedback: [], summary: "", files: [], authorModels: [], advisorModels: [] };
    if (merge) merge.needs = [...new Set([...(merge.needs ?? []), def.id])];
    added.push(def.id);
  }
  return added;
}

const stepOf = (task, type) => task.playbook.steps.find((s) => s.type === type);
const keyOf = (found) => found.map((f) => `${f.file}|${f.line ?? ""}|${f.category}`).sort().join("\n");

/**
 * Valuta percorsi e diff. Deterministico e idempotente: la stessa valutazione non aggiunge niente.
 * Con un diff sensibile nuovo rispetto all'ultima scansione, la scansione si rifà (contratto v37, D).
 */
export function escalate(task, { paths = [], diff = "", ignore = [] } = {}) {
  const dev = developmentOf(task);
  const skip = new Set(ignore);
  // Le dipendenze (node_modules e le copie messe da parte node_modules.stale-*) non sono diff del task: gonfiavano lo stato di centinaia di KB.
  const vendored = (f) => /(^|\/)node_modules(\.stale-[^/]*)?\//.test(String(f.file));
  const found = [...sensitivePaths(paths, skip), ...sensitiveDiff(diff, skip)].filter((f) => !vendored(f));
  const key = keyOf(found);
  const added = found.length ? addGates(task) : [];
  if (found.length) {
    dev.sensitive = true;
    dev.escalatedAt ??= new Date().toISOString();
    dev.locations = found.slice(0, 20);
  }
  const changed = key !== (dev.scannedKey ?? "");
  dev.sensitiveKey = key;
  const scan = stepOf(task, "scan");
  let reset = false;
  const scanState = scan ? task.steps[scan.id]?.status : null;
  // Una scansione già partita ("scanning") mentre entrano reviewer e security va rifatta una volta sola
  // (solo quando i gate sono appena stati aggiunti): altrimenti resta appesa e i gate aspettano per sempre.
  if (scan && ((changed && scanState === "done") || (added.length && scanState === "scanning"))) {
    task.steps[scan.id].status = "pending";
    reset = true;
  }
  // Il merge si rimette in coda solo se la valutazione è cambiata: senza segnali non si tocca un
  // merge già in corso (altrimenti `merged()` risponderebbe "nessun merge in corso" e resterebbe appeso).
  const merge = stepOf(task, "merge");
  if ((added.length || reset) && merge && task.steps[merge.id]?.status === "merging") task.steps[merge.id].status = "pending";
  return { ok: true, added, reset, sensitive: !!dev.sensitive, locations: dev.locations ?? [], effects: [] };
}

/** Le parole che in questo progetto non indicano zone sensibili ({"ignora": ["token", ...]}). Solo minuscole, mai le parole forti. */
const NEVER_IGNORE = new Set(["password", "passwd", "secret", "secrets", "credential", "credentials", "private_key", "api_key", "jwt", "oauth", "bcrypt", "argon2", "stripe", "paypal", "iban", "ssn", "payment", "payments"]);
export function ignoreListOf(text) {
  try {
    const list = JSON.parse(text)?.ignora;
    return Array.isArray(list) ? [...new Set(list.map((t) => String(t).toLowerCase()).filter((t) => /^[a-z0-9_]+$/.test(t) && !NEVER_IGNORE.has(t)))] : [];
  } catch {
    return [];
  }
}
