// Gli strumenti che leggono il disco al posto della shell: perimetro dei progetti e segreti.
// È una protezione dell'applicazione, non del sistema operativo (limite dichiarato nel README).
// Percorsi risolti con realpath: `..` e link simbolici non escono mai da una cartella registrata.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, ROOT, readJson, writeJson } from "./config.mjs";

export const REGISTRY = path.join(HOME, "projects.json");
const READ_BYTES = 64 * 1024;
const READ_LINES = 2000;
const SEARCH_BYTES = 1024 * 1024;
const FILE_LIMIT = 200;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

// Nomi esclusi sempre: sul bersaglio dopo realpath, a ogni livello del percorso.
export function secretName(name) {
  const n = String(name).toLowerCase();
  if ([".ssh", ".gnupg", ".aws", ".git"].includes(n)) return true;
  if (n === ".env" || n.startsWith(".env.")) return true;
  if (/\.(pem|key|p12|pfx|crt|cer|jks|kdbx|ppk|asc|gpg)$/.test(n)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(n)) return true;
  if ([".npmrc", ".netrc", ".git-credentials"].includes(n) || /^known_hosts/.test(n)) return true;
  if (n === "credentials" || n.startsWith("credentials.")) return true;
  if (n === "secrets" || n.startsWith("secrets.")) return true;
  if (/^service-account.*\.json$/.test(n)) return true;
  return n.endsWith(".tfstate");
}

// `rel` è un percorso relativo: basta un segmento riservato in qualunque punto.
export const secretPath = (rel) => String(rel).split(/[\\/]+/).filter(Boolean).some(secretName);

// Cartelle che non sono mai progetti né sorgenti di immagini.
export const secretDirs = (home = os.homedir()) => [
  path.join(home, ".yano"), path.join(home, ".ssh"), path.join(home, ".gnupg"), path.join(home, ".aws"),
  path.join(home, ".kube"), path.join(home, ".docker"), path.join(home, ".pi"), path.join(home, ".supermemory"),
  path.join(home, ".paperclip-secrets"), path.join(home, ".config", "gh"), path.join(home, ".config", "llmproxy"),
  path.join(home, "Library", "Keychains"), HOME,
];

// Mai un progetto, mai una sorgente di immagini: la home, le sue dot-dir con credenziali e anche
// ogni loro ANTENATO (`/`, un genitore della home): registrare un antenato renderebbe leggibile tutto
// ciò che contiene, segreti compresi.
const reservedDir = (dir, home = os.homedir()) => {
  if (dir === real(home)) return true;
  return secretDirs(home).some((s) => {
    const secret = real(s);
    return inside(secret, dir) || inside(dir, secret);
  });
};

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
// Confronto per componenti, non per prefisso di stringa: /a/bc non è dentro /a/b.
export function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function load() {
  if (!fs.existsSync(REGISTRY)) return { version: 1, dirs: [] };
  const state = readJson(REGISTRY);
  return { version: 1, dirs: [...new Set((state.dirs ?? []).map(String))] };
}

export function save(state) {
  writeJson(REGISTRY, { version: 1, dirs: [...new Set(state.dirs ?? [])] });
  fs.chmodSync(REGISTRY, 0o600);
}

