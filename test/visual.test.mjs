// QA visuale: etichette, conversioni, controlli, ripiego fra modelli, tetto, sicurezza.
// Nessuna rete reale: il finto modello e la pagina finta stanno su 127.0.0.1:3300.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { runVisual, extractLabels, writeVisual, summaryLines } from "../src/visual.mjs";
import { parseAnswer, toPixels } from "../src/visual/ask.mjs";

const PORT = 3300;
const MODELS = {
  maxCalls: 16,
  timeoutMs: 5000,
  models: [
    { id: "m1", coords: { space: "normalized", max: 1000 } },
    { id: "m2", coords: { space: "normalized", max: 1000 } },
  ],
};

// Finto server del modello: niente rete reale, e registra header e ordine delle chiamate.
function modelServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    res.setHeader("connection", "close"); // ogni test ha il suo server: niente connessioni riusate (Node 22)
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body || "{}");
      const text = (json.messages?.[0]?.content ?? []).find((c) => c.type === "text")?.text ?? "";
      const label = /«(.+?)»/.exec(text)?.[1];
      calls.push({ model: json.model, strict: req.headers["x-llmproxy-strict-model"], label });
      const out = handler(json.model, label, calls.length);
      if (out === "hang") return;
      if (out?.status) { res.writeHead(out.status); return res.end("errore"); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(out) }] }));
    });
  });
  return new Promise((resolve) => server.listen(PORT, "127.0.0.1", () => resolve({ calls, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) })));
}

function fakePage({ consoleCount = 0, overflow = [], axe = { status: "ok", violations: [] }, present = {}, hit = true } = {}) {
  return {
    resize() {},
    async consoleErrors() { return consoleCount; },
    async overflow() { return overflow; },
    async axe() { return axe; },
    async labelRect(label) { return present[label] ? { present: true, selector: "button#s", rect: present[label] } : { present: false }; },
    async hitTest() { return { hit }; },
  };
}
const names = ["desktop-light.png", "desktop-dark.png", "mobile-light.png", "mobile-dark.png"];
function fakeSession(page) {
  return () => ({
    page,
    shots: (outDir) => { fs.mkdirSync(outDir, { recursive: true }); for (const n of names) fs.writeFileSync(path.join(outDir, n), "PNG"); return names; },
    close() {},
  });
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "yano-visual-"));

async function run({ page, handler, plan, env = {}, remaining = 16, models = MODELS, waitReady = true, launch } = {}) {
  const dir = tmpDir();
  const server = handler ? await modelServer(handler) : null;
  try {
    const report = await runVisual({
      dir, port: PORT, plan, remaining,
      deps: {
        env, models, timeoutMs: models.timeoutMs,
        target: () => ({ base: `http://127.0.0.1:${PORT}`, key: "k" }),
        launch: launch ?? (() => ({ stop() {} })),
        waitReady: async () => waitReady,
        session: fakeSession(page ?? fakePage()),
        fetch: globalThis.fetch,
      },
    });
    return { report, dir, calls: server?.calls ?? [] };
  } finally {
    await server?.close();
  }
}

const PLAN = "## Criteri di accettazione\n1. Clicco «Salva» e salva.\n2. «Fuori» è fuori.\n3. «Assente» non c'è.";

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

test("punto dentro il rettangolo vero non è rilievo; fuori sì; etichetta assente con absent è corretta", async () => {
  const present = { Salva: { x: 0, y: 0, w: 200, h: 200 }, Fuori: { x: 600, y: 600, w: 40, h: 20 } };
  const { report, calls } = await run({
    page: fakePage({ present }),
    plan: PLAN,
    handler: (_m, label) => (label === "Fuori" ? { x: 50, y: 50 } : label === "Salva" ? { x: 50, y: 50 } : { absent: true }),
  });
  assert.deepEqual(report.findings.map((f) => f.text), ["il punto (64,40) non cade dentro «Fuori»"]);
  assert.equal(report.status, "ok");
  // Due controlli negativi sempre presenti.
  const negatives = report.probes.filter((p) => !p.present);
  assert.ok(negatives.length >= 2, JSON.stringify(report.probes));
  // Il modello riceve sempre l'header strict e l'immagine desktop chiara.
  assert.ok(calls.every((c) => c.strict === "true"), JSON.stringify(calls));
});

test("coordinate per un elemento assente sono un rilievo; absent per un elemento presente pure", async () => {
  const present = { Salva: { x: 0, y: 0, w: 200, h: 200 } };
  const { report } = await run({
    page: fakePage({ present }),
    plan: "criteri di accettazione «Salva» e «Assente»",
    handler: (_m, label) => (label === "Salva" ? { absent: true } : { x: 5, y: 5 }),
  });
  const texts = report.findings.map((f) => f.text);
  assert.ok(texts.some((t) => /non vede «Salva»/.test(t)), texts.join("\n"));
  assert.ok(texts.some((t) => /assente: «Assente»/.test(t)), texts.join("\n"));
});

