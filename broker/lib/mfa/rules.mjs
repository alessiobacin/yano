// Regole per mittente ed estrazione del codice: sono filtri dichiarati dall'utente,
// non prove crittografiche (vedi contratto v34, sezione G).
import { YError } from '../errors.mjs';

const MAX_PATTERN = 200;
// shortcut: il testo dell'attaccante si legge in due finestre (testa e coda) invece di
// analizzarlo tutto; una regex dell'utente polinomiale resta costosa, si rivede se serve
const WINDOW = 4096;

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

/** Fine del gruppo aperto in `start`, contando le parentesi annidate (-1 se non si chiude). */
function groupEnd(pattern, start) {
  let depth = 0;
  for (let i = start; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Ripetizione variabile: `*`, `+`, `?` oppure `{m,n}`/`{m,}`. `{6}` a lunghezza fissa non è variabile. */
function variableQuantifier(body) {
  if (/[*+?]/.test(body)) return true;
  for (const m of body.matchAll(/\{(\d*)(,?)(\d*)\}/g)) if (m[2] === ',') return true;
  return false;
}

/**
 * Il `codePattern` lo dichiara l'utente ma gira su testo che scrive l'attaccante: le forme
 * che mandano la regex in escalation (ReDoS) si rifiutano all'ingresso.
 */
export function assertSafePattern(pattern, field = 'codePattern') {
  if (typeof pattern !== 'string' || !pattern) throw new YError('BAD_REQUEST', `${field}: espressione mancante`);
  if (pattern.length > MAX_PATTERN) throw new YError('BAD_REQUEST', `${field}: massimo ${MAX_PATTERN} caratteri`);
  try {
    new RegExp(pattern);
  } catch {
    throw new YError('BAD_REQUEST', `${field} non è un espressione regolare valida`);
  }
  if (/\\[1-9]/.test(pattern)) throw new YError('BAD_REQUEST', `${field}: backreference non ammesse`);
  if (/\(\?<?[=!]/.test(pattern)) throw new YError('BAD_REQUEST', `${field}: lookaround non ammesse`);
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] !== '(') continue;
    const end = groupEnd(pattern, i);
    if (end < 0) break;
    // un gruppo quantificato è pericoloso quando dentro può riprovare più volte: quantificatore
    // variabile (`(a+)?b`, `(a?)+b`, `(a{1,3})*b`) o alternanza. `(\d{6})?` resta ammesso.
    const after = pattern[end + 1] ?? '';
    const repeats = /[*+?{]/.test(after);
    const inner = pattern.slice(i + 1, end).replace(/^\?(?::|<[^>]*>)/, '');
    if (repeats && (variableQuantifier(inner) || inner.includes('|'))) {
      throw new YError('BAD_REQUEST', `${field}: quantificatore annidato (ReDoS)`);
    }
  }
  return pattern;
}

/** Il testo si legge a blocchi sovrapposti: nessun codice resta fuori, e ogni blocco ha un tetto. */
function chunks(text) {
  if (text.length <= WINDOW) return [text];
  const out = [];
  for (let start = 0; start < text.length; start += WINDOW) out.push(text.slice(start, start + WINDOW + 32));
  return out;
}

/**
 * Cerca il codice con la regex dichiarata dall'utente.
 * {code} un solo codice distinto, {ambiguous:true} più codici distinti (non si sceglie a caso),
 * {none:true} nessun codice.
 */
export function extractCode(text, pattern) {
  assertSafePattern(pattern);
  const found = new Set();
  for (const chunk of chunks(String(text ?? ''))) {
    const re = new RegExp(pattern, 'g');
    let m;
    while ((m = re.exec(chunk)) !== null) {
      const code = m[1] ?? m[0];
      if (code) found.add(code);
      if (m[0] === '') re.lastIndex++; // regex che può combaciare a vuoto: non restare fermi
    }
  }
  if (!found.size) return { none: true };
  if (found.size > 1) return { ambiguous: true };
  return { code: [...found][0] };
}
