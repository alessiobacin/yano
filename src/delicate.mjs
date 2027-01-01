// Server in «gestione completa»: l'agente amministra tutto il server e solo le operazioni delicate
// aspettano il backup e il sì dell'utente. Deterministico: nessun giudizio di un modello.
// È una rete contro gli errori, non un isolamento: con root libero nessun elenco copre tutto, la
// protezione vera sono i backup. Il firewall non chiede: lo protegge il ripristino automatico.
import { unquoteShell } from './classify.mjs';

const WHY = {
  data: 'deletes or changes data in a database',
  app: 'removes an application, its files or its code',
  reboot: 'reboots or powers off the server',
  disk: 'writes to or destroys a disk or volume',
  access: 'changes who can log in: you could be locked out',
  network: 'changes the network: the server could become unreachable',
  opaque: 'runs code that cannot be inspected',
};
const RANK = ['disk', 'data', 'reboot', 'access', 'network', 'app', 'opaque'];

const SHELLS = /^(ba|z|k|da|fi|c)?sh$/;
const INTERPRETERS = /^(python[0-9.]*|node|nodejs|perl|ruby|php|lua|deno|bun)$/;
const DB_CLIENTS = /^(psql|mysql|mariadb|mongosh|mongo|redis-cli|valkey-cli|sqlite3|clickhouse-client|cqlsh)$/;
const DB_DIRS = /^\/(var\/lib\/(postgresql|mysql|mariadb|mongodb|mongo|redis|docker)|data\/coolify)(\/|$)/;
const SSH_PATHS = /(\/etc\/ssh\/|sshd?_config\b|authorized_keys|\/etc\/(sudoers|passwd|shadow|group|fstab)\b|sudoers\.d\b)/;
// Cose che si cancellano senza perdere niente: temporanei, cache, log, blocchi.
const DISPOSABLE_DIR = /^\/(tmp|var\/tmp|var\/cache|var\/log|run|var\/run|var\/lib\/apt\/lists|var\/lib\/dpkg\/lock[\w-]*|var\/cache\/apt)(\/.+)/;
const DISPOSABLE_FILE = /(\.(pid|sock|lock|log|tmp|swp)$|^\/etc\/nginx\/sites-enabled\/[\w.-]+$|^\/var\/lib\/dpkg\/lock(-frontend)?$)/;
const SCRIPT_HOMES = /^\/(tmp|var\/tmp|root|home|dev\/shm)\//;

