// I percorsi che il piano dichiara (contratto v17, A): normalizzazione, validazione, sovrapposizione.
// Funzioni pure: nessun I/O, nessuna cartella temporanea.
import test from "node:test";
import assert from "node:assert/strict";

const { normalizeMany, overlap, MAX_PATHS } = await import("../src/paths.mjs");

test("normalizeMany: dedup e ordine, file e cartelle restano come sono scritti", () => {
  assert.deepEqual(
    normalizeMany(["src/queue.mjs", "src/daemon.mjs", "src/daemon.mjs", "src/new/", "docs/api-contract.md"]),
    ["docs/api-contract.md", "src/daemon.mjs", "src/new/", "src/queue.mjs"],
  );
  assert.deepEqual(normalizeMany([" src/a.mjs "]), ["src/a.mjs"]);
});

test("normalizeMany: senza dichiarazione o con voci non valide, un errore che dice perché", () => {
  const noDeclaration = /il piano deve dichiarare in paths i file e le cartelle che il task toccherà/;
  assert.throws(() => normalizeMany(undefined), noDeclaration);
  assert.throws(() => normalizeMany([]), noDeclaration);
  assert.throws(() => normalizeMany("src/a.mjs"), noDeclaration);
  assert.throws(() => normalizeMany([""]), /paths non valido: \(vuoto\) \(voce vuota\)/);
  assert.throws(() => normalizeMany(["  "]), /paths non valido: \(vuoto\) \(voce vuota\)/);
  assert.throws(() => normalizeMany(["/etc/passwd"]), /paths non valido: \/etc\/passwd \(percorso assoluto\)/);
  assert.throws(() => normalizeMany(["src/../secret"]), /paths non valido: src\/\.\.\/secret \(contiene \.\.\)/);
  assert.throws(() => normalizeMany([".."]), /contiene \.\./);
  assert.throws(() => normalizeMany(["."]), /paths non valido: \. \(percorso vuoto\)/);
  assert.throws(() => normalizeMany(["src\\a.mjs"]), /usa \/ come separatore/);
  const many = Array.from({ length: MAX_PATHS + 1 }, (_, i) => `src/f${i}.mjs`);
  assert.throws(() => normalizeMany(many), /invalid paths: 201 entries \(maximum 200\)/);
  assert.equal(normalizeMany(many.slice(1)).length, MAX_PATHS, "200 voci si accettano");
});

test("overlap: file con file, file con cartella, cartella con cartella", () => {
  assert.deepEqual(overlap(["src/a.mjs"], ["src/b.mjs"]), []);
  assert.deepEqual(overlap(["src/a.mjs"], ["src/a.mjs"]), ["src/a.mjs"]);
  // Una cartella dichiarata copre tutto ciò che sta sotto, da entrambi i lati.
  assert.deepEqual(overlap(["src/"], ["src/a.mjs"]), ["src/a.mjs"]);
  assert.deepEqual(overlap(["src/a.mjs"], ["src/"]), ["src/a.mjs"]);
  assert.deepEqual(overlap(["src/"], ["src/new/"]), ["src/new/"]);
  assert.deepEqual(overlap(["src/"], ["src/new/"]), overlap(["src/new/"], ["src/"]), "simmetrica");
  // Il prefisso non basta: `src/` non copre `srcx/a.mjs`.
  assert.deepEqual(overlap(["src/"], ["srcx/a.mjs"]), []);
  assert.deepEqual(overlap(["package.json"], ["package-lock.json"]), [], "nomi simili non si toccano");
  assert.deepEqual(overlap(["src/", "docs/", "src/a.mjs"], ["src/a.mjs", "app/page.tsx"]), ["src/a.mjs"]);
});

test("normalizeMany: una sola forma canonica, altrimenti la stessa voce si aggira", () => {
  // Stesso file scritto in modi diversi: uno solo, in forma canonica.
  for (const [raw, want] of [
    ["src//a.mjs", "src/a.mjs"],
    ["src/./a.mjs", "src/a.mjs"],
    ["./src/a.mjs", "src/a.mjs"],
    ["a//b", "a/b"],
    ["src/.", "src/"],
    ["src//new//", "src/new/"],
    ["src/a.mjs/", "src/a.mjs/"],
  ]) {
    assert.deepEqual(normalizeMany([raw]), [want], raw);
  }
  assert.deepEqual(normalizeMany(["src/a.mjs", "src//a.mjs", "./src/a.mjs", "src/./a.mjs"]), ["src/a.mjs"], "quattro spelling, una voce");
  // Vietati restano assoluti e `..`: non si risolvono, si rifiutano.
  assert.throws(() => normalizeMany(["//etc/passwd"]), /percorso assoluto/);
  assert.throws(() => normalizeMany(["src//../secret"]), /contiene \.\./);
});

test("overlap: vede la sovrapposizione anche fra forme non canoniche (task già persistiti)", () => {
  assert.deepEqual(overlap(["src/a.mjs"], ["src//a.mjs"]), ["src/a.mjs"]);
  assert.deepEqual(overlap(["src/a.mjs"], ["src/./a.mjs"]), ["src/a.mjs"]);
  assert.deepEqual(overlap(["src/"], ["src/./a.mjs"]), ["src/a.mjs"]);
  assert.deepEqual(overlap(["./src/"], ["src//a.mjs"]), ["src/a.mjs"]);
  assert.deepEqual(overlap(["src/./"], ["src//"]), ["src/"]);
});
