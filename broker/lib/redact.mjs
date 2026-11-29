const MIN_LEN = 4; // sotto questa soglia le varianti generano falsi positivi

function variants(value) {
  const out = new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]);
  const buf = Buffer.from(value, 'utf8');
  out.add(buf.toString('base64'));
  out.add(buf.toString('hex'));
  if (value.includes('-----BEGIN')) {
    out.add(value.split('\n').filter((l) => l && !l.startsWith('-----')).join(''));
  }
  return out;
}

/**
 * Redattore: sostituisce ogni valore noto e le sue varianti con [REDACTED:<nome>].
 * Unica via d'uscita per stdout, stderr, messaggi di errore e registro.
 */
export function makeRedactor(pairs = []) {
  const terms = [];
  for (const [name, value] of pairs) {
    if (typeof value !== 'string' || value.length < 1) continue;
    // shortcut: la forma esatta si oscura sempre (anche 1-3 caratteri); le varianti
    // (base64/hex/percent) solo da 4 in su, dove non generano falsi positivi
    terms.push([value, `[REDACTED:${name}]`]);
    if (value.length < MIN_LEN) continue;
    for (const v of variants(value)) {
      if (v && v.length >= MIN_LEN) terms.push([v, `[REDACTED:${name}]`]);
    }
  }
  terms.sort((a, b) => b[0].length - a[0].length);
  if (!terms.length) return (s) => (typeof s === 'string' ? s : s);
  return (s) => {
    if (typeof s !== 'string') return s;
    let out = s;
    for (const [term, repl] of terms) {
      if (out.includes(term)) out = out.split(term).join(repl);
    }
    return out;
  };
}

/** Oscura le stringhe dentro un valore JSON-like (righe e documenti del database). */
export function redactDeep(redact, value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(redact, v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), redactDeep(redact, v)]));
  }
  return value;
}

function replaceAllBuffer(buf, term, repl) {
  const parts = [];
  let at = 0;
  for (;;) {
    const i = buf.indexOf(term, at);
    if (i < 0) break;
    parts.push(buf.subarray(at, i), repl);
    at = i + term.length;
  }
  if (!parts.length) return buf;
  parts.push(buf.subarray(at));
  return Buffer.concat(parts);
}

/** Oscura i valori (e le varianti) dentro un corpo binario, prima di codificarlo. */
export function redactBuffer(pairs, buf) {
  const terms = [];
  for (const [name, value] of pairs) {
    if (typeof value !== 'string' || !value) continue;
    const repl = Buffer.from(`[REDACTED:${name}]`);
    terms.push([Buffer.from(value, 'utf8'), repl]);
    if (value.length < MIN_LEN) continue;
    for (const v of variants(value)) {
      if (v && v.length >= MIN_LEN) terms.push([Buffer.from(v, 'utf8'), repl]);
    }
  }
  terms.sort((a, b) => b[0].length - a[0].length);
  let out = buf;
  for (const [term, repl] of terms) out = replaceAllBuffer(out, term, repl);
  return out;
}
