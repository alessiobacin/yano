// Conteggio dei token di un incarico. La forma è quella del contratto (docs/api-contract.md, punto A).
const FIELDS = ["inferences", "input", "output", "cacheRead", "cacheWrite", "maxContext", "compactions"];

const num = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

export const emptyUsage = () => ({ inferences: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, maxContext: 0, compactions: 0 });

// Il contesto massimo: la forma del contratto (maxContext) o quella grezza di pi (totalTokens).
const ctxOf = (u) => u?.maxContext ?? u?.totalTokens;

// Somma due conteggi: maxContext è il massimo, non la somma. Accetta anche l'usage grezzo di pi.
export function addUsage(acc, usage = {}) {
  const a = acc ?? {};
  const out = {};
  for (const k of FIELDS) out[k] = k === "maxContext" ? Math.max(num(ctxOf(a)), num(ctxOf(usage))) : num(a[k]) + num(usage?.[k]);
  return out;
}

// 120000 → "120 000": nel diario si legge, nei conti resta il numero vero.
export const formatTokens = (n) => (Number.isFinite(n) && n >= 0 ? String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ") : "-");
