// I tre `yano resume/no` del test CLI sono spawn separati del bin reale: in sequenza costano
// tre giri MQTT+git (fino a 35 s su host conteso). Il controllo qui sotto impedisce di riportarli
// in sequenza senza dipendere da misure di tempo.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("il test CLI manda i tre resume in parallelo", () => {
  const src = fs.readFileSync(new URL("./daemon-review.test.mjs", import.meta.url), "utf8");
  const start = src.indexOf('test("CLI: yano resume');
  const end = src.indexOf("\ntest(", start + 10);
  const body = src.slice(start, end < 0 ? src.length : end);
  assert.ok(body.includes("Promise.all("), "i tre comandi CLI devono essere in Promise.all, non in sequenza");
  assert.equal((body.match(/await yano\("resume", task\.id, "qa"/g) || []).length, 1, "solo il ruolo invalido resta in sequenza: serve lo stato review_pending per il suo errore");
  assert.equal((body.match(/await yano\(/g) || []).length, 1, "nessun altro yano() atteso in sequenza nel test CLI");
});