test("se il primo modello va in errore o scade, risponde il secondo", async () => {
  const present = { Salva: { x: 0, y: 0, w: 200, h: 200 } };
  const { report, calls } = await run({
    page: fakePage({ present }),
    plan: "criteri di accettazione «Salva»",
    models: { ...MODELS, timeoutMs: 200 },
    handler: (model, _label) => (model === "m1" ? { status: 500 } : { x: 50, y: 50 }),
  });
  assert.deepEqual(report.models, ["m2"]);
  assert.ok(calls.filter((c) => c.model === "m1").length >= 1);
  assert.equal(report.status, "ok");
});

test("tetto di chiamate: si ferma al budget e lo stato non è mai ok senza tutti i controlli", async () => {
  const present = { Salva: { x: 0, y: 0, w: 200, h: 200 } };
  const { report, calls } = await run({
    page: fakePage({ present }),
    plan: "criteri di accettazione «Salva» «Fuori» «Assente» «Altro»",
    remaining: 2,
    handler: () => ({ x: 50, y: 50 }),
  });
  assert.equal(calls.length, 2);
  assert.equal(report.calls, 2);
  assert.equal(report.status, "partial");
});

test("nessun modello risponde: NON ESEGUITA, mai superata", async () => {
  const { report } = await run({ page: fakePage(), plan: PLAN, handler: () => ({ status: 503 }) });
  assert.equal(report.status, "unavailable");
  assert.ok(report.errors.some((e) => /m1|m2/.test(e)), JSON.stringify(report.errors));
  assert.ok(!/superata/i.test(summaryLines(report).join("\n")));
});

test("ambiente non di sviluppo: zero richieste al modello", async () => {
  const { report, calls } = await run({ page: fakePage(), plan: PLAN, env: { NODE_ENV: "production" }, handler: () => ({ x: 50, y: 50 }) });
  assert.equal(calls.length, 0);
  assert.equal(report.status, "unavailable");
  assert.ok(report.errors.some((e) => /non inviati/.test(e)));
});

test("YANO_VISUAL=off blocca l'invio", async () => {
  const { report, calls } = await run({ page: fakePage(), plan: PLAN, env: { YANO_VISUAL: "off" }, handler: () => ({ x: 50, y: 50 }) });
  assert.equal(calls.length, 0);
  assert.equal(report.status, "unavailable");
});

test("app non avviata o senza script: failed", async () => {
  const notReady = await run({ page: fakePage(), plan: PLAN, waitReady: false });
  assert.equal(notReady.report.status, "failed");
  const noScript = await run({ page: fakePage(), plan: PLAN, launch: () => { throw new Error("nessuno script npm run dev/start da avviare"); } });
  assert.equal(noScript.report.status, "failed");
});

test("overflow, console e axe diventano rilievi; axe assente non è mai ok", async () => {
  const { report } = await run({
    page: fakePage({
      consoleCount: 2,
      overflow: [{ selector: "div#wide", viewport: "mobile" }],
      axe: { status: "ok", violations: [{ rule: "color-contrast", impact: "serious", selector: "p" }] },
    }),
    plan: "",
    handler: () => ({ x: 1, y: 1 }),
  });
  const texts = report.findings.map((f) => f.text).join("\n");
  assert.match(texts, /errori JavaScript/);
  assert.match(texts, /più largo della finestra \(mobile\): div#wide/);
  assert.match(texts, /color-contrast/);
  // Nessuna etichetta nel piano: restano i due controlli negativi sintetici.
  assert.equal(report.probes.length, 2);
  assert.ok(report.probes.every((p) => p.label.startsWith("zzz-controllo-assente-")));

  const missing = await run({ page: fakePage({ axe: { status: "missing", violations: [] } }), plan: "", handler: () => ({ absent: true }) });
  assert.equal(missing.report.status, "partial");
  assert.equal(missing.report.checks.find((c) => c.name === "axe").status, "missing");
});

test("il rapporto è deterministico e non porta percorsi assoluti né testo della pagina", async () => {
  const present = { Salva: { x: 0, y: 0, w: 200, h: 200 } };
  const opts = { page: fakePage({ present }), plan: PLAN, handler: (_m, label) => (label === "Salva" ? { x: 50, y: 50 } : { absent: true }) };
  const a = await run(opts);
  const b = await run(opts);
  assert.deepEqual(a.report, b.report);
  const dirA = a.dir;
  const text = JSON.stringify(a.report);
  assert.equal(text.includes(dirA), false);
  assert.equal(text.includes(os.homedir()), false);
  // report.md scritto con stato e conteggi.
  const out = writeVisual(dirA, a.report, "visual");
  assert.ok(fs.existsSync(out.summary));
  assert.ok(fs.existsSync(path.join(dirA, ".yano", "visual", "visual.json")));
  assert.match(fs.readFileSync(out.summary, "utf8"), /QA visuale/);
});
