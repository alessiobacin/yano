// Feature map: le funzioni dichiarate si provano senza modelli; il modello serve solo per il resto.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runVisual } from "../src/visual.mjs";
import { readFeatures, flowCode, covered } from "../src/visual/features.mjs";

const FEATURES = { features: [{ id: "salva", title: "Salva il profilo", steps: [{ goto: "/profilo" }, { fill: { label: "Nome", value: "Ada" } }, { click: "Salva" }], expect: [{ text: "Salvato" }] }] };

test("validazione: voci incomplete o con passi sconosciuti sono rifiutate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-fm-"));
  assert.deepEqual(readFeatures(dir), { features: [], error: null });
  fs.writeFileSync(path.join(dir, "yano-features.json"), JSON.stringify(FEATURES));
  assert.equal(readFeatures(dir).features.length, 1);
  fs.writeFileSync(path.join(dir, "yano-features.json"), JSON.stringify({ features: [{ id: "x", title: "x", steps: [{ eval: "process.exit()" }], expect: [{ text: "a" }] }] }));
  assert.match(readFeatures(dir).error, /voce non valida/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("il codice del browser contiene i valori solo come letterali JSON (niente iniezione)", () => {
  const evil = { id: "e", title: "t", steps: [{ click: "x'); process.exit(1); ('" }], expect: [{ text: "`${process.exit(1)}`" }] };
  const code = flowCode(evil, "http://127.0.0.1:3110/");
  assert.ok(code.includes(JSON.stringify("x'); process.exit(1); ('")));
  assert.ok(code.includes(JSON.stringify("`${process.exit(1)}`")));
  assert.ok(!/getByText\('x'\)/.test(code));
  assert.deepEqual(covered(FEATURES.features, ["Salva", "Nome", "Esporta"]), ["Salva", "Nome"]);
});

function fakeSession(flow) {
  const page = {
    resize() {}, async consoleErrors() { return 0; }, async overflow() { return []; }, async hscroll() { return false; },
    async axe() { return { status: "ok", violations: [] }; }, async tapTargets() { return []; },
    async labelRect() { return { present: false }; }, async hitTest() { return { hit: true }; }, flow,
  };
  return () => ({ page, shots: (dir, ms = []) => { fs.mkdirSync(dir, { recursive: true }); return ms.map((m) => { fs.writeFileSync(path.join(dir, `${m.id}-light.png`), "x"); return `${m.id}-light.png`; }); }, close() {} });
}
const run = async (flow, plan, env = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-fmv-"));
  fs.writeFileSync(path.join(dir, "yano-features.json"), JSON.stringify(FEATURES));
  let asked = 0;
  const report = await runVisual({ dir, port: 3301, plan: `${plan}\nsolo desktop`, deps: {
    env, models: { maxCalls: 16, timeoutMs: 1000, models: [{ id: "m1", coords: { space: "normalized", max: 1000 } }] },
    target: () => ({ base: "http://127.0.0.1:1", key: "k" }), launch: () => ({ stop() {} }), waitReady: async () => true,
    session: fakeSession(flow), axePath: __filename_axe(), ask: async () => { asked++; return { results: [], calls: 0, used: [], errors: [] }; },
  } });
  fs.rmSync(dir, { recursive: true, force: true });
  return { report, asked };
};
// axe finto ma esistente: il controllo deterministico deve risultare eseguito.
function __filename_axe() { const f = path.join(os.tmpdir(), "yano-axe-fake.js"); fs.writeFileSync(f, ""); return f; }

test("feature map verde che copre le etichette del piano: nessuna chiamata al modello di visione", async () => {
  const { report, asked } = await run(async () => ({ ok: true }), "## Criteri di accettazione\n1. Clicco «Salva».");
  assert.deepEqual(report.features.map((f) => [f.id, f.ok]), [["salva", true]]);
  assert.equal(asked, 0);
  assert.ok(report.notTried.some((n) => /feature map copre/.test(n.reason)));
});

test("una funzione che non funziona diventa un rilievo e boccia la misura campione", async () => {
  const { report } = await run(async () => ({ ok: false, error: "testo non visibile: Salvato" }), "## Criteri di accettazione\n1. Clicco «Salva».", { YANO_VISUAL: "off" });
  assert.equal(report.features[0].ok, false);
  assert.ok(report.findings.some((f) => f.kind === "feature" && /Salva il profilo/.test(f.text)));
});