export function list(project, sub) {
  if (project === undefined) return load().dirs;
  const root = projectRoot(project);
  const dir = resolve(root, sub);
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => !secretName(e.name))
    .map((e) => ({ name: e.name, type: e.isDirectory() ? "dir" : "file", ...(e.isFile() ? { size: fs.statSync(path.join(dir, e.name)).size } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { project: root, path: path.relative(root, dir) || ".", entries };
}

// I cloni degli esperimenti dell'analista vivono in ~/.yano/experiments/e<N>: sono progetti validi
// per create e queue, ma restano fuori dal perimetro di lettura degli strumenti.
// Il clone vero e proprio è `e<N>/repo` (vedi src/analystrun.mjs): solo questi due livelli.
const EXPERIMENT = /^e\d+(\/repo)?$/;
export function experimentDir(dir, home = HOME) {
  const root = real(path.join(home, "experiments"));
  return inside(root, dir) && EXPERIMENT.test(path.relative(root, dir).split(path.sep).join("/"));
}

// La cartella deve esistere, non essere un segreto e non essere la repo di yano.
// Eccezione (`task`): task e voci di coda possono lavorare sulla radice della repo di yano, è così che
// yano si sviluppa. Resta fuori dal perimetro di lettura dell'orchestratore (`add`, `projectRoot`).
export function checkProject(project, { task = false } = {}) {
  const given = String(project ?? "");
  if (!given) throw new Error("progetto non ammesso: manca il percorso");
  if (!fs.existsSync(given)) throw new Error(`progetto non ammesso: non esiste (${given})`);
  if (!fs.statSync(given).isDirectory()) throw new Error(`progetto non ammesso: non è una cartella (${given})`);
  const dir = real(given);
  if (inside(real(ROOT), dir) && !(task && dir === real(ROOT))) throw new Error(`progetto non ammesso: è la repo di yano (${dir})`);
  if (reservedDir(dir) && !experimentDir(dir)) throw new Error(`progetto non ammesso: cartella riservata (${dir})`);
  return dir;
}

export function add(project) {
  const dir = checkProject(project);
  // Il perimetro di lettura resta quello di prima: né la home, né ~/.yano, né i cloni degli esperimenti.
  if (reservedDir(dir)) throw new Error(`progetto non ammesso: cartella riservata (${dir})`);
  const state = load();
  // Una cartella già coperta da un progetto registrato non si aggiunge: niente percorsi duplicati.
  if (state.dirs.some((d) => inside(real(d), dir))) return dir;
  // Un genitore assorbe i figli già registrati, così il registro resta senza doppioni.
  state.dirs = state.dirs.filter((d) => !inside(dir, real(d)));
  state.dirs.push(dir);
  save(state);
  return dir;
}

export function remove(project) {
  const state = load();
  const dir = real(project);
  const before = state.dirs.length;
  state.dirs = state.dirs.filter((d) => d !== dir);
  if (state.dirs.length === before) return false;
  save(state);
  return true;
}

// Registrazione automatica: quando nasce un task o una voce di coda la cartella entra nel perimetro.
// Un errore qui non deve fermare il task: la validazione è già passata da `checkProject`.
export function register(project) {
  try { add(project); } catch { /* niente: si registra quando il percorso è valido */ }
}

export function checkImages(images = []) {
  if (!Array.isArray(images)) throw new Error("immagine non ammessa: serve un elenco di percorsi");
  if (images.length > 10) throw new Error(`immagine non ammessa: massimo 10 immagini (${images.length})`);
  return images.map((f) => {
    const given = String(f);
    if (!IMAGE.test(given)) throw new Error(`immagine non ammessa: tipo non supportato (${given})`);
    if (!fs.existsSync(given) || !fs.statSync(given).isFile()) throw new Error(`immagine non ammessa: file non trovato (${given})`);
    // `real` segue il link: quello che conta è il bersaglio, non il nome innocuo del collegamento.
    const dir = real(given);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isFile()) throw new Error(`immagine non ammessa: file non trovato (${given})`);
    if (secretPath(path.basename(dir)) || secretPath(path.relative(os.homedir(), dir))) throw new Error(`immagine non ammessa: nome riservato (${given})`);
    if (reservedDir(dir)) throw new Error(`immagine non ammessa: cartella riservata (${given})`);
    if (inside(real(ROOT), dir)) throw new Error(`immagine non ammessa: è nella repo di yano (${given})`);
    return given;
  });
}

// Un progetto leggibile: deve stare dentro una cartella registrata (dopo realpath).
export function projectRoot(project) {
  const given = String(project ?? "");
  if (!given) throw new Error(`progetto non registrato: (vuoto) (yano projects add <cartella>)`);
  const dir = real(given);
  const roots = load().dirs.map(real);
  const root = roots.find((r) => inside(r, dir));
  if (!root) throw new Error(`progetto non registrato: ${given} (yano projects add ${given})`);
  // Un registro vecchio o modificato a mano non rende leggibile la repo di yano né i segreti.
  if (inside(real(ROOT), dir)) throw new Error(`progetto non ammesso: è la repo di yano (${dir})`);
  if (reservedDir(dir) || reservedDir(root)) throw new Error(`progetto non ammesso: cartella riservata (${dir})`);
  return root;
}

// La cartella del progetto risolta e validata: la usano le operazioni che ci scrivono (design).
export function resolveProject(project) {
  const root = projectRoot(project);
  const dir = real(String(project));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`progetto non ammesso: non è una cartella (${project})`);
  if (secretPath(path.relative(root, dir))) throw new Error(`percorso riservato: ${project}`);
  return dir;
}

function relPath(root, abs) {
  return path.relative(root, abs) || path.basename(abs);
}

// Risolve un percorso relativo dentro il progetto: fuori, `..` e segreti sono errori.
function resolve(root, sub) {
  const rel = String(sub ?? "");
  if (path.isAbsolute(rel)) throw new Error(`percorso fuori dal progetto: ${rel}`);
  const abs = path.resolve(root, rel);
  if (!inside(root, abs)) throw new Error(`percorso fuori dal progetto: ${rel}`);
  if (secretPath(rel)) throw new Error(`percorso riservato: ${rel}`);
  let dir = abs;
  try {
    dir = fs.realpathSync(abs);
  } catch {
    throw new Error(`file non leggibile: ${rel}`);
  }
  if (!inside(root, dir)) throw new Error(`percorso fuori dal progetto: ${rel}`);
  if (secretPath(path.relative(root, dir))) throw new Error(`percorso riservato: ${rel}`);
  return dir;
}

export function read({ project, path: sub } = {}) {
  const root = projectRoot(project);
  const file = resolve(root, sub);
  if (!fs.statSync(file).isFile()) throw new Error(`file non leggibile: ${sub}`);
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 8000).includes(0)) throw new Error(`file non leggibile: ${sub} (binario)`);
  const lines = buf.toString("utf8").split("\n");
  const cutLines = lines.length > READ_LINES;
  const cutBytes = buf.length > READ_BYTES;
  let text = lines.slice(0, READ_LINES).join("\n");
  if (Buffer.byteLength(text) > READ_BYTES) text = Buffer.from(text).subarray(0, READ_BYTES).toString("utf8");
  if (cutLines || cutBytes) text += `\n[troncato: ${cutBytes ? `${READ_BYTES} byte` : `${READ_LINES} righe`}]`;
  return { path: relPath(root, file), text };
}

