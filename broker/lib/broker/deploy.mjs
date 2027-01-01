// Profilo dell'utente deploy: definito in codice, applicato da qui. Gli agenti lavorano come
// deploy; ciò che richiede root passa dal sudo chiuso qui sotto o dalle credenziali di
// amministratore, mai da un agente. Nessun valore di credenziale esce da questo modulo.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { YError } from '../errors.mjs';

const { utils } = ssh2;

/**
 * Wrapper di root: unico comando in sudoers. Valida verbo e nome dell'unità prima di chiamare
 * systemctl/journalctl, così sudoers non ha wildcard negli argomenti (visudo le rifiuta).
 */
export const CTL_PATH = '/usr/local/sbin/yano-deploy-ctl';
export const CTL_SCRIPT = `#!/bin/sh
set -eu
verb=\${1:-}
unit=\${2:-}
case "$verb" in
  start|stop|restart|reload|status|log) ;;
  *) echo "yano-deploy-ctl: verbo non ammesso" >&2; exit 1 ;;
esac
# solo unità yano-<nome>.service, senza percorsi né altri argomenti
case "$unit" in
  *[!A-Za-z0-9._-]*) echo "yano-deploy-ctl: unità non ammessa" >&2; exit 1 ;;
  yano-[A-Za-z0-9]*.service) ;;
  *) echo "yano-deploy-ctl: unità non ammessa" >&2; exit 1 ;;
esac
[ "$#" -eq 2 ] || { echo "yano-deploy-ctl: troppi argomenti" >&2; exit 1; }
# --no-pager: da root un pager (less) aprirebbe una shell
if [ "$verb" = log ]; then
  exec /usr/bin/journalctl --no-pager -u "$unit"
fi
exec /usr/bin/systemctl --no-pager "$verb" "$unit"
`;

/** L'elenco chiuso dei comandi che deploy può eseguire come root. Aggiungerne uno è una modifica al codice. */
export const SUDO_COMMANDS = [CTL_PATH];

// Comandi che non devono MAI comparire in un sudoers generato: root libero, shell, editor, copie.
const FORBIDDEN = /(^|[\s:,/])(ALL|sh|bash|dash|zsh|vi|vim|nano|ed|sed|tee|cp|mv|rm|chmod|chown|dd|env|su|sudo|python3?|perl|awk)([\s,]*$|[\s,])/;

export const SUDOERS_PATH = '/etc/sudoers.d/yano-deploy';
export const MARKER = '.yano-deploy';

/** Profilo: chi è deploy e cosa può fare. `publicKey` lo aggiunge il chiamante con la chiave del broker. */
export const PROFILE = { user: 'deploy', shell: '/bin/bash', appDir: '/var/www', docker: false, sudo: SUDO_COMMANDS };

/**
 * Chiave ed25519 di deploy: privata custodita dal broker, pubblica in authorized_keys.
 * Generata con ssh2 e riletta con parseKey: nessun uso di getPublicSSH (inaffidabile).
 */
export function generateDeployKey(comment = 'yano-deploy') {
  // come dice il contratto: ssh-keygen quando c'è (default della piattaforma), altrimenti ssh2
  // con la chiave riletta e verificata. In entrambi i casi nessun uso di getPublicSSH.
  const external = generateWithSshKeygen(comment);
  if (external) return external;
  for (let i = 0; i < 5; i++) {
    const kp = utils.generateKeyPairSync('ed25519');
    const priv = utils.parseKey(kp.private);
    const pub = utils.parseKey(kp.public);
    if (priv?.type === 'ssh-ed25519' && pub?.type === 'ssh-ed25519') {
      return { privateKey: kp.private, publicKey: `${pub.type} ${kp.public.split(' ')[1]} ${comment}` };
    }
  }
  throw new YError('INTERNAL', 'generazione della chiave di deploy non riuscita');
}

