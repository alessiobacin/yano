// Provider di modelli diretti (oltre a llmProxy): OpenAI, Anthropic, Z.ai, OpenRouter… e quelli aggiunti a mano.
// La chiave resta sul Mac (~/.yano/.env, LLM_<PROVIDER>_API_KEY): gli agenti passano dal gateway con la password
// del team. Un modello diretto si scrive `direct.<provider>:<modello>`; senza prefisso è di llmProxy.
import path from "node:path";
import { DIRECT_MODEL, HOME, agentModels, readJson, writeJson } from "./config.mjs";
import * as env from "./env.mjs";

// api: il formato che pi sa parlare. base: a cui pi aggiunge /v1/messages, /chat/completions o /responses.
export const BUILTIN = {
  openai: { label: "OpenAI", api: "openai-responses", base: "https://api.openai.com/v1", keyUrl: "https://platform.openai.com/api-keys" },
  anthropic: { label: "Anthropic", api: "anthropic-messages", base: "https://api.anthropic.com", models: "https://api.anthropic.com/v1/models?limit=200", keyUrl: "https://console.anthropic.com/settings/keys" },
  zai: { label: "Z.ai", api: "anthropic-messages", base: "https://api.z.ai/api/anthropic", models: "https://api.z.ai/api/paas/v4/models", keyUrl: "https://z.ai/manage-apikey/apikey-list" },
  openrouter: { label: "OpenRouter", api: "openai-completions", base: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/keys" },
  google: { label: "Google Gemini", api: "openai-completions", base: "https://generativelanguage.googleapis.com/v1beta/openai", keyUrl: "https://aistudio.google.com/apikey" },
  deepseek: { label: "DeepSeek", api: "anthropic-messages", base: "https://api.deepseek.com/anthropic", models: "https://api.deepseek.com/models", keyUrl: "https://platform.deepseek.com/api_keys" },
  moonshot: { label: "Moonshot (Kimi)", api: "anthropic-messages", base: "https://api.moonshot.ai/anthropic", models: "https://api.moonshot.ai/v1/models", keyUrl: "https://platform.moonshot.ai/console/api-keys" },
  mistral: { label: "Mistral", api: "openai-completions", base: "https://api.mistral.ai/v1", keyUrl: "https://console.mistral.ai/api-keys" },
  xai: { label: "xAI (Grok)", api: "openai-completions", base: "https://api.x.ai/v1", keyUrl: "https://console.x.ai" },
  groq: { label: "Groq", api: "openai-completions", base: "https://api.groq.com/openai/v1", keyUrl: "https://console.groq.com/keys" },
};
const APIS = { openai: "openai-completions", anthropic: "anthropic-messages" };
const ID = /^[a-z][a-z0-9-]{1,30}$/;
const MODEL = /^[A-Za-z0-9._:/@-]{1,100}$/;
const customFile = () => path.join(HOME, "providers.json");

const custom = () => {
  try { return readJson(customFile()).providers ?? {}; } catch { return {}; }
};
export const all = () => ({ ...BUILTIN, ...custom() });
export const get = (id) => (Object.hasOwn(all(), id) ? all()[id] : null);
export const keyName = (id) => `LLM_${id.toUpperCase().replace(/-/g, "_")}_API_KEY`;
// Un servizio locale (Ollama, LM Studio) non vuole la chiave.
export const key = (id) => env.value(keyName(id)) || (get(id)?.noKey ? "local" : "");

/** `direct.openai:gpt-x` → { provider: "openai", model: "gpt-x" }; null per i modelli di llmProxy. */
export function parse(id) {
  const m = DIRECT_MODEL.exec(String(id ?? ""));
  return m ? { provider: m[1], model: m[2] } : null;
}
export const isDirect = (id) => parse(id) !== null;
export const idOf = (provider, model) => `direct.${provider}:${model}`;

export function add(id, { url, api = "openai", label, noKey = false }) {
  if (!ID.test(id ?? "")) throw new Error("provider name: lowercase letters, digits and dashes");
  if (BUILTIN[id]) throw new Error(`${id} is already built in: it only needs the key`);
  if (!APIS[api]) throw new Error("the format is openai or anthropic");
  const base = new URL(url);
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.search) throw new Error("the address must be http(s), without credentials or query");
  const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(base.hostname);
  if (base.protocol === "http:" && !local) throw new Error("http is allowed only on the local network: use https");
  const list = custom();
  list[id] = { label: label || id, api: APIS[api], base: url.replace(/\/+$/, ""), custom: true, ...(noKey ? { noKey: true } : {}) };
  writeJson(customFile(), { version: 1, providers: list });
  return list[id];
}

