import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("un limite scelto uguale al predefinito vale come scelta", async () => {
  process.env.YANO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "yano-limits-"));
  const { parallelTouched, setParallelLimit, limitsShow } = await import("../src/limits.mjs");
  assert.equal(parallelTouched().maxParallelSameProject, false);
  setParallelLimit("maxParallelSameProject", 4);
  assert.equal(parallelTouched().maxParallelSameProject, true);
  assert.equal(parallelTouched().maxParallelGlobal, false);
  assert.equal(limitsShow().parallel.maxParallelSameProject.value, 4);
});
