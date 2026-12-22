const FAMILY_TOKENS = [
  ["anthropic", "anthropic"], ["claude", "anthropic"],
  ["openai", "openai"], ["gpt", "openai"], ["o1", "openai"], ["o3", "openai"], ["o4", "openai"],
  ["google", "google"], ["gemini", "google"],
  ["deepseek", "deepseek"], ["kimi", "moonshot"], ["moonshot", "moonshot"],
  ["qwen", "qwen"], ["mistral", "mistral"], ["llama", "meta"],
];

// Provider e routing non identificano il modello; le famiglie ignote non si presumono indipendenti.
export function modelFamily(model) {
  const value = String(model ?? "").trim().toLowerCase().replace(/@[^@]*$/, "");
  if (!value) return "unknown";
  const tokens = value.split(/[/:@]/).filter(Boolean);
  const routed = ["azure", "bedrock", "vertex", "openrouter", "opencode-go", "group", "custom"].includes(tokens[0]) ? tokens.slice(1) : tokens;
  const leaf = routed.at(-1);
  const found = FAMILY_TOKENS.find(([needle]) => leaf === needle || leaf?.startsWith(`${needle}-`) || leaf?.startsWith(`${needle}.`));
  // Le famiglie ignote: la versione non è identità (muse-spark-1.3 ≡ muse-spark-1.4).
  const base = leaf?.replace(/[-_.]v?\d+(?:\.\d+)+(?:[-_.]\d+)*/g, "").replace(/[-_.]v\d+(?!\d)/g, "").replace(/[-_.]\d{4}-\d{2}-\d{2}/g, "");
  return found?.[1] ?? (base || leaf) ?? "unknown";
}

// Come leafModel del motore: provider e routing fuori, il nome foglia resta.
const leafOf = (model) => {
  let value = String(model ?? "").trim().toLowerCase().replace(/@[^@]*$/, "");
  const colon = value.indexOf(":");
  if (colon > -1) value = value.slice(colon + 1);
  return value.split("/").pop();
};

const distinct = (items) => [...new Set(items.filter(Boolean))];

/** Conserva il configurato quando è indipendente; altrimenti usa il primo sano in ordine lessicografico. */
export async function selectReviewer({ configured, authorModels = [], advisorModels = [], lead = false, served = [], isHealthy = async () => false }) {
  const family = modelFamily(configured);
  const authorFamilies = distinct(authorModels.map(modelFamily)).sort();
  const advisorLeaves = new Set((lead ? [] : advisorModels).map(leafOf).filter(Boolean));
  const result = (model, reason, fallback = false) => ({ model, family: modelFamily(model), authorFamilies, reason, fallback });
  if (family !== "unknown" && !authorFamilies.includes(family) && !advisorLeaves.has(leafOf(configured))) return result(configured, "configured-different-family");
  const candidates = distinct(served)
    .filter((model) => model !== configured)
    // I modelli gratuiti (":free", router "…/free") hanno tetti giornalieri: una revisione lanciata lì cade a metà con 429.
    .filter((model) => !/:free\b|[/:]free(?:@|$)/i.test(String(model)))
    // "llmproxy" è l'instradamento automatico, non un modello: non dice chi risponde.
    .filter((model) => String(model).trim().toLowerCase() !== "llmproxy")
    .filter((model) => {
      const candidateFamily = modelFamily(model);
      return candidateFamily !== "unknown" && !authorFamilies.includes(candidateFamily) && !advisorLeaves.has(leafOf(model));
    })
    .sort();
  for (const model of candidates) {
    if (await isHealthy(model)) return result(model, "selected-different-family");
  }
  return result(configured, "no-healthy-different-family", true);
}
