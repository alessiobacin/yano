// QA visuale a misure: desktop prima, poi telefono e tablet; copertura imposta, costi controllati.
// Nessuna rete reale: il finto modello e la pagina finta stanno su una porta effimera.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { runVisual, extractLabels, writeVisual, summaryLines } from "../src/visual.mjs";
import { parseAnswer, toPixels } from "../src/visual/ask.mjs";
import { MEASURES } from "../src/visual/measures.mjs";
import { hscrollProbe, tapTargetProbe } from "../src/visual/dom.js";

const IDS = MEASURES.map((m) => m.id);
const DESKTOP = IDS.filter((id) => id.startsWith("desktop-"));
const MOBILE = IDS.filter((id) => !id.startsWith("desktop-"));
const MODELS = {
  maxCalls: 16,
  timeoutMs: 5000,
  models: [
    { id: "m1", coords: { space: "normalized", max: 1000 } },
    { id: "m2", coords: { space: "normalized", max: 1000 } },
  ],
};

// Finto server del modello: niente rete reale; registra modello, etichetta e immagine ricevuta.
function modelServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    res.setHeader("connection", "close"); // ogni test ha il suo server: niente connessioni riusate (Node 22)
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body || "{}");
      const text = (json.messages?.[0]?.content ?? []).find((c) => c.type === "text")?.text ?? "";
      const image = (json.messages?.[0]?.content ?? []).find((c) => c.type === "image");
      const label = /«(.+?)»/.exec(text)?.[1];
      const measure = Buffer.from(image?.source?.data ?? "", "base64").toString();
      calls.push({ model: json.model, strict: req.headers["x-llmproxy-strict-model"], label, measure });
      const out = handler(json.model, label, calls.length);
      if (out === "hang") return;
      if (out?.status) { res.writeHead(out.status); return res.end("errore"); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(out) }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, calls, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) })));
}

// Pagina finta: ogni controllo risponde per misura, così si vede cosa è girato dove.
function fakePage({ consoleCount = 0, overflow = () => [], hscroll = () => false, axe = () => ({ status: "ok", violations: [] }), taps = () => [], present = {}, hit = true } = {}) {
  const resized = [];
  return {
    resized,
    resize(w, h) { resized.push(`${w}x${h}`); },
    async consoleErrors() { return consoleCount; },
    async overflow(m) { return overflow(m); },
    async hscroll(m) { return hscroll(m); },
    async axe(m) { return axe(m); },
    async tapTargets(m, min) { return taps(m, min); },
    async labelRect(label) { return present[label] ? { present: true, selector: "button#s", rect: present[label] } : { present: false }; },
    async hitTest() { return { hit }; },
  };
}
// Sessione finta: registra apertura (touch o no) e chiusura; gli screenshot portano il nome della misura.
function fakeSessions(page, log = []) {
  const factory = (url, { mobile = false } = {}) => {
    const rec = { mobile, closed: false, url };
    log.push(rec);
    return {
      page,
      shots: (outDir, measures = []) => {
        fs.mkdirSync(outDir, { recursive: true });
        return measures.map((m) => {
          const name = `${m.id}-light.png`;
          fs.writeFileSync(path.join(outDir, name), m.id);
          return name;
        });
      },
      close: () => { rec.closed = true; },
    };
  };
  return { factory, log };
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "yano-visual-"));

async function run({ page, handler, plan, env = {}, remaining = 16, recheck = false, models = MODELS, waitReady = true, launch, axePath } = {}) {
  const dir = tmpDir();
  const server = handler ? await modelServer(handler) : null;
  const modelPort = server?.port ?? 0;
  const sessions = fakeSessions(page ?? fakePage());
  try {
    const report = await runVisual({
      dir, port: 0, plan, remaining, recheck,
      deps: {
        env, models, timeoutMs: models.timeoutMs,
        target: () => ({ base: `http://127.0.0.1:${modelPort}`, key: "k" }),
        launch: launch ?? (() => ({ stop() {} })),
        waitReady: async () => waitReady,
        session: sessions.factory,
        axePath,
        fetch: globalThis.fetch,
      },
    });
    return { report, dir, calls: server?.calls ?? [], sessions: sessions.log };
  } finally {
    await server?.close();
  }
}

const PLAN = "## Criteri di accettazione\n1. Clicco «Salva» e salva.\n2. «Fuori» è fuori.\n3. «Assente» non c'è.";
const box = { x: 0, y: 0, w: 200, h: 200 };
const allPresent = { Salva: box, Fuori: box, Assente: box };
// Il modello risponde bene: coordinate dentro i rettangoli veri, "assente" per i controlli negativi.
const answer = (_model, label) => (String(label).startsWith("zzz-") ? { absent: true } : { x: 50, y: 50 });

