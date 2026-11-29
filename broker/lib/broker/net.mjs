// SSRF: l'agente non sceglie mai l'host (l'origine è fissa), ma il nome può risolversi a un
// indirizzo interno o cambiare dopo l'aggiunta (DNS rebinding). Quindi si controlla a ogni richiesta.
import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import { YError } from '../errors.mjs';

// Metadata cloud: sempre negati, anche con allowPrivate.
const METADATA = new Set(['169.254.169.254', 'fd00:ec2::254', '100.100.100.200']);

function v4Private(ip) {
  const [a, b] = ip.split('.').map(Number);
  if (a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 0) return true;
  return false;
}

function v6Private(ip) {
  const s = ip.toLowerCase();
  if (s === '::1' || s === '::') return true;
  if (/^f[cd]/.test(s)) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(s)) return true; // link-local fe80::/10
  const v4 = mappedV4(s);
  return v4 ? v4Private(v4) : false;
}

/** IPv4 dentro IPv6: ::ffff:a.b.c.d, ::ffff:xxxx:xxxx, ::a.b.c.d e ::xxxx:xxxx. */
function mappedV4(input) {
  const s = String(input).toLowerCase();
  let m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s) ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) return m[1];
  m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s) ?? /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (!m) return null;
  const hi = parseInt(m[1], 16);
  const lo = parseInt(m[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/** L'indirizzo è interno? (loopback, RFC1918, link-local, ULA, CGNAT) */
export function isPrivateAddress(ip) {
  const s = String(ip).toLowerCase();
  const mapped = mappedV4(s);
  if (mapped) return v4Private(mapped);
  const family = net.isIP(s);
  if (family === 4) return v4Private(s);
  if (family === 6) return v6Private(s);
  return true; // non riconosciuto: si nega
}

/**
 * L'origine può essere contattata? Risolve tutti gli indirizzi e nega se uno è interno.
 * `allowPrivate` è la scelta esplicita dell'utente al `yano vault add`.
 */
export async function assertAllowedTarget(origin, { allowPrivate = false, lookup = dnsLookup } = {}) {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, '');
  let addresses;
  try {
    addresses = net.isIP(host)
      ? [{ address: host }]
      : await lookup(host, { all: true });
  } catch {
    throw new YError('UPSTREAM_ERROR', `nome non risolvibile: ${host}`);
  }
  if (!Array.isArray(addresses) || !addresses.length) throw new YError('UPSTREAM_ERROR', `nome non risolvibile: ${host}`);
  for (const { address: raw } of addresses) {
    const address = String(raw).toLowerCase().replace(/^\[|\]$/g, '');
    const v4 = mappedV4(address) ?? (net.isIP(address) === 4 ? address : null);
    // i metadata restano negati in ogni notazione, anche IPv4 dentro IPv6 e con allowPrivate
    if (METADATA.has(address) || (v4 && METADATA.has(v4))) throw new YError('SSRF_BLOCKED', `indirizzo non permesso: ${host}`);
    if (isPrivateAddress(address) && !allowPrivate) {
      throw new YError('SSRF_BLOCKED', `${host} risolve a un indirizzo interno (loopback/privato): per usarlo serve --allow-private al yano vault add`);
    }
  }
  return addresses.map((a) => a.address);
}