export function remove(id) {
  const list = custom();
  if (!list[id]) throw new Error(`${id} was not added by hand`);
  delete list[id];
  writeJson(customFile(), { version: 1, providers: list });
}

/** Nome, etichetta e se la chiave c'è: mai i valori. */
export const overview = () => Object.entries(all()).map(([id, p]) => ({ id, label: p.label, keyName: keyName(id), ready: Boolean(key(id)), custom: Boolean(p.custom), ...(p.keyUrl ? { keyUrl: p.keyUrl } : {}) }));

export function headers(id, secret = key(id)) {
  const p = get(id);
  if (p.api !== "anthropic-messages") return { authorization: `Bearer ${secret}` };
  // Anthropic vuole solo x-api-key; i compatibili accettano chi l'uno chi l'altro.
  return { "x-api-key": secret, "anthropic-version": "2023-06-01", ...(id === "anthropic" ? {} : { authorization: `Bearer ${secret}` }) };
}

const ROUTES = { "anthropic-messages": ["/v1/messages", "/v1/messages/count_tokens"], "openai-completions": ["/chat/completions"], "openai-responses": ["/responses"] };

/** Destinazione di una richiesta di un agente (null = rotta non ammessa): solo inferenza. */
export function target(id, route) {
  const p = get(id);
  return p && ROUTES[p.api].includes(route) ? p.base + route : null;
}

const NOT_CHAT = /embed|tts|whisper|dall-e|image|audio|moderation|realtime|transcri|sora|davinci|babbage|rerank|ocr|imagen|veo|lyria/i;
const need = (id) => {
  if (!get(id)) throw new Error(`unknown provider: ${id} (${Object.keys(all()).join(", ")})`);
  const secret = key(id);
  if (!secret) throw new Error(`missing key for ${get(id).label}: yano env set ${keyName(id)}`);
  return secret;
};

export async function listModels(id, { fetcher = fetch } = {}) {
  const secret = need(id);
  const p = get(id);
  const res = await fetcher(p.models ?? `${p.base}${p.api === "anthropic-messages" ? "/v1" : ""}/models`, { headers: { ...headers(id, secret), authorization: id === "anthropic" ? "" : `Bearer ${secret}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${p.label}: HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (key rejected)" : ""}`);
  const body = await res.json();
  return (body.data ?? body.models ?? []).map((m) => String(m.id ?? m.name ?? "").replace(/^models\//, "")).filter((m) => MODEL.test(m) && !NOT_CHAT.test(m)).sort();
}

/** Una richiesta vera e piccola: il modello risponde con questa chiave? */
export async function probe(id, { fetcher = fetch, timeoutMs = 60_000 } = {}) {
  const at = parse(id);
  const name = `model ${id}`;
  try {
    const secret = need(at.provider);
    const p = get(at.provider);
    const ask = "Reply only: ok";
    const [route, body] = p.api === "anthropic-messages" ? ["/v1/messages", { model: at.model, max_tokens: 16, messages: [{ role: "user", content: ask }] }]
      : p.api === "openai-responses" ? ["/responses", { model: at.model, input: ask }]
        : ["/chat/completions", { model: at.model, messages: [{ role: "user", content: ask }] }];
    const res = await fetcher(p.base + route, { method: "POST", headers: { ...headers(at.provider, secret), "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return { name, ok: true, detail: `answered by ${p.label}` };
    const text = (await res.text()).replaceAll(secret, "***");
    return { name, ok: false, detail: `${p.label}: HTTP ${res.status} ${/"message"\s*:\s*"([^"]{1,200})/.exec(text)?.[1] ?? ""}`.trim() };
  } catch (err) {
    return { name, ok: false, detail: err.message };
  }
}

/** Provider per models.json di pi nel container: indirizzo del gateway e password del team, mai la chiave. */
export function forPi(gateway, token, contextWindow = 1_000_000) {
  return Object.fromEntries(Object.entries(all()).map(([id, p]) => [`direct-${id}`, { api: p.api, baseUrl: `${gateway}/direct/${id}`, apiKey: token, models: [{ id: "auto", name: p.label, contextWindow, input: ["text", "image"] }] }]));
}
/** Argomenti di pi per un modello, diretto o di llmProxy. */
export const piArgs = (model) => {
  const at = parse(model);
  return at ? ["--provider", `direct-${at.provider}`, "--model", at.model] : ["--provider", "llmproxy", "--model", model];
};

/** Un team può usare solo i modelli diretti scelti per i suoi agenti (anche quelli di un task già partito). */
export const allowed = (team, model) => (agentModels().used[team] ?? []).includes(model);
