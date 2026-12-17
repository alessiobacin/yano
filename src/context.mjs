// Contesto delle inferenze: quando pi deve compattare, e le impostazioni che lo dicono.
// Solo calcolo: nessun LLM, nessun effetto fuori dai file che riceve.
import fs from "node:fs";

// 80k: ogni inferenza rilegge tutto il contesto; i dati reali (2,7 miliardi di token letti dalla cache) lo pagano.
export const DEFAULT_TOKENS = 50000;
// La finestra che pi attribuisce a un modello che non conosce: quella del provider llmproxy.
export const DEFAULT_WINDOW = 1000000;
// Il minimo che pi tiene da parte per la risposta: sotto, la soglia scenderebbe troppo.
export const RESERVE = 16384;

// La soglia configurabile: YANO_CONTEXT_TOKENS se è un intero positivo scritto in cifre, altrimenti 80000.
export function compactTokens(value = process.env.YANO_CONTEXT_TOKENS) {
  const n = typeof value === "number" ? value : /^\s*\d+\s*$/.test(String(value ?? "")) ? Number(value) : NaN;
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_TOKENS;
}

// Blocco "compaction" di pi. La soglia si ottiene con reserveTokens = finestra - soglia:
// pi compatta sopra min(finestra - reserveTokens, finestra * 90%) (docs/compaction.md di pi).
// Un modello con finestra piccola non ha override: il default di pi (finestra - 16384) è già sotto.
export function compactionFor(models = [], threshold = compactTokens()) {
  const modelOverrides = {};
  for (const m of models) {
    const window = m?.contextWindow;
    if (!m?.id || !Number.isInteger(window) || !(window - threshold > RESERVE)) continue;
    modelOverrides[`llmproxy/${m.id}`] = { reserveTokens: window - threshold };
  }
  // Gli agenti partono con il nome VERO del modello (--model z-ai/glm-…): pi non lo conosce, lo costruisce
  // dalla finestra del provider (1M) e un override con chiave "llmproxy/llmproxy" non lo raggiunge mai.
  // Senza una soglia globale pi compatta a finestra - 16384 (~984k): i contesti arrivavano a 900k token.
  const window = Math.max(0, ...models.map((m) => (Number.isInteger(m?.contextWindow) ? m.contextWindow : 0)));
  const globalWindow = window || DEFAULT_WINDOW;
  return {
    enabled: true,
    ...(globalWindow - threshold > RESERVE ? { reserveTokens: globalWindow - threshold } : {}),
    keepRecentTokens: 20000,
    // Rete di sicurezza se l'estensione non è attiva: reserveTokens grandi alzerebbero il tetto del riepilogo.
    summaryMaxTokens: 8000,
    ...(Object.keys(modelOverrides).length ? { modelOverrides } : {}),
  };
}

// La soglia che pi applicherà davvero, per un modello: serve a `yano context` e ai test.
export const effectiveThreshold = (window, override) => {
  const reserve = override?.reserveTokens ?? RESERVE;
  return Math.min(window - reserve, Math.floor((window * 90) / 100));
};

// settings.json dell'agente: il resto del file resta com'è, il blocco compaction è nostro.
export const agentSettings = (base = {}, models = [], threshold = compactTokens()) => ({ ...base, compaction: compactionFor(models, threshold) });

// L'id di sessione che va a llmProxy come x-opencode-session (cache dei prompt): un solo punto di
// validazione, condiviso da gateway, estensione e prova. Valore non conforme → nessun header.
export const cacheSessionId = (id) => (typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id) ? id : null);

// I modelli che llmProxy ha scritto nel models.json del Mac (array di { id, contextWindow, ... }).
export function readModels(file) {
  try {
    const models = JSON.parse(fs.readFileSync(file, "utf8"))?.providers?.llmproxy?.models;
    return Array.isArray(models) ? models : [];
  } catch {
    return [];
  }
}

// Rete di sicurezza: se pi non compatta da solo, lo fa l'estensione. Scatta quando il contesto supera
// la soglia di `factor` volte (default 1,25) e non si è già provato da meno di `gapMs` (default 2 minuti).
export function mustForceCompaction({ tokens, threshold = compactTokens(), last = 0, now = Date.now(), factor = 1.25, gapMs = 120000 } = {}) {
  if (!Number.isFinite(tokens) || tokens <= threshold * factor) return false;
  return now - last >= gapMs;
}
