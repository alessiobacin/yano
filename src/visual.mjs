// QA visuale obbligatoria a misure: controlli deterministici (console, overflow, scorrimento
// orizzontale, axe, aree toccabili) su ogni misura, screenshot e poche domande a un modello di
// visione. Desktop prima, poi telefono e tablet in emulazione touch, solo se il desktop passa.
// La esegue il motore, non un agente. Rapporto deterministico.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { askOne, loadModels, llmTarget, toPixels } from "./visual/ask.mjs";
import { newSession, startApp, waitForApp, axeFile } from "./visual/checks.mjs";
import { MEASURES, SAMPLE, measuresFor, scopeFromPlan } from "./visual/measures.mjs";
import { readFeatures, flowCode, covered, goalsOf, flowsOf } from "./visual/features.mjs";
import { runGoal, celerisClient, celerisTarget, findingText } from "./visual/s1.mjs";

const MAX_LABELS = 6;
const CHECKS = ["console", "overflow", "hscroll", "axe", "tapTargets"];
const QUOTED = /«([^»]{1,60})»|"([^"]{1,60})"|'([^']{1,60})'|`([^`]{1,60})`|“([^”]{1,60})”/g;

// Etichette da provare: le porzioni fra virgolette nei criteri di accettazione del piano.
export function extractLabels(plan) {
  const text = String(plan ?? "");
  const at = text.search(/criteri di accettazione/i);
  const body = at >= 0 ? text.slice(at) : text;
  const labels = [];
  for (const m of body.matchAll(QUOTED)) {
    const label = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "").trim();
    if (label && !labels.includes(label)) labels.push(label);
    if (labels.length >= MAX_LABELS) break;
  }
  return labels;
}

// Domande al modello: si prova il primo modello, poi i successivi. Ogni tentativo è una chiamata.
async function askProbes({ labels, models, base, key, timeoutMs, remaining, image, fetch }) {
  const results = [];
  const used = [];
  const errors = [];
  let calls = 0;
  for (const label of labels) {
    if (calls >= remaining) break;
    let answer;
    let model;
    let coords;
    for (const m of models) {
      if (calls >= remaining) break;
      calls++;
      try {
        answer = await askOne({ base, key, model: m, image, question: `Dove clicco per «${label}»? Coordinate 0-1000.`, timeoutMs, fetch });
        model = m.id;
        coords = m.coords;
        if (!used.includes(m.id)) used.push(m.id);
        break;
      } catch (err) {
        errors.push(`${m.id}: ${err.message}`);
      }
    }
    results.push({ label, answer, model, coords });
  }
  return { results, calls, used, errors };
}

const scopeText = (scope) => (scope === "desktop" ? "solo desktop" : scope === "mobile" ? "solo mobile" : "completo (desktop + telefono e tablet)");
const statusText = (status) => (status === "ok" ? "superata" : status === "partial" ? "parziale" : status === "unavailable" ? "NON ESEGUITA" : status);

