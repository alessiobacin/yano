// QA a obiettivi con un modello System 1 (Celeris): un "utente sintetico" prova a raggiungere un
// obiettivo della feature map nella pagina vera. Il codice costruisce le azioni possibili, Celeris
// sceglie quale fare (una chiamata per passo), l'oracolo deterministico (expect della feature) dice
// se l'obiettivo è raggiunto, controllato dopo ogni azione. Celeris non giudica mai l'esito.
// Ordine: percorso già imparato (replay, zero modelli) → Celeris → Celeris con esplorazione.
// Riuscita solo esplorando = problema di usabilità (avviso); fallimento anche esplorando = difetto,
// con traccia ed eventi di console/rete per chi giudica. Misure: claude/yano-qa-system1-banco-di-prova-18-12.md
import { expectCode } from "./features.mjs";

export const MAX_STATE = 7600; // Celeris accetta ~8000 caratteri: stato + testo delle azioni
const MAX_ACTIONS = 60;
const J = (v) => JSON.stringify(v);
const clip = (s, n) => (s.length > n ? s.slice(0, n) + "…" : s);

// Dopo il clic su un link si aspetta il cambio di indirizzo (in sviluppo la rotta si compila e la pagina
// vecchia resta visibile per secondi). Prima di guardare la pagina si aspetta che i caricamenti dichiarati (aria-busy) finiscano.
// run-code di playwright-cli non ha URL fra i globali: i percorsi si ricavano con le espressioni regolari.
// Nel browser: elementi visibili con cui un utente interagisce, marcati con data-s1.
function inBrowser() {
  const vis = (e) => {
    if (e.checkVisibility && !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })) return false;
    if (e.closest("details:not([open]) > :not(summary)")) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const labelOf = (e) => (e.labels?.[0]?.innerText || e.getAttribute("aria-label") || e.placeholder || e.name || "").trim().split(/\s*\n+\s*/)[0];
  const els = [];
  let i = 0;
  for (const e of document.querySelectorAll("button, a[href], summary, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=menuitem]")) {
    if (!vis(e) || e.disabled) continue;
    e.dataset.s1 = String(i);
    const tag = e.tagName.toLowerCase();
    if (tag === "input" && ["checkbox", "radio"].includes(e.type)) els.push({ i, kind: "check", label: labelOf(e), checked: e.checked });
    else if (tag === "input" || tag === "textarea") els.push({ i, kind: "input", label: labelOf(e), value: e.value });
    else if (tag === "select") els.push({ i, kind: "select", label: labelOf(e), value: e.selectedOptions[0]?.text ?? "", options: [...e.options].filter((o) => o.value).map((o) => o.text) });
    else els.push({ i, kind: "click", tag: tag === "a" ? "link" : tag === "summary" ? "menu" : "bottone", label: ((e.innerText || e.textContent || "").trim().split(/\s*\n+\s*/).join(" · ") || e.getAttribute("aria-label") || e.title || "").slice(0, 160) });
    i++;
  }
  const text = [...document.querySelectorAll("h1, h2, h3, [role=alert], [role=status]")].filter(vis).map((e) => (e.getAttribute("role") === "alert" ? "AVVISO: " : "") + e.textContent.trim()).filter(Boolean).slice(0, 20);
  const main = (document.querySelector("main") || document.body).innerText.replace(/\s*\n+\s*/g, " · ");
  return { els, text, main };
}

export const code = {
  start: (url, start) => `async page => { page.__s1 = []; if (!page.__s1on) { page.__s1on = true; page.on("console", (m) => { if (m.type() === "error") page.__s1.push({ kind: "console.error", text: m.text().slice(0, 200), at: Date.now() }); }); page.on("pageerror", (e) => page.__s1.push({ kind: "pageerror", text: String(e && e.message || e).slice(0, 200), at: Date.now() })); page.on("response", (r) => { if (r.status() >= 400) page.__s1.push({ kind: "http." + r.status(), text: r.request().method() + " " + r.url().replace(/^[a-z]+:..[^/]*/i, "").split(/[?#]/)[0], at: Date.now() }); }); } await page.goto(${J(new URL(start || "/", url).href)}, { waitUntil: "networkidle" }).catch(() => {}); return { ok: true }; }`,
  observe: `async page => { await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {}); await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'), null, { timeout: 20000 }).catch(() => {}); const r = await page.evaluate(${inBrowser.toString()}); return { ...r, url: page.url().replace(/^[a-z]+:..[^/]*/i, "").split(/[?#]/)[0] || "/", now: Date.now() }; }`,
  act: (a) => `async page => { const l = page.locator('[data-s1="' + ${J(String(a.e))} + '"]').first(); try { const before = page.url(); const href = ${a.type === "click" ? 'await l.getAttribute("href").catch(() => null)' : "null"}; ${a.type === "click" ? "await l.click({ timeout: 3000 });" : a.type === "fill" ? `await l.fill(${J(a.value)}, { timeout: 3000 });` : a.type === "check" ? "await l.click({ timeout: 3000 });" : `await l.selectOption({ label: ${J(a.value)} }, { timeout: 3000 });`} if (href && !href.startsWith("#") && !before.endsWith(href)) await page.waitForURL((u) => String(u) !== before, { timeout: 15000 }).catch(() => {}); await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {}); await page.waitForTimeout(250); return { ok: true }; } catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) }; } }`,
  oracle: (expect) => `async page => { try { ${expect.map(expectCode).join(" ")} return { ok: true }; } catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) }; } }`,
  events: `async page => ({ events: page.__s1 || [] })`,
};

