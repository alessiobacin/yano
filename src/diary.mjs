// Diario di ogni task dentro il progetto (.yano/logs, fuori da git): chi, cosa, quando, con quali
// strumenti, esito, problemi e correzioni. Scritto dal motore, senza LLM.
import fs from "node:fs";
import path from "node:path";
import { readSecrets } from "./secrets.mjs";
import * as env from "./env.mjs";
import { addUsage, emptyUsage, formatTokens, managerLine } from "./usage.mjs";

const PATTERNS = [
  /(authorization\s*[:=]\s*(?:bearer\s+|basic\s+)?)[^\s"']+/gi,
  /((?:password|passwd|pwd|token|secret|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"'&;]+/gi,
  /(\bsshpass\s+-p\s*)\S+/g,
  /(:\/\/[^/\s:@]+:)[^@\s]+(?=@)/g,
  /()\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|yano_[A-Za-z0-9_-]{20,}|\d{8,10}:AA[A-Za-z0-9_-]{30,})/g,
  // Formati comuni che finirebbero in una memoria condivisa da tutti i team.
  /()\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
  /()\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  // Una chiave privata si toglie intera: dal BEGIN alla fine del blocco.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

export const known = () => {
  const s = readSecrets();
  const values = Object.entries(env.read()).filter(([k]) => /KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|URI|DSN/.test(k)).map(([, v]) => v);
  return [...values, s?.host, ...Object.values(s?.mqtt ?? {}), ...Object.values(s?.gateway ?? {})].filter((v) => v && v.length >= 6);
};

// Testo che contiene ancora un segreto riconoscibile dalla forma: chi scrive memorie lo scarta.
export const secretLike = (text) => PATTERNS.some((p) => new RegExp(p.source, p.flags).test(String(text ?? "")));

// Nel diario non devono finire segreti, né quelli noti né quelli riconoscibili dalla forma.
export function redact(text, secrets = known()) {
  let out = String(text ?? "");
  for (const value of secrets) out = out.replaceAll(value, "***");
  for (const p of PATTERNS) out = out.replace(p, (_m, keep) => `${typeof keep === "string" ? keep : ""}***`);
  return out;
}

const slug = (s) => String(s).toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "task";
const time = (iso) => new Date(iso).toLocaleString("sv-SE").slice(0, 19);
const quote = (s) => String(s).trim().split("\n").map((l) => `> ${l}`).join("\n");
const line = (s, max = 600) => String(s ?? "").replace(/\s+/g, " ").slice(0, max);
const minutes = (a, b) => `${Math.max(0, Math.round((new Date(b) - new Date(a)) / 6000) / 10)} min`;
const started = (task) => task.createdAt ?? task.log?.[0]?.at ?? new Date().toISOString();

export const dirFor = (project) => path.join(project, ".yano", "logs");
export const fileFor = (task) => path.join(dirFor(task.root), `${started(task).slice(0, 10)}-${task.id}-${slug(task.title)}.md`);

const isProblem = (h) => ["changes_requested", "failed"].includes(h.verdict) || ["blocked", "question", "merge_problem", "watchdog"].includes(h.type) || h.errors?.length > 0;

// Ritocchi: rilievi non bloccanti della review. Restano qui, non rimandano indietro il passo.
function touchupList(task) {
  const rows = (task.history ?? []).filter((h) => h.type === "touchup");
  if (!rows.length) return [];
  return [
    "", "## Ritocchi (non bloccanti)", "",
    "Non rimandano indietro il passo: si applicano al primo giro successivo, se c'è.",
    ...rows.map((h) => `- ${time(h.at)} (${h.step ?? "-"}): ${line(h.text)}`),
  ];
}

// Tempo e giri per passo, dai soli eventi già registrati: nessun I/O, nessun LLM.
function stepTable(task) {
  const history = task.history ?? [];
  const rows = task.playbook.steps.map((d) => d.id).map((id) => {
    const delivers = history.filter((h) => h.type === "deliver" && h.step === id);
    const rejected = delivers.filter((h) => ["changes_requested", "failed"].includes(h.verdict)).length;
    const ms = delivers.reduce((n, h) => n + (h.since ? Math.max(0, new Date(h.at) - new Date(h.since)) : 0), 0);
    const timed = delivers.some((h) => h.since);
    return { id, round: task.steps[id].round ?? 0, delivers: delivers.length, rejected, time: timed ? minutes(0, ms) : "-" };
  }).filter((r) => r.delivers || r.round);
  if (!rows.length) return [];
  return [
    "", "## Passi", "",
    "| Passo | Giri | Consegne | Bocciature | Tempo |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${r.round} | ${r.delivers} | ${r.rejected} | ${r.time} |`),
  ];
}

// Consumo per passo: inferenze, token, cache, contesto massimo, compattazioni. Solo numeri veri.
function usageTable(task) {
  const rows = task.playbook.steps.map((d) => [d.id, task.steps[d.id]]).filter(([, s]) => s.usage);
  if (!rows.length) return [];
  const cell = (u) => [`${u.inferences}`, formatTokens(u.input), formatTokens(u.output), formatTokens(u.cacheRead), formatTokens(u.maxContext), `${u.compactions}`];
  const total = rows.reduce((acc, [, s]) => addUsage(acc, s.usage), emptyUsage());
  return [
    "", "## Consumo per passo", "",
    "| Passo | Inferenze | Token in | Token out | Da cache | Contesto max | Compattazioni |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(([id, s]) => `| ${id} | ${cell(s.usage).join(" | ")} |`),
    `| **totale** | ${cell(total).join(" | ")} |`,
  ];
}

// Memoria degli agenti: solo i numeri di cosa è stato iniettato, mai il testo dei ricordi.
function memoryTable(task) {
  const rows = task.playbook.steps.map((d) => [d.id, task.steps[d.id]]).filter(([, s]) => s.memory);
  if (!rows.length) return [];
  const sum = (k) => rows.reduce((n, [, s]) => n + (s.memory[k] ?? 0), 0);
  return [
    "", "## Memoria", "",
    "| Passo | Ricordi | Caratteri |",
    "|---|---|---|",
    ...rows.map(([id, s]) => `| ${id} | ${s.memory.used} | ${s.memory.chars} |`),
    `| **totale** | ${sum("used")} | ${sum("chars")} |`,
  ];
}

export function render(task) {
  const history = task.history ?? [];
  const delivered = history.filter((h) => h.type === "deliver");
  const status = { done: "completed and merged into the project", review_pending: "merged, to be checked", cancelled: "cancelled", running: Object.values(task.steps).some((s) => s.status === "blocked") ? "stopped, waiting" : "running" }[task.status] ?? task.status;
  const roles = [...new Set(delivered.map((h) => h.role).filter(Boolean))];
  const tools = {};
  for (const h of delivered) for (const [name, n] of Object.entries(h.tools ?? {})) tools[name] = (tools[name] ?? 0) + n;
  const count = (map) => Object.entries(map).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join(", ");
  const end = history.at(-1)?.at ?? started(task);
  const lines = [
    `# ${task.id} — ${task.title}`,
    "",
    `- Esito: **${status}**`,
    `- Team: ${task.team} · flusso: ${task.playbook.title ?? task.playbook.name}`,
    ...(task.development ? [`- Tipo di sviluppo: ${task.development.type} (${task.development.backendOnly ? "solo backend" : "con interfaccia"})${task.development.sensitive ? ` · diff sensibile: escalation a reviewer e security` : ""}`] : []),
    `- Richiesto da: ${task.requestedBy ?? "sconosciuto"}`,
    `- Inizio: ${time(started(task))} · ultimo evento: ${time(end)} (${minutes(started(task), end)})`,
    `- Branch: ${task.branch ?? "-"} · ${task.box ? `eseguito nel container yano-${task.team}` : "eseguito sul Mac"}`,
    `- Agenti coinvolti: ${roles.join(", ") || "nessuno"}`,
    `- Strumenti usati: ${count(tools) || "nessuno"}`,
    "",
    "## Richiesta",
    quote(task.description || "(nessuna descrizione)"),
    "",
    "## Cronologia",
  ];
  for (const h of history) {
    if (h.type === "assign") continue;
    lines.push("", `### ${time(h.at)} · ${h.role ?? "yano"}${h.step ? ` · ${h.step}` : ""}`);
    if (h.type === "deliver") lines.push(`Consegna (${h.kind}): **${h.verdict}**${h.since ? ` in ${minutes(h.since, h.at)}` : ""}${h.models?.length ? ` · modello: ${h.models.join(", ")}` : ""}`);
    else lines.push(h.text ?? h.type);
    if (h.summary) lines.push("", quote(h.summary));
    for (const d of h.defects ?? []) lines.push(`- Difetto in ${d.step}: ${d.text}`);
    if (h.files?.length) lines.push(`- File: ${h.files.join(", ")}`);
    if (h.tools && Object.keys(h.tools).length) lines.push(`- Strumenti: ${count(h.tools)}`);
    if (h.actions?.length) lines.push("- Comandi e modifiche:", ...h.actions.map((a) => `  - \`${line(a, 300).replace(/`/g, "'")}\``));
    if (h.errors?.length) lines.push("- Errori incontrati:", ...h.errors.map((e) => `  - ${line(e, 300)}`));
  }
  const problems = history.filter(isProblem);
  lines.push("", "## Problemi e correzioni");
  if (!problems.length) lines.push("Nessun problema rilevato.");
  for (const p of problems) {
    const rejected = ["changes_requested", "failed"].includes(p.verdict);
    const what = p.type !== "deliver" ? p.text ?? p.summary
      : p.verdict === "failed" ? (p.defects?.length ? p.defects.map((d) => `${d.step}: ${d.text}`).join("; ") : p.summary)
      : p.verdict === "changes_requested" ? p.summary : `${p.errors.length} errori di strumenti, poi consegnato`;
    lines.push(`- ${time(p.at)} (${p.step ?? "-"}, ${p.role ?? "yano"}): ${line(what)}`);
    if (!rejected && !["blocked", "question"].includes(p.type)) continue;
    // La correzione è la prima consegna di lavoro successiva sul passo bocciato.
    const target = p.defects?.[0]?.step ?? p.step;
    const fix = history.slice(history.indexOf(p) + 1).find((h) => h.type === "deliver" && h.step === target && h.kind !== "review");
    lines.push(`  - ${fix ? `Correzione di ${fix.role}: ${line(fix.summary, 400)}` : "Non ancora corretto"}`);
  }
  lines.push(...touchupList(task), ...stepTable(task), ...memoryTable(task), ...usageTable(task));
  // Il capo del team costa: quante volte è intervenuto e con quanti token (contratto v32, D).
  lines.push("", "## Manager", managerLine(task));
  if (task.approvals?.length) lines.push("", "## Autorizzazioni", ...task.approvals.map((a) => `- ${time(a.at)} ${a.ok ? "approvato" : "negato"} da ${a.by}: \`${line(a.command, 300)}\``));
  if (task.consults?.length) lines.push("", "## Consulenze dell'advisor", ...task.consults.map((c) => `- ${time(c.at)} ${c.role} su ${c.step}: ${c.reason} (${c.served ?? c.model}${c.usage ? `, ${c.usage.input ?? "?"}/${c.usage.output ?? "?"} token` : ""})`));
  return redact(lines.join("\n") + "\n");
}

export function write(task) {
  if (!task.root || !fs.existsSync(task.root)) return null;
  const file = fileFor(task);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Il diario resta sul tuo computer: non finisce nei commit del progetto.
  const ignore = path.join(path.dirname(file), ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
  fs.writeFileSync(file, render(task));
  const index = path.join(path.dirname(file), "INDEX.md");
  const name = path.basename(file);
  const row = redact(`| ${name.slice(0, 10)} | [${task.id}](${name}) | ${task.title.replace(/\|/g, "/")} | ${task.team} | ${task.status} |`);
  const rows = fs.existsSync(index) ? fs.readFileSync(index, "utf8").split("\n").filter((l) => l.startsWith("| 2") && !l.includes(`](${name})`)) : [];
  fs.writeFileSync(index, `# Diario dei task di yano\n\n| Data | Task | Titolo | Team | Stato |\n|---|---|---|---|---|\n${[...rows, row].sort().join("\n")}\n`);
  return file;
}