// Righe del rapporto: una tabella per misura, le non provate, l'emulazione dichiarata.
const lines = (report) => {
  const measures = report.measures ?? [];
  const required = measures.filter((m) => m.status !== "not_required");
  const passed = required.filter((m) => m.status === "passed").length;
  const untried = measures.filter((m) => m.status === "not_run" || m.status === "not_required");
  return [
    `QA visuale ${statusText(report.status)}: ${passed}/${required.length} misure superate, ${report.findings.length} rilievi`,
    `Ambito: ${scopeText(report.scope)}${report.recheck ? "; riesame dopo correzioni: tutte le misure desktop rieseguite" : ""}`,
    ``,
    `| misura | fase | input | esito | screenshot |`,
    `|---|---|---|---|---|`,
    ...measures.map((m) => `| ${m.id} | ${m.phase} | ${m.input} | ${m.status} | ${m.screenshot ?? "—"} |`),
    ...(untried.length ? [``, `Non provate (una misura non provata non è superata):`, ...untried.map((m) => `- ${m.id}: ${m.reason ?? m.status}`)] : []),
    ``,
    `Emulazione Chromium${report.emulation ? " (telefono e tablet con open --mobile: touch e hover:none)" : ""}: è un'emulazione, non un dispositivo reale. WebKit/Safari non è provato.`,
    `Modelli: ${report.models.join(", ") || "nessuno"}; chiamate: ${report.calls}`,
    ...report.findings.slice(0, 10).map((f) => `- ${f.id}${f.measure ? ` (${f.measure})` : ""}: ${f.text}`),
    ...((report.goals ?? []).length ? [``, `Obiettivi (utente sintetico Celeris): ${report.goals.map((g) => `${g.id}=${g.verdict}${g.via ? ` (${g.via})` : ""}`).join(", ")}`] : []),
    ...(report.advisories ?? []).map((x) => `- avviso di usabilità: ${x.text}`),
    ...report.errors.map((e) => `! ${e}`),
  ];
};
export const summaryLines = lines;

export function writeVisual(dir, report, name = "report") {
  const outDir = path.join(dir, ".yano", "visual");
  fs.mkdirSync(outDir, { recursive: true });
  const json = path.join(outDir, name === "report" ? "report.json" : `${name}.json`);
  const md = path.join(outDir, name === "report" ? "report.md" : `${name}.md`);
  fs.writeFileSync(json, JSON.stringify(report, null, 2) + "\n");
  fs.writeFileSync(md, lines(report).join("\n") + "\n");
  return { report: json, summary: md };
}

const inside = (px, py, r) => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;