const SQL_WRITE = /\b(drop|truncate|delete\s+from|insert\s+into|update\s+[\w."`]+\s+set|alter\s+(table|database|schema|role|user|system)|grant|revoke|create\s+or\s+replace|reassign\s+owned)\b/i;
const MONGO_WRITE = /\.(drop|dropDatabase|deleteOne|deleteMany|remove|updateOne|updateMany|replaceOne|insertOne|insertMany|renameCollection|findOneAnd(Delete|Update|Replace)|bulkWrite|dropIndex(es)?)\s*\(/;
const REDIS_WRITE = /\b(redis-cli|valkey-cli)\b[^|;&\n]*\s(flushall|flushdb|del|unlink|restore|rename|migrate|shutdown|config\s+set|set|expire)\b/i;
const MIGRATION = /\b(prisma\s+(migrate\s+(deploy|dev|reset|resolve)|db\s+(push|execute|seed))|drizzle-kit\s+(push|migrate|drop)|supabase\s+(db\s+(push|reset)|migration\s+(up|repair))|knex\s+(migrate|seed)\S*|sequelize(-cli)?\s+db:(migrate|seed|drop)\S*|alembic\s+(upgrade|downgrade)|rails\s+db:(migrate|drop|reset|seed|rollback)\S*|manage\.py\s+(migrate|flush|loaddata)|typeorm\s+(migration:(run|revert)|schema:(sync|drop))|(npm|pnpm|yarn|bun)\s+(run\s+)?[\w:-]*(migrat|db:reset|db:drop|db:push|seed)[\w:-]*)/;
export const RISKY_CODE = /\b(rmtree|os\.(remove|unlink|rmdir|system|popen)|unlink(Sync)?|rm(Sync|dirSync)?\s*\(|fs\.(rm|unlink|rmdir|writeFile|truncate)\w*|subprocess|child_process|exec(Sync|File|FileSync)?\s*\(|system\s*\(|popen|FileUtils|DROP\s|DELETE\s+FROM|TRUNCATE|dropDatabase|deleteMany)\b/i;

const base = (word) => String(word).replace(/^.*\//, '');
const flags = (args) => args.filter((a) => a.startsWith('-'));
const has = (args, re) => args.some((a) => re.test(a));
const operands = (args) => args.filter((a) => !a.startsWith('-') && !/^\d?>{1,2}|^</.test(a));
const firstWord = (args, skip = /^$/) => {
  for (let i = 0; i < args.length; i++) {
    if (skip.test(args[i])) { i++; continue; }
    if (!args[i].startsWith('-')) return { word: args[i], rest: args.slice(i + 1) };
  }
  return { word: '', rest: [] };
};

const disposable = (path, recursive) =>
  !path.includes('..') && (DISPOSABLE_DIR.test(path) || (!recursive && DISPOSABLE_FILE.test(path)));

/** Toglie ciò che sta davanti al comando vero: sudo, variabili, nohup, timeout… */
function strip(words) {
  let w = words.slice();
  for (;;) {
    const head = base(w[0] ?? '');
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0] ?? '') || /^(\(|\{|then|do|else|if|while|until|!|nohup|setsid|time|command|exec|builtin)$/.test(head)) w.shift();
    else if (head === 'sudo' || head === 'doas') {
      w.shift();
      while (w[0]?.startsWith('-')) if (/^-[ugpCTR]$|^--(user|group|prompt)$/.test(w.shift())) w.shift();
    } else if (/^(env|nice|ionice|stdbuf|xargs|watch|flock)$/.test(head) && w.length > 1) {
      w.shift();
      while (w[0]?.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0] ?? '') || /^\d+$/.test(w[0] ?? '') || (head === 'flock' && w[0]?.startsWith('/'))) w.shift();
    } else if (head === 'timeout' && w.length > 1) {
      w.shift();
      while (w[0]?.startsWith('-')) if (/^-[ks]$/.test(w.shift())) w.shift();
      w.shift(); // la durata
    } else return w;
  }
}

/** Heredoc: il corpo è codice se lo legge un interprete, altrimenti è solo il contenuto di un file. */
function splitHeredocs(raw) {
  const lines = String(raw).split('\n');
  const code = [];
  const bodies = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    code.push(line);
    for (const m of line.matchAll(/<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_]\w*))/g)) {
      const end = m[1] ?? m[2] ?? m[3];
      const body = [];
      while (i + 1 < lines.length && lines[i + 1].trim() !== end) body.push(lines[++i]);
      i++; // la riga di chiusura
      const before = unquoteShell(line.slice(0, m.index));
      const reader = before.split(/\|\||&&|;|\|/).pop();
      const verb = base(strip(reader.trim().split(/\s+/))[0] ?? '');
      const target = /(?:>\s*|\btee\s+(?:-a\s+)?)([^\s>|;&]+)/.exec(unquoteShell(line))?.[1] ?? null;
      bodies.push({ text: body.join('\n'), interpreted: SHELLS.test(verb) || INTERPRETERS.test(verb) || DB_CLIENTS.test(verb) || /\b(ssh|su)\b/.test(before) || /\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(line), verb, target });
    }
  }
  return { code: code.join('\n'), bodies };
}

