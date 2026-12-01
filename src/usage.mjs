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

// Quanto è stato interpellato il capo del team: solo le voci terminali contano (contratto v32, D).
// `assign` è l'incarico che parte, non una risposta: contarlo gonfierebbe il numero.
const MANAGER_ENTRIES = new Set(["deliver", "question", "blocked"]);

export function managerUse(task) {
  const role = task.manager?.role ?? task.playbook?.escalateTo ?? null;
  const calls = (task.history ?? []).filter((h) => h.role === role && MANAGER_ENTRIES.has(h.type));
  return { role, model: task.manager?.model ?? null, calls: calls.length, usage: calls.reduce((acc, h) => addUsage(acc, h.usage), emptyUsage()) };
}

// La riga che si legge in `yano status` e nel diario: nessun giudizio, solo il numero.
export function managerLine(task) {
  const { role, model, calls, usage } = managerUse(task);
  const name = `${role ?? "capo"} (${model ?? "modello non dichiarato"})`;
  if (!calls) return `manager: ${name} — non interpellato`;
  return `manager: ${name} — ${calls} interventi, ${formatTokens(usage.input)} token in, ${formatTokens(usage.output)} out`;
}