export async function runVisual({ dir, port, plan = "", remaining = 16, recheck = false, app: declared = null, learned = {}, deps = {} } = {}) {
  const env = deps.env ?? process.env;
  const models = deps.models ?? loadModels();
  const timeoutMs = deps.timeoutMs ?? models.timeoutMs;
  const budget = Math.min(remaining, deps.maxCalls ?? models.maxCalls);
  const url = `http://127.0.0.1:${port}/`;
  const shotsDir = path.join(dir, ".yano", "visual", "shots");
  const scope = scopeFromPlan(plan);
  const required = measuresFor(scope);
  const errors = [];
  const entry = (m) => ({ id: m.id, phase: m.phase, size: m.size, input: m.input, status: "not_run", checks: {}, screenshot: null, probes: 0 });
  const report = {
    version: 2, status: "ok", url, scope, recheck: !!recheck, engines: ["chromium"], emulation: true,
    measures: MEASURES.map((m) => entry(m)),
    notTried: [],
    checks: CHECKS.map((name) => ({ name, status: "ok", found: 0 })),
    findings: [], probes: [], models: [], calls: 0, screenshots: [], errors,
  };
  const byId = new Map(report.measures.map((m) => [m.id, m]));
  const add = (finding) => report.findings.push({ id: `f${report.findings.length + 1}`, ...finding });
  const axe = deps.axePath ?? axeFile(env);
  const notTried = (id, reason) => report.notTried.push({ id, reason });

  // Fuori dall'ambito dichiarato dal piano: mai contate come superate, mai eseguite.
  for (const m of MEASURES) {
    if (required.some((r) => r.id === m.id)) continue;
    Object.assign(byId.get(m.id), { status: "not_required", reason: `fuori dall'ambito dichiarato dal piano (${scope})` });
    notTried(m.id, `fuori dall'ambito dichiarato dal piano (${scope})`);
  }

  // Solo un'app nostrana e un ambiente di sviluppo: gli endpoint gratuiti registrano i contenuti.
  const local = /^http:\/\/(127\.0\.0\.1|localhost):/.test(url);
  const canSend = local && env.NODE_ENV !== "production" && env.YANO_VISUAL !== "off";
  const unavailable = (reason) => ({ ...report, status: "unavailable", errors: [...errors, reason] });

  // I controlli deterministici di una misura: la finestra è a quella misura, poi screenshot chiaro.
  const check = async (m, session) => {
    const e = byId.get(m.id);
    const tapsMin = m.input === "touch" ? 44 : 24;
    const consoleErrors = await session.page.consoleErrors();
    const overflow = await session.page.overflow(m);
    const hscroll = await session.page.hscroll(m);
    const taps = await session.page.tapTargets(m, tapsMin);
    const axeResult = await session.page.axe(m, axe);
    e.checks = { console: consoleErrors, overflow: overflow.length, hscroll: hscroll ? 1 : 0, axe: axeResult.violations.length, tapTargets: taps.length };
    e.screenshot = session.shots(shotsDir, [m])[0] ?? null;
    if (e.screenshot) report.screenshots.push(e.screenshot);
    const before = report.findings.length;
    if (consoleErrors) add({ measure: m.id, kind: "dom", check: "console", text: `${consoleErrors} errori JavaScript in console` });
    for (const o of overflow) add({ measure: m.id, kind: "dom", check: "overflow", text: `elemento più largo della finestra (${m.size}): ${o.selector}` });
    if (hscroll) add({ measure: m.id, kind: "dom", check: "hscroll", text: `scorrimento orizzontale (${m.size}): la pagina è più larga della finestra` });
    for (const v of axeResult.violations) add({ measure: m.id, kind: "dom", check: "axe", text: `violazione ${v.rule} (${v.impact}) (${m.size}): ${v.selector}` });
    for (const t of taps) add({ measure: m.id, kind: "dom", check: "tapTargets", text: `area toccabile ${t.w}×${t.h} sotto ${tapsMin} px (${m.size}): ${t.selector}` });
    if (axeResult.status !== "ok") {
      e.status = "not_run";
      e.reason = axeResult.status === "failed" ? `axe non eseguibile sulla pagina (${m.size}): ${axeResult.error ?? "errore"}` : `axe-core non trovato: controllo non eseguito (${m.size})`;
      notTried(m.id, e.reason);
      errors.push(axeResult.status === "failed" ? "axe: non eseguibile sulla pagina (es. CSP)" : "axe: axe-core non trovato");
    } else {
      e.status = report.findings.length > before ? "failed" : "passed";
    }
  };

  const sessions = [];
  const open = (mobile) => {
    const s = (deps.session ?? newSession)(url, { cwd: shotsDir, mobile });
    sessions.push(s);
    return s;
  };
  const sessionOf = (phase) => (phase === "mobile" ? mobileSession : desktopSession);
  // L'app non parte: ogni misura richiesta dice perché non è stata provata.
  const appFailed = (reason) => {
    for (const m of required) {
      Object.assign(byId.get(m.id), { status: "not_run", reason: "app non avviata" });
      notTried(m.id, "app non avviata");
    }
    return { ...report, status: "failed", errors: [...errors, reason] };
  };

  let desktopSession = null;
  let mobileSession = null;
  let app;
  try {
    // Comando dichiarato nel task (validato pure nel runner) o ripiego sugli script npm.
    app = (deps.launch ?? startApp)(dir, port, { argv: declared ?? undefined, env });
  } catch (err) {
    return appFailed(`app non avviata: ${err.message}`);
  }
  try {
    if (!(await (deps.waitReady ?? waitForApp)(url, deps.readyMs ?? 60_000))) {
      return appFailed("app non avviata: nessuna risposta HTTP 200 (log: .yano/visual/app.log)");
    }
    // Fase 1: desktop, con la finestra normale.
    let desktopOk = true;
    if (required.some((m) => m.phase === "desktop")) {
      desktopSession = open(false);
      for (const m of required.filter((x) => x.phase === "desktop")) await check(m, desktopSession);
      desktopOk = required.filter((x) => x.phase === "desktop").every((m) => byId.get(m.id).status === "passed");
    }
    // Fase 2: telefono e tablet in emulazione touch, solo quando tutto il desktop è passato.
    if (required.some((m) => m.phase === "mobile")) {
      if (!desktopOk) {
        for (const m of required.filter((x) => x.phase === "mobile")) {
          Object.assign(byId.get(m.id), { status: "not_run", reason: "desktop non superato" });
          notTried(m.id, "desktop non superato");
        }
      } else {
        mobileSession = open(true);
        for (const m of required.filter((x) => x.phase === "mobile")) await check(m, mobileSession);
      }
    }

    // Feature map: ogni funzione dichiarata si usa come un utente, senza modelli (gratis, ripetibile).
    const fm = readFeatures(dir);
    report.features = [];
    if (fm.error) { errors.push(fm.error); add({ measure: SAMPLE.desktop, kind: "feature", text: fm.error }); }
    if (flowsOf(fm.features).length && desktopSession?.page?.flow) {
      for (const f of flowsOf(fm.features)) {
        let r;
        try { r = await desktopSession.page.flow(flowCode(f, url)); } catch (err) { r = { ok: false, error: err.message }; }
        report.features.push({ id: f.id, title: f.title, ok: !!r?.ok, ...(r?.ok ? {} : { error: r?.error ?? "nessuna risposta" }) });
        if (!r?.ok) add({ measure: SAMPLE.desktop, kind: "feature", feature: f.id, text: `funzione «${f.title}» non funziona: ${r?.error ?? "nessuna risposta"}` });
      }
    }
    const featuresOk = report.features.length > 0 && report.features.every((f) => f.ok);
    const coveredLabels = new Set(featuresOk ? covered(flowsOf(fm.features), extractLabels(plan)) : []);

    // Obiettivi: un utente sintetico (Celeris) cerca la strada; l'oracolo è l'expect della feature.
    // Il testo della pagina esce verso Celeris solo alle stesse condizioni degli screenshot.
    report.goals = [];
    report.advisories = [];
    const goals = goalsOf(fm.features);
    if (goals.length && desktopSession?.page?.flow) {
      const target = canSend ? (deps.celerisTarget !== undefined ? deps.celerisTarget : await celerisTarget(env)) : null;
      const decide = deps.decide ?? (target ? celerisClient({ ...target, fetch: deps.fetch }) : null);
      const run = (snippet) => desktopSession.page.flow(snippet);
      for (const g of goals) {
        const prev = learned?.[g.id];
        const known = prev && prev.goal === g.goal && prev.start === (g.start ?? null) ? prev.keys : null;
        let r;
        try { r = await runGoal({ run, feature: g, url, decide, known }); } catch (err) { r = { id: g.id, title: g.title, goal: g.goal, verdict: "not_run", reason: err.message }; }
        report.goals.push({ ...r, start: g.start ?? null });
        if (r.verdict === "failed") add({ measure: SAMPLE.desktop, kind: "goal", feature: g.id, text: findingText(r) });
        else if (r.verdict === "usability") report.advisories.push({ kind: "usability", feature: g.id, text: findingText(r) });
        else if (r.verdict === "not_run") notTried(SAMPLE.desktop, `obiettivo «${g.title}» non provato: ${r.reason}`);
      }
    }

    // Aggregato per compatibilità: somma dei controlli su tutte le misure eseguite.
    for (const c of report.checks) {
      c.found = report.measures.reduce((n, m) => n + (m.checks[c.name] ?? 0), 0);
      if (c.name === "axe" && report.measures.some((m) => m.checks.axe === undefined && m.status !== "not_required")) c.status = "missing";
      if (c.name === "axe" && report.errors.some((e) => /axe/.test(e))) c.status = "missing";
    }

    if (!canSend) return unavailable("screenshot non inviati: ambiente non di sviluppo o URL non locale");
    if (budget <= 0) return unavailable("tetto di chiamate raggiunto");
    report.screenshots = [...new Set(report.screenshots)];

    // Fase 3, modello di visione: un campione, più al massimo due misure con rilievi.
    const sampleId = scope === "mobile" ? SAMPLE.mobile : SAMPLE.desktop;
    const vision = [];
    // Se la feature map passa e copre tutte le etichette del piano, il campione non serve al modello.
    const uncovered = extractLabels(plan).filter((l) => !coveredLabels.has(l));
    const skipSample = featuresOk && uncovered.length === 0 && byId.get(sampleId).status === "passed";
    if (skipSample) notTried(sampleId, "modello di visione non chiamato: la feature map copre tutte le etichette del piano ed è passata");
    if (!skipSample && (byId.get(sampleId).status === "passed" || byId.get(sampleId).status === "failed")) vision.push({ id: sampleId, negatives: true });
    for (const m of report.measures.filter((x) => x.status === "failed" && x.id !== sampleId).slice(0, 2)) vision.push({ id: m.id, negatives: false });

    let partial = false;
    const target = (deps.target ?? llmTarget)(env);
    for (const task of vision) {
      const image = path.join(shotsDir, `${task.id}-light.png`);
      if (!fs.existsSync(image)) { partial = true; notTried(task.id, "screenshot non disponibile"); continue; }
      const session = sessionOf(MEASURES.find((m) => m.id === task.id).phase);
      session.page.resize(MEASURES.find((m) => m.id === task.id).width, MEASURES.find((m) => m.id === task.id).height);
      const resolved = [];
      for (const label of extractLabels(plan)) if (!coveredLabels.has(label)) resolved.push({ label, ...(await session.page.labelRect(label)) });
      if (task.negatives) {
        const absent = resolved.filter((r) => !r.present).length;
        for (let i = absent; i < 2; i++) resolved.push({ label: `zzz-controllo-assente-${i + 1}`, present: false });
      }
      if (!resolved.length) continue;
      const left = Math.min(budget - report.calls, 16);
      if (left <= 0) { partial = true; notTried(task.id, "tetto di chiamate raggiunto"); continue; }
      const asked = await (deps.ask ?? askProbes)({ labels: resolved.map((r) => r.label), models: models.models, base: target.base, key: target.key, timeoutMs, remaining: left, image: fs.readFileSync(image).toString("base64"), fetch: deps.fetch ?? globalThis.fetch });
      report.calls += asked.calls;
      for (const m of asked.used) if (!report.models.includes(m)) report.models.push(m);
      report.errors.push(...asked.errors);
      if (!asked.used.length) return unavailable("nessun modello ha risposto");
      if (asked.results.length < resolved.length) {
        partial = true;
        notTried(task.id, report.calls >= budget ? "tetto di chiamate raggiunto: controlli del modello non completati" : "risposte del modello incomplete");
      }

      const byLabel = new Map(resolved.map((r) => [r.label, r]));
      for (const r of asked.results) {
        const found = byLabel.get(r.label) ?? { present: false };
        const probe = { measure: task.id, label: r.label, present: !!found.present, answer: r.answer ?? null, hit: null, model: r.model ?? null };
        byId.get(task.id).probes += 1;
        if (!r.answer) { partial = true; report.probes.push(probe); continue; }
        if (found.present) {
          if (r.answer.absent) {
            probe.hit = false;
            add({ measure: task.id, kind: "model", probe: r.label, text: `il modello non vede «${r.label}»` });
          } else {
            const measure = MEASURES.find((m) => m.id === task.id);
            const px = toPixels(r.answer, r.coords, measure);
            if (!px) { partial = true; report.probes.push(probe); continue; }
            probe.answer = px;
            const hit = await session.page.hitTest(px.x, px.y);
            probe.hit = !!hit.hit && inside(px.x, px.y, found.rect ?? { x: 0, y: 0, w: -1, h: -1 });
            if (!probe.hit) add({ measure: task.id, kind: "model", probe: r.label, text: `il punto (${px.x},${px.y}) non cade dentro «${r.label}»` });
          }
        } else {
          probe.hit = false;
          if (!r.answer.absent) add({ measure: task.id, kind: "model", probe: r.label, text: `coordinate per un elemento assente: «${r.label}»` });
        }
        report.probes.push(probe);
      }
    }

    // Un rilievo del modello boccia anche la misura, non solo la pagina.
    const failing = new Set(report.findings.map((f) => f.measure));
    for (const m of report.measures) if (m.status === "passed" && failing.has(m.id)) m.status = "failed";
    const untriedRun = report.measures.some((m) => m.status === "not_run");
    report.status = untriedRun || partial || report.measures.some((m) => m.status === "failed") ? "partial" : "ok";
    return report;
  } finally {
    for (const s of sessions) { try { s.close(); } catch {} }
    app?.stop?.();
  }
}

