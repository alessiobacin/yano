// Funzioni deterministiche eseguite nel browser dalla QA visuale. Non leggono né riportano il
// testo della pagina: solo posizioni e selettori brevi (tag, id, classi).
import { MEASURES } from "./measures.mjs";
export function overflowProbe(w, h) {
  const short = (el) => [el.tagName.toLowerCase(), el.id && `#${el.id}`, ...(el.classList || [])].join("");
  const out = [];
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (el.scrollWidth > el.clientWidth + 1 || r.right > w + 1) {
      out.push({ selector: short(el) });
      if (out.length >= 5) break;
    }
  }
  return out;
}

// Scorrimento orizzontale: la pagina è più larga della finestra. In emulazione mobile il browser
// allarga il viewport per farci stare il contenuto (zoom out), quindi innerWidth non è la misura
// richiesta: il confronto con la misura vera lo fa il chiamante.
export function hscrollProbe() {
  const el = document.scrollingElement || document.documentElement;
  return { scrollWidth: el.scrollWidth, innerWidth: window.innerWidth };
}

// Aree toccabili più piccole del minimo: solo interattivi visibili, mai il testo.
export function tapTargetProbe(min) {
  const short = (el) => [el.tagName.toLowerCase(), el.id && `#${el.id}`, ...(el.classList || [])].join("");
  const out = [];
  for (const el of document.querySelectorAll("a,button,input,select,textarea,[role=button],[role=tab],[role=menuitem]")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || cs.opacity === "0") continue;
    // Un link dentro un testo si tocca come il testo, non è un bersaglio a sé.
    // shortcut: display inline, da rivedere se un link inline resta un'azione principale.
    if (el.tagName === "A" && cs.display === "inline") continue;
    if (Math.min(r.width, r.height) >= min) continue;
    out.push({ selector: short(el), w: Math.round(r.width), h: Math.round(r.height) });
    if (out.length >= 5) break;
  }
  return out;
}

export function labelProbe(label) {
  const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const want = norm(label);
  if (!want) return { present: false };
  const els = document.querySelectorAll("a,button,input,select,textarea,label,[role],[aria-label],[alt],[title],[placeholder]");
  for (const el of els) {
    const values = [el.textContent, el.getAttribute("aria-label"), el.getAttribute("alt"), el.getAttribute("title"), el.getAttribute("placeholder")].map(norm);
    if (values.some((v) => v && (v === want || v.includes(want)))) {
      const r = el.getBoundingClientRect();
      return { present: true, selector: [el.tagName.toLowerCase(), el.id && `#${el.id}`, ...(el.classList || [])].join(""), rect: { x: r.x, y: r.y, w: r.width, h: r.height } };
    }
  }
  return { present: false };
}

export function hitProbe(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return { hit: false };
  return { hit: true };
}

// Una sola traversata del browser per i controlli deterministici: ogni `run-code` separato costa
// più della logica stessa. Resta una stringa: girà dentro `page.evaluate`, non in Node.
const probeInBrowser = `async ({ w, h, label, x, y, axePath }) => {
  const rect = (${labelProbe.toString()})(label);
  const cx = x ?? (rect.rect ? Math.round(rect.rect.x + rect.rect.w / 2) : 0);
  const cy = y ?? (rect.rect ? Math.round(rect.rect.y + rect.rect.h / 2) : 0);
  const out = { overflow: (${overflowProbe.toString()})(w, h), labelRect: rect, hit: (${hitProbe.toString()})(cx, cy), axe: { status: "missing", violations: [] } };
  if (window.axe && window.axe.run) {
    const r = await window.axe.run(document, { resultTypes: ["violations"] });
    out.axe = { status: "ok", violations: (r.violations || []).filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => ({ rule: v.id, impact: v.impact, selector: (v.nodes[0] && v.nodes[0].target || []).join(" ") })) };
  }
  return out;
}`;

// Costruisce il codice passato a `playwright-cli run-code`: la funzione qui sopra, invocata nel
// browser con page.evaluate. Restano pure stringhe: nessun testo della pagina viaggia con esse.
export const code = {
  // Un solo run-code per tutti i controlli: il resize prima del reload serve a non perdere gli
  // errori console della pagina ricaricata. I campi sono quelli dei controlli separati di prima.
  probe: ({ width = MEASURES[0].width, height = MEASURES[0].height, label, x, y, axe }) => `async page => { const e = []; page.on("console", (m) => { if (m.type() === "error") e.push(1) }); page.on("pageerror", () => e.push(1)); await page.setViewportSize({ width: ${width}, height: ${height} }); await page.reload({ waitUntil: "networkidle" }); if (${JSON.stringify(axe)}) { try { await page.addScriptTag({ path: ${JSON.stringify(axe)} }); } catch { try { await page.addInitScript({ path: ${JSON.stringify(axe)} }); await page.reload({ waitUntil: "networkidle" }); } catch {} } } const r = await page.evaluate((${probeInBrowser}), { w: ${width}, h: ${height}, label: ${JSON.stringify(label)}, x: ${x ?? "null"}, y: ${y ?? "null"} }); return { consoleErrors: e.length, ...r }; }`,
  console: `async page => { const e = []; page.on("console", (m) => { if (m.type() === "error") e.push(1) }); page.on("pageerror", () => e.push(1)); await page.reload({ waitUntil: "networkidle" }); return { count: e.length } }`,
  overflow: (w, h) => `async page => page.evaluate(([w, h]) => (${overflowProbe.toString()})(w, h), [${w}, ${h}])`,
  // Il risultato di run-code deve essere un oggetto: il booleano viaggia dentro.
  hscroll: `async page => page.evaluate(() => ({ hscroll: (${hscrollProbe.toString()})() }))`,  taps: (min) => `async page => page.evaluate((min) => (${tapTargetProbe.toString()})(min), ${min})`,
  label: (label) => `async page => page.evaluate((label) => (${labelProbe.toString()})(label), ${JSON.stringify(label)})`,
  hit: (x, y) => `async page => page.evaluate(([x, y]) => (${hitProbe.toString()})(x, y), [${x}, ${y}])`,
  axe: (path) => `async page => { try { await page.addScriptTag({ path: ${JSON.stringify(path)} }); } catch { await page.addInitScript({ path: ${JSON.stringify(path)} }); await page.reload({ waitUntil: "networkidle" }); } return await page.evaluate(async () => { const r = await window.axe.run(document, { resultTypes: ["violations"] }); return (r.violations || []).filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => ({ rule: v.id, impact: v.impact, target: (v.nodes[0] && v.nodes[0].target || []).join(" ") })); }); }`,
};
