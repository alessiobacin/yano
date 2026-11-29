// Limite di frequenza in memoria del broker, per coppia (segreto, client).
// shortcut: si azzera col riavvio del broker e non è condiviso fra processi (dichiarato nel README).
export function makeRateLimiter() {
  const seen = new Map();

  /** Consuma una chiamata. Restituisce { ok, remaining, retryAfterSec }. */
  function take(key, { max, windowSec }, now = Date.now()) {
    const since = now - windowSec * 1000;
    const hits = (seen.get(key) ?? []).filter((t) => t > since);
    if (hits.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((hits[0] + windowSec * 1000 - now) / 1000));
      seen.set(key, hits);
      return { ok: false, remaining: 0, retryAfterSec };
    }
    hits.push(now);
    seen.set(key, hits);
    return { ok: true, remaining: max - hits.length, retryAfterSec: 0 };
  }

  return { take, reset: () => seen.clear() };
}
