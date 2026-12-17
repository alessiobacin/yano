import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const { GIT, git, changedFiles } = await import("../src/git.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-git-bin-"));
const raw = (...args) => {
  const r = spawnSync(GIT, args, { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};
raw("init", "-q", "-b", "main");
fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
raw("add", "-A");
raw("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
const base = git(dir, "rev-parse", "HEAD");
fs.writeFileSync(path.join(dir, "b.txt"), "b\n");

test("git funziona anche quando PATH non contiene git", () => {
  const old = process.env.PATH;
  process.env.PATH = path.join(os.tmpdir(), "yano-git-bin-no-such-dir");
  try {
    assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.match(changedFiles(dir, base), /b\.txt/);
  } finally {
    process.env.PATH = old;
  }
});
