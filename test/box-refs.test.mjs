// I ref scritti da un agente sono di un altro uid: rifare il permesso che hanno già fallisce
// ("Operation not permitted") e fermava la preparazione del repo, quindi ogni nuovo task.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const { repoLockScript } = await import("../src/box.mjs");

test("la preparazione del repo non tocca i ref già scrivibili dal gruppo, anche se sono di altri", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-refs-"));
  fs.chownSync(tmp, -1, process.getgid()); // su macOS /tmp ha un gruppo di cui non si fa parte: setgid fallirebbe
  const repo = path.join(tmp, "r.git");
  execFileSync("git", ["init", "--bare", "-q", repo]);
  const dir = path.join(repo, "refs", "heads", "yano");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, mode] of [["di-un-agente", 0o666], ["chiuso", 0o644]]) {
    fs.writeFileSync(path.join(dir, name), "x\n");
    fs.chmodSync(path.join(dir, name), mode);
  }
  // Come nel contenitore: chmod su un file di un altro utente fallisce.
  const shim = path.join(tmp, "bin");
  fs.mkdirSync(shim);
  fs.writeFileSync(path.join(shim, "chmod"), '#!/bin/sh\nfor a in "$@"; do case "$a" in */di-un-agente) echo "Operation not permitted" >&2; exit 1;; esac; done\nexec /bin/chmod "$@"\n', { mode: 0o755 });
  execFileSync("sh", ["-c", repoLockScript(repo)], { env: { ...process.env, PATH: `${shim}:${process.env.PATH}` }, stdio: "pipe" });
  assert.equal(fs.statSync(path.join(dir, "chiuso")).mode & 0o020, 0o020);
  fs.rmSync(tmp, { recursive: true, force: true });
});
