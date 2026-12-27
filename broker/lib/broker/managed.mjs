// Il comando di un agente su un server in gestione completa: si legge cosa farà (anche dentro gli
// script), si fa il backup prima di chiedere, e il firewall si cambia con il ripristino automatico.
import { randomBytes } from 'node:crypto';
import { classifyManaged, mergeRisk, opaqueRisk } from '../../../src/delicate.mjs';
import { YError } from '../errors.mjs';
import { backupLine, runBackup } from './backup.mjs';
import { openSession } from './ssh.mjs';

const MAX_SCRIPT = 200_000;
const BACKUP_TTL_MS = 60 * 60_000;
const BACKUP_TIMEOUT_MS = 60 * 60_000;
// il ripristino scatta dopo il tempo massimo del comando più questo margine
export const FIREWALL_GRACE_SEC = 30;
// oltre questo si risponde «sto ancora facendo il backup»: chi chiama ritenta (fetch si arrende a 5 minuti)
const BACKUP_WAIT_MS = 4 * 60_000;

function within(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new YError('BACKUP_RUNNING', 'the backup before this operation is still running: retry in a minute')), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

/** Il verdetto sul comando, con gli script che esegue letti dal server e giudicati anche loro. */
export async function assess({ secret, home, command, timeoutMs = 30000 }) {
  let risk = classifyManaged(command);
  const seen = new Set();
  let session = null;
  try {
    for (let round = 0; round < 3; round++) {
      const todo = risk.scripts.filter((p) => !seen.has(p));
      if (!todo.length) return risk;
      for (const path of todo) {
        seen.add(path);
        session ??= await openSession({ secret, home, as: 'deploy', timeoutMs });
        const r = await session.run(`sudo -n head -c ${MAX_SCRIPT + 1} -- ${quote(path)}`);
        // shortcut: fra la lettura e l'esecuzione lo script può cambiare. È una rete contro gli errori.
        if (r.code !== 0 || r.stdout.length > MAX_SCRIPT || r.stdout.includes('\u0000')) {
          risk = mergeRisk(risk, opaqueRisk(`runs a script that cannot be read: ${path}`));
        } else if (/^#!.*\b(python|node|ruby|perl|php)/.test(r.stdout) || /\.(py|js|mjs|cjs|ts|pl|rb|php|lua)$/.test(path)) {
          if (/\b(rmtree|os\.(remove|unlink|system)|unlink|rmSync|fs\.rm|subprocess|child_process|DROP\s|DELETE\s+FROM|TRUNCATE|dropDatabase|deleteMany)\b/i.test(r.stdout)) risk = mergeRisk(risk, opaqueRisk(`runs a script that deletes or runs other programs: ${path}`));
        } else risk = mergeRisk(risk, classifyManaged(r.stdout));
      }
    }
    return risk.scripts.some((p) => !seen.has(p)) ? mergeRisk(risk, opaqueRisk('scripts that call other scripts too deeply')) : risk;
  } finally {
    session?.close();
  }
}

/** Backup dei server: uno alla volta per richiesta, riusato per un'ora, mai due insieme. */
export function makeBackups({ home, open = openSession } = {}) {
  const done = new Map();
  const running = new Map();
  const now = (name, secret, label, paths) => {
    const busy = running.get(name);
    if (busy) return busy;
    const job = (async () => {
      let session = null;
      try {
        session = await open({ secret, home, as: 'deploy', timeoutMs: BACKUP_TIMEOUT_MS });
        return await runBackup({ run: (c, o) => session.run(c, o), server: name, secret, label, paths });
      } catch (e) {
        return { ok: false, where: null, note: e.message };
      } finally {
        session?.close();
        running.delete(name);
      }
    })();
    running.set(name, job);
    return job;
  };
  return {
    now,
    previous: (key) => done.get(key) ?? null,
    /** Il backup legato a quella richiesta: quello fresco, oppure uno nuovo. */
    async ensure(key, name, secret, label, paths) {
      const old = done.get(key);
      // un backup fallito non si tiene: nel frattempo il guasto può essere stato risolto
      if (old?.ok && Date.now() - old.at < BACKUP_TTL_MS) return old;
      const made = { ...(await now(name, secret, label, paths)), at: Date.now() };
      done.set(key, made);
      return made;
    },
  };
}

