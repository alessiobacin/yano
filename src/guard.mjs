// Rete di sicurezza per chi lavora su server veri: riconosce i comandi che possono far perdere dati
// e controlla che la destinazione sia un nodo della rete Tailscale. Codice deterministico.
// Non è una sandbox: protegge dagli errori, non da un agente che vuole aggirarla.
import { execFileSync } from "node:child_process";

const TEMP = /^["']?(\/tmp\/|\/var\/tmp\/|\/var\/cache\/|\/var\/log\/[^ ]*\.(gz|\d+)\b)/;

const RULES = [
  [/\b(mkfs(\.\w+)?|wipefs|shred|fdisk|parted|sgdisk|lvremove|vgremove|pvremove)\b|\bzfs\s+destroy\b|\bdd\b[^|;&]*\bof=/, "scrive o cancella dischi e volumi"],
  [/\bdocker\s+(volume\s+(rm|prune)|system\s+prune\b[^|;&]*--volumes)|\bcompose\b[^|;&]*\bdown\b[^|;&]*(\s-v\b|--volumes)|\bdocker\s+rm\b[^|;&]*\s-\w*v/, "elimina volumi Docker"],
  [/\bdrop\s+(table|database|schema|collection|index)\b|\btruncate\s+(table\s+)?[\w."`]+|\bdelete\s+from\b|\.drop(Database|Collection)?\s*\(|\.(deleteMany|deleteOne|remove)\s*\(|\bflush(all|db)\b|\bdropdb\b|migrate\s+reset|\bdb\s+reset\b/i, "cancella dati da un database"],
  [/\bgit\b[^|;&]*\b(reset\s+--hard|clean\s+-\w*f|push\b[^|;&]*(--force|\s-f\b)|stash\s+(drop|clear)|checkout\s+(--\s+)?\.|restore\b(?![^|;&]*--staged)|branch\s+-D)/, "può perdere modifiche in git"],
  [/\bfind\b[^|;&]*(\s-delete\b|-exec\s+rm\b)|\brsync\b[^|;&]*--delete|\buserdel\b|\bdeluser\b|\bapt(-get)?\s+[^|;&]*\bpurge\b|\bkubectl\s+delete\s+(pvc|pv|namespace|ns|statefulset)\b/, "cancella file, utenti o risorse"],
  [/\btruncate\s+-s\b|(^|[;&|]\s*)(sudo\s+)?:?\s*>\s*(?!\/dev\/null|\/tmp\/)\/[\w./-]+/, "svuota un file"],
  [/(\|\s*(sudo\s+)?(ba|z)?sh\b)|\bbase64\s+(-d|--decode)\b[^;&]*\|/, "esegue uno script che non si può ispezionare"],
];

export function dataLoss(command) {
  const text = String(command);
  for (const [pattern, why] of RULES) if (pattern.test(text)) return why;
  // Cancellazioni semplici: libere solo su file temporanei, cache e log già ruotati.
  for (const part of text.split(/[;&|\n]+/)) {
    const m = /(^|\s)(rm|unlink)\s+(.*)$/.exec(part);
    if (!m || /\b(docker|compose|npm|git|apt|pip)\s*$/.test(part.slice(0, m.index))) continue;
    const targets = m[3].trim().split(/\s+/).filter((t) => !t.startsWith("-") && !/^\d?>/.test(t));
    if (!targets.length || targets.some((t) => !TEMP.test(t) || t.includes(".."))) return "cancella file";
  }
  return null;
}

// Nel terminale locale: i server si raggiungono solo con yano_ssh, e l'agente non si autorizza da solo.
export function localBlock(command) {
  const text = String(command);
  if (/(^|[;&|(]\s*|\bsudo\s+)(ssh|scp|sftp)\b|\brsync\b[^;&|]*\s[\w.@-]+:/.test(text)) return "per i server remoti usa lo strumento yano_ssh";
  if (/(^|[\s"'=~\/])\.ssh(\/|\b)|\bssh-add\b/.test(text)) return "chiavi e configurazione ssh non si leggono né si toccano";
  if (/yano(\.mjs)?\s+(approve|env|secret)\b|\.yano\/(\.env|secrets\.json|tasks\/)/.test(text)) return "autorizzazioni, segreti e stato di yano non si toccano";
  return null;
}

export function tailnet(json) {
  const s = json ?? JSON.parse(execFileSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }));
  if (s.BackendState !== "Running") throw new Error("Tailscale non è attivo su questa macchina");
  return Object.values(s.Peer ?? {}).concat(s.Self ?? []).map((p) => ({ name: p.HostName, dns: String(p.DNSName ?? "").replace(/\.$/, ""), ips: p.TailscaleIPs ?? [], os: p.OS, online: p.Online !== false }));
}

const sshConfig = (alias) => {
  try {
    const out = execFileSync("ssh", ["-G", alias], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
    return Object.fromEntries(out.split("\n").map((l) => [l.split(" ")[0], l.slice(l.indexOf(" ") + 1)]));
  } catch {
    return {};
  }
};

// "host" o "utente@host": nome Tailscale, MagicDNS, IP o alias di ~/.ssh/config.
export function resolveTarget(target, peers = tailnet(), config = sshConfig, requested = []) {
  const m = /^(?:([a-z_][\w.-]*)@)?([A-Za-z0-9][\w.:-]*)$/.exec(String(target));
  if (!m) throw new Error(`destinazione non valida: ${target}`);
  const [, user, host] = m;
  const conf = config(host);
  // Gli utenti non si indovinano: o è quello della tua configurazione ssh, o l'ha scritto chi ha chiesto il lavoro.
  if (user && user !== conf.user && !requested.includes(user)) throw new Error(`l'utente ${user} non è in ~/.ssh/config né nella richiesta: non si provano utenti a caso. Se l'accesso è negato consegna con "needs_user".`);
  const names = [host, conf.hostname].filter(Boolean).map((n) => n.toLowerCase());
  const peer = peers.find((p) => names.some((n) => [p.name, p.dns, p.dns.split(".")[0], ...p.ips].some((x) => String(x).toLowerCase() === n)));
  if (!peer) throw new Error(`${host} non è un nodo della rete Tailscale: non ci si può entrare`);
  const ip = peer.ips.find((i) => i.includes(".")) ?? peer.ips[0];
  // Si passa sempre dall'indirizzo Tailscale; utente, porta e chiave restano quelli di ssh config.
  return { peer: peer.name, args: ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=accept-new", "-o", `HostName=${ip}`, ...(user ? ["-l", user] : []), host] };
}