// Azioni possibili, costruite dal codice: Celeris sceglie solo fra queste. I valori da scrivere sono
// solo quelli dichiarati nella feature (data), mai inventati.
export function actionsOf(obs, data = {}, skip = new Set()) {
  const out = [];
  const values = Object.values(data).map(String);
  for (const e of obs.els ?? []) {
    if (e.kind === "click") out.push({ e: e.i, type: "click", text: `clic su ${e.tag} «${clip(e.label || "(senza nome)", 140)}»`, key: `click:${e.label}` });
    else if (e.kind === "check") out.push({ e: e.i, type: "check", text: `${e.checked ? "togli" : "metti"} la spunta a «${e.label}»`, key: `check:${e.label}` });
    else if (e.kind === "input") for (const v of values) { if (e.value !== v) out.push({ e: e.i, type: "fill", value: v, text: `scrivi «${v}» nel campo «${e.label}»`, key: `fill:${e.label}:${v}` }); }
    else if (e.kind === "select") for (const o of e.options ?? []) { if (e.value !== o) out.push({ e: e.i, type: "select", value: o, text: `scegli «${o}» in «${e.label}»`, key: `select:${e.label}:${o}` }); }
  }
  return out.filter((a) => !skip.has(a.key)).slice(0, MAX_ACTIONS);
}

// Stato per Celeris, tagliato per restare sotto il tetto (prima si accorcia il contenuto della pagina).
export function stateOf(feature, obs, history, acts) {
  const fixed = [
    `OBIETTIVO DELL'UTENTE: ${feature.goal}`,
    ...(feature.data ? [`DATI DA USARE: ${Object.entries(feature.data).map(([k, v]) => `${k}=${v}`).join(", ")}`] : []),
    `PAGINA ATTUALE: ${obs.url}`,
    ...(obs.text ?? []).map((t) => clip(t, 160)),
    "AZIONI GIÀ FATTE:", ...(history.length ? history.slice(-12).map((h, n) => `${n + 1}. ${h}`) : ["nessuna"]),
  ].join("\n");
  const used = fixed.length + acts.reduce((n, a) => n + a.text.length + 8, 0) + 40;
  const room = Math.max(0, Math.min(2500, MAX_STATE - used));
  return room > 200 ? `${fixed}\nCONTENUTO DELLA PAGINA (inizio): ${clip(obs.main ?? "", room)}` : fixed;
}

