// I percorsi che il piano dichiara (contratto v17): relativi al progetto, separatore `/`,
// una cartella finisce con `/` e copre tutto ciò che sta sotto. Funzioni pure, nessun I/O.
export const MAX_PATHS = 200;

const NO_DECLARATION = "il piano deve dichiarare in paths i file e le cartelle che il task toccherà";

// Validazione deterministica: elenco non vuoto, niente assoluti, niente `.`/`..`, al massimo 200 voci.
// Duplicati tolti e ordine fisso: due giri danno lo stesso insieme, e il confronto è riproducibile.
export function normalizeMany(list) {
  if (!Array.isArray(list) || list.length === 0) throw new Error(NO_DECLARATION);
  if (list.length > MAX_PATHS) throw new Error(`paths non valido: ${list.length} voci (massimo ${MAX_PATHS})`);
  const out = new Set();
  for (const raw of list) {
    const p = String(raw ?? "").trim();
    const bad = (why) => new Error(`paths non valido: ${p || "(vuoto)"} (${why})`);
    if (!p) throw bad("voce vuota");
    if (p.startsWith("/")) throw bad("percorso assoluto");
    if (p.split("/").includes("..")) throw bad("contiene ..");
    if (p === "." || p.startsWith("./")) throw bad("inizia con .");
    if (p.includes("\\")) throw bad("usa / come separatore");
    out.add(p);
  }
  return [...out].sort();
}

const isDir = (p) => p.endsWith("/");

// Cosa hanno in comune due elenchi: stesso file, oppure un file dentro una cartella dichiarata.
// Si riporta la voce più specifica (`src/` contro `src/a.mjs` = `src/a.mjs`).
export function overlap(a, b) {
  const common = new Set();
  for (const x of a) {
    for (const y of b) {
      if (x === y) common.add(x);
      else if (isDir(x) && y.startsWith(x)) common.add(y);
      else if (isDir(y) && x.startsWith(y)) common.add(x);
    }
  }
  return [...common].sort();
}
