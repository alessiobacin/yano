// Schede dei modelli: intelligenza, prezzo, cache. Dati fissi e un punteggio puro, nessun LLM.
// Servono a scegliere il modello più adatto e conveniente per ogni ruolo (src/fallback.mjs).
// I valori sono stime iniziali: si correggono in ~/.yano/models.json, e valgono dal giro dopo.
import fs from "node:fs";
import path from "node:path";
import { HOME } from "./config.mjs";

export const modelsFile = path.join(HOME, "models.json");

// intel e price vanno da 1 a 5 (price: 1 = quasi gratis, 5 = molto caro). roles sovrascrive intel per un ruolo.
export const DEFAULT_PROFILES = {
  "deepseek-v4": { intel: 3, price: 1, cache: true },
  "hy4": { intel: 3, price: 1, cache: true },
  "inkling": { intel: 3, price: 1, cache: false, roles: { manager: 4, advisor: 4 } },
  "kimi-k3": { intel: 5, price: 4, cache: true },
  "glm": { intel: 3, price: 1, cache: true },
  "muse": { intel: 4, price: 3, cache: true },
};
const UNKNOWN = { intel: 3, price: 2, cache: true };

// Quanto conta il ruolo nell'intelligenza totale, e quanta parte dei token consuma.
// I lavoratori bruciano quasi tutto: il prezzo pesa su di loro.
export const IMPORTANCE = { orchestrator: 1, manager: 1.5, advisor: 1.5, worker: 1 };
export const TOKEN_SHARE = { orchestrator: 0.1, manager: 0.05, advisor: 0.05, worker: 0.4 };

export const DEFAULT_CONFIG = {
  auto: true, // passare da soli a un'assegnazione migliore, ma solo a fine task
  priceWeight: 2, // quanto pesa il prezzo rispetto all'intelligenza
  margin: 1.5, // guadagno minimo di punteggio per cambiare (isteresi: niente rimbalzi)
  pins: {}, // { orchestrator|manager|advisor|workers: "modello" }: ruoli fissati a mano
  profiles: {},
};

export function config(file = modelsFile) {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* assente o non valido: valgono i default */ }
  const num = (v, d) => (Number.isFinite(v) && v >= 0 ? v : d);
  return {
    auto: user.auto !== false,
    priceWeight: num(user.priceWeight, DEFAULT_CONFIG.priceWeight),
    margin: num(user.margin, DEFAULT_CONFIG.margin),
    pins: user.pins && typeof user.pins === "object" ? user.pins : {},
    profiles: user.profiles && typeof user.profiles === "object" ? user.profiles : {},
  };
}

const leaf = (model) => String(model ?? "").replace(/^[^:/]+:/, "").replace(/@[^@]*$/, "").split("/").pop();

// La scheda più specifica che corrisponde al nome (sottostringa più lunga); quelle dell'utente vincono.
export function profileOf(model, cfg = config()) {
  const name = leaf(model);
  const pick = (table) => Object.keys(table).filter((k) => name.includes(k)).sort((a, b) => b.length - a.length)[0];
  const d = pick(DEFAULT_PROFILES);
  const u = pick(cfg.profiles);
  return { ...UNKNOWN, ...(d ? DEFAULT_PROFILES[d] : {}), ...(u ? cfg.profiles[u] : {}) };
}

/** Punteggio di un modello su un ruolo (orchestrator, manager, advisor, worker): più alto è meglio. */
export function fit(role, model, cfg = config()) {
  const p = profileOf(model, cfg);
  const intel = (p.roles?.[role] ?? p.intel) * (IMPORTANCE[role] ?? 1);
  const cost = cfg.priceWeight * (TOKEN_SHARE[role] ?? 0.1) * p.price;
  // Senza cache ogni inferenza rilegge tutto a prezzo pieno: per chi lavora molto è quasi un divieto.
  const cache = p.cache === false ? (role === "worker" ? -10 : role === "orchestrator" ? -3 : 0) : 0;
  return intel - cost + cache;
}

/** Punteggio di un'assegnazione intera (advisor assente = spento). */
export function scoreLevels(levels, cfg = config()) {
  let s = fit("orchestrator", levels.orchestrator, cfg) + fit("manager", levels.manager, cfg);
  if (levels.advisor) s += fit("advisor", levels.advisor, cfg);
  for (const w of levels.workers ?? []) s += fit("worker", w, cfg);
  return s;
}

export const fitFor = (cfg = config()) => (role, model) => fit(role, model, cfg);
