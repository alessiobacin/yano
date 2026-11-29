// Client verso llmProxy per la QA visuale. La risposta del modello è dato non fidato: si estrae
// solo il primo oggetto con x/y numerici o absent, nient'altro. Nessuna esecuzione, nessun log.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "../config.mjs";

const SYSTEM = 'Sei un controllore di interfacce. Rispondi SOLO con un oggetto JSON: {"x":<0-1000>,"y":<0-1000>} con il punto da cliccare, oppure {"absent":true} se l elemento non c è. Nessun altro testo.';

export function modelsFile() {
  return process.env.YANO_VISUAL_MODELS || path.join(ROOT, "src", "visual", "models.json");
}

export function loadModels(file = modelsFile()) {
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  return {
    maxCalls: Number(process.env.YANO_VISUAL_MAX_CALLS || json.maxCalls || 16),
    timeoutMs: Number(process.env.YANO_VISUAL_TIMEOUT_MS || json.timeoutMs || 30000),
    models: Array.isArray(json.models) ? json.models : [],
  };
}

// Base e chiave di llmProxy: sul Mac il provider di pi, nel container il gateway del team.
export function llmTarget(env = process.env) {
  if (env.YANO_VISUAL_LLM) return { base: env.YANO_VISUAL_LLM.replace(/\/$/, ""), key: env.YANO_TEAM_TOKEN || "local" };
  if (env.YANO_TEAM_TOKEN) return { base: "http://host.docker.internal:7046/llm", key: env.YANO_TEAM_TOKEN };
  const p = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "models.json"), "utf8")).providers.llmproxy;
  return { base: p.baseUrl.replace(/\/$/, "").replace(/\/v1$/, ""), key: p.apiKey };
}

// Primo oggetto JSON con x/y numerici o absent: true. Tutto il resto si ignora.
export function parseAnswer(text) {
  for (const m of String(text ?? "").matchAll(/\{[^{}]*\}/g)) {
    let o;
    try { o = JSON.parse(m[0]); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    if (o.absent === true) return { absent: true };
    if (Number.isFinite(o.x) && Number.isFinite(o.y)) return { x: o.x, y: o.y };
  }
  return null;
}

// Formato delle coordinate: proprietà del modello, non costante nel codice.
export function toPixels(answer, coords, size) {
  if (!answer || answer.absent) return null;
  if (!coords) return null;
  if (coords.space === "normalized") {
    const max = Number(coords.max) || 1000;
    return { x: Math.round((answer.x / max) * size.width), y: Math.round((answer.y / max) * size.height) };
  }
  if (coords.space === "pixels") return { x: Math.round(answer.x), y: Math.round(answer.y) };
  return null; // spazio sconosciuto: risposta scartata, mai interpretata a caso
}

const textOf = (json) => (json?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");

// Una chiamata: timeout, HTTP non 2xx o corpo illeggibile = quella chiamata è fallita.
export async function askOne({ base, key, model, image, question, timeoutMs = 30_000, fetch = globalThis.fetch }) {
  const body = JSON.stringify({
    model: model.id,
    max_tokens: 300,
    system: SYSTEM,
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
      { type: "text", text: question },
    ] }],
  });
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, authorization: `Bearer ${key}`, "x-llmproxy-strict-model": "true" },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const answer = parseAnswer(textOf(await res.json()));
  if (!answer) throw new Error("risposta non interpretabile");
  return answer;
}
