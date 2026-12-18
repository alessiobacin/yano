import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { code, actionsOf, stateOf, grade, runGoal, findingText, celerisClient, MAX_STATE } from "../src/visual/s1.mjs";
import { readFeatures, goalsOf, flowsOf, expectCode } from "../src/visual/features.mjs";
import { readLearned, saveLearned } from "../src/visual.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "s1-"));

// Pagina finta: "/" con un menu; il percorso giusto è Elenco → Voce. `wrongFirst` = il primo link porta in un vicolo.
function fakeApp(pages, { events = [] } = {}) {
  const feature = { id: "g", title: "Apri la voce", goal: "Apri la voce", start: "/", expect: [{ url: "/voce" }] };
  let url = "/";
  const oracle = code.oracle(feature.expect);
  const run = async (snippet) => {
    if (snippet === code.observe) return { url, text: [], main: "", els: pages[url].map((label, i) => ({ i, kind: "click", tag: "link", label })) };
    if (snippet === code.events) return { events };
    if (snippet === oracle) return { ok: url === "/voce" };
    if (snippet.includes("page.__s1 = [];")) { url = "/"; return { ok: true }; }
    const i = Number(/data-s1="' \+ "(\d+)"/.exec(snippet)[1]);
    const label = pages[url][i];
    url = pages.links[label] ?? url;
    return { ok: true };
  };
  return { feature, run };
}
const PAGES = { "/": ["Aiuto", "Elenco"], "/elenco": ["Torna", "Voce"], "/voce": ["Torna"], "/aiuto": ["Torna"], links: { Elenco: "/elenco", Voce: "/voce", Aiuto: "/aiuto", Torna: "/" } };
// Decisore finto: sceglie per etichetta, con probabilità per l'esplorazione.
const picker = (prefs) => async (state, acts) => {
  const probs = acts.map((a) => prefs.findIndex((p) => a.text.includes(p)) >= 0 ? 1 / (1 + prefs.findIndex((p) => a.text.includes(p))) : 0.01);
  const pick = probs.indexOf(Math.max(...probs));
  return { pick, probs, inTok: 100, ms: 1 };
};

test("obiettivo: Celeris trova la strada, l'oracolo lo conferma e il percorso si impara", async () => {
  const { feature, run } = fakeApp(PAGES);
  const r = await runGoal({ run, feature, url: "http://127.0.0.1:1/", decide: picker(["Elenco", "Voce"]) });
  assert.equal(r.verdict, "ok");
  assert.equal(r.via, "Celeris");
  assert.deepEqual(r.learned, ["click:Elenco", "click:Voce"]);
  assert.equal(r.calls, 2);
});

test("obiettivo: un utente frettoloso si perde, esplorando la strada c'è → problema di usabilità, non difetto", async () => {
  const { feature, run } = fakeApp(PAGES);
  // Preferisce sempre "Aiuto" e "Torna": senza esplorazione gira in tondo.
  const r = await runGoal({ run, feature, url: "http://x/", decide: picker(["Aiuto", "Torna", "Elenco", "Voce"]) });
  assert.equal(r.verdict, "usability");
  assert.match(findingText(r), /raggiunto solo esplorando/);
});

test("obiettivo: strada inesistente → difetto con traccia e prove graduate", async () => {
  const broken = { ...PAGES, links: { ...PAGES.links, Voce: "/elenco" } };
  const { feature, run } = fakeApp(broken, { events: [{ kind: "http.500", text: "GET /api/voce", at: Date.now() }, { kind: "console.error", text: "favicon.ico 404", at: Date.now() }] });
  const r = await runGoal({ run, feature, url: "http://x/", decide: picker(["Elenco", "Voce"]) });
  assert.equal(r.verdict, "failed");
  const text = findingText(r);
  assert.match(text, /non raggiunto/);
  assert.match(text, /http\.500 GET \/api\/voce \(certo\)/);
  assert.doesNotMatch(text, /favicon/, "il rumore non entra nel rilievo");
});

test("obiettivo: il percorso imparato si ripete senza modelli; senza Celeris e senza percorso non è provato", async () => {
  const { feature, run } = fakeApp(PAGES);
  const r = await runGoal({ run, feature, url: "http://x/", decide: null, known: ["click:Elenco", "click:Voce"] });
  assert.equal(r.verdict, "ok");
  assert.equal(r.via, "percorso imparato");
  assert.equal(r.calls, 0);
  const n = await runGoal({ run, feature, url: "http://x/", decide: null });
  assert.equal(n.verdict, "not_run");
  // Percorso cambiato: si torna a Celeris.
  const c = await runGoal({ run, feature, url: "http://x/", decide: picker(["Elenco", "Voce"]), known: ["click:Vecchio"] });
  assert.equal(c.via, "Celeris");
});

test("stato per Celeris sotto il tetto anche con pagine enormi; azioni solo dai dati dichiarati", () => {
  const obs = { url: "/x", text: ["Titolo"], main: "parola ".repeat(5000), els: [{ i: 0, kind: "input", label: "Nome", value: "" }, { i: 1, kind: "select", label: "Ruolo", value: "", options: ["A", "B"] }, ...Array.from({ length: 80 }, (_, i) => ({ i: i + 2, kind: "click", tag: "link", label: `voce ${i} `.repeat(10) }))] };
  const acts = actionsOf(obs, { Nome: "Mario" });
  assert.ok(acts.length <= 60);
  assert.ok(acts.some((a) => a.type === "fill" && a.value === "Mario"));
  assert.ok(!acts.some((a) => a.type === "fill" && a.value !== "Mario"), "nessun valore inventato");
  const st = stateOf({ goal: "g" }, obs, [], acts);
  assert.ok(st.length + acts.reduce((n, a) => n + a.text.length, 0) <= MAX_STATE + 200);
});

test("eventi: certo, probabile e rumore dalle prove, non da un modello", () => {
  const t = 1000;
  const g = grade([{ kind: "pageerror", text: "x", at: t + 10 }, { kind: "console.error", text: "boom", at: t + 100 }, { kind: "console.error", text: "tardi", at: t + 9000 }, { kind: "http.404", text: "GET /favicon.ico", at: t + 5 }], [t]);
  assert.deepEqual(g.map((e) => e.level), ["certo", "probabile", "rumore", "rumore"]);
});

test("i frammenti per il browser sono codice valido e non usano URL (assente in run-code)", () => {
  const snippets = [code.start("http://127.0.0.1:1/", "/a"), code.observe, code.events, code.oracle([{ url: "/a" }, { text: "b" }]), ...["click", "fill", "select", "check"].map((type) => code.act({ e: 3, type, value: "v" }))];
  for (const s of snippets) { new Function(`return ${s}`)(); assert.doesNotMatch(s.replace(/page\.evaluate\(function inBrowser[\s\S]*?\n\}\)/, ""), /new URL\(/); }
  assert.doesNotMatch(expectCode({ url: "/task" }), /new URL\(/);
});

test("feature map: gli obiettivi non hanno passi; quelli malformati si rifiutano", () => {
  const dir = tmp();
  const write = (features) => fs.writeFileSync(path.join(dir, "yano-features.json"), JSON.stringify({ features }));
  write([{ id: "f", title: "Flusso", steps: [{ goto: "/" }], expect: [{ text: "x" }] }, { id: "o", title: "Obiettivo", goal: "Voglio creare un utente", start: "/utenti", data: { Nome: "Mario" }, expect: [{ text: "Mario" }] }]);
  const ok = readFeatures(dir);
  assert.equal(ok.error, null);
  assert.deepEqual(goalsOf(ok.features).map((f) => f.id), ["o"]);
  assert.deepEqual(flowsOf(ok.features).map((f) => f.id), ["f"]);
  for (const bad of [{ goal: "" }, { goal: "x", start: "utenti" }, { goal: "x", data: { a: 1 } }, { goal: "x", steps: [{ goto: "/" }] }]) {
    write([{ id: "o", title: "O", expect: [{ text: "x" }], ...bad }]);
    assert.ok(readFeatures(dir).error, JSON.stringify(bad));
  }
});

test("percorsi imparati: si salvano solo i riusciti e si leggono al giro dopo", () => {
  const root = tmp();
  assert.deepEqual(readLearned(root), {});
  assert.equal(saveLearned(root, [{ id: "a", goal: "g", verdict: "failed", learned: ["click:x"] }]), false);
  assert.equal(saveLearned(root, [{ id: "a", goal: "g", start: "/", verdict: "ok", learned: ["click:x"] }, { id: "b", goal: "h", verdict: "usability", learned: ["click:y"] }]), true);
  const l = readLearned(root);
  assert.deepEqual(Object.keys(l).sort(), ["a", "b"]);
  assert.deepEqual(l.a.keys, ["click:x"]);
  assert.equal((fs.statSync(path.join(root, ".yano", "visual", "learned.json")).mode & 0o777), 0o600);
});

test("client Celeris: scelta valida o errore, mai una scelta fuori dall'elenco", async () => {
  const acts = [{ text: "a" }, { text: "b" }];
  const fake = (body, status = 200) => async () => ({ ok: status === 200, status, json: async () => body });
  const c = celerisClient({ base: "http://x", key: "k", fetch: fake({ answers: { next: { choice: "A2", probabilities: { A1: 0.1, A2: 0.9 } } }, usage: { input_tokens: 50 } }) });
  const d = await c("s", acts);
  assert.equal(d.pick, 1);
  assert.deepEqual(d.probs, [0.1, 0.9]);
  await assert.rejects(celerisClient({ base: "http://x", key: "k", fetch: fake({ answers: { next: { choice: "A9" } } }) })("s", acts), /non valida/);
  await assert.rejects(celerisClient({ base: "http://x", key: "k", fetch: fake({}, 429) })("s", acts), /429/);
});
