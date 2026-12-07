// Regole per mittente ed estrazione del codice: sono filtri dichiarati dall'utente,
// non prove crittografiche (vedi contratto v34, sezione G).

/** Numero di telefono canonico (+39…), altrimenti il testo in minuscolo: il confronto resta per uguaglianza. */
export function normalizeSender(value) {
  const text = String(value ?? '').trim();
  const digits = text.replace(/[\s().-]/g, '');
  if (/^\+?\d{4,20}$/.test(digits)) return digits.startsWith('+') ? digits : `+${digits}`;
  return text.toLowerCase();
}

export function senderMatches(rule, actual) {
  const a = normalizeSender(rule);
  const b = normalizeSender(actual);
  return a.length > 0 && a === b;
}

/**
 * Cerca il codice con la regex dichiarata dall'utente.
 * {code} un solo codice distinto, {ambiguous:true} più codici distinti (non si sceglie a caso),
 * {none:true} nessun codice.
 */
export function extractCode(text, pattern) {
  const re = new RegExp(pattern, 'g');
  const found = new Set();
  let m;
  while ((m = re.exec(String(text ?? ''))) !== null) {
    const code = m[1] ?? m[0];
    if (code) found.add(code);
    if (m[0] === '') re.lastIndex++; // regex che può combaciare a vuoto: non restare fermi
  }
  if (!found.size) return { none: true };
  if (found.size > 1) return { ambiguous: true };
  return { code: [...found][0] };
}
