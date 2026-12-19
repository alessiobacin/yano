// Scheda di un task: costo e qualità in una riga. Solo calcolo sui dati del task, nessun I/O.
// La qualità si misura con i difetti che l'utente trova in verifica (`yano ok t5 difetti 2`): senza
// quel numero la promessa "prodotto più pronto" non si può dimostrare.
const at = (v) => Date.parse(v ?? "") || 0;
const GRANT_KEYS = ["id", "at", "level", "by", "role", "field", "from", "to", "amount", "why", "round"];
// Stessa validità di consumption.applyGrants: solo grant con field stringa e to finito.
const grantsOf = (task) => (Array.isArray(task?.grants) ? task.grants : [])
  .filter((g) => typeof g?.field === "string" && Number.isFinite(g.to))
  .map((g) => Object.fromEntries(GRANT_KEYS.map((k) => [k, g[k] ?? null])))
  .sort((a, b) => at(a.at) - at(b.at) || String(a.id ?? "").localeCompare(String(b.id ?? "")));

/** Prezzi in dollari per milione: { "<modello>": { input, cacheRead, output } }, opzionali. */
export function costOf(usage = {}, price) {
  if (!price) return null;
  return ((usage.input ?? 0) + (usage.cacheWrite ?? 0)) / 1e6 * (price.input ?? 0) + (usage.cacheRead ?? 0) / 1e6 * (price.cacheRead ?? 0) + (usage.output ?? 0) / 1e6 * (price.output ?? 0);
}

export function card(task, { prices = {}, cacheWeight = 0.1 } = {}) {
  let inferences = 0, weighted = 0, cost = 0, priced = true, rounds = 0, deliveries = 0, compactions = 0;
  for (const s of Object.values(task.steps ?? {})) {
    const u = s?.usage;
    rounds += s?.round ?? 0;
    deliveries += s?.deliveries ?? 0;
    if (!u) continue;
    inferences += u.inferences ?? 0;
    compactions += u.compactions ?? 0;
    weighted += (u.input ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0) + Math.round((u.cacheRead ?? 0) * cacheWeight);
    const model = (s.authorModels ?? []).at(-1);
    const c = costOf(u, prices[model] ?? prices.default);
    if (c === null) priced = false; else cost += c;
  }
  const times = (task.history ?? []).map((h) => at(h.at)).filter(Boolean);
  const end = at(task.approved?.at) || (times.length ? Math.max(...times) : 0);
  const wallH = end && at(task.createdAt) ? (end - at(task.createdAt)) / 3.6e6 : null;
  const resumes = (task.history ?? []).filter((h) => h.type === "resume" && at(h.at) > at(task.mergedAt ?? 0) && task.mergedAt).length;
  return {
    id: task.id, title: String(task.title ?? "").slice(0, 60), status: task.status, lane: task.development?.type ?? null,
    files: (task.touched ?? []).length, inferences, weightedTokens: weighted, compactions, rounds, deliveries,
    cost: priced && inferences ? Math.round(cost * 100) / 100 : null,
    activeH: task.activeMs ? Math.round(task.activeMs / 3.6e5) / 10 : null,
    wallH: wallH === null ? null : Math.round(wallH * 10) / 10,
    defects: Number.isInteger(task.approved?.defects) ? task.approved.defects + resumes : resumes || null,
    grants: grantsOf(task),
  };
}

export function table(cards) {
  const m = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e3)}k`);
  const head = "task   corsia        file  inferenze  token   costo   lavoro  reale  giri  difetti  titolo";
  return [head, ...cards.flatMap((c) => [
    [
      c.id.padEnd(6), String(c.lane ?? "-").padEnd(12), String(c.files).padStart(5), String(c.inferences).padStart(10), m(c.weightedTokens).padStart(6),
      (c.cost === null ? "-" : `$${c.cost}`).padStart(7), (c.activeH === null ? "-" : `${c.activeH}h`).padStart(7), (c.wallH === null ? "-" : `${c.wallH}h`).padStart(6),
      String(c.rounds).padStart(5), String(c.defects ?? "-").padStart(8), c.title,
    ].join(" "),
    ...(c.grants ?? []).map((g) => `  grant ${GRANT_KEYS.map((k) => `${k}=${g[k] ?? "-"}`).join(" ")}`),
  ])].join("\n");
}
