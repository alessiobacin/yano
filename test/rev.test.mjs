// L'identità del codice che un processo sta eseguendo (contratto v24, B): nessun ~/.yano toccato.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { REV, shortRev, sameRev } = await import("../src/rev.mjs");
const { ROOT } = await import("../src/config.mjs");
const { git } = await import("../src/git.mjs");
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

// REGRESSIONE (t194-4): il rifiuto 410 di GIT_DIR fuori worktree nei runner fresh non deve
// spegnere il launcher host fidato. Un GIT_DIR esplicito dell'ambiente è la sorgente voluta
// (aggiornamento/vault restart): git() lo onora e legge quel repo. Il rifiuto 410 resta
// nei runner fresh (test/suite-sandbox).
test("git() host: GIT_DIR esplicito fuori worktree è onorato, non rifiutato", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-rev-gitdir-"));
  const other = path.join(tmp, "altro");
  execFileSync("git", ["init", "-q", "-b", "main", other]);
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: other });
  const want = execFileSync("git", ["-C", other, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(other, ".git");
  try {
    assert.equal(git(ROOT, "rev-parse", "HEAD"), want, "il launcher host onora GIT_DIR esplicito e legge quel repo");
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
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
