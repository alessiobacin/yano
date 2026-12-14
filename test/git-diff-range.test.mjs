// Il gate unit del motore legge il diff con diffRange: una worktree temporanea sparita non deve
// trasformarsi in `spawnSync git ENOENT` e impedire il controllo. Prima il test rosso, poi il fix.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { diffRange } from "../src/git.mjs";

test("diffRange non lancia git in una cartella che non esiste", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "yano-diff-range-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const missing = path.join(repo, "worktree-sparita");
  assert.equal(fs.existsSync(missing), false);
  assert.equal(diffRange(missing, "HEAD"), "", "cartella mancante: diff vuoto, non un diff inventato");
});
