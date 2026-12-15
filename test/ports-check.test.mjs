// Nessun test apre un listener sulla porta fissa 3100: sotto carico più task insieme si prendono
// la porta a vicenda (EADDRINUSE → ETIMEDOUT/SIGKILL). La porta del brief resta solo metadato.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const FILE = new URL("./daemon-model-task.test.mjs", import.meta.url);

test("il broker di daemon-model-task usa una porta effimera, non la 3100 fissa", () => {
  const source = fs.readFileSync(FILE, "utf8");
  assert.doesNotMatch(source, /listen\(3100/, "listener sulla porta fissa 3100");
  assert.doesNotMatch(source, /const PORT\s*=\s*3100\b/, "porta del broker fissata a 3100");
  assert.match(source, /freePort\(\)/, "manca la scelta della porta effimera");
});
