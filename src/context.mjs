// Contesto delle inferenze: quando pi deve compattare, e le impostazioni che lo dicono.
// Solo calcolo: nessun LLM, nessun effetto fuori dai file che riceve.
import fs from "node:fs";
import { effectiveLimits, parseEnvNumber } from "./limits.mjs";

// La finestra che pi attribuisce a un modello che non conosce: quella del provider llmproxy.
export const DEFAULT_WINDOW = 1000000;
// Il minimo che pi tiene da parte per la risposta: sotto, la soglia scenderebbe troppo.
export const RESERVE = 16384;

const SELECTOR_KEYS = ["role", "team", "round"];
const LIMITS_TEMPLATE = new URL("../config/limits.json", import.meta.url);

// Il selettore ammette solo role/team/round: niente env, config o level iniettati da chi chiama.
function selectorOptions(selector) {
  if (selector === undefined) return {};
  if (selector === null || typeof selector !== "object" || Array.isArray(selector)) throw new Error("compactTokens: selettore non valido, oggetto atteso");
  const proto = Object.getPrototypeOf(selector);
  if (proto !== Object.prototype && proto !== null) throw new Error("compactTokens: selettore non valido, oggetto atteso");
  const opts = {};
  for (const key of Object.keys(selector)) {
    if (!SELECTOR_KEYS.includes(key)) throw new Error(`compactTokens: opzione sconosciuta ${key}`);
    opts[key] = selector[key];
  }
  // Il giro reale cresce oltre i livelli del template (maxRounds, escalation, merge): si ferma a L0..L3
  // invece di lanciare, altrimenti la rete di sicurezza dell'estensione resterebbe muta.
  if (Number.isInteger(opts.round)) opts.round = Math.max(0, Math.min(3, opts.round));
  return opts;
}

// Un numero oltre la finestra di pi non è una soglia: spegnerebbe compattazione e rete di sicurezza.
const usableThreshold = (n) => n !== null && n <= DEFAULT_WINDOW;

// La soglia configurabile: esplicito valido > env valida > configurazione (file attivo e selettore).
// Tutto ciò che non è valido ricade sul valore configurato, mai su un numero scritto qui.
export function compactTokens(value, selector = {}) {
  if (value !== undefined) {
    const explicit = parseEnvNumber(value);
    if (usableThreshold(explicit)) return explicit;
  }
  const env = { ...process.env };
  if (!usableThreshold(parseEnvNumber(env.YANO_CONTEXT_TOKENS))) delete env.YANO_CONTEXT_TOKENS;
  if (usableThreshold(parseEnvNumber(env.YANO_CONTEXT_TOKENS))) return parseEnvNumber(env.YANO_CONTEXT_TOKENS);
  const opts = selectorOptions(selector);
  let fromConfig;
  try {
    fromConfig = effectiveLimits({ ...opts, env }).contextTokens;
  } catch (err) {
    // File attivo corrotto, lock non ottenuto o cartella inaccessibile: degrada sul template.
    // Un selettore non valido continua a essere rifiutato anche col config del template.
    const config = JSON.parse(fs.readFileSync(LIMITS_TEMPLATE, "utf8"));
    fromConfig = effectiveLimits({ ...opts, env, config }).contextTokens;
  }
  // Il file attivo è scritto dall'utente ma validateConfig non mette un tetto: una soglia oltre la
  // finestra spegnerebbe compattazione e rete di sicurezza. Oltre il tetto si ricade sul template
  // (stesso selettore); se anche quello è fuori tetto, errore chiaro invece di una soglia assurda.
  if (usableThreshold(fromConfig)) return fromConfig;
  const config = JSON.parse(fs.readFileSync(LIMITS_TEMPLATE, "utf8"));
  const fromTemplate = effectiveLimits({ ...opts, env, config }).contextTokens;
  if (!usableThreshold(fromTemplate)) throw new Error("compactTokens: soglia configurata oltre la finestra (" + fromTemplate + "), correggi config/limits.json");
  return fromTemplate;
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
// la soglia di `factor` volte (default 1,25) e non si è già provato da meno di `gapMs` (default 1 minuto).
export function mustForceCompaction({ tokens, threshold = compactTokens(), last = 0, now = Date.now(), factor = 1.25, gapMs = 60000 } = {}) {
  if (!Number.isFinite(tokens) || tokens <= threshold * factor) return false;
  return now - last >= gapMs;
}