// Client Celeris: nel container passa dal gateway del team (la chiave resta sul Mac).
export function celerisClient({ base, key, fetch = globalThis.fetch, timeoutMs = 8000 }) {
  return async (state, acts) => {
    const criteria = Object.fromEntries(acts.map((a, n) => [`A${n + 1}`, a.text]));
    const t = Date.now();
    const r = await fetch(`${base}/v1/systemone`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "celeris-1.1-decision", state, questions: { next: { type: "choice", instructions: "Quale azione fa avanzare di più verso l'obiettivo, come farebbe un utente normale?", criteria, x_celeris: { explain: false } } } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Celeris ${r.status}: ${String(d?.error?.message ?? "").slice(0, 120)}`);
    const next = d?.answers?.next;
    const pick = Number(String(next?.choice ?? "").slice(1)) - 1;
    if (!Number.isInteger(pick) || pick < 0 || pick >= acts.length) throw new Error("risposta di Celeris non valida");
    return { pick, probs: acts.map((_, k) => Number(next.probabilities?.[`A${k + 1}`] ?? 0)), inTok: Number(d?.usage?.input_tokens) || 0, ms: Date.now() - t };
  };
}

// Eventi della pagina con la certezza che indicano: si basa sulle prove, non su un modello.
export function grade(events, actTimes = []) {
  return events.map((e) => {
    const since = Math.min(...actTimes.map((t) => (e.at >= t ? e.at - t : Infinity)), Infinity);
    const level = e.kind === "pageerror" || /^http\.5/.test(e.kind) ? "certo" : (e.kind === "console.error" || /^http\.4/.test(e.kind)) && since < 3000 && !/favicon/i.test(e.text) ? "probabile" : "rumore";
    return { kind: e.kind, text: e.text, level };
  });
}

// Un tentativo: replay (decide null + keys) o decisore. Oracolo dopo ogni azione.
export async function attempt({ run, feature, url, decide = null, keys = null, explore = false, maxSteps = 10 }) {
  const history = [], learned = [], actTimes = [];
  const seen = {}, failed = new Set();
  let calls = 0, inTok = 0, stop = "max", ok = false;
  await run(code.start(url, feature.start));
  if ((await run(code.oracle(feature.expect))).ok) return { ok: true, history, learned, calls, inTok, stop: "già raggiunto", events: [] };
  for (let step = 0; step < (keys ? keys.length : maxSteps); step++) {
    const obs = await run(code.observe);
    const acts = actionsOf(obs, feature.data, failed);
    if (!acts.length) { stop = "nessuna azione possibile"; break; }
    let a;
    if (keys) { a = acts.find((x) => x.key === keys[step]); if (!a) { stop = `percorso cambiato: manca «${keys[step]}»`; break; } }
    else {
      const d = await decide(stateOf(feature, obs, history, acts), acts);
      calls++; inTok += d.inTok;
      a = acts[d.pick];
      // Esplorazione: un'azione già provata cede il posto alla migliore non ancora provata.
      if (explore && seen[a.key]) { const alt = acts.map((x, k) => [x, d.probs[k]]).filter(([x]) => !seen[x.key]).sort((p, q) => q[1] - p[1])[0]; if (alt) a = alt[0]; }
      seen[a.key] = (seen[a.key] ?? 0) + 1;
      if (seen[a.key] >= 3) { stop = "ripete la stessa azione"; break; }
    }
    actTimes.push(Date.now());
    const r = await run(code.act(a));
    if (!r.ok) { failed.add(a.key); history.push(`${a.text} (non riuscita)`); continue; }
    history.push(a.text); learned.push(a.key);
    if ((await run(code.oracle(feature.expect))).ok) { ok = true; stop = "obiettivo raggiunto"; break; }
  }
  const events = grade((await run(code.events)).events ?? [], actTimes);
  return { ok, history, learned, calls, inTok, stop, events };
}

// Un obiettivo completo, con il verdetto. `known` = percorso imparato in un giro precedente.
export async function runGoal({ run, feature, url, decide, known = null, maxSteps = 10 }) {
  const base = { id: feature.id, title: feature.title, goal: feature.goal };
  if (known?.length) {
    const r = await attempt({ run, feature, url, keys: known });
    if (r.ok) return { ...base, verdict: "ok", via: "percorso imparato", learned: known, calls: 0, inTok: 0, history: r.history, events: r.events };
  }
  if (!decide) return { ...base, verdict: "not_run", reason: "Celeris non disponibile" };
  let first;
  try { first = await attempt({ run, feature, url, decide, maxSteps }); } catch (err) { return { ...base, verdict: "not_run", reason: err.message }; }
  if (first.ok) return { ...base, verdict: "ok", via: "Celeris", ...pick(first) };
  let second;
  try { second = await attempt({ run, feature, url, decide, explore: true, maxSteps }); } catch (err) { second = null; }
  const calls = first.calls + (second?.calls ?? 0), inTok = first.inTok + (second?.inTok ?? 0);
  if (second?.ok) return { ...base, verdict: "usability", via: "solo esplorando", ...pick(second), calls, inTok, firstTry: first.history };
  return { ...base, verdict: "failed", ...pick(first), calls, inTok, explored: second?.history ?? [], stop: first.stop, events: [...first.events, ...(second?.events ?? [])] };
}
const pick = (r) => ({ learned: r.learned, history: r.history, calls: r.calls, inTok: r.inTok, events: r.events, stop: r.stop });

// Testo del rilievo per gli agenti: cosa è stato provato e le prove raccolte.
export function findingText(g) {
  const ev = (g.events ?? []).filter((e) => e.level !== "rumore");
  const evText = ev.length ? ` Prove: ${[...new Set(ev.map((e) => `${e.kind} ${e.text} (${e.level})`))].slice(0, 4).join("; ")}.` : " Nessun errore in console o in rete: controllare il percorso e le etichette.";
  if (g.verdict === "usability") return `obiettivo «${g.title}» raggiunto solo esplorando (un utente normale si perderebbe). Primo tentativo: ${g.firstTry.join(" → ") || "nessuna azione"}. Strada trovata: ${g.history.join(" → ")}.`;
  return `obiettivo «${g.title}» non raggiunto (${g.stop}). Provato: ${g.history.join(" → ") || "nessuna azione"}.${g.explored?.length ? ` Esplorando: ${g.explored.join(" → ")}.` : ""}${evText}`;
}

// Dove chiedere a Celeris: nel container il gateway del team, sul Mac la chiave della cassaforte.
export async function celerisTarget(env = process.env) {
  if (env.YANO_VISUAL_CELERIS === "off") return null;
  if (env.YANO_TEAM_TOKEN) return { base: "http://host.docker.internal:7046/celeris", key: env.YANO_TEAM_TOKEN };
  try {
    const m = await import("../env.mjs");
    const key = m.get("CELERIS_API_KEY");
    return key ? { base: (m.get("CELERIS_BASE_URL") || "https://inference.celeris.ai/celeris-1-decision").replace(/\/+$/, ""), key } : null;
  } catch { return null; }
}