test("le etichette vengono dai criteri di accettazione, senza duplicati, al massimo sei", () => {
  assert.deepEqual(extractLabels(PLAN), ["Salva", "Fuori", "Assente"]);
  const many = "criteri di accettazione\n" + Array.from({ length: 9 }, (_, i) => `«x${i}»`).join(" ") + " «x0»";
  assert.deepEqual(extractLabels(many), ["x0", "x1", "x2", "x3", "x4", "x5"]);
});

test("coordinate normalizzate → pixel; spazio sconosciuto scartato", () => {
  assert.deepEqual(toPixels({ x: 500, y: 250 }, { space: "normalized", max: 1000 }, { width: 1280, height: 800 }), { x: 640, y: 200 });
  assert.deepEqual(toPixels({ x: 10, y: 20 }, { space: "pixels" }, { width: 1, height: 1 }), { x: 10, y: 20 });
  assert.equal(toPixels({ x: 1, y: 1 }, { space: "boh" }, { width: 10, height: 10 }), null);
  assert.deepEqual(parseAnswer('ecco {"x": 3, "y": 4} fatto'), { x: 3, y: 4 });
  assert.deepEqual(parseAnswer('{"absent": true}'), { absent: true });
  assert.equal(parseAnswer("niente"), null);
});

test("senza rilievi: ok, tutte e nove le misure superate, desktop prima del touch", async () => {
  const { report, calls, sessions } = await run({ page: fakePage({ present: allPresent }), plan: PLAN, handler: answer });
  assert.equal(report.status, "ok");
  assert.equal(report.version, 2);
  assert.equal(report.scope, "full");
  assert.equal(report.emulation, true);
  assert.deepEqual(report.engines, ["chromium"]);
  assert.deepEqual(report.measures.map((m) => m.id), IDS);
  assert.ok(report.measures.every((m) => m.status === "passed"), JSON.stringify(report.measures));
  assert.ok(report.measures.every((m) => m.screenshot === `${m.id}-light.png`));
  assert.deepEqual(report.measures.find((m) => m.id === "phone-844x390").input, "touch");
  assert.deepEqual(report.notTried, []);
  // Due sessioni: desktop normale, poi touch; entrambe chiuse.
  assert.deepEqual(sessions.map((s) => s.mobile), [false, true]);
  assert.ok(sessions.every((s) => s.closed));
  // Ogni misura ha i cinque controlli deterministici.
  for (const m of report.measures) assert.deepEqual(Object.keys(m.checks).sort(), ["axe", "console", "hscroll", "overflow", "tapTargets"]);
  // Due controlli negativi sempre presenti, e punto dentro il rettangolo vero = nessun rilievo.
  assert.ok(report.probes.filter((p) => !p.present).length >= 2, JSON.stringify(report.probes));
  assert.deepEqual(report.findings, []);
  assert.ok(calls.every((c) => c.strict === "true"), JSON.stringify(calls));
  // Solo il campione desktop va al modello: una sola immagine distinta.
  assert.deepEqual([...new Set(calls.map((c) => c.measure))], ["desktop-1280x800"]);
});

test("punto dentro il rettangolo vero non è rilievo; fuori sì; absent su un elemento assente è corretto", async () => {
  const present = { Salva: { x: 0, y: 0, w: 200, h: 200 }, Fuori: { x: 600, y: 600, w: 40, h: 20 } };
  const { report } = await run({
    page: fakePage({ present }),
    plan: PLAN,
    handler: (_m, label) => (label === "Fuori" ? { x: 50, y: 50 } : label === "Salva" ? { x: 50, y: 50 } : { absent: true }),
  });
  assert.deepEqual(report.findings.map((f) => f.text), ["point (64,40) does not fall inside «Fuori»"]);
  assert.equal(report.findings[0].measure, "desktop-1280x800");
  // Un rilievo del modello boccia la misura e quindi il rapporto: mai "ok".
  assert.equal(report.measures.find((m) => m.id === "desktop-1280x800").status, "failed");
  assert.equal(report.status, "partial");
  const negatives = report.probes.filter((p) => !p.present);
  assert.ok(negatives.length >= 2, JSON.stringify(report.probes));
});

