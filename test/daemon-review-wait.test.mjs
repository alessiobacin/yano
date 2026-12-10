// Controllo di regressione del difetto trovato in t74: `daemon-review` falliva su host conteso
// perché aspettava il motore solo 20 s (e i submit 5 s) mentre il test ne concede 60. Se qualcuno
// riabbassa quell'attesa, questo test fallisce subito, senza dipendere dal carico dell'host.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { REVIEW_WAIT_MS } from "./review-wait.mjs";

test("la review aspetta almeno il budget del test, non 20 s", () => {
  assert.ok(REVIEW_WAIT_MS >= 45_000, `REVIEW_WAIT_MS=${REVIEW_WAIT_MS}: troppo corto, il test fallirebbe per contesa prima del suo timeout`);
  assert.ok(REVIEW_WAIT_MS < 60_000, `REVIEW_WAIT_MS=${REVIEW_WAIT_MS}: deve stare sotto il timeout del test (60 s)`);
});

test("daemon-review usa l'attesa condivisa e non un limite corto", () => {
  const src = fs.readFileSync(new URL("./daemon-review.test.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("REVIEW_WAIT_MS"), "daemon-review deve usare REVIEW_WAIT_MS per le sue attese");
  assert.equal(src.includes("Date.now() + 20_000"), false, "nessuna attesa a 20 s: su host conteso fa fallire il test prima del timeout");
});
