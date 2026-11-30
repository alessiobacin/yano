// Misure della QA visuale: elenco, ordine, ambito dichiarato dal piano (contratto v21, A e C6).
import test from "node:test";
import assert from "node:assert/strict";
import { MEASURES, SAMPLE, scopeFromPlan, measuresFor } from "../src/visual/measures.mjs";

test("nove misure, desktop prima, poi touch; dimensioni e input dichiarati", () => {
  assert.deepEqual(MEASURES.map((m) => m.size), [
    "1280×800", "1440×900", "1920×1080",
    "360×740", "390×844", "430×932", "844×390", "820×1180", "1180×820",
  ]);
  assert.deepEqual(MEASURES.map((m) => `${m.width}x${m.height}`), [
    "1280x800", "1440x900", "1920x1080",
    "360x740", "390x844", "430x932", "844x390", "820x1180", "1180x820",
  ]);
  assert.deepEqual(MEASURES.filter((m) => m.phase === "desktop").map((m) => m.input), ["mouse", "mouse", "mouse"]);
  assert.deepEqual(MEASURES.filter((m) => m.phase === "mobile").map((m) => m.input), Array(6).fill("touch"));
  assert.equal(MEASURES.find((m) => m.id === "phone-844x390").orientation, "landscape");
  assert.equal(new Set(MEASURES.map((m) => m.id)).size, 9);
  assert.deepEqual(SAMPLE, { desktop: "desktop-1280x800", mobile: "phone-390x844" });
});

test("l'ambito viene dal piano: completo se non dichiarato, solo desktop, solo mobile", () => {
  assert.equal(scopeFromPlan(""), "full");
  assert.equal(scopeFromPlan(undefined), "full");
  assert.equal(scopeFromPlan("## Piano\nmiglioro il layout"), "full");
  assert.equal(scopeFromPlan("QA visuale: completo"), "full");
  assert.equal(scopeFromPlan("qa visuale: solo desktop"), "desktop");
  assert.equal(scopeFromPlan("QA VISUALE:   Solo   Mobile"), "mobile");
  assert.equal(scopeFromPlan("...\nQA visuale : solo desktop\n..."), "desktop");
});

test("measuresFor: solo le misure richieste, nell'ordine imposto", () => {
  assert.deepEqual(measuresFor("full").map((m) => m.id), MEASURES.map((m) => m.id));
  assert.deepEqual(measuresFor("desktop").map((m) => m.id), ["desktop-1280x800", "desktop-1440x900", "desktop-1920x1080"]);
  assert.deepEqual(measuresFor("mobile").map((m) => m.id), [
    "phone-360x740", "phone-390x844", "phone-430x932", "phone-844x390", "tablet-820x1180", "tablet-1180x820",
  ]);
});