test("coordinate per un elemento assente sono un rilievo; absent per un elemento presente pure", async () => {
  const { report } = await run({
    page: fakePage({ present: { Salva: box } }),
    plan: "criteri di accettazione «Salva» e «Assente»",
    handler: (_m, label) => (label === "Salva" ? { absent: true } : { x: 5, y: 5 }),
  });
  const texts = report.findings.map((f) => f.text);
  assert.ok(texts.some((t) => /does not see «Salva»/.test(t)), texts.join("\n"));
  assert.ok(texts.some((t) => /missing element: «Assente»/.test(t)), texts.join("\n"));
});

test("un rilievo desktop ferma il touch: sei misure not_run, mai superate, stato partial", async () => {
  const { report, sessions } = await run({
    page: fakePage({ present: allPresent, overflow: (m) => (m.id === "desktop-1440x900" ? [{ selector: "div#wide" }] : []) }),
    plan: PLAN,
    handler: answer,
  });
  const byId = new Map(report.measures.map((m) => [m.id, m]));
  assert.equal(byId.get("desktop-1440x900").status, "failed");
  assert.equal(byId.get("desktop-1280x800").status, "passed");
  for (const id of MOBILE) {
    assert.equal(byId.get(id).status, "not_run", id);
    assert.equal(byId.get(id).screenshot, null);
  }
  assert.deepEqual(report.notTried.map((n) => n.id), MOBILE);
  assert.ok(report.notTried.every((n) => /desktop non superato/.test(n.reason)));
  assert.equal(report.status, "partial");
  // Il touch non si apre nemmeno: una sola sessione.
  assert.deepEqual(sessions.map((s) => s.mobile), [false]);
  assert.match(summaryLines(report).join("\n"), /non provate/i);
  assert.doesNotMatch(summaryLines(report)[0], /superata/i);
});

test("aree toccabili: soglia 44 px sul touch, 24 px col mouse", async () => {
  const seen = [];
  const { report } = await run({
    page: fakePage({ present: allPresent, taps: (m, min) => { seen.push([m.id, min]); return min === 44 && m.id === "phone-390x844" ? [{ selector: "a#x", w: 30, h: 30 }] : []; } }),
    plan: PLAN,
    handler: answer,
  });
  assert.deepEqual(seen.filter(([, min]) => min === 44).map(([id]) => id), MOBILE);
  assert.deepEqual(seen.filter(([, min]) => min === 24).map(([id]) => id), DESKTOP);
  const failed = report.measures.filter((m) => m.status === "failed").map((m) => m.id);
  assert.deepEqual(failed, ["phone-390x844"]);
  assert.equal(report.status, "partial");
  const finding = report.findings.find((f) => f.check === "tapTargets");
  assert.equal(finding.measure, "phone-390x844");
  assert.match(finding.text, /30×30|area toccabile/);
});

test("scorrimento orizzontale e console diventano rilievi con la misura nel testo", async () => {
  const { report } = await run({
    page: fakePage({ consoleCount: 2, hscroll: (m) => m.id === "desktop-1440x900" }),
    plan: PLAN,
    handler: answer,
  });
  const scroll = report.findings.filter((f) => f.check === "hscroll");
  assert.equal(scroll.length, 1);
  assert.equal(scroll[0].measure, "desktop-1440x900");
  assert.match(scroll[0].text, /orizzontale/);
  const consoleFindings = report.findings.filter((f) => f.check === "console");
  assert.ok(consoleFindings.length >= 1);
  assert.ok(consoleFindings.every((f) => /errori JavaScript/.test(f.text)));
  assert.equal(report.status, "partial");
});

test("axe mancante o violazione: mai ok, e il controllo non girato non è una misura superata", async () => {
  const missing = await run({ page: fakePage({ present: allPresent, axe: () => ({ status: "missing", violations: [] }) }), plan: PLAN, handler: answer });
  assert.equal(missing.report.status, "partial");
  assert.equal(missing.report.checks.find((c) => c.name === "axe").status, "missing");
  // Nessuna misura può dirsi superata se un controllo non è girato.
  assert.ok(missing.report.measures.every((m) => m.status !== "passed"));
  assert.equal(missing.report.measures.find((m) => m.id === "desktop-1280x800").status, "not_run");
  assert.ok(missing.report.notTried.some((n) => /axe/.test(n.reason)), JSON.stringify(missing.report.notTried));

  const violation = await run({ page: fakePage({ present: allPresent, axe: () => ({ status: "ok", violations: [{ rule: "color-contrast", impact: "serious", selector: "p" }] }) }), plan: PLAN, handler: answer });
  assert.equal(violation.report.status, "partial");
  assert.ok(violation.report.findings.some((f) => /color-contrast/.test(f.text)));
});

