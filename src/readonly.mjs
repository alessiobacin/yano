// Comandi di sola lettura: un elenco chiuso di verbi con le opzioni che non scrivono. Serve a non chiedere
// conferma per `iptables -L` o `curl -o /dev/null` (16 richieste registrate, 14 innocue: analisi del 01/01).
// Regola: nel dubbio NON è sola lettura, e decide la classificazione di sempre (src/classify.mjs).

/**
 * Divide un comando in condutture (`a | b`) separate da ; && || & e a capo, rispettando virgolette e backslash.
 * null = c'è qualcosa che non si sa leggere (sostituzioni, heredoc, virgolette aperte): non si toglie niente.
 */
export function pipelines(raw) {
  const out = [];
  let stages = [];
  let cur = "";
  let quote = null;
  const text = String(raw);
  const endStage = () => { stages.push(cur); cur = ""; };
  const endPipe = () => { endStage(); out.push(stages); stages = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (quote === "'") { cur += c; if (c === "'") quote = null; continue; }
    if (c === "`" || (c === "$" && n === "(")) return null;
    if (c === "\\") { cur += c + (n ?? ""); i++; continue; }
    if (quote === '"') { cur += c; if (c === '"') quote = null; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === "<" && (n === "<" || n === "(")) return null;
    if (c === ">" && n === "(") return null;
    if (c === "#" && /(^|\s)$/.test(cur)) { while (i + 1 < text.length && text[i + 1] !== "\n") i++; continue; }
    if (c === "|" && n === "|") { i++; endPipe(); continue; }
    if (c === "|") { if (n === "&") i++; endStage(); continue; }
    if (c === ";" || c === "\n") { endPipe(); continue; }
    if (c === "&") {
      if (n === "&") { i++; endPipe(); continue; }
      // `2>&1` e `&>file` sono redirezioni, non separatori.
      if (/[<>]$/.test(cur) || n === ">") { cur += c; continue; }
      endPipe();
      continue;
    }
    cur += c;
  }
  if (quote) return null;
  endPipe();
  return out.map((p) => p.map((s) => s.trim())).filter((p) => p.some(Boolean));
}

