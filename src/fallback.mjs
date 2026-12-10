// Fallback dei modelli (ex q85): quando un modello dei livelli non risponde, si sceglie la configurazione
// valida più vicina a quella dichiarata usando solo modelli che rispondono. Puro: niente rete né file.
// La regola d'indipendenza non si allenta: una candidata passa solo se `rules` non trova errori; se
// nessuna passa, si resta fermi con un messaggio chiaro (mai un ripiego che violi le regole).
import { bareModel, isFreeModel, loadDeclaredLevels, levelsErrors, levelsRuleErrors, writeActive } from "./config.mjs";

const SINGLE = ["orchestrator", "manager", "advisor"];

// Modelli che possono prendere il posto di uno giù: quelli dei livelli più la riserva dichiarata.
// I gratuiti mai (registrano i dati e non vanno bene per codice non pubblico).
export function candidates(levels) {
  const all = [...SINGLE.map((k) => levels[k]), ...(levels.workers ?? []), ...(levels.reserve ?? [])].filter(Boolean);
  const seen = new Set();
  return all.filter((m) => !isFreeModel(m) && !seen.has(bareModel(m)) && seen.add(bareModel(m)));
}

/**
 * levels: livelli dichiarati; up(model) → true/false (disponibilità misurata); rules(candidate) → errori.
 * Ritorna { levels, swaps, error }: swaps vuoto = tutto come dichiarato.
 */
export function effectiveLevels(levels, up, rules = () => []) {
  // Controllore diverso dallo sviluppatore = regola dinamica: dipende da quanti modelli rispondono.
  // 3 o più: ruoli come dichiarati (o scambiati). 2: si va avanti senza advisor. 1: lo stesso per tutti.
  const live = candidates(levels).filter(up);
  if (live.length === 1 || live.length === 2) return degraded(levels, live, rules);
  return full(levels, up, rules);
}

function degraded(levels, live, rules) {
  const text = (lv) => [["orchestrator", lv.orchestrator], ["manager", lv.manager], ["advisor", lv.advisor ?? "(spento)"]];
  const swapsOf = (lv) => [...text(lv).filter(([k, v]) => v !== levels[k]).map(([k, v]) => ({ level: k, from: levels[k], to: v })),
    ...lv.workers.map((w, i) => ({ level: `workers[${i}]`, from: levels.workers?.[i], to: w })).filter((s) => s.from !== s.to)];
  if (live.length === 1) {
    const [a] = live;
    const lv = { ...levels, orchestrator: a, manager: a, advisor: null, workers: [a, a] };
    return { levels: lv, swaps: swapsOf(lv), mode: "solo", models: live, error: null };
  }
  for (const [a, b] of [[live[0], live[1]], [live[1], live[0]]]) {
    const lv = { ...levels, orchestrator: a, manager: a, advisor: null, workers: [b, a], mode: "no-advisor" };
    if (!rules(lv).length) { const { mode, ...clean } = lv; return { levels: clean, swaps: swapsOf(clean), mode, models: live, error: null }; }
  }
  return { levels, swaps: [], error: `con due modelli (${live.join(", ")}) nessuna assegnazione rispetta le regole`, models: live };
}

function full(levels, up, rules) {
  const slots = [...SINGLE.map((k) => ({ k })), ...(levels.workers ?? []).map((_, i) => ({ k: "workers", i }))];
  const get = (lv, s) => (s.k === "workers" ? lv.workers[s.i] : lv[s.k]);
  const down = slots.filter((s) => !up(get(levels, s)));
  if (!down.length) return { levels, swaps: [], mode: null, error: null };
  const pool = candidates(levels).filter(up);
  if (!pool.length) return { levels, swaps: [], error: "nessun modello dei livelli risponde" };
  // Si cambiano prima solo i posti giù; se le regole non passano si permette di cambiare un posto in
  // più (es. advisor che coinciderebbe con il nuovo controllore), poi due. Vince il minor numero di cambi.
  for (let extra = 0; extra <= 2; extra++) {
    for (const free of combos(slots.filter((s) => !down.includes(s)), extra)) {
      const open = [...down, ...free];
      for (const pick of product(open.map(() => pool))) {
        const lv = { ...levels, workers: [...(levels.workers ?? [])] };
        open.forEach((s, j) => (s.k === "workers" ? (lv.workers[s.i] = pick[j]) : (lv[s.k] = pick[j])));
        if (new Set(lv.workers.map(bareModel)).size !== lv.workers.length) continue;
        if (open.some((s, j) => bareModel(pick[j]) === bareModel(get(levels, s)))) continue;
        if (rules(lv).length) continue;
        const swaps = open.map((s, j) => ({ level: s.k === "workers" ? `workers[${s.i}]` : s.k, from: get(levels, s), to: pick[j] }));
        return { levels: lv, swaps, mode: null, error: null };
      }
    }
  }
  return { levels, swaps: [], error: `nessuna sostituzione rispetta le regole (giù: ${down.map((s) => get(levels, s)).join(", ")})` };
}

function* combos(list, n, start = 0, acc = []) {
  if (acc.length === n) { yield acc; return; }
  for (let i = start; i < list.length; i++) yield* combos(list, n, i + 1, [...acc, list[i]]);
}
function* product(lists, acc = []) {
  if (acc.length === lists.length) { yield acc; return; }
  for (const x of lists[acc.length]) yield* product(lists, [...acc, x]);
}

// Testo dell'avviso: nessun cambio di modello silenzioso.
export const swapText = (swaps) => swaps.map((s) => `${s.level}: ${s.from} → ${s.to}`).join("; ");
// Cosa dire all'utente (Telegram): l'avviso è obbligatorio quando si perde il controllo indipendente.
export const modeText = (r) => r.mode === "solo"
  ? `risponde un solo modello (${r.models[0]}): lo uso per tutti i ruoli, senza advisor e senza un controllore diverso dallo sviluppatore`
  : r.mode === "no-advisor"
    ? `rispondono solo 2 modelli (${r.models.join(", ")}): vado avanti senza advisor, il controllore resta diverso dallo sviluppatore`
    : "";
export const stateKey = (r) => `${r.mode ?? ""}|${swapText(r.swaps ?? [])}`;

// Una passata completa: prova i modelli (prova iniettata), calcola e scrive levels-active.json.
// La usa `yano up` prima dei controlli, così con un modello esaurito parte in modalità degradata.
export async function applyFallback({ probe, levels = loadDeclaredLevels(), rules = (lv) => [...levelsErrors(lv), ...levelsRuleErrors(lv)] } = {}) {
  const models = [...new Set([levels.orchestrator, levels.manager, levels.advisor, ...levels.workers, ...(levels.reserve ?? [])])];
  const status = new Map();
  await Promise.all(models.map(async (m) => { try { status.set(m, !!(await probe(m))?.ok); } catch { status.set(m, false); } }));
  const r = effectiveLevels(levels, (m) => status.get(m) === true, rules);
  if (!r.error) writeActive(r);
  return r;
}