test("al modello vanno solo il campione e al massimo due misure con rilievi", async () => {
  const failing = new Set(["desktop-1280x800", "desktop-1440x900", "desktop-1920x1080"]);
  const { report, calls } = await run({
    // Il desktop 1440 e 1920 passano: i rilievi sono sull'overflow di 1280... quindi solo due misure restano.
    page: fakePage({ present: allPresent, overflow: (m) => (m.id === "desktop-1280x800" ? [{ selector: "div#a" }] : []) }),
    plan: PLAN,
    handler: answer,
  });
  assert.ok(failing.has("desktop-1280x800"));
  // Il campione è anche l'unica misura con rilievi: nessuna immagine in più.
  assert.deepEqual([...new Set(calls.map((c) => c.measure))], ["desktop-1280x800"]);
  // I due controlli negativi viaggiano solo con il campione.
  assert.equal(calls.filter((c) => c.label.startsWith("zzz-controllo-assente-")).length, 2);
  assert.equal(report.status, "partial");
});

test("misure con rilievi oltre il campione: al massimo due immagini in più", async () => {
  const broken = new Set(["desktop-1440x900", "desktop-1920x1080", "phone-360x740", "phone-430x932"]);
  const { report, calls } = await run({
    page: fakePage({ present: allPresent, overflow: (m) => (broken.has(m.id) ? [{ selector: "div#b" }] : []) }),
    plan: PLAN,
    handler: answer,
  });
  // Il desktop non passa: il touch non si prova, le immagini in più sono al massimo due.
  assert.deepEqual([...new Set(calls.map((c) => c.measure))].sort(), ["desktop-1280x800", "desktop-1440x900", "desktop-1920x1080"]);
  assert.equal(report.status, "partial");
});

test("tetto di chiamate raggiunto: quel che manca è non provato, mai superato", async () => {
  const { report, calls } = await run({
    page: fakePage({ present: allPresent }),
    plan: "criteri di accettazione «Salva» «Fuori» «Assente» «Altro»",
    remaining: 2,
    handler: answer,
  });
  assert.equal(calls.length, 2);
  assert.equal(report.calls, 2);
  assert.equal(report.status, "partial");
  assert.ok(report.notTried.some((n) => /tetto di chiamate/.test(n.reason)), JSON.stringify(report.notTried));
});

test("nessun modello risponde: NON ESEGUITA, misure deterministiche conservate, mai superata", async () => {
  const { report } = await run({ page: fakePage({ present: allPresent }), plan: PLAN, handler: () => ({ status: 503 }) });
  assert.equal(report.status, "unavailable");
  assert.equal(report.measures.length, 9);
  assert.ok(report.errors.some((e) => /m1|m2/.test(e)), JSON.stringify(report.errors));
  assert.ok(!/superata/i.test(summaryLines(report).join("\n")));
});

test("ambito solo desktop: tre misure, sei fuori ambito, nessuna sessione touch", async () => {
  const { report, sessions } = await run({ page: fakePage({ present: allPresent }), plan: `${PLAN}\nQA visuale: solo desktop`, handler: answer });
  assert.equal(report.scope, "desktop");
  assert.deepEqual(sessions.map((s) => s.mobile), [false]);
  const byId = new Map(report.measures.map((m) => [m.id, m]));
  assert.ok(DESKTOP.every((id) => byId.get(id).status === "passed"));
  assert.ok(MOBILE.every((id) => byId.get(id).status === "not_required"));
  assert.equal(report.status, "ok");
  assert.match(summaryLines(report).join("\n"), /solo desktop/);
  assert.ok(report.notTried.every((n) => !DESKTOP.includes(n.id)));
});

test("ambito solo mobile: nessuna sessione desktop, campione del telefono", async () => {
  const { report, calls, sessions } = await run({ page: fakePage({ present: allPresent }), plan: `${PLAN}\nQA visuale: solo mobile`, handler: answer });
  assert.equal(report.scope, "mobile");
  assert.deepEqual(sessions.map((s) => [s.mobile]), [[true]]);
  const byId = new Map(report.measures.map((m) => [m.id, m]));
  assert.ok(DESKTOP.every((id) => byId.get(id).status === "not_required"));
  assert.ok(MOBILE.every((id) => byId.get(id).status === "passed"));
  assert.deepEqual([...new Set(calls.map((c) => c.measure))], ["phone-390x844"]);
  assert.equal(report.status, "ok");
  assert.match(summaryLines(report).join("\n"), /solo mobile/);
});

