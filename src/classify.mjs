// Classificazione deterministica dei comandi remoti: la applica il broker, mai il giudizio di un agente.
// È una rete contro gli errori, non un isolamento: l'elenco non copre tutto (vedi README).
import { createHash } from 'node:crypto';
import { withoutReads } from './readonly.mjs';

const TEMP = /^["']?(\/tmp\/|\/var\/tmp\/|\/var\/cache\/|\/var\/log\/[^ ]*\.(gz|\d+)\b)/;

// Perdita di dati: cancellazioni, volumi, database, storia git, dischi.
const DATA = [
  [/\b(mkfs(\.\w+)?|wipefs|shred|fdisk|parted|sgdisk|lvremove|vgremove|pvremove)\b|\bzfs\s+destroy\b|\bdd\b[^|;&]*\bof=/, 'scrive o cancella dischi e volumi'],
  [/\bdocker\s+(volume\s+(rm|prune)|system\s+prune\b[^|;&]*--volumes)|\bcompose\b[^|;&]*\bdown\b[^|;&]*(\s-v\b|--volumes)|\bdocker\s+rm\b[^|;&]*\s-\w*v/, 'elimina volumi Docker'],
  [/\bdrop\s+(table|database|schema|collection|index)\b|\btruncate\s+(table\s+)?[\w."`]+|\bdelete\s+from\b|\.drop(Database|Collection)?\s*\(|\.(deleteMany|deleteOne|remove)\s*\(|\bflush(all|db)\b|\bdropdb\b|migrate\s+reset|\bdb\s+reset\b/i, 'cancella dati da un database'],
  [/\bgit\b[^|;&]*\b(reset\s+--hard|clean\s+-\w*f|push\b[^|;&]*(--force|\s-f\b)|stash\s+(drop|clear)|checkout\s+(--\s+)?\.|restore\b(?![^|;&]*--staged)|branch\s+-D)/, 'può perdere modifiche in git'],
  [/\bfind\b[^|;&]*\s-delete\b|\brsync\b[^|;&]*--delete|\buserdel\b|\bdeluser\b|\bapt(-get)?\s+[^|;&]*\bpurge\b|\bkubectl\s+delete\s+(pvc|pv|namespace|ns|statefulset)\b/, 'cancella file, utenti o risorse'],
  [/\btruncate\s+-s\b|(^|[;&|]\s*)(sudo\s+)?:?\s*>\s*(?!\/dev\/null|\/tmp\/)\/[\w./-]+/, 'svuota un file'],
];

// Chiusura fuori dal server: configurazione ssh, utenti e chiavi, firewall, rete, riavvio, servizi di accesso.
const SSH_PATHS = String.raw`(?:\/etc\/ssh\/|sshd?_config\b|authorized_keys|AuthorizedKeysFile|known_hosts)`;
const LOCKOUT = [
  [/\b(reboot|shutdown|poweroff|halt)\b|\binit\s+[06]\b|\bsystemctl\s+(reboot|poweroff|halt|kexec|soft-reboot)\b/, 'riavvia o spegne il server'],
  [new RegExp(String.raw`\b(vi|vim|nvim|nano|emacs|ed|sed|tee|cp|mv|rm|chmod|chown|truncate|dd|install|touch)\b[^|;&]*${SSH_PATHS}`), 'tocca la configurazione ssh: si può restare fuori dal server'],
  [new RegExp(String.raw`(>>?|tee\s+)[^|;&]*${SSH_PATHS}`), 'scrive nella configurazione ssh: si può restare fuori dal server'],
  [new RegExp(String.raw`\bssh-keygen\b[^|;&]*\s-[ARF]\b`), 'modifica le chiavi ssh del server'],
  [/\b(useradd|adduser|userdel|groupadd|groupdel|usermod|passwd|chpasswd|chage|visudo|vipw|vigr)\b|\/etc\/sudoers\b|\bsudoers\.d\b/, 'modifica utenti, password o privilegi'],
  [/\bufw\s+(?!status\b|show\b)|\bfirewall-cmd\b|\biptables\b|\bip6tables\b|\bnft\b|\bpfctl\b|\bshorewall\b/, 'tocca il firewall: si può perdere il collegamento'],
  [/\bip\s+(?:addr|address|route|link|rule|neigh)\s+(?:add|del|delete|flush|change|replace|set)\b|\bifconfig\s+\w+\s+(?:up|down|add|del)|\bnmcli\s+(?:connection\s+)?(?:up|down|modify|delete)\b|\bnetplan\s+(?:apply|generate)\b|\bresolv\.conf\b|\broute\s+(?:add|del)\b/, 'tocca la rete: si può perdere il collegamento'],
  [/\btailscale\b[^|;&]*\b(up|down|set|login|logout|serve|funnel|switch)\b/, 'tocca Tailscale: si può perdere il collegamento'],
  [/\bsystemctl\b[^|;&]*\b(stop|disable|mask|restart|reload|kill)\b[^|;&]*\b(ssh|sshd|tailscale|tailscaled|systemd-networkd|networking)\b|\bservice\s+(ssh|sshd|tailscale|networking)\s+(stop|restart|reload)\b|\b(kill|pkill|killall)\b[^|;&]*\b(?:sshd|ssh|tailscale|tailscaled)\b/, 'ferma o riavvia ssh/tailscale: si può restare fuori dal server'],
];

// Comandi di cui non si può sapere cosa faranno: si chiede conferma sempre.
const UNANALYZABLE = [
  [/\|\s*(sudo\s+)?(env\s+)?(\S*\/)?(?:ba|z|k|da|fi|c)?sh\b/, 'esegue uno script che non si può ispezionare'],
  [/\|\s*(sudo\s+)?(\S*\/)?(?:python[0-9.]*|perl|ruby|node|php|lua)\b/, 'esegue uno script che non si può ispezionare'],
  [/\$\(|`/, 'usa sostituzioni: il comando non si può analizzare'],
  // La shell espande $X e ${X} prima di eseguire: il testo non dice cosa verrà eseguito davvero.
  [/\$\{?\w/, 'usa variabili: il comando non si può analizzare'],
  [/<</, 'heredoc: il comando non si può analizzare'],
  [/\beval\b/, 'eval: il comando non si può analizzare'],
  [/\bbase64\s+(-d|--decode|-D)\b/, 'decodifica dati e li esegue'],
  [/\b(python[0-9.]*|node|perl|ruby|php|lua)\s+(-e|-c|--eval|-r)\b/, 'interprete con codice in linea'],
  [/\bxargs\b[^|;&]*\b(?:ba|z)?sh\b|\bfind\b[^|;&]*-exec\s+(\S*\/)?(?:ba|z)?sh\b/, 'esegue una shell su ciò che trova'],
  [/\b(?:ba|z|k|da)?sh\s+-(?:c|s|l?c)\b/, 'shell con codice in linea'],
  [/\b(?:source|\.)\s+\S+\s*[<|]/, 'esegue codice che arriva da fuori'],
  [/\b(?:curl|wget)\b[^|;&]*\s-[a-zA-Z]*[oO]\s*\/(?!dev\/null\b)|>\s*[^|;&]*\.(?:sh|py|pl)\b/, 'scarica uno script da eseguire'],
];

/**
 * La shell toglie virgolette e backslash prima di eseguire: `s'sh'd` è `sshd`. Se si classificasse il
 * testo grezzo, bastava una virgola fuori posto per far passare uno stop di ssh senza conferma.
 * shortcut: i backslash si tolgono tutti (dentro le doppie virgolette la shell ne toglie meno),
 * quindi si rischia una conferma in più, mai una in meno.
 */
export function unquoteShell(text) {
  return String(text).replace(/\\(.)/g, '$1').replace(/['"]/g, '');
}

/** safe | dangerous | unanalyzable, con il motivo in italiano. */
export function classify(command) {
  if (!unquoteShell(command ?? '').trim()) return { level: 'dangerous', why: 'comando vuoto' };
  // Le letture (elenco chiuso in readonly.mjs) non si giudicano: resta solo ciò che potrebbe cambiare qualcosa.
  const raw = withoutReads(command) ?? String(command);
  const text = unquoteShell(raw);
  if (!text.trim()) return { level: 'safe', why: '' };
  for (const [re, why] of UNANALYZABLE) if (re.test(text) || re.test(raw)) return { level: 'unanalyzable', why };
  const why = danger(text, raw);
  return why ? { level: 'dangerous', why } : { level: 'safe', why: '' };
}

/** Cosa può far perdere dati o accesso, anche dentro un comando che non si analizza fino in fondo. */
export function danger(text, raw = text) {
  for (const [re, why] of DATA) if (re.test(text) || re.test(raw)) return why;
  for (const [re, why] of LOCKOUT) if (re.test(text) || re.test(raw)) return why;
  // Cancellazioni semplici: libere solo su file temporanei, cache e log già ruotati.
  for (const part of text.split(/[;&|\n]+/)) {
    const m = /(^|\s)(rm|unlink)\s+(.*)$/.exec(part);
    if (!m || /\b(docker|compose|npm|git|apt|pip)\s*$/.test(part.slice(0, m.index))) continue;
    const targets = m[3].trim().split(/\s+/).filter((t) => !t.startsWith("-") && !/^\d?>/.test(t));
    if (!targets.length || targets.some((t) => !TEMP.test(t) || t.includes(".."))) return 'cancella file';
  }
  return null;
}

// Rotte HTTP che possono pagare, cancellare o togliere accessi.
const RISKY_PATH = /pay|charge|refund|transfer|withdraw|purchase|order|delete|remove|destroy|revoke|reset|rotate|close|cancel|disable|drop|truncate|admin|password|token|key|secret|member|invite|permission|role/i;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** Rischio di una richiesta HTTP fatta dal broker. */
export function classifyHttp(method, path) {
  const m = String(method ?? 'GET').toUpperCase();
  if (m === 'DELETE') return { level: 'dangerous', why: "deletes a resource" };
  if (WRITE_METHODS.has(m) && RISKY_PATH.test(String(path ?? ''))) {
    return { level: 'dangerous', why: "can pay, delete or remove access" };
  }
  return { level: 'safe', why: '' };
}

// `into` copre SELECT ... INTO; $out/$merge sono le fasi di aggregazione che scrivono.
const DB_WRITE = /\b(insert|update|delete|drop|truncate|alter|create|replace|dropdatabase|renamecollection|collmod|createindex|dropindex|grant|revoke|copy|vacuum|reindex|refresh|into)\b|\$(out|merge)\b/i;

/** Rischio di un'operazione sul database: scritture e comandi che toccano i dati. */
export function classifyDb(op, text) {
  const raw = typeof text === 'string' ? text : JSON.stringify(text ?? {});
  if (op === 'find') return { level: 'safe', why: '' };
  if (op === 'query' || op === 'command') {
    return DB_WRITE.test(raw) ? { level: 'dangerous', why: 'scrive o cancella dati' } : { level: 'safe', why: '' };
  }
  return { level: 'dangerous', why: "operation not recognised" };
}

const sortEntries = (o) => Object.entries(o ?? {}).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * Comando canonico di una richiesta HTTP: metodo, percorso, query, header e corpo.
 * L'autorizzazione lega tutto cio' che viene spedito, non solo il percorso.
 */
export function httpCommand({ method = 'GET', path = '/', query = {}, headers = {}, body, bodyBase64 } = {}) {
  const q = new URLSearchParams(sortEntries(query)).toString();
  const h = sortEntries(headers);
  let suffix = '';
  if (h.length) suffix += ` headers=${JSON.stringify(Object.fromEntries(h))}`;
  if (typeof body === 'string' && body !== '') suffix += ` body=${body}`;
  else if (typeof bodyBase64 === 'string' && bodyBase64 !== '') suffix += ` bodyBase64=${bodyBase64}`;
  return `HTTP ${String(method).toUpperCase()} ${path}${q ? `?${q}` : ''}${suffix}`;
}

// Comandi MongoDB di sola lettura: allowlist, così un comando nuovo non passa per errore.
const MONGO_READ = new Set([
  'ping', 'hello', 'ismaster', 'buildinfo', 'serverstatus', 'dbstats', 'collstats',
  'listcollections', 'listindexes', 'listdatabases', 'count', 'distinct', 'aggregate',
  'find', 'explain', 'getcmdlineopts', 'hostinfo', 'connectionstatus', 'whatsmyuri',
]);

/** Su un segreto readOnly si ammette solo ciò che è dichiaratamente lettura. */
export function dbReadOnly(body = {}) {
  if (body.op === 'find') return { ok: true, why: '' };
  if (body.op === 'query') {
    const sql = String(body.sql ?? '').trim();
    if (!/^(select|show|explain|values|table|with)\b/i.test(sql)) return { ok: false, why: "read queries only" };
    if (DB_WRITE.test(sql)) return { ok: false, why: "the query writes data" };
    if (/;\s*\S/.test(sql)) return { ok: false, why: "one statement per request" };
    return { ok: true, why: '' };
  }
  if (body.op === 'command') {
    const command = body.command ?? {};
    const names = Object.keys(command);
    if (!names.length) return { ok: false, why: 'comando vuoto' };
    // il primo campo è il comando; gli altri sono le sue opzioni (pipeline, cursor, ...)
    const name = names[0].toLowerCase();
    if (!MONGO_READ.has(name)) return { ok: false, why: `not a read command: ${names[0]}` };
    if (name === 'aggregate' && /\$(out|merge)\b/i.test(JSON.stringify(command))) return { ok: false, why: "aggregation that writes" };
    return { ok: true, why: '' };
  }
  return { ok: false, why: "operation not recognised" };
}

/** Chiave dell'approvazione: comando identico, su quel segreto. */
export function digest(secret, command) {
  return createHash('sha256').update(`${secret}\u0000${command}`).digest('hex');
}
