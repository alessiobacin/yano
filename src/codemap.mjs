// Mappa del codice per l'incarico: i simboli dei file del passo con il numero di riga, dentro un budget
// di token. Deterministica, nessun LLM, nessun servizio: l'agente legge solo le righe che gli servono
// invece di esplorare il repository con centinaia di read e grep (t95: 382 read + 251 grep in un passo).

// Una riga che dichiara qualcosa: funzioni, classi, tipi, costanti con funzione, metodi; JS/TS, Python, Go, Rust.
const DECL = [
  /^\s*(export\s+)?(default\s+)?(async\s+)?function\s*\*?\s*[\w$]+\s*\(/,
  /^\s*(export\s+)?(const|let|var)\s+[\w$]+\s*=\s*(async\s+)?(\([^)]*\)|[\w$]+)\s*=>/,
  /^\s*(export\s+)?(const|let)\s+[\w$]+\s*=\s*(async\s+)?function\b/,
  /^\s*(export\s+)?(abstract\s+)?class\s+[\w$]+/,
  /^\s*(export\s+)?(interface|type|enum)\s+[\w$]+/,
  /^\s*export\s+(const|let)\s+[A-Z_][\w$]*\s*=/,
  /^ {2}(async\s+)?[\w$]+\s*\([^)]*\)\s*\{\s*$/,
  /^\s*(async\s+)?def\s+\w+\s*\(/,
  /^\s*class\s+\w+[(:]/,
  /^func\s+(\([^)]*\)\s*)?\w+\s*\(/,
  /^\s*(pub(\([^)]*\))?\s+)?(async\s+)?fn\s+\w+/,
  /^\s*test\(["'`]/,
];
const KEYWORD = /^\s*(if|for|while|switch|catch|return|else|do|try)\b/;
const CODE = /\.(m?[jt]sx?|cjs|py|go|rs)$/i;
const tok = (s) => Math.ceil(String(s).length / 4);
const words = (s) => new Set(String(s).toLowerCase().split(/[^a-z0-9à-ù]+/).filter((w) => w.length > 3));

/** Le dichiarazioni di un file: [{ line, text }]. */
export function outline(text) {
  const out = [];
  const lines = String(text).split("\n");
  for (const [i, l] of lines.entries()) {
    if (l.length > 400 || KEYWORD.test(l) || !DECL.some((re) => re.test(l))) continue;
    out.push({ line: i + 1, text: l.trim().replace(/\s*\{\s*$/, "").replace(/\s+/g, " ").slice(0, 110) });
  }
  return { lines: lines.length, decls: out };
}

/**
 * Il blocco della mappa. `read(file)` ritorna il testo o null. I file grandi oltre il budget tengono
 * le dichiarazioni più vicine all'obiettivo (`query`), nell'ordine del file.
 */
export function codeMap(files, read, { budgetTokens = 1500, query = "", maxFiles = 12 } = {}) {
  const q = words(query);
  const items = [];
  for (const file of [...new Set(files)].filter((f) => CODE.test(f)).slice(0, maxFiles)) {
    let text = null;
    try { text = read(file); } catch { text = null; }
    if (text == null) continue;
    items.push({ file, ...outline(text) });
  }
  if (!items.length) return [];
  const head = ["# Mappa del codice del passo (righe del ramo all'assegnazione): leggi solo gli intervalli che servono con read offset/limit, non i file interi"];
  let left = budgetTokens - tok(head[0]);
  const per = Math.max(60, Math.floor(left / items.length));
  const body = [];
  for (const it of items) {
    const title = `${it.file} (${it.lines} righe)`;
    let room = per - tok(title);
    let decls = it.decls;
    const cost = decls.reduce((n, d) => n + tok(d.text) + 2, 0);
    if (cost > room) {
      const score = (d) => [...words(d.text)].filter((w) => q.has(w)).length;
      const kept = new Set([...decls].sort((a, b) => score(b) - score(a) || a.line - b.line).filter((d) => (room -= tok(d.text) + 2) > 0).map((d) => d.line));
      decls = decls.filter((d) => kept.has(d.line));
    }
    const omitted = it.decls.length - decls.length;
    body.push(title, ...decls.map((d) => `  L${d.line} ${d.text}`), ...(omitted > 0 ? [`  … altre ${omitted} dichiarazioni (cercale con grep -n nel file)`] : []));
  }
  const out = [...head];
  for (const l of body) { if ((left -= tok(l)) < 0) break; out.push(l); }
  return out;
}
