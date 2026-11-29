// QA visuale obbligatoria: controlli deterministici (console, overflow, axe), screenshot e poche
// domande a un modello di visione. La esegue il motore, non un agente. Rapporto deterministico.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { askOne, loadModels, llmTarget, toPixels } from "./visual/ask.mjs";
import { newSession, startApp, waitForApp, axeFile } from "./visual/checks.mjs";

const DESKTOP = { width: 1280, height: 800 };
const MAX_LABELS = 6;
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

const lines = (report) => [
  `QA visuale ${report.status === "ok" ? "superata" : report.status === "partial" ? "parziale" : report.status === "unavailable" ? "NON ESEGUITA" : report.status}: ${report.checks.map((c) => `${c.name} ${c.found}`).join(", ")}; ${report.findings.length} rilievi`,
  `Modelli: ${report.models.join(", ") || "nessuno"}; chiamate: ${report.calls}`,
  ...report.findings.slice(0, 10).map((f) => `- ${f.id}: ${f.text}`),
  ...report.errors.map((e) => `! ${e}`),
];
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

export async function runVisual({ dir, port, plan = "", remaining = 16, deps = {} } = {}) {
  const env = deps.env ?? process.env;
  const models = deps.models ?? loadModels();
  const timeoutMs = deps.timeoutMs ?? models.timeoutMs;
  const budget = Math.min(remaining, deps.maxCalls ?? models.maxCalls);
  const url = `http://127.0.0.1:${port}/`;
  const errors = [];
  const checks = [
    { name: "console", status: "ok", found: 0 },
    { name: "overflow", status: "ok", found: 0 },
    { name: "axe", status: "ok", found: 0 },
  ];
  const report = { version: 1, status: "ok", url, checks, findings: [], probes: [], models: [], calls: 0, screenshots: [], errors };
  const unavailable = (reason) => ({ ...report, status: "unavailable", errors: [...errors, reason] });

  // Solo un'app nostrana e un ambiente di sviluppo: gli endpoint gratuiti registrano i contenuti.
  const local = /^http:\/\/(127\.0\.0\.1|localhost):/.test(url);
  const canSend = local && env.NODE_ENV !== "production" && env.YANO_VISUAL !== "off";

  let app;
  try {
    app = (deps.launch ?? startApp)(dir, port);
  } catch (err) {
    return { ...report, status: "failed", errors: [`app non avviata: ${err.message}`] };
  }
  try {
    if (!(await (deps.waitReady ?? waitForApp)(url, deps.readyMs ?? 60_000))) {
      return { ...report, status: "failed", errors: ["app non avviata: nessuna risposta HTTP 200"] };
    }
    const session = (deps.session ?? newSession)(url, { cwd: path.join(dir, ".yano", "visual", "shots") });
    let page;
    try {
      page = session.page;
      checks.find((c) => c.name === "console").found = await page.consoleErrors();
      const overflow = await page.overflow();
      checks.find((c) => c.name === "overflow").found = overflow.length;
      const axe = await page.axe(deps.axePath ?? axeFile(env));
      Object.assign(checks.find((c) => c.name === "axe"), { status: axe.status, found: axe.violations.length });
      if (axe.status === "missing") errors.push("axe: axe-core non trovato");
      // Rilievi deterministici: selettori brevi, mai il testo della pagina.
      const add = (finding) => report.findings.push({ id: `f${report.findings.length + 1}`, ...finding });
      const consoleFound = checks.find((c) => c.name === "console").found;
      if (consoleFound) add({ kind: "dom", check: "console", text: `${consoleFound} errori JavaScript in console` });
      for (const o of overflow) add({ kind: "dom", check: "overflow", text: `elemento più largo della finestra (${o.viewport}): ${o.selector}` });
      for (const v of axe.violations) add({ kind: "dom", check: "axe", text: `violazione ${v.rule} (${v.impact}): ${v.selector}` });

      // Etichette del piano: rettangolo vero misurato dal browser, e due controlli negativi.
      const resolved = [];
      page.resize(DESKTOP.width, DESKTOP.height);
      for (const label of extractLabels(plan)) resolved.push({ label, ...(await page.labelRect(label)) });
      const absent = resolved.filter((r) => !r.present).length;
      for (let i = absent; i < 2; i++) resolved.push({ label: `zzz-controllo-assente-${i + 1}`, present: false });

      report.screenshots = session.shots(path.join(dir, ".yano", "visual", "shots"));

      if (!canSend) return unavailable("screenshot non inviati: ambiente non di sviluppo o URL non locale");
      if (budget <= 0) return unavailable("tetto di chiamate raggiunto");

      // Una sola immagine al modello: desktop chiaro.
      const shotsDir = path.join(dir, ".yano", "visual", "shots");
      const image = fs.readFileSync(path.join(shotsDir, "desktop-light.png")).toString("base64");
      const target = (deps.target ?? llmTarget)(env);
      const asked = await (deps.ask ?? askProbes)({ labels: resolved.map((r) => r.label), models: models.models, base: target.base, key: target.key, timeoutMs, remaining: budget, image, fetch: deps.fetch ?? globalThis.fetch });
      report.calls = asked.calls;
      report.models = asked.used;
      report.errors.push(...asked.errors);
      if (!asked.used.length) return unavailable("nessun modello ha risposto");

      const byLabel = new Map(resolved.map((r) => [r.label, r]));
      let partial = asked.results.length < resolved.length;
      for (const r of asked.results) {
        const found = byLabel.get(r.label) ?? { present: false };
        const probe = { label: r.label, present: !!found.present, answer: r.answer ?? null, hit: null, model: r.model ?? null };
        if (!r.answer) { partial = true; report.probes.push(probe); continue; }
        if (found.present) {
          if (r.answer.absent) {
            probe.hit = false;
            add({ kind: "model", probe: r.label, text: `il modello non vede «${r.label}»` });
          } else {
            const px = toPixels(r.answer, r.coords, DESKTOP);
            if (!px) { partial = true; report.probes.push(probe); continue; }
            probe.answer = px;
            const hit = await page.hitTest(px.x, px.y);
            probe.hit = !!hit.hit && inside(px.x, px.y, found.rect ?? { x: 0, y: 0, w: -1, h: -1 });
            if (!probe.hit) add({ kind: "model", probe: r.label, text: `il punto (${px.x},${px.y}) non cade dentro «${r.label}»` });
          }
        } else {
          probe.hit = false;
          if (!r.answer.absent) add({ kind: "model", probe: r.label, text: `coordinate per un elemento assente: «${r.label}»` });
        }
        report.probes.push(probe);
      }
      const axeMissing = checks.find((c) => c.name === "axe").status !== "ok";
      report.status = partial || axeMissing ? "partial" : "ok";
      return report;
    } finally {
      session.close();
    }
  } finally {
    app.stop?.();
  }
}

// Uso diretto (Mac o dentro il container del team): stampa il rapporto e scrive i file in .yano.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dir, portArg, ...rest] = process.argv.slice(2);
  if (!dir || !portArg) {
    console.error("uso: node src/visual.mjs <cartella> <porta> [--json] [--plan <file>]");
    process.exit(2);
  }
  const planAt = rest.indexOf("--plan");
  const plan = planAt >= 0 ? fs.readFileSync(rest[planAt + 1], "utf8") : process.env.YANO_VISUAL_PLAN ?? "";
  const remAt = rest.indexOf("--remaining");
  const remaining = remAt >= 0 ? Number(rest[remAt + 1]) : Number(process.env.YANO_VISUAL_REMAINING ?? loadModels().maxCalls);
  const report = await runVisual({ dir, port: Number(portArg), plan, remaining });
  writeVisual(dir, report, "report");
  if (rest.includes("--json")) process.stdout.write(JSON.stringify(report) + "\n");
  else process.stdout.write(summaryLines(report).join("\n") + "\n");
  process.exit(report.status === "failed" ? 2 : 0);
}
