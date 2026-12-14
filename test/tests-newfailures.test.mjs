import test from "node:test";
import assert from "node:assert/strict";
import { failingTests, newFailures } from "../src/tests.mjs";

const spec = (names) => `▶ suite\n${names.map((n) => `  ✖ ${n} (12.5ms)`).join("\n")}\n✖ failing tests:\n${names.map((n) => `✖ ${n} (12.5ms)`).join("\n")}\n# fail ${names.length}`;

test("nomi dei test falliti da node spec, TAP, jest e pytest", () => {
  assert.deepEqual(failingTests(spec(["a funziona", "b funziona"])), ["a funziona", "b funziona"]);
  assert.deepEqual(failingTests("not ok 3 - login fallisce # TODO\nok 4 - altro"), ["login fallisce"]);
  assert.deepEqual(failingTests("  ● Carrello › totale"), ["Carrello › totale"]);
  assert.deepEqual(failingTests("FAILED tests/test_x.py::test_y - assert 1 == 2"), ["tests/test_x.py::test_y"]);
  assert.deepEqual(failingTests("tutto bene"), []);
});

test("merge: si ferma solo per fallimenti nuovi; senza base o senza nomi resta prudente", () => {
  const head = { status: "failed", errors: spec(["vecchio rotto", "nuovo rotto"]) };
  const base = { status: "failed", errors: spec(["vecchio rotto"]) };
  assert.deepEqual(newFailures(head, base), { blocking: true, fresh: ["nuovo rotto"], preexisting: ["vecchio rotto"] });
  assert.equal(newFailures({ status: "failed", errors: spec(["vecchio rotto"]) }, base).blocking, false);
  assert.equal(newFailures(head, null).blocking, true);
  assert.equal(newFailures(head, { status: "passed", errors: "" }).blocking, true);
  assert.equal(newFailures({ status: "failed", errors: "exit 1" }, base).blocking, true, "senza nomi non si sa: si ferma");
  assert.equal(newFailures({ status: "passed" }, base).blocking, false);
});