export function search({ project, query, limit = 50 } = {}) {
  const root = projectRoot(project);
  const needle = String(query ?? "").toLowerCase();
  if (!needle) throw new Error("serve il testo da cercare (query)");
  const max = Math.min(FILE_LIMIT, Math.max(1, Number.isInteger(limit) ? limit : 50));
  const matches = [];
  const walk = (dir) => {
    if (matches.length >= max) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (matches.length >= max) return;
      if (secretName(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        // Un link innocuo non aggira né il perimetro né le esclusioni.
        let target;
        try { target = fs.realpathSync(full); } catch { continue; }
        if (!inside(root, target) || secretPath(path.relative(root, target))) continue;
      }
      if (e.isDirectory()) { walk(full); continue; }
      if (!e.isFile() && !e.isSymbolicLink()) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile() || st.size > SEARCH_BYTES) continue;
      let buf;
      try { buf = fs.readFileSync(full); } catch { continue; }
      if (buf.subarray(0, 8000).includes(0)) continue;
      const lines = buf.toString("utf8").split("\n");
      for (let i = 0; i < lines.length && matches.length < max; i++) {
        if (lines[i].toLowerCase().includes(needle)) matches.push({ path: relPath(root, full), line: i + 1, text: lines[i].slice(0, 300) });
      }
    }
  };
  walk(root);
  return { matches };
}