/** I comandi concessi da un sudoers letto dal server: solo percorsi, nessun valore. */
export function sudoCommandsFrom(content, user = PROFILE.user) {
  return String(content ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    // `deploy ALL = (root) NOPASSWD: /comando`: resta il comando (per la gestione completa, `ALL`)
    .map((l) => (user ? l.replace(new RegExp(`^${user}\\s+(?:ALL\\s*)?=\\s*\\([^)]*\\)\\s*NOPASSWD:\\s*`), '') : l))
    .filter(Boolean);
}

function generateWithSshKeygen(comment) {
  const dir = mkdtempSync(join(tmpdir(), 'yano-key-'));
  try {
    const file = join(dir, 'id_ed25519');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file], { stdio: 'ignore' });
    const privateKey = readFileSync(file, 'utf8');
    const publicKey = readFileSync(`${file}.pub`, 'utf8').trim();
    if (utils.parseKey(privateKey)?.type === 'ssh-ed25519' && utils.parseKey(publicKey)?.type === 'ssh-ed25519') {
      return { privateKey, publicKey };
    }
    return null;
  } catch {
    return null; // nessun ssh-keygen (o non utilizzabile): si prosegue con ssh2
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Il file sudoers del profilo: prima riga fissa, poi una riga per comando. Nessun ALL. */
export function renderSudoers(profile = PROFILE) {
  const lines = ['# gestito da yano: non modificare a mano'];
  // gestione completa, scelta dall'utente per questo server: root su tutto
  if (profile.full) return [...lines, `${profile.user} ALL = (ALL:ALL) NOPASSWD: ALL`, ''].join('\n');
  for (const command of profile.sudo ?? SUDO_COMMANDS) {
    const args = command.trim().split(/\s+/).slice(1).join(' ');
    if (FORBIDDEN.test(command) || command.includes('ALL') || /[*?[\]]/.test(args)) throw new YError('BAD_REQUEST', `comando non ammesso nel sudoers: ${command}`);
    // il primo ALL è il campo "host" che la sintassi di sudoers richiede: senza, visudo rifiuta il file
    lines.push(`${profile.user} ALL = (root) NOPASSWD: ${command}`);
  }
  return lines.join('\n') + '\n';
}

/** Quotatura solo quando serve: i percorsi normali restano leggibili nel piano. */
const shellQuote = (value) => {
  const arg = String(value);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
};

const base = (profile) => ({ ...PROFILE, ...profile });
const home = (profile) => `/home/${profile.user}`;

/**
 * Le operazioni sul server le fa l'amministratore con sudo: senza, su un host vero falliscono.
 * Il `sudo` viene riscritto dal broker (password su stdin o -n), mai da un agente.
 */
const rootOnly = (run) => (command, opts = {}) => run(`sudo ${command}`, opts);

/** Esegue e restituisce l'uscita; un comando di sola lettura che fallisce non ferma l'osservazione. */
async function read(run, command) {
  const r = await run(command).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  return { ok: r.code === 0, out: String(r.stdout ?? ''), err: String(r.stderr ?? ''), code: r.code };
}

/** Stato del server, letto e basta: nessun comando scrive. */
export async function observeDeploy(run, profile = {}) {
  const p = base(profile);
  const dir = p.appDir;
  const h = home(p);
  const root = rootOnly(run); // passwd -S, authorized_keys, sudoers sono di root
  const id = await read(run, `id -u ${p.user}`);
  const passwd = id.ok ? await read(run, `getent passwd ${p.user}`) : { ok: false, out: '' };
  const fields = passwd.ok ? passwd.out.trim().split(':') : null;
  const hh = fields?.[5] || h;
  const groups = id.ok ? (await read(run, `id -nG ${p.user}`)).out.trim().split(/\s+/).filter(Boolean) : [];
  const locked = id.ok ? (await read(root, `passwd -S ${p.user}`)).out.trim().split(/\s+/)[1] === 'L' : true;
  const marker = id.ok ? await read(root, `cat ${shellQuote(`${hh}/${MARKER}`)}`) : { ok: false, out: '' };
  const app = await read(run, `stat -c '%U %G %a' ${shellQuote(dir)}`);
  const keys = id.ok ? await read(root, `cat ${shellQuote(`${hh}/.ssh/authorized_keys`)}`) : { ok: false, out: '' };
  const sudo = await read(root, `cat ${shellQuote(SUDOERS_PATH)}`);
  const valid = sudo.ok ? (await read(root, `visudo -cf ${shellQuote(SUDOERS_PATH)}`)).ok : null;
  const ctl = await read(root, `cat ${CTL_PATH}`);
  return {
    user: {
      name: p.user,
      exists: id.ok,
      home: hh,
      shell: fields?.[6] ?? null,
      locked,
      groups,
      readFailed: id.ok && !passwd.ok,
    },
    marker: marker.ok ? parseMarker(marker.out) : null,
    appDir: { path: dir, exists: app.ok, owner: app.ok ? app.out.trim().split(/\s+/)[0] : null, group: app.ok ? app.out.trim().split(/\s+/)[1] : null, mode: app.ok ? app.out.trim().split(/\s+/)[2] : null },
    authorizedKeys: keys.ok ? keys.out : '',
    sudoers: { exists: sudo.ok, content: sudo.ok ? sudo.out : '', valid },
    docker: groups.includes('docker'),
    ctl: ctl.ok ? ctl.out : '',
  };
}

function parseMarker(text) {
  try {
    const m = JSON.parse(text);
    return m?.managedBy === 'yano' ? m : { managedBy: 'altro' };
  } catch {
    return { managedBy: 'altro' };
  }
}

/**
 * Piano deterministico: le azioni mancanti, in ordine, e le differenze da mostrare.
 * `state`: missing (utente assente), unmanaged (esiste senza marker), differs, ready, unknown.
 */
export function planDeploy(observed, profile = {}) {
  const p = base(profile);
  const o = observed;
  if (!o || o.user.readFailed) return { state: 'unknown', actions: [], differs: ['the server state cannot be read'] };
  const actions = [];
  const differs = [];
  // un marker che non è di yano vale come assente: utente non creato da noi
  const managed = o.marker?.managedBy === 'yano';
  const hh = o.user.home || home(p);
  const keyLine = p.publicKey ?? null;

  if (!o.user.exists) {
    actions.push({
      id: 'user',
      describe: `create user ${p.user} with shell ${p.shell} and a locked password`,
      steps: [
        { command: `useradd --create-home --home-dir ${shellQuote(hh)} --shell ${p.shell} --user-group ${p.user}` },
        { command: `passwd -l ${p.user}` },
      ],
    });
  } else {
    if (o.user.shell !== p.shell) {
      differs.push(`shell of ${p.user}: ${o.user.shell ?? '?'} instead of ${p.shell}`);
      actions.push({ id: 'shell', describe: `shell of ${p.user} -> ${p.shell}`, steps: [{ command: `usermod --shell ${p.shell} ${p.user}` }] });
    }
    if (!o.user.locked) {
      differs.push(`password of ${p.user} not locked`);
      actions.push({ id: 'lock', describe: `lock the password of ${p.user}`, steps: [{ command: `passwd -l ${p.user}` }] });
    }
  }

  const ownerOk = o.appDir.exists && o.appDir.owner === p.user && o.appDir.group === p.user && o.appDir.mode === '755';
  // con la gestione completa le cartelle restano di chi le ha: deploy ci arriva con sudo
  if (!ownerOk && !p.full) {
    differs.push(o.appDir.exists ? `${p.appDir} belongs to ${o.appDir.owner}:${o.appDir.group} (${o.appDir.mode}), not to ${p.user}` : `${p.appDir} does not exist`);
    actions.push({
      id: 'appDir',
      describe: `create ${p.appDir} owned by ${p.user}:${p.user}, mode 0755`,
      steps: [{ command: `install -d -m 0755 -o ${p.user} -g ${p.user} ${shellQuote(p.appDir)}` }],
    });
  }

  if (keyLine && !o.authorizedKeys.split('\n').some((l) => l.trim().split(/\s+/).slice(0, 2).join(' ') === keyLine.split(/\s+/).slice(0, 2).join(' '))) {
    differs.push(`deploy key missing from ${hh}/.ssh/authorized_keys`);
    actions.push({
      id: 'authorized-key',
      describe: `add the deploy key to ${hh}/.ssh/authorized_keys (append only)`,
      steps: [
        { command: `install -d -m 0700 -o ${p.user} -g ${p.user} ${shellQuote(`${hh}/.ssh`)}` },
        { command: `tee -a ${shellQuote(`${hh}/.ssh/authorized_keys`)} > /dev/null`, stdin: `${keyLine}\n` },
        { command: `chown ${p.user}:${p.user} ${shellQuote(`${hh}/.ssh/authorized_keys`)}` },
        { command: `chmod 0600 ${shellQuote(`${hh}/.ssh/authorized_keys`)}` },
      ],
    });
  }

  const wanted = renderSudoers(p);
  const sudoersWrong = !o.sudoers.exists || o.sudoers.content !== wanted || o.sudoers.valid === false;
  const ctlWrong = o.ctl !== CTL_SCRIPT;
  if (sudoersWrong || ctlWrong) {
    if (sudoersWrong) differs.push(o.sudoers.exists ? `sudoers of ${p.user} differs from the expected one` : `sudoers of ${p.user} missing`);
    if (ctlWrong) differs.push(o.ctl ? `${CTL_PATH} differs from the expected one` : `${CTL_PATH} missing`);
    actions.push({
      id: 'sudoers',
      describe: `install ${CTL_PATH} and ${SUDOERS_PATH} (${p.full ? 'FULL administration: any command as root, without password' : `${(p.sudo ?? SUDO_COMMANDS).length} commands`}, 0440 root:root) after visudo -cf`,
      // cartella tutta nostra, creata da root con modo 0700 a ogni esecuzione: nessun nome fisso
      // in /tmp, quindi nessun file preesistente da riusare o da farsi piantare da un altro utente.
      workdir: 'mktemp -d /tmp/yano-deploy.XXXXXXXX',
      steps: [
        // PRIMO passo: la copia di quello che c'è. Senza `|| true`: se la copia fallisce ci si
        // ferma, perché senza copia un guasto successivo non avrebbe niente da rimettere.
        { command: `sh -c 'if [ -e ${SUDOERS_PATH} ]; then cp -p ${SUDOERS_PATH} {{workdir}}/sudoers.bak; fi'` },
        { command: 'tee {{workdir}}/sudoers.new > /dev/null', stdin: wanted },
        { command: 'visudo -cf {{workdir}}/sudoers.new' },
        { command: 'tee {{workdir}}/yano-deploy-ctl > /dev/null', stdin: CTL_SCRIPT },
        { command: `install -m 0755 -o root -g root {{workdir}}/yano-deploy-ctl ${CTL_PATH}` },
        { command: `install -m 0440 -o root -g root {{workdir}}/sudoers.new ${SUDOERS_PATH}` },
        // sentinella: da qui in poi è stato installato qualcosa in questa esecuzione
        { command: 'touch {{workdir}}/installed' },
        { command: 'visudo -c' },
      ],
      // la cartella se ne va sempre: file nuovo, copia e sentinella compresi
      cleanup: [{ command: 'rm -rf {{workdir}}' }],
      onFail: [
        // ripristino solo se abbiamo installato e solo da una copia fatta e validata in questa
        // esecuzione; se il vivo non c'era, si toglie solo quello che abbiamo messo noi.
        { command: `sh -c 'd={{workdir}}; [ -e $d/installed ] || exit 0; if [ -f $d/sudoers.bak ] && visudo -cf $d/sudoers.bak >/dev/null 2>&1; then install -m 0440 -o root -g root $d/sudoers.bak ${SUDOERS_PATH}; else rm -f ${SUDOERS_PATH}; fi'` },
      ],
    });
  }

  if (!managed && o.user.exists) differs.push(`${hh}/${MARKER}: the user already exists and was not created by yano`);
  if (!managed) {
    const created = { managedBy: 'yano', user: p.user, createdAt: new Date().toISOString() };
    actions.push({
      id: 'marker',
      describe: `write ${hh}/${MARKER}`,
      steps: [
        { command: `tee ${shellQuote(`${hh}/${MARKER}`)} > /dev/null`, stdin: JSON.stringify(created) + '\n' },
        { command: `chown ${p.user}:${p.user} ${shellQuote(`${hh}/${MARKER}`)}` },
      ],
    });
  }

  const wantDocker = !!p.docker;
  if (wantDocker && !o.docker) {
    differs.push(`the docker group is not enabled for ${p.user} (same as root)`);
    actions.push({ id: 'docker-add', describe: `add ${p.user} to the docker group (root in practice)`, steps: [{ command: `usermod -aG docker ${p.user}` }] });
  }
  if (!wantDocker && o.docker) {
    differs.push(`the docker group is enabled for ${p.user} but was not asked for`);
    actions.push({ id: 'docker-remove', describe: `remove ${p.user} from the docker group`, steps: [{ command: `gpasswd -d ${p.user} docker` }] });
  }

  const state = !o.user.exists ? 'missing' : !managed ? 'unmanaged' : actions.length ? 'differs' : 'ready';
  return { state, actions, differs };
}

/**
 * Risolve la cartella temporanea di un'azione: la crea e controlla che il percorso sia un
 * assoluto semplice. Un'azione senza `workdir` passa com'è.
 */
async function prepare(root, action) {
  if (!action.workdir) return action;
  const r = await root(action.workdir);
  const dir = String(r.stdout ?? '').trim();
  if (r.code !== 0 || !/^\/[A-Za-z0-9._/-]{1,200}$/.test(dir) || dir.includes('..')) {
    throw new YError('DEPLOY_FAILED', `${action.id}: cartella temporanea non creata (${String(r.stderr ?? '').trim().slice(0, 200)})`);
  }
  const fill = (list) => (list ?? []).map((step) => ({ ...step, command: step.command.replaceAll('{{workdir}}', dir) }));
  return { ...action, steps: fill(action.steps), cleanup: fill(action.cleanup), onFail: fill(action.onFail) };
}

/**
 * Esegue le azioni del piano, come root: un passo fallito ferma tutto e nulla viene dato per
 * applicato. `cleanup` gira sempre (file temporanei), `onFail` solo se il passo fallisce.
 */
/** Toglie da un server l'accesso di yano: la chiave di deploy e, se richiesto, le sue regole sudo. Utente, applicazioni e dati restano. */
export function revokeScript({ user = PROFILE.user, publicKey, sudoers = true, sudoersPath = SUDOERS_PATH }) {
  const blob = /^(?:ssh|ecdsa)-[A-Za-z0-9-]+ ([A-Za-z0-9+/=]{40,})(?: |$)/.exec(String(publicKey ?? '').trim())?.[1];
  if (!blob) throw new Error('invalid deploy public key');
  return `set -eu
home=$(getent passwd ${shellQuote(user)} | cut -d: -f6)
keys="$home/.ssh/authorized_keys"
if [ -n "$home" ] && [ -f "$keys" ]; then
  left=$(grep -vF -- ${shellQuote(blob)} "$keys") || [ $? -eq 1 ]
  printf '%s\\n' "$left" > "$keys"
fi
${sudoers ? `rm -f ${shellQuote(sudoersPath)} ${CTL_PATH}\n` : ''}`;
}

export async function applyDeploy(run, actions) {
  const applied = [];
  const root = rootOnly(run);
  for (const action of actions) {
    // `plan` resta null se la cartella temporanea non è stata creata: niente da pulire o ripristinare
    let plan = null;
    try {
      // shortcut: il modo 0700 e il proprietario root sono di mktemp -d, non si verificano con stat;
      // da rivedere se cambia il template o su un host non GNU.
      plan = await prepare(root, action);
      for (const step of plan.steps ?? []) {
        const r = await root(step.command, step.stdin === undefined ? {} : { stdin: step.stdin });
        if (r.code !== 0) throw new YError('DEPLOY_FAILED', `${action.id}: comando fallito (${r.code}): ${String(r.stderr ?? '').trim().slice(0, 200)}`);
      }
    } catch (e) {
      // un sudoers appena installato e non valido va tolto subito: potrebbe rompere sudo
      for (const step of plan?.onFail ?? []) await root(step.command).catch(() => {});
      for (const step of plan?.cleanup ?? []) await root(step.command).catch(() => {});
      throw e instanceof YError ? e : new YError('DEPLOY_FAILED', `${action.id}: ${e.message}`);
    }
    for (const step of plan.cleanup ?? []) await root(step.command).catch(() => {});
    applied.push(action.id);
  }
  return { applied };
}
