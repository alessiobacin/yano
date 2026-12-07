// Il listener dei webhook non sta su loopback né su una LAN: solo tailnet, verificato qui.
import { isIP } from 'node:net';
import { YError } from '../errors.mjs';

const V4_PREFIX = 0x64_40_00_00; // 100.64.0.0
const V4_MASK = 0xff_c0_00_00; // /10
const V6_PREFIX = 'fd7a115ca1e0'; // fd7a:115c:a1e0::/48

/** IP letterale dentro i range Tailscale: nessun nome, nessun wildcard, nessun loopback. */
export function isTailnetAddress(value) {
  if (typeof value !== 'string' || !isIP(value)) return false;
  if (isIP(value) === 4) {
    const [a, b, c, d] = value.split('.').map(Number);
    const v4 = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
    return (v4 & V4_MASK) === V4_PREFIX;
  }
  const groups = value.toLowerCase().split(':').slice(0, 3).map((g) => g.padStart(4, '0')).join('');
  return groups === V6_PREFIX;
}

/** Bind dei webhook: assente = hook disabilitato; fuori range = il listener non parte. */
export function assertTailnetBind(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!isTailnetAddress(String(value))) {
    throw new YError('BAD_REQUEST', `YSECRET_HOOKS_BIND deve essere un IP della tailnet (100.64.0.0/10 o fd7a:115c:a1e0::/48): ${value}`);
  }
  return String(value);
}
