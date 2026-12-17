const FAMILY_TOKENS = [
  ["anthropic", "anthropic"], ["claude", "anthropic"],
  ["openai", "openai"], ["gpt", "openai"], ["o1", "openai"], ["o3", "openai"], ["o4", "openai"],
  ["google", "google"], ["gemini", "google"],
  ["deepseek", "deepseek"], ["kimi", "moonshot"], ["moonshot", "moonshot"],
  ["qwen", "qwen"], ["mistral", "mistral"], ["llama", "meta"],
];

// Provider e routing non identificano il modello; le famiglie ignote non si presumono indipendenti.
export function modelFamily(model) {
  const value = String(model ?? "").trim().toLowerCase();
  if (!value) return "unknown";
  const tokens = value.split(/[/:@]/).filter(Boolean);
  const routed = ["azure", "bedrock", "vertex", "openrouter", "opencode-go", "group", "custom"].includes(tokens[0]) ? tokens.slice(1) : tokens;
  for (const token of routed) {
    const found = FAMILY_TOKENS.find(([needle]) => token === needle || token.startsWith(`${needle}-`) || token.startsWith(`${needle}.`));
    if (found) return found[1];
  }
  const explicit = routed[0]?.split(/[-.]/)[0];
  return explicit || "unknown";
}

const distinct = (items) => [...new Set(items.filter(Boolean))];

/** Conserva il configurato quando è indipendente; altrimenti usa il primo sano in ordine lessicografico. */
export async function selectReviewer({ configured, authorModels = [], served = [], isHealthy = async () => false }) {
  const family = modelFamily(configured);
  const authorFamilies = distinct(authorModels.map(modelFamily)).sort();
  const result = (model, reason, fallback = false) => ({ model, family: modelFamily(model), authorFamilies, reason, fallback });
  if (family !== "unknown" && !authorFamilies.includes(family)) return result(configured, "configured-different-family");
  const candidates = distinct(served)
    .filter((model) => model !== configured)
    .filter((model) => {
      const candidateFamily = modelFamily(model);
      return candidateFamily !== "unknown" && !authorFamilies.includes(candidateFamily);
    })
    .sort();
  for (const model of candidates) {
    if (await isHealthy(model)) return result(model, "selected-different-family");
  }
  return result(configured, "no-healthy-different-family", true);
}
