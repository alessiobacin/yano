// Design del progetto: scelta dell'intervista (libreria e stile), marchio o sito di riferimento → DESIGN.md.
// Il file che ne esce è dato non fidato e vive solo nel progetto dell'utente, mai nella repo di yano.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import dns from "node:dns";
import { randomUUID } from "node:crypto";
import { ROOT, loadTeam } from "./config.mjs";

const STYLES = ["yano", "own", "brand", "reference"];
const NAME = /^[a-z0-9][a-z0-9.]*$/;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const DEFAULT_RAW = "https://raw.githubusercontent.com";

export const designConfig = (team) => loadTeam(team).design ?? null;
export const skillNames = (cfg) => [...new Set(Object.values(cfg.types ?? {}))];

// La scelta dell'intervista, normalizzata e congelata nel task: errori di §B del contratto.
export function taskDesign(teamName, cfg, design = {}) {
  if (!cfg?.types) throw new Error(`design non valido: il team ${teamName} non ha una mappa di design`);
  const allowed = skillNames(cfg);
  const library = design.library ?? null;
  if (library !== null && !allowed.includes(library)) throw new Error(`design.library non valida: usa null o uno tra ${allowed.join(", ")}`);
  const style = design.style ?? "yano";
  if (!STYLES.includes(style)) throw new Error("design.style non valido: usa yano, own, brand o reference");
  const choice = { library, style };
  if (design.brand != null && style !== "brand") throw new Error(`design.brand non ammesso con style "${style}"`);
  if (style === "brand") {
    if (!design.brand) throw new Error("design.brand mancante");
    if (!(cfg.brands?.names ?? []).includes(design.brand)) throw new Error(`design.brand non ammesso: ${design.brand} (yano design list)`);
    choice.brand = design.brand;
  }
  if (style === "reference") {
    if (!design.url) throw new Error("design.url mancante");
    choice.url = design.url;
  }
  return { ...cfg, choice };
}

// --- indirizzi: solo https pubblico, mai la rete di casa né il computer di chi chiede ---
const inCidr = (n, cidr) => {
  const [base, bits = 32] = cidr.split("/");
  const b = base.split(".").reduce((a, o) => a * 256 + Number(o), 0);
  return (n >>> (32 - Number(bits))) === (b >>> (32 - Number(bits)));
};
const ip4 = (ip) => ip.split(".").reduce((a, o) => a * 256 + Number(o), 0);
const V4_BAD = ["0.0.0.0/8", "10.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "224.0.0.0/4", "240.0.0.0/4"];

function ipv4Private(ip) {
  const n = ip4(ip);
  return V4_BAD.some((c) => inCidr(n, c));
}

function ipv6Private(ip) {
  const s = ip.toLowerCase().replace(/%.*$/, "");
  if (s === "::" || s === "::1") return true;
  if (s.startsWith("::ffff:")) return ipv4Private(s.slice(7));
  if (/^f[cd][0-9a-f]{0,2}:/.test(s)) return true; // fc00::/7
  if (/^fe[89ab][0-9a-f]?:/.test(s)) return true; // fe80::/10
  return /^ff[0-9a-f]{0,2}:/.test(s); // multicast
}

export const isPublicIp = (ip) => (net.isIP(ip) === 4 ? !ipv4Private(ip) : net.isIP(ip) === 6 ? !ipv6Private(ip) : false);

export async function publicUrl(url, { lookup = dns.promises.lookup } = {}) {
  const bad = () => new Error("url non valida: serve un indirizzo https pubblico");
  const raw = String(url ?? "");
  if (!raw || /[\s\x00-\x1f]/.test(raw)) throw bad();
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw bad();
  }
  if (u.protocol !== "https:" || (u.port && u.port !== "443") || u.username || u.password) throw bad();
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host || /(^|\.)localhost$|\.local$|\.internal$/i.test(host)) throw new Error(`url non pubblica: ${host || "(vuoto)"}`);
  const found = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => null);
  if (!found?.length || found.some((a) => !isPublicIp(a.address))) throw new Error(`url non pubblica: ${host}`);
  return { host, url: u };
}

// --- DESIGN.md nel progetto: mai sovrascrivere, mai dentro la repo di yano ---
function projectDir(project) {
  if (!project) throw new Error("serve --project (cartella del progetto)");
  const dir = path.resolve(project);
  if (dir === ROOT) throw new Error("la repo di yano non è un progetto: serve un'altra cartella");
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`cartella del progetto non trovata: ${dir}`);
  return dir;
}

