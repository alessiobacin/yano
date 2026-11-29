// Funzioni deterministiche eseguite nel browser dalla QA visuale. Non leggono né riportano il
// testo della pagina: solo posizioni e selettori brevi (tag, id, classi).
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

// Costruisce il codice passato a `playwright-cli run-code`: la funzione qui sopra, invocata nel
// browser con page.evaluate. Restano pure stringhe: nessun testo della pagina viaggia con esse.
export const code = {
  console: `async page => { const e = []; page.on("console", (m) => { if (m.type() === "error") e.push(1) }); page.on("pageerror", () => e.push(1)); await page.reload({ waitUntil: "networkidle" }); return { count: e.length } }`,
  overflow: (w, h) => `async page => page.evaluate(([w, h]) => (${overflowProbe.toString()})(w, h), [${w}, ${h}])`,
  label: (label) => `async page => page.evaluate((label) => (${labelProbe.toString()})(label), ${JSON.stringify(label)})`,
  hit: (x, y) => `async page => page.evaluate(([x, y]) => (${hitProbe.toString()})(x, y), [${x}, ${y}])`,
  axe: (path) => `async page => { await page.addScriptTag({ path: ${JSON.stringify(path)} }); return await page.evaluate(async () => { const r = await window.axe.run(document, { resultTypes: ["violations"] }); return (r.violations || []).filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => ({ rule: v.id, impact: v.impact, target: (v.nodes[0] && v.nodes[0].target || []).join(" ") })); }); }`,
};
