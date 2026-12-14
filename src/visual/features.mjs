// Feature map del progetto (yano-features.json, versionato nel repo): le funzioni come le vede
// l'utente, ognuna con i passi per usarla e cosa deve vedersi. Il motore le riesegue a ogni QA visuale
// senza modelli (gratis e deterministico); il modello di visione serve solo per ciò che la mappa non copre.
// Ogni valore entra nel codice del browser solo come letterale JSON: il file non può iniettare codice.
import fs from "node:fs";
import path from "node:path";

export const FEATURES_FILE = "yano-features.json";
const STEP_KINDS = ["goto", "click", "clickSelector", "fill", "press", "wait"];
const EXPECT_KINDS = ["text", "selector", "url", "noText"];
const MAX_FEATURES = 40;

const str = (v) => typeof v === "string" && v.length > 0 && v.length <= 300;
const validStep = (s) => {
  const k = Object.keys(s ?? {});
  if (k.length !== 1 || !STEP_KINDS.includes(k[0])) return false;
  const v = s[k[0]];
  if (k[0] === "fill") return v && (str(v.selector) || str(v.label)) && typeof v.value === "string" && v.value.length <= 300;
  if (k[0] === "wait") return Number.isInteger(v) && v >= 0 && v <= 10_000;
  if (k[0] === "goto") return str(v) && v.startsWith("/");
  return str(v);
};
const validExpect = (e) => {
  const k = Object.keys(e ?? {});
  return k.length === 1 && EXPECT_KINDS.includes(k[0]) && str(e[k[0]]);
};

export function readFeatures(dir) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(dir, FEATURES_FILE), "utf8")); } catch (err) {
    if (err.code === "ENOENT") return { features: [], error: null };
    return { features: [], error: `${FEATURES_FILE} non leggibile: ${err.message}` };
  }
  const list = Array.isArray(raw) ? raw : raw?.features;
  if (!Array.isArray(list)) return { features: [], error: `${FEATURES_FILE}: serve una lista "features"` };
  const bad = list.find((f) => !f || !/^[\w.-]{1,80}$/.test(f.id ?? "") || !str(f.title) || !Array.isArray(f.steps) || !f.steps.every(validStep) || !Array.isArray(f.expect) || !f.expect.length || !f.expect.every(validExpect));
  if (bad) return { features: [], error: `${FEATURES_FILE}: voce non valida (${String(bad?.id ?? JSON.stringify(bad)).slice(0, 80)}): servono id, title, steps e expect validi` };
  return { features: list.slice(0, MAX_FEATURES), error: null };
}

const J = (v) => JSON.stringify(v);
const stepCode = (s) => {
  const [k, v] = Object.entries(s)[0];
  if (k === "goto") return `await page.goto(base + ${J(v.slice(1))}, { waitUntil: 'networkidle' });`;
  if (k === "click") return `await page.getByText(${J(v)}).first().click({ timeout: 5000 });`;
  if (k === "clickSelector") return `await page.locator(${J(v)}).first().click({ timeout: 5000 });`;
  if (k === "fill") return v.selector ? `await page.locator(${J(v.selector)}).first().fill(${J(v.value)}, { timeout: 5000 });` : `await page.getByLabel(${J(v.label)}).first().fill(${J(v.value)}, { timeout: 5000 });`;
  if (k === "press") return `await page.keyboard.press(${J(v)});`;
  return `await page.waitForTimeout(${Number(v)});`;
};
const expectCode = (e) => {
  const [k, v] = Object.entries(e)[0];
  if (k === "text") return `if (!(await page.getByText(${J(v)}).first().isVisible())) throw new Error('testo non visibile: ' + ${J(v)});`;
  if (k === "noText") return `if (await page.getByText(${J(v)}).first().isVisible().catch(() => false)) throw new Error('testo che non deve esserci: ' + ${J(v)});`;
  if (k === "selector") return `if (!(await page.locator(${J(v)}).first().isVisible())) throw new Error('elemento non visibile: ' + ${J(v)});`;
  return `if (!new URL(page.url()).pathname.startsWith(${J(v)})) throw new Error('pagina sbagliata: ' + new URL(page.url()).pathname);`;
};

// Un solo run-code per funzione: torna {ok} oppure {ok:false, error} sulla prima riga (come gli altri).
export function flowCode(feature, url) {
  const body = [...feature.steps.map(stepCode), ...feature.expect.map(expectCode)].join(" ");
  return `async page => { const base = ${J(url)}; try { await page.goto(base, { waitUntil: 'networkidle' }); ${body} return { ok: true }; } catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 300) }; } }`;
}

// Le etichette del piano che la mappa copre già (titolo, testi cliccati o attesi): per quelle non
// serve chiedere al modello di visione.
export function covered(features, labels) {
  const words = features.flatMap((f) => [f.title, ...f.steps.flatMap((s) => { const v = Object.values(s)[0]; return typeof v === "string" ? [v] : v && typeof v === "object" ? [v.label, v.selector].filter(Boolean) : []; }), ...f.expect.map((e) => Object.values(e)[0])]).map((x) => String(x).toLowerCase());
  return labels.filter((l) => words.some((w) => w.includes(l.toLowerCase())));
}