function segments(text) {
  return text.replace(/\$\(|`|\)/g, '\n').split(/\|\||&&|;|(?<![>&\d])&(?![>&])|\n/);
}

/**
 * free | firewall | delicate, con categoria e motivo. `scripts` sono i file che il comando esegue:
 * il broker li legge dal server e li fa passare di qui prima di lasciarli girare.
 */
export function classifyManaged(command, depth = 0) {
  const found = new Set();
  const scripts = new Set();
  const paths = new Set();
  let firewall = false;
  const flag = (category) => found.add(category);

  const raw = String(command ?? '');
  if (!raw.trim()) return { level: 'delicate', category: 'opaque', why: 'empty command', scripts: [], paths: [], firewall: false };
  const { code, bodies } = splitHeredocs(raw.replace(/\\\n/g, ' '));
  const text = unquoteShell(code);
  let cwd = null;
  let inlineCode = false;
  let dbClient = false;

  const script = (path) => {
    const full = path.startsWith('/') ? path : cwd ? `${cwd.replace(/\/$/, '')}/${path.replace(/^\.\//, '')}` : null;
    if (!full || /[$*?]/.test(full)) flag('opaque');
    else scripts.add(full);
  };

  const inspect = (words, piped, nested) => {
    if (nested > 6) return flag('opaque');
    const w = strip(words);
    if (!w.length) return;
    const verb = base(w[0]);
    const args = w.slice(1);
    const rest = args.join(' ');
    const ops = operands(args);
    const again = (list) => inspect(list, false, nested + 1);
    if (w[0].startsWith('$')) return flag('opaque');
    if (DB_CLIENTS.test(verb)) {
      dbClient = true;
      if (has(args, /^(-f|--file)/) || has(args, /^<$/) || /(^|\s)<\s*\S/.test(rest)) flag('data');
    }
    // inoltro di un comando: dentro un contenitore, con un altro utente, in una shell
    if (verb === 'su' || verb === 'runuser') {
      const at = args.findIndex((a) => a === '-c' || a === '--command');
      if (at >= 0) return again(args.slice(at + 1));
      const dd = args.indexOf('--');
      if (dd >= 0) return again(args.slice(dd + 1));
      return;
    }
    if (verb === 'ssh') return ops.length > 1 ? flag('opaque') : undefined;
    if (verb === 'eval') return flag('opaque');
    if (verb === 'cd') { cwd = ops[0]?.startsWith('/') ? ops[0] : null; return; }
    if (SHELLS.test(verb)) {
      const at = args.findIndex((a) => /^-[a-z]*c$/.test(a));
      if (at >= 0) return again(args.slice(at + 1));
      if (has(args, /^--version$|^-n$/)) return;
      if (ops.length && !has(args, /^-s$/)) return script(ops[0]);
      if (piped && !bodies.some((b) => b.interpreted)) flag('opaque');
      return;
    }
    if (verb === 'source' || (verb === '.' && args.length)) return script(ops[0] ?? '');
    if (INTERPRETERS.test(verb)) {
      if (has(args, /^(-c|-e|-p|-r|--eval|--print)$/)) { inlineCode = true; return; }
      if (has(args, /^--?version$|^-V$/)) return;
      const file = ops.find((a) => /\.(py|js|mjs|cjs|ts|pl|rb|php|lua)$/.test(a));
      if (file && (SCRIPT_HOMES.test(file) || (!file.startsWith('/') && cwd && SCRIPT_HOMES.test(`${cwd}/`)))) return script(file);
      if (!file && (!ops.length || ops[0] === '-') && piped && !bodies.some((b) => b.interpreted)) flag('opaque');
      return;
    }
    if (/^\.?\//.test(w[0]) && (SCRIPT_HOMES.test(w[0]) || /\.sh$/.test(w[0]))) return script(w[0]);

    if (/^(reboot|shutdown|poweroff|halt)$/.test(verb)) return flag('reboot');
    if (/^(init|telinit)$/.test(verb) && /^[06]$/.test(ops[0] ?? '')) return flag('reboot');
    const remote = /^(sshd?|ssh\.(service|socket)|tailscaled?(\.service)?|systemd-networkd|networking|NetworkManager)(\.service)?$/;
    if (verb === 'systemctl') {
      const sub = ops[0] ?? '';
      if (/^(reboot|poweroff|halt|kexec|soft-reboot|emergency|rescue|isolate)$/.test(sub)) return flag('reboot');
      if (/^(stop|disable|mask|kill|restart|reload|try-restart|reload-or-restart)$/.test(sub) && ops.slice(1).some((u) => remote.test(u))) return flag('access');
      return;
    }
    if (verb === 'service') return remote.test(ops[0] ?? '') && /^(stop|restart|reload)$/.test(ops[1] ?? '') ? flag('access') : undefined;
    if (/^(kill|pkill|killall)$/.test(verb)) return ops.some((o) => /^(sshd|ssh|tailscaled?)$/.test(o)) ? flag('access') : undefined;
    if (/^(mkfs(\.\w+)?|wipefs|shred|sgdisk|lvremove|vgremove|pvremove|lvreduce)$/.test(verb)) return flag('disk');
    if (verb === 'fdisk') return has(args, /^-l$|^--list$/) ? undefined : flag('disk');
    if (verb === 'parted') return has(args, /^-l$|^--list$/) || ops.includes('print') ? undefined : flag('disk');
    if (verb === 'zfs' || verb === 'zpool') return ops[0] === 'destroy' ? flag('disk') : undefined;

    if (/^(userdel|deluser|chpasswd|usermod|vipw|vigr|gpasswd)$/.test(verb)) return flag('access');
    if (verb === 'passwd') return has(args, /^-S$|^--status$/) ? undefined : flag('access');
    if (verb === 'visudo') return has(args, /^-c/) ? undefined : flag('access');
    if (verb === 'chage') return has(args, /^-l$|^--list$/) ? undefined : flag('access');
    if (verb === 'useradd' || verb === 'adduser') {
      const privileged = has(args, /^(-G|--groups|-p|--password|-o|--non-unique)$/) || /(^|\s)(-u|--uid)\s+0(\s|$)/.test(rest)
        || (verb === 'adduser' && ops.filter((o) => !o.startsWith('/')).length > 1 && !has(args, /^--(system|disabled-password|gecos)/));
      return privileged ? flag('access') : undefined;
    }
    if (verb === 'ssh-keygen') return has(args, /^-A$/) ? flag('access') : undefined;

    if (verb === 'tailscale') return /^(up|down|set|login|logout|switch|serve|funnel)$/.test(ops[0] ?? '') ? flag('network') : undefined;
    if (verb === 'ip') return /(^|\s)(addr|address|a|route|r|link|l|rule)\s+(add|del|delete|flush|change|replace|set)\b/.test(rest) ? flag('network') : undefined;
    if (verb === 'ifconfig') return /\b(up|down|add|del)\b/.test(rest) ? flag('network') : undefined;
    if (verb === 'nmcli') return /\b(up|down|modify|delete|add)\b/.test(rest) ? flag('network') : undefined;
    if (verb === 'netplan') return /^(apply|set|try)$/.test(ops[0] ?? '') ? flag('network') : undefined;
    if (verb === 'route') return /\b(add|del)\b/.test(rest) ? flag('network') : undefined;

    if (verb === 'ufw') { if (!/^(status|show|version|app)$/.test(ops[0] ?? '')) firewall = true; return; }
    if (/^(iptables|ip6tables)$/.test(verb)) { if (has(args, /^(-[AIDFXPNZRE]|--(append|insert|delete|flush|delete-chain|policy|new-chain|zero|replace|rename-chain))$/)) firewall = true; return; }
    if (/^(iptables|ip6tables)-restore$/.test(verb)) { firewall = true; return; }
    if (verb === 'nft') { if (ops[0] !== 'list') firewall = true; return; }
    if (verb === 'firewall-cmd') { if (!args.every((a) => /^--(list|get|state|query|info|permanent$|zone=)/.test(a))) firewall = true; return; }

    if (verb === 'docker' || verb === 'podman' || verb === 'docker-compose') {
      let sub = verb === 'docker-compose' ? { word: 'compose', rest: args } : firstWord(args, /^(-H|--host|--context|-c|--config|-l|--log-level)$/);
      const volumes = has(args, /^(-v|--volumes|-[a-z]*v[a-z]*)$/);
      if (sub.word === 'compose') {
        const c = firstWord(sub.rest, /^(-f|--file|-p|--project-name|--project-directory|--env-file|--profile|--ansi)$/);
        if (c.word === 'down' || c.word === 'rm') return flag(has(c.rest, /^(-v|--volumes|-[a-z]*v[a-z]*|--rmi)$/) ? 'data' : 'app');
        if (c.word === 'exec' || c.word === 'run') return again(firstWord(c.rest, /^(-u|--user|-e|--env|-w|--workdir|--name|-v|--volume)$/).rest);
        return;
      }
      if (sub.word === 'exec') return again(firstWord(sub.rest, /^(-u|--user|-e|--env|-w|--workdir|--env-file|--detach-keys)$/).rest);
      if (sub.word === 'volume') return /^(rm|remove|prune)$/.test(firstWord(sub.rest).word) ? flag('data') : undefined;
      if (sub.word === 'system') return firstWord(sub.rest).word === 'prune' ? flag(has(args, /^--volumes$/) ? 'data' : 'app') : undefined;
      if (sub.word === 'container') sub = firstWord(sub.rest);
      if (sub.word === 'rm' || sub.word === 'remove') return flag(volumes ? 'data' : 'app');
      if (sub.word === 'prune') return flag('app');
      if ((sub.word === 'stack' || sub.word === 'service') && firstWord(sub.rest).word === 'rm') return flag('app');
      if (sub.word === 'swarm' && firstWord(sub.rest).word === 'leave') return flag('app');
      return;
    }
    if (verb === 'kubectl') return ops[0] === 'delete' ? flag('app') : undefined;
    if (verb === 'helm') return /^(uninstall|delete)$/.test(ops[0] ?? '') ? flag('app') : undefined;
    if (/^(apt|apt-get|aptitude|dnf|yum|zypper|apk)$/.test(verb)) return /^(remove|purge|erase|del)$/.test(ops[0] ?? '') ? flag('app') : undefined;
    if (verb === 'dpkg') return has(args, /^(-r|-P|--remove|--purge)$/) ? flag('app') : undefined;
    if (verb === 'snap') return ops[0] === 'remove' ? flag('app') : undefined;
    if (verb === 'pm2') return ops[0] === 'delete' ? flag('app') : undefined;
    if (verb === 'crontab') return has(args, /^-r$/) ? flag('app') : undefined;
    if (verb === 'git') {
      return /(^|\s)(reset\s+--hard|clean\s+-\w*f|push\b.*(--force|\s-f\b)|stash\s+(drop|clear)|checkout\s+(--\s+)?\.|branch\s+-D)|(^|\s)restore\b(?!.*--staged)/.test(rest) ? flag('app') : undefined;
    }
    if (/^(dropdb|dropuser|pg_dropcluster|pg_restore|mongorestore|pg_resetwal)$/.test(verb)) return flag('data');
    if (verb === 'curl' || verb === 'wget') {
      if (/(^|\s)(-X\s*|--request[= ]|--method[= ])DELETE\b/i.test(rest)) flag('app');
      return;
    }

    if (verb === 'rm' || verb === 'unlink') {
      const recursive = has(args, /^--recursive$|^-[a-zA-Z]*[rR]/);
      if (!ops.length) return flag('app');
      for (const target of ops) {
        if (disposable(target, recursive)) continue;
        flag(DB_DIRS.test(target) ? 'data' : SSH_PATHS.test(target) ? 'access' : 'app');
        if (target.startsWith('/')) paths.add(target);
        else if (cwd) paths.add(cwd);
      }
      return;
    }
    if (verb === 'find') {
      const deletes = has(args, /^-delete$/) || /-(exec|execdir|ok)\s+(\S*\/)?(rm|unlink|shred)\b/.test(rest);
      if (/-(exec|execdir)\s+(\S*\/)?(ba|z|da)?sh\b/.test(rest)) flag('opaque');
      if (deletes) {
        const roots = [];
        for (const a of args) { if (a.startsWith('-') || a === '!' || a === '(') break; roots.push(a); }
        if (!roots.length || roots.some((r) => !disposable(`${r.replace(/\/$/, '')}/x`, true))) { flag('app'); roots.filter((r) => r.startsWith('/')).forEach((r) => paths.add(r)); }
      }
      return;
    }
    if (verb === 'rsync' && has(args, /^--(delete|remove-source-files)/)) return flag('app');
    const writes = /^(mv|cp|install|rsync|ln|tee|truncate|dd|sed|vi|vim|nvim|nano|emacs|ed|chmod|chown|touch)$/.test(verb);
    if (writes) {
      if (verb === 'sed' && !has(args, /^(-[a-zA-Z]*i|--in-place)/)) return;
      const targets = verb === 'dd' ? args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)) : ops;
      const dest = targets.at(-1) ?? '';
      if (verb === 'dd' && dest.startsWith('/dev/') && dest !== '/dev/null') return flag('disk');
      if (targets.some((t) => SSH_PATHS.test(t))) return flag('access');
      if (verb === 'mv' && (targets.some((t) => DB_DIRS.test(t)) || dest === '/dev/null')) return flag('data');
      if (/^(cp|install|rsync|ln|tee|truncate|dd|sed)$/.test(verb) && DB_DIRS.test(dest)) return flag('data');
      if (verb === 'truncate' && !disposable(dest, false)) return flag('app');
    }
  };

  for (const segment of segments(text)) {
    const pipeline = segment.split('|');
    pipeline.forEach((part, i) => {
      // le redirezioni valgono anche senza comando: `> file` svuota
      for (const m of part.matchAll(/(?<![>\d&])>\s*(\/[^\s>|;&]*)/g)) {
        const target = m[1];
        if (/^\/(dev\/null|dev\/std|tmp\/|var\/tmp\/)/.test(target)) continue;
        if (target.startsWith('/dev/')) flag('disk');
        else if (SSH_PATHS.test(target)) flag('access');
        else if (DB_DIRS.test(target)) flag('data');
        else if (/resolv\.conf$/.test(target)) flag('network');
      }
      if (/>>\s*\S*/.test(part) && SSH_PATHS.test(part.slice(part.indexOf('>>')))) flag('access');
      const bare = /^\s*(sudo\s+)?:?\s*>\s*(\S+)/.exec(part);
      if (bare && !disposable(bare[2], false) && !bare[2].startsWith('/dev/null')) flag('app');
      const words = part.trim().replace(/(\d?>{1,2}&?\s*[^\s]*)/g, ' ').split(/\s+/).filter(Boolean);
      if (words.length) inspect(words, i > 0, 0);
    });
  }

  for (const body of bodies) {
    const executed = body.target && new RegExp(`(^|[\\s;&|])((ba|z|da)?sh|source|\\.)\\s+${body.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text);
    if (body.interpreted || executed) {
      if (INTERPRETERS.test(body.verb)) { if (RISKY_CODE.test(body.text)) flag('opaque'); }
      else if (DB_CLIENTS.test(body.verb)) { dbClient = true; if (SQL_WRITE.test(body.text) || MONGO_WRITE.test(body.text)) flag('data'); }
      else if (depth < 2) {
        const inner = classifyManaged(body.text, depth + 1);
        if (inner.level === 'delicate') flag(inner.category);
        firewall ||= inner.firewall;
        inner.scripts.forEach((s) => scripts.add(s));
        inner.paths.forEach((p) => paths.add(p));
      } else flag('opaque');
    } else if (/^\/etc\/(cron|systemd\/system)/.test(body.target ?? '') && /\brm\s+-\w*r|\bDROP\s|\b(reboot|shutdown|poweroff)\b/i.test(body.text)) flag('app');
  }

  if (inlineCode && RISKY_CODE.test(text)) flag('opaque');
  if (dbClient && (SQL_WRITE.test(text) || MONGO_WRITE.test(text))) flag('data');
  if (REDIS_WRITE.test(text)) flag('data');
  if (MIGRATION.test(text)) flag('data');

  const category = RANK.find((c) => found.has(c));
  const extra = { scripts: [...scripts], paths: [...paths], firewall };
  if (category) return { level: 'delicate', category, why: WHY[category], ...extra };
  return { level: firewall ? 'firewall' : 'free', why: '', ...extra };
}

/** Il verdetto su uno script letto dal server si somma a quello del comando che lo lancia. */
export function mergeRisk(a, b) {
  const firewall = a.firewall || b.firewall;
  const paths = [...new Set([...a.paths, ...b.paths])];
  const scripts = [...new Set([...a.scripts, ...b.scripts])];
  const worst = [a, b].filter((r) => r.level === 'delicate').sort((x, y) => RANK.indexOf(x.category) - RANK.indexOf(y.category))[0];
  if (worst) return { level: 'delicate', category: worst.category, why: worst.why, scripts, paths, firewall };
  return { level: firewall ? 'firewall' : 'free', why: '', scripts, paths, firewall };
}

export const opaqueRisk = (why) => ({ level: 'delicate', category: 'opaque', why, scripts: [], paths: [], firewall: false });