/**
 * La richiesta di autorizzazione di un'operazione delicata: prima il backup, poi la domanda.
 * `decision` è 'ok' | 'denied' | 'none' senza consumare; `consume` si chiama solo se si esegue.
 */
export async function guardDelicate({ backups, name, secret, key, risk, decision, consume, reason, waitMs = BACKUP_WAIT_MS }) {
  if (decision === 'denied') throw new YError('APPROVAL_DENIED', `l'utente non autorizza questo comando su ${name}: ${risk.why}`, { digest: key, secret: name, reason: risk.category });
  const before = backups.previous(key);
  const backup = await within(backups.ensure(key, name, secret, risk.category, risk.paths), waitMs);
  if (decision === 'ok') {
    // aveva detto sì contando su un backup: se adesso non riesce, non si esegue
    if (before?.ok && !backup.ok) throw new YError('BACKUP_FAILED', `${name}: not executed, the backup before it failed (${backup.note})`);
    consume();
    return backup;
  }
  throw new YError('APPROVAL_REQUIRED', `${backupLine(backup)} · ${risk.why}`, { digest: key, secret: name, reason: reason ?? risk.category });
}

export const rollbackScript = (windowSec) => `#!/bin/bash
sleep ${Number(windowSec)}
d=$(dirname "$0")
# mkdir è atomico: o vince la conferma o vince il ripristino, mai tutti e due
mkdir "$d/decided" 2>/dev/null || exit 0
[ -d "$d/ufw" ] && { rm -rf /etc/ufw; cp -a "$d/ufw" /etc/ufw; }
[ -f "$d/default-ufw" ] && cp -a "$d/default-ufw" /etc/default/ufw
if command -v ufw >/dev/null 2>&1; then if [ -e "$d/ufw-active" ]; then ufw --force enable; else ufw --force disable; fi; fi
[ -s "$d/v4" ] && iptables-restore < "$d/v4"
[ -s "$d/v6" ] && ip6tables-restore < "$d/v6"
[ -s "$d/nft" ] && { nft flush ruleset; nft -f "$d/nft"; }
touch "$d/restored"
logger -t yano "firewall rules restored: the server was not reachable after a change" 2>/dev/null
exit 0
`;

const armScript = (id, windowSec) => `set -e
d=/run/yano-fw/${id}
mkdir -p "$d"
chmod 700 /run/yano-fw "$d"
if command -v iptables-save >/dev/null 2>&1; then iptables-save > "$d/v4" || true; ip6tables-save > "$d/v6" || true
elif command -v nft >/dev/null 2>&1; then nft list ruleset > "$d/nft"; fi
if [ -d /etc/ufw ]; then cp -a /etc/ufw "$d/ufw"; fi
if [ -f /etc/default/ufw ]; then cp -a /etc/default/ufw "$d/default-ufw"; fi
if command -v ufw >/dev/null 2>&1 && ufw status | head -n1 | grep -q 'Status: active'; then touch "$d/ufw-active"; fi
cat > "$d/rollback.sh" <<'YANO_ROLLBACK'
${rollbackScript(windowSec)}YANO_ROLLBACK
setsid nohup bash "$d/rollback.sh" > "$d/rollback.log" 2>&1 < /dev/null &
`;

/**
 * Salva le regole e avvia il ripristino a tempo. `confirm` apre una connessione NUOVA (quelle già
 * aperte sopravvivono a una regola sbagliata): solo se riesce il ripristino viene annullato.
 */
export async function armFirewall({ secret, home, open = openSession, windowSec }) {
  const id = randomBytes(8).toString('hex');
  const session = await open({ secret, home, as: 'deploy', timeoutMs: 30000 });
  try {
    const r = await session.run('sudo -n bash -s', { stdin: armScript(id, windowSec) });
    if (r.code !== 0) throw new YError('SSH_FAILED', `firewall safety net not armed, nothing was changed: ${r.stderr.trim().slice(0, 200)}`);
  } finally {
    session.close();
  }
  return {
    id,
    windowSec,
    async confirm() {
      let check = null;
      try {
        check = await open({ secret, home, as: 'deploy', timeoutMs: 15000 });
        return (await check.run(`sudo -n mkdir /run/yano-fw/${id}/decided`)).code === 0;
      } catch {
        return false;
      } finally {
        check?.close();
      }
    },
  };
}