const words = (stage) => {
  const out = [];
  for (const m of stage.matchAll(/(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g)) out.push(m[0].replace(/\\(.)/g, "$1").replace(/["']/g, ""));
  return out;
};

// File che contengono segreti: leggerli non è «innocuo» e torna al giudizio di sempre.
const SECRET = /(shadow|id_(rsa|ed25519|ecdsa|dsa)|\.pem\b|\.key\b|\.p12\b|ssh_host_|\.env\b|secrets?\b|credentials?\b|\.netrc|\.pgpass|token)/i;
const any = () => true;
const none = (re) => (args) => !args.some((a) => re.test(a));
const first = (re) => (args) => re.test(args.find((a) => !a.startsWith("-")) ?? "");
// Le lettere maiuscole che in iptables modificano le regole, anche dentro opzioni unite (`-nZL`).
const iptables = (args) => args.some((a) => /^(-[a-z]*[LS][a-z]*|--list|--list-rules)$/.test(a)) && !args.some((a) => /^-[A-Za-z]*[AIDFXPNZRE]/.test(a) || /^--(append|insert|delete|flush|delete-chain|policy|new-chain|zero|replace|rename-chain|check)/.test(a));
const curl = (args) => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(-d|-F|-T|-K|-O|-J|-X|-u)/.test(a) || /^--(data|form|upload|config|remote|request|json|user|output-dir|create-dirs|netrc|cert|key)/.test(a)) return false;
    // Opzioni corte unite: una lettera che scrive o spedisce basta a fermarsi; `o` vale solo in fondo.
    if (/^-[a-zA-Z]{2,}$/.test(a) && (/[dFTKOJXu]/.test(a) || /o(?=.)/.test(a.slice(1)))) return false;
    if (/^(-[a-zA-Z]*o|--output)$/.test(a)) { if (args[i + 1] !== "/dev/null") return false; i++; }
    else if (/^(-o.|--output=)/.test(a) && !/^(-o|--output=)\/dev\/null$/.test(a)) return false;
    else if (/^(-c|--cookie-jar|-D|--dump-header|--trace|--trace-ascii|--stderr|--hsts|--alt-svc|--etag-save|--libcurl)(=|$)/.test(a) && args[i + 1] !== "-" && args[i + 1] !== "/dev/null") return false;
  }
  return true;
};

const VERBS = {
  echo: any, printf: any, true: any, date: none(/^(-s|--set)/), uptime: any, uname: any, whoami: any, id: any, groups: any, getent: any,
  hostname: (a) => a.every((x) => x.startsWith("-") && !/^(-F|--file|-b)/.test(x)), nproc: any, arch: any, pwd: any, which: any, type: any,
  ls: any, stat: any, file: none(/^-C|^--compile/), cat: any, head: any, tail: any, grep: any, egrep: any, fgrep: any, zgrep: any, zcat: any, wc: any, cut: any, tr: any,
  nl: any, tac: any, rev: any, column: any, readlink: any, realpath: any, basename: any, dirname: any, md5sum: any, sha256sum: any, diff: any, cmp: any, jq: any,
  sort: none(/^(-[a-zA-Z]*o|--output|--compress-program)/), uniq: (a) => a.filter((x) => !x.startsWith("-")).length < 2,
  df: any, du: any, free: any, lsblk: any, blkid: any, findmnt: any, mount: (a) => !a.length, lscpu: any, lsmod: any, lsof: any, vmstat: any, iostat: any, sar: none(/^-o/),
  ps: any, pgrep: any, pstree: any, top: (a) => a.some((x) => /^-[a-zA-Z]*b/.test(x)), ss: none(/^(-[a-zA-Z]*K|--kill)/), netstat: any,
  last: any, lastb: any, lastlog: none(/^(-C|-S|--clear|--set)/), who: any, w: any, dig: any, nslookup: any, host: any, ping: any, traceroute: any,
  journalctl: none(/^--(vacuum|rotate|flush|sync|relinquish|smart-relinquish|setup-keys|update-catalog)/),
  systemctl: first(/^(status|show|cat|is-active|is-enabled|is-failed|list-[a-z-]+)$/),
  ip: (a) => !a.some((x) => /^(add|del|delete|flush|change|replace|set|exec|append|save|restore)$/.test(x)) && !a.some((x) => /^-(b|batch|force)/.test(x)),
  iptables, ip6tables: iptables, nft: first(/^list$/), ufw: first(/^(status|version)$/),
  "firewall-cmd": (a) => a.length > 0 && a.every((x) => /^--(list|get|state|query|info|version|zone=|permanent$)/.test(x)),
  sysctl: (a) => !a.some((x) => /^(-w|-p|--write|--load|--system)/.test(x) || x.includes("=")),
  curl,
};
// Parole della shell che non eseguono niente da sole.
const KEYWORD = /^(do|then|else|fi|done|\{|\}|!)$/;

const QUIET = /\s*(?:\d?>&\d|&>\s*\/dev\/null|\d?>{1,2}\s*\/dev\/null)(?=\s|$)/g;
function stageReads(stage) {
  const clean = ` ${stage}`.replace(QUIET, " ").trim();
  let w = words(clean);
  while (w.length && KEYWORD.test(w[0])) w.shift();
  if (!w.length) return true;
  if (w[0] === "for" && w[2] === "in") return !/[<>]/.test(clean);
  if (w[0] === "sudo") { w.shift(); if (w[0] === "-n") w.shift(); }
  if (w[0] === "timeout") { w.shift(); while (w[0]?.startsWith("-")) w.shift(); w.shift(); }
  const verb = (w[0] ?? "").replace(/^\/(usr\/)?s?bin\//, "");
  const rule = Object.hasOwn(VERBS, verb) ? VERBS[verb] : null;
  if (!rule) return false;
  // Una redirezione rimasta scrive o legge un file che qui non si valuta. Fuori dalle virgolette soltanto.
  if (/[<>]/.test(clean.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, ""))) return false;
  const args = w.slice(1);
  if (args.some((a) => SECRET.test(a)) && !/^(ls|stat|echo|printf)$/.test(verb)) return false;
  return !!rule(args);
}

/** Il comando senza le condutture di sola lettura: "" se non resta niente, null se non si sa leggere. */
export function withoutReads(raw) {
  const list = pipelines(raw);
  if (!list) return null;
  // Una conduttura si toglie solo intera: `cat x | sh` non è una lettura.
  return list.filter((p) => !p.every(stageReads)).map((p) => p.join(" | ")).join("\n");
}