function requireDesign(team, part) {
  const cfg = designConfig(team);
  if (!cfg?.types || !cfg[part]) throw new Error(`design non configurato per il team ${team}`);
  return cfg;
}

// lstat, non existsSync: un collegamento non si segue mai, nemmeno se è pendente.
function target(dir) {
  const to = path.join(dir, "DESIGN.md");
  let st = null;
  try {
    st = fs.lstatSync(to);
  } catch {
    st = null;
  }
  if (st?.isSymbolicLink()) throw new Error(`DESIGN.md in ${dir} è un collegamento: non lo seguo`);
  if (st) throw new Error(`DESIGN.md esiste già in ${dir}: non lo sovrascrivo`);
  return to;
}

// "wx": se qualcosa compare nel frattempo al posto di DESIGN.md, si fallisce invece di seguirlo.
function writeNew(to, dir, text) {
  try {
    fs.writeFileSync(to, text, { flag: "wx" });
  } catch (err) {
    if (err.code === "EEXIST") throw new Error(`DESIGN.md in ${dir} è un collegamento o esiste già: non lo scrivo`);
    throw err;
  }
  return to;
}

const tooBig = (n, max) => new Error(`DESIGN.md troppo grande: ${n} byte (max ${max})`);

// Un solo GET, redirect rifiutati, tetto di dimensione. `fetchText` serve ai test.
async function httpText(url, max) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`download non riuscito: ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) throw tooBig(declared, max);
  const text = await res.text();
  if (Buffer.byteLength(text) > max) throw tooBig(Buffer.byteLength(text), max);
  return text;
}

export async function brand({ team = "dev", name, project, base = process.env.YANO_DESIGN_RAW || DEFAULT_RAW, fetchText = httpText } = {}) {
  const cfg = requireDesign(team, "brands");
  const dir = projectDir(project);
  // Il nome si valida solo sulla lista: niente percorsi arbitrari.
  if (!NAME.test(String(name ?? "")) || String(name).includes("..")) throw new Error(`marchio non valido: ${name}`);
  if (!cfg.brands.names.includes(name)) throw new Error(`marchio non ammesso: ${name} (yano design list)`);
  const to = target(dir);
  const url = `${base.replace(/\/+$/, "")}/${cfg.brands.repository}/${cfg.brands.commit}/${cfg.brands.path.replace("{marchio}", name)}`;
  const text = await fetchText(url, cfg.brands.maxBytes);
  if (!text.startsWith("---")) throw new Error("DESIGN.md del marchio non valido");
  return writeNew(to, dir, text);
}

// Estrae solo lo stile con dembrandt, nella cartella temporanea del container: da lì esce solo DESIGN.md.
export async function extractStyle({ team, url, box }) {
  box ??= await import("./box.mjs");
  if (!(await box.running(team))) throw new Error(`il team ${team} non è avviato: yano build ${team}`);
  const tmp = `/tmp/yano-design-${randomUUID()}`;
  // Argomenti fissi: nessun flag di export, nessun --stealth, nessuna cartella del progetto in mezzo.
  const script = 'mkdir -p "$1" && cd "$1" && dembrandt "$2" --design-md >/dev/null 2>&1; cat DESIGN.md 2>/dev/null; cd / && rm -rf "$1"';
  return (await box.exec(team, ["sh", "-c", script, "sh", tmp, url])) || null;
}

export async function ref({ team = "dev", url, project, extract = extractStyle, lookup } = {}) {
  const cfg = requireDesign(team, "reference");
  const dir = projectDir(project);
  await publicUrl(url, lookup ? { lookup } : undefined);
  const to = target(dir);
  let text;
  try {
    text = await extract({ team, url });
  } catch (err) {
    throw new Error(`estrazione non riuscita: ${err.message}`);
  }
  // Nessun DESIGN.md (compresa la pagina di accesso o di pagamento) o uscita non zero: niente file.
  if (!text) throw new Error("pagina di accesso o pagamento: niente DESIGN.md");
  const size = Buffer.byteLength(text);
  if (size > cfg.brands?.maxBytes) throw tooBig(size, cfg.brands.maxBytes);
  return writeNew(to, dir, text);
}

export function list(team = "dev") {
  const cfg = requireDesign(team, "brands");
  return { brands: cfg.brands.names, commit: cfg.brands.commit, reference: cfg.reference ?? null, types: cfg.types ?? {}, reserve: cfg.reserve ?? null };
}
