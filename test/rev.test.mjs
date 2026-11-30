// L'identità del codice che un processo sta eseguendo (contratto v22, B): nessun ~/.yano toccato.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const { REV, shortRev, sameRev } = await import("../src/rev.mjs");
const { ROOT } = await import("../src/config.mjs");
const head = () => execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

test("REV è lo sha intero di HEAD letto all'avvio, mai un'eccezione", () => {
  assert.match(REV, /^[0-9a-f]{40}$/);
  assert.equal(REV, head());
});

test("shortRev: sette caratteri, o 'sconosciuta' se non c'è", () => {
  assert.equal(shortRev(REV), REV.slice(0, 7));
  assert.equal(shortRev(null), "sconosciuta");
  assert.equal(shortRev(undefined), "sconosciuta");
  assert.equal(shortRev(""), "sconosciuta");
});

test("sameRev: uguali, prefisso corto, non misurabile, diversi", () => {
  assert.equal(sameRev(REV, REV), true);
  assert.equal(sameRev(REV, REV.slice(0, 7)), true, "un rev corto è lo stesso commit");
  assert.equal(sameRev(REV, null), true, "non misurabile non è un guasto");
  assert.equal(sameRev(null, REV), true);
  assert.equal(sameRev(null, null), true);
  assert.equal(sameRev(undefined, REV), true);
  assert.equal(sameRev(REV, "0".repeat(40)), false);
  assert.equal(sameRev("0000000", "1111111"), false);
});
