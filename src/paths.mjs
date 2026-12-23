// I percorsi che il piano dichiara (contratto v17): relativi al progetto, separatore `/`,
// una cartella finisce con `/` e copre tutto ciò che sta sotto. Funzioni pure, nessun I/O.
export const MAX_PATHS = 200;

const NO_DECLARATION = "il piano deve dichiarare in paths i file e le cartelle che il task toccherà";

// Una sola forma per lo stesso percorso: `src//a.mjs`, `src/./a.mjs` e `./src/a.mjs` sono tutti
// `src/a.mjs`. Senza questo il gate si aggira scrivendo lo stesso file in modo diverso.
// Il suffisso `/` (cartella) si conserva; assoluti e `..` non si risolvono mai, si rifiutano.
export function canonical(raw) {
  const p = String(raw ?? "").trim();
  // `src/.` e' una cartella scritta male: il suffisso `/` va conservato.
  const dir = p.endsWith("/") || /(^|\/)\.$/.test(p);
  const segments = p.split("/").filter((s) => s && s !== ".");
  const joined = segments.join("/");
  if (!joined) return "";
  // `/a`, `//a`: la barra iniziale resta, così un assoluto si riconosce ancora.
  return `${p.startsWith("/") ? "/" : ""}${joined}${dir ? "/" : ""}`;
}

// Validazione deterministica: elenco non vuoto, niente assoluti, niente `..`, al massimo 200 voci.
// Duplicati tolti e ordine fisso: due giri danno lo stesso insieme, e il confronto è riproducibile.
export function normalizeMany(list) {
  if (!Array.isArray(list) || list.length === 0) throw new Error(NO_DECLARATION);
  if (list.length > MAX_PATHS) throw new Error(`invalid paths: ${list.length} entries (maximum ${MAX_PATHS})`);
  const out = new Set();
  for (const raw of list) {
    const rawText = String(raw ?? "").trim();
    const bad = (why) => new Error(`paths non valido: ${rawText || "(vuoto)"} (${why})`);
    if (!rawText) throw bad("voce vuota");
    if (rawText.includes("\\")) throw bad("usa / come separatore");
    if (rawText.split("/").includes("..")) throw bad("contiene ..");
    const p = canonical(rawText);
    if (!p) throw bad("percorso vuoto");
    if (p.startsWith("/")) throw bad("percorso assoluto");
    out.add(p);
  }
  return [...out].sort();
}

const isDir = (p) => p.endsWith("/");

// Cosa hanno in comune due elenchi: stesso file, oppure un file dentro una cartella dichiarata.
// Si riporta la voce più specifica (`src/` contro `src/a.mjs` = `src/a.mjs`), in forma canonica:
// vale anche per percorsi già persistiti, scritti prima che la forma fosse una sola.
export function overlap(a, b) {
  const left = [...new Set(a.map(canonical).filter(Boolean))];
  const right = [...new Set(b.map(canonical).filter(Boolean))];
  const common = new Set();
  for (const x of left) {
    for (const y of right) {
      if (x === y) common.add(x);
      else if (isDir(x) && y.startsWith(x)) common.add(y);
      else if (isDir(y) && x.startsWith(y)) common.add(x);
    }
  }
  return [...common].sort();
}
