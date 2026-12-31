// Cosa può raggiungere il browser sul Mac: la porta del task e Internet pubblico (80/443). Nient'altro.
// Si decide sull'indirizzo IP risolto qui, e ci si collega a QUELL'indirizzo (niente DNS rebinding).
import dns from "node:dns";
import net from "node:net";
import os from "node:os";

const blocked4 = new net.BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]]) blocked4.addSubnet(ip, bits, "ipv4");

// IPv6: si ammette solo l'unicast globale; tutto il resto (::1, fc00::/7 di Tailscale, fe80::, ::ffff:x,
// NAT64, multicast) è fuori da 2000::/3 e quindi bloccato.
const global6 = new net.BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new net.BlockList();
for (const [ip, bits] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]]) blocked6.addSubnet(ip, bits, "ipv6");

// Le reti a cui il Mac è collegato: un indirizzo "pubblico" della propria rete di casa è comunque locale.
function localNets(interfaces = os.networkInterfaces()) {
  const list = new net.BlockList();
  for (const a of Object.values(interfaces).flat()) {
    if (!a?.cidr) continue;
    const [ip, bits] = a.cidr.split("/");
    const v6 = ip.includes(":");
    const zone = ip.split("%")[0];
    list.addSubnet(zone, v6 ? Math.min(Number(bits), 64) : Number(bits), v6 ? "ipv6" : "ipv4");
  }
  return list;
}

export function publicAddress(ip, { interfaces } = {}) {
  const family = net.isIP(ip);
  if (!family) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  if (localNets(interfaces).check(ip, type)) return false;
  if (family === 4) return !blocked4.check(ip, "ipv4");
  return global6.check(ip, "ipv6") && !blocked6.check(ip, "ipv6");
}

export const bareHost = (h) => String(h ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
export const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);
const LOCAL_SUFFIX = /(^|\.)(localhost|local|internal|lan|home|home\.arpa|ts\.net)$/;

export class Blocked extends Error {}

// Dove collegarsi per host:porta. `{ app: true }` = l'app del task; altrimenti un IP pubblico già controllato.
export async function route(host, port, { appPort, lookup = dns.promises.lookup, interfaces } = {}) {
  const name = bareHost(host);
  if (LOOPBACK_NAMES.has(name)) {
    if (port === appPort) return { app: true };
    throw new Blocked(`${name}:${port} is local`);
  }
  if (port !== 80 && port !== 443) throw new Blocked(`${name}:${port}: only ports 80 and 443 outside the app`);
  if (net.isIP(name)) {
    if (!publicAddress(name, { interfaces })) throw new Blocked(`${name} is not a public address`);
    return { ip: name, port };
  }
  if (!name.includes(".") || LOCAL_SUFFIX.test(name)) throw new Blocked(`${name} is a local name`);
  const found = await lookup(name, { all: true, verbatim: true });
  if (!found.length || !found.every((a) => publicAddress(a.address, { interfaces }))) throw new Blocked(`${name} resolves to a non-public address`);
  return { ip: found[0].address, port };
}