test("riesame dopo una correzione: recheck true e tutte le misure desktop rieseguite", async () => {
  const { report } = await run({ page: fakePage({ present: allPresent }), plan: PLAN, handler: answer, recheck: true });
  assert.equal(report.recheck, true);
  assert.ok(DESKTOP.every((id) => report.measures.find((m) => m.id === id).status === "passed"));
  assert.match(summaryLines(report).join("\n"), /desktop rieseguit/i);
});

test("ambiente non di sviluppo o YANO_VISUAL=off: zero richieste al modello", async () => {
  for (const env of [{ NODE_ENV: "production" }, { YANO_VISUAL: "off" }]) {
    const { report, calls } = await run({ page: fakePage({ present: allPresent }), plan: PLAN, env, handler: answer });
    assert.equal(calls.length, 0, JSON.stringify(env));
    assert.equal(report.status, "unavailable");
    assert.ok(report.errors.some((e) => /non inviati/.test(e)));
    assert.equal(report.measures.length, 9);
  }
});

test("app non avviata o senza script: failed, ogni misura richiesta ha il motivo", async () => {
  const notReady = await run({ page: fakePage(), plan: PLAN, waitReady: false });
  assert.equal(notReady.report.status, "failed");
  // Un rapporto fallito non lascia misure senza motivo.
  const required = notReady.report.measures.filter((m) => m.status !== "not_required");
  assert.equal(required.length, 9);
  assert.ok(required.every((m) => m.status === "not_run" && /app non avviata/.test(m.reason)), JSON.stringify(required));
  assert.deepEqual(notReady.report.notTried.map((n) => n.id), required.map((m) => m.id));
  assert.ok(notReady.report.notTried.every((n) => /app non avviata/.test(n.reason)));
  const noScript = await run({ page: fakePage(), plan: PLAN, launch: () => { throw new Error("nessuno script npm run dev/start da avviare"); } });
  assert.equal(noScript.report.status, "failed");
  assert.match(noScript.report.notTried[0].reason, /app non avviata/);
});

test("il rapporto è deterministico, senza percorsi assoluti né testo della pagina", async () => {
  const opts = { page: fakePage({ present: allPresent }), plan: PLAN, handler: answer };
  const a = await run(opts);
  const b = await run(opts);
  assert.deepEqual(a.report, b.report);
  const text = JSON.stringify(a.report);
  assert.equal(text.includes(a.dir), false);
  assert.equal(text.includes(os.homedir()), false);
  // report.md con la tabella delle misure e l'avvertenza sull'emulazione.
  const out = writeVisual(a.dir, a.report, "visual");
  assert.ok(fs.existsSync(out.summary));
  assert.ok(fs.existsSync(path.join(a.dir, ".yano", "visual", "visual.json")));
  const md = fs.readFileSync(out.summary, "utf8");
  assert.match(md, /QA visuale/);
  assert.match(md, /desktop-1280x800/);
  assert.match(md, /emulazione.*non.*dispositivo reale/i);
});

test("sonde DOM: scorrimento orizzontale e aree toccabili, link inline esclusi", () => {
  const el = ({ tag, w, h, display = "block", id = "" }) => ({ tagName: tag, id, classList: [], display, getBoundingClientRect: () => ({ x: 0, y: 0, width: w, height: h, right: w, bottom: h }) });
  const small = el({ tag: "BUTTON", w: 30, h: 30, id: "x" });
  const big = el({ tag: "BUTTON", w: 44, h: 44 });
  const inlineLink = el({ tag: "A", w: 20, h: 16, display: "inline" });
  const hidden = el({ tag: "BUTTON", w: 0, h: 0 });
  const previous = globalThis.document;
  const previousWindow = globalThis.window;
  const previousStyle = globalThis.getComputedStyle;
  try {
    globalThis.getComputedStyle = (node) => ({ display: node.display, visibility: "visible", opacity: "1" });
    globalThis.window = { innerWidth: 390 };
    globalThis.document = { scrollingElement: { scrollWidth: 400 }, documentElement: { scrollWidth: 400 }, querySelectorAll: () => [small, big, inlineLink, hidden] };
    // In emulazione mobile il viewport può allargarsi: la sonda riporta i numeri, il confronto è del chiamante.
    assert.deepEqual(hscrollProbe(), { scrollWidth: 400, innerWidth: 390 });
    globalThis.document.scrollingElement.scrollWidth = 390;
    assert.deepEqual(hscrollProbe(), { scrollWidth: 390, innerWidth: 390 });
    const targets = tapTargetProbe(44);
    assert.deepEqual(targets.map((t) => t.selector), ["button#x"]);
  } finally {
    globalThis.document = previous;
    globalThis.window = previousWindow;
    globalThis.getComputedStyle = previousStyle;
  }
});