// Nel container il comando arriva come argv di docker exec: JSON, non un file del worktree.
function appFromArgs(rest) {
  const at = rest.indexOf("--app-json");
  if (at < 0) return null;
  const argv = JSON.parse(rest[at + 1]);
  return Array.isArray(argv) && argv.length ? argv : null;
}

// Uso diretto (Mac o dentro il container del team): stampa il rapporto e scrive i file in .yano.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dir, portArg, ...rest] = process.argv.slice(2);
  if (!dir || !portArg) {
    console.error("uso: node src/visual.mjs <cartella> <porta> [--json] [--plan <file>] [--remaining <n>] [--recheck] [--app-json <json>] [--learned <file>]");
    process.exit(2);
  }
  const planAt = rest.indexOf("--plan");
  const plan = planAt >= 0 ? fs.readFileSync(rest[planAt + 1], "utf8") : process.env.YANO_VISUAL_PLAN ?? "";
  const remAt = rest.indexOf("--remaining");
  const remaining = remAt >= 0 ? Number(rest[remAt + 1]) : Number(process.env.YANO_VISUAL_REMAINING ?? loadModels().maxCalls);
  const learnedAt = rest.indexOf("--learned");
  let learned = {};
  try { if (learnedAt >= 0) learned = JSON.parse(fs.readFileSync(rest[learnedAt + 1], "utf8")); } catch { learned = {}; }
  const report = await runVisual({ dir, port: Number(portArg), plan, remaining, recheck: rest.includes("--recheck"), app: appFromArgs(rest), learned });
  writeVisual(dir, report, "report");
  if (rest.includes("--json")) process.stdout.write(JSON.stringify(report) + "\n");
  else process.stdout.write(summaryLines(report).join("\n") + "\n");
  process.exit(report.status === "failed" ? 2 : 0);
}

// Percorsi imparati dagli obiettivi (s1.mjs): vivono nella radice del progetto, fuori da git, e
// tornano al giro dopo come replay senza modelli. Solo quelli riusciti; un obiettivo cambiato si scarta.
export const learnedFile = (root) => path.join(root, ".yano", "visual", "learned.json");
export function readLearned(root) {
  try { const j = JSON.parse(fs.readFileSync(learnedFile(root), "utf8")); return j && typeof j === "object" && !Array.isArray(j) ? j : {}; } catch { return {}; }
}
export function saveLearned(root, goals = []) {
  const cur = readLearned(root);
  let changed = false;
  for (const g of goals) {
    if (!["ok", "usability"].includes(g.verdict) || !Array.isArray(g.learned) || !g.learned.length) continue;
    cur[g.id] = { goal: g.goal, start: g.start ?? null, keys: g.learned.slice(0, 20), at: new Date().toISOString() };
    changed = true;
  }
  if (!changed) return false;
  fs.mkdirSync(path.dirname(learnedFile(root)), { recursive: true });
  fs.writeFileSync(learnedFile(root), JSON.stringify(cur, null, 2) + "\n", { mode: 0o600 });
  return true;
}
