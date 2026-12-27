import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import ssh2 from 'ssh2';
import { YError } from '../errors.mjs';

const { Client } = ssh2;

/** known_hosts dell'utente e quello dedicato al broker: entrambi in sola lettura. */
export function knownHostsFiles(h) {
  return [join(h, 'known_hosts'), join(homedir(), '.ssh', 'known_hosts')];
}

/** Blob delle host key note per host:porta. Nessuna accettazione automatica. */
export function lookupHostKeys(h, host, port) {
  const keys = [];
  for (const file of knownHostsFiles(h)) {
    if (!existsSync(file)) continue;
    for (const raw of readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const [hosts, , b64] = line.split(/\s+/);
      if (!b64 || !hosts) continue;
      if (hosts.startsWith('|1|')) continue; // shortcut: host hashed non supportati, documentato nel README
      const wanted = port === 22 ? [host, `[${host}]:22`] : [`[${host}]:${port}`];
      if (!hosts.split(',').some((hp) => wanted.includes(hp))) continue;
      keys.push(Buffer.from(b64, 'base64'));
    }
  }
  return keys;
}

function shellQuote(arg) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** La riga che viene eseguita: si classifica e si approva questa, non un'altra forma. */
export function commandFromArgv(argv) {
  return argv.map(shellQuote).join(' ');
}

function mapSshError(e) {
  const msg = e?.message || String(e);
  if (/verification failed/i.test(msg)) return new YError('HOST_KEY_MISMATCH', 'host key diversa da quella nota');
  if (e?.level === 'client-authentication') return new YError('SSH_AUTH_FAILED', 'autenticazione rifiutata dall host');
  return new YError('SSH_FAILED', `ssh fallito: ${msg}`);
}

/** null se la chiave privata si apre; 'passphrase' se manca o è sbagliata; 'invalid' se non è una chiave privata. */
export function keyProblem(pem, passphrase) {
  let parsed;
  try { parsed = ssh2.utils.parseKey(pem, passphrase); } catch (e) { parsed = e; }
  if (parsed instanceof Error) return /passphrase|encrypted|decrypt|integrity/i.test(parsed.message) ? 'passphrase' : 'invalid';
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  return key?.isPrivateKey?.() ? null : 'invalid';
}

/** Chi esegue: gli agenti usano deploy quando c'è, l'amministratore no. */
export function identityOf(secret, as) {
  if (as === 'deploy' && secret.deploy) {
    return { user: secret.deploy.user, auth: { type: 'key', privateKey: secret.deploy.privateKey }, sudo: null };
  }
  return { user: secret.user, auth: secret.auth, sudo: secret.sudo };
}

/**
 * stdin del canale: la password di sudo (se serve) e poi il contenuto del comando.
 * Con sudo -S la prima riga è la password: mischiarli scriverebbe il contenuto nel posto sbagliato.
 */
function withStdin(exec, stdin) {
  if (stdin === undefined) return exec;
  return { ...exec, stdin: exec.stdin ? `${exec.stdin}${stdin}` : stdin };
}

/**
 * Riscrittura di sudo, prima di aprire il canale. Riconosciuto solo all'inizio del comando:
 * un sudo dentro una pipe fallisce sul server, non viene toccato (limite dichiarato nel contratto).
 * sudo configurato per questa identità: password su stdin o -n. Senza: 424, nessuna connessione.
 * `sudo: null` = l'identità ha il proprio sudoers (deploy): il comando passa così com'è.
 */
export function sudoCommand(command, identity) {
  const trimmed = String(command).replace(/^\s+/, '');
  if (!/^sudo\s/.test(trimmed)) return { command: trimmed };
  const rest = trimmed.slice(4).trimStart();
  if (!rest) throw new YError('BAD_REQUEST', 'comando sudo senza argomenti');
  if (identity.sudo === null) return { command: trimmed };
  if (!identity.sudo) {
    throw new YError('SUDO_UNAVAILABLE', 'sudo non configurato per questo segreto: aggiungilo con yano server check (o yano vault edit)');
  }
  if (identity.sudo.mode === 'nopasswd') return { command: `sudo -n ${rest}` };
  // la password va sullo stdin: mai in argv, nei frame, nel registro o nei messaggi.
  // Se il server non la chiede (NOPASSWD) sudo non la legge e finirebbe nello stdin del comando,
  // cioè dentro un file: in quel caso la prima riga la legge e la butta la shell.
  return {
    command: `if sudo -n true 2>/dev/null; then IFS= read -r yano_pw\nsudo -n ${rest}\nelse sudo -S -p '' ${rest}\nfi`,
    stdin: `${identity.sudo.password}\n`,
  };
}

/**
 * Impronta della host key di un server, senza autenticarsi e senza accettarla: serve a mostrarla
 * all'utente perché la confermi. `SHA256:…` come ssh.
 */
export async function scanHostKey({ host, port = 22, timeoutMs = 15000 }) {
  const conn = new Client();
  let blob = null;
  const result = await new Promise((resolve) => {
    const done = (v) => {
      clearTimeout(timer);
      try {
        conn.end();
      } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => done({ error: new YError('TIMEOUT', 'nessuna risposta dal server') }), timeoutMs);
    conn.on('ready', () => done({ blob }));
    conn.on('error', (e) => done(blob ? { blob } : { error: mapSshError(e) }));
    conn.connect({
      host,
      port,
      username: 'yano',
      readyTimeout: timeoutMs,
      // La host key si legge e si rifiuta subito: la connessione si chiude senza autenticarsi,
      // la decisione (accettarla) è dell'utente e non di questo codice.
      hostVerifier: (b) => {
        blob = Buffer.from(b);
        return false;
      },
    });
  });
  if (result.error) throw result.error;
  if (!result.blob) throw new YError('SSH_FAILED', 'host key non ricevuta');
  const len = result.blob.readUInt32BE(0);
  return {
    blob: result.blob,
    type: result.blob.subarray(4, 4 + len).toString('utf8'),
    fingerprint: `SHA256:${createHash('sha256').update(result.blob).digest('base64').replace(/=+$/, '')}`,
  };
}

function connectConfig(secret, identity, keys, timeoutMs) {
  const cfg = {
    host: secret.host,
    port: secret.port,
    username: identity.user,
    readyTimeout: timeoutMs,
    hostVerifier: (blob) => {
      const got = Buffer.from(blob);
      return keys.some((k) => k.equals(got));
    },
  };
  if (identity.auth.type === 'password') cfg.password = identity.auth.password;
  else {
    cfg.privateKey = identity.auth.privateKey;
    if (identity.auth.passphrase) cfg.passphrase = identity.auth.passphrase;
  }
  return cfg;
}

/**
 * Una connessione per più comandi in fila (osservazione, preparazione): stesso utente, stessa
 * host key verificata. I comandi sono in serie, uno alla volta.
 */
export async function openSession({ secret, home: h, timeoutMs = 30000, as = 'deploy' }) {
  const keys = lookupHostKeys(h, secret.host, secret.port);
  if (!keys.length) {
    throw new YError('UNKNOWN_HOST_KEY', `host key di ${secret.host}:${secret.port} non nota: aggiungila con "yano vault hostkey add ${secret.host}"`);
  }
  const identity = identityOf(secret, as);
  const conn = new Client();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new YError('TIMEOUT', `timeout di ${timeoutMs}ms superato`));
    }, timeoutMs);
    conn.on('ready', () => {
      clearTimeout(timer);
      resolve();
    });
    conn.on('error', (e) => {
      clearTimeout(timer);
      reject(mapSshError(e));
    });
    conn.connect(connectConfig(secret, identity, keys, timeoutMs));
    // TCP_NODELAY come OpenSSH: senza, ogni comando sul loopback aspetta l'ACK ritardato (~80 ms).
    conn.setNoDelay(true);
  });
  let chain = Promise.resolve();
  return {
    run(command, opts = {}) {
      const exec = withStdin(sudoCommand(command, identity), opts.stdin);
      const job = chain.then(
        () =>
          new Promise((resolve, reject) => {
            let stdout = '';
            let stderr = '';
            const timer = setTimeout(() => reject(new YError('TIMEOUT', `timeout di ${timeoutMs}ms superato`)), timeoutMs);
            conn.exec(exec.command, (err, stream) => {
              if (err) {
                clearTimeout(timer);
                return reject(new YError('SSH_FAILED', `exec rifiutato: ${err.message}`));
              }
              stream.on('data', (d) => { stdout += d.toString('utf8'); });
              stream.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
              stream.on('close', (code) => {
                clearTimeout(timer);
                resolve({ code: code ?? 0, stdout, stderr });
              });
              if (exec.stdin !== undefined) stream.end(exec.stdin);
            });
          }),
      );
      chain = job.catch(() => {});
      return job;
    },
    close() {
      try {
        conn.end();
      } catch {}
    },
  };
}

/**
 * Esegue il comando sull'host/utente registrati. Nessuna opzione ssh arriva dal client.
 * Risolve con il codice di uscita remoto.
 */
export async function runSsh({ secret, argv, command: raw, home: h, timeoutMs, as = 'deploy', stdin, onStdout, onStderr }) {
  const keys = lookupHostKeys(h, secret.host, secret.port);
  if (!keys.length) {
    throw new YError(
      'UNKNOWN_HOST_KEY',
      `host key di ${secret.host}:${secret.port} non nota: aggiungila con "yano vault hostkey add ${secret.host}"`,
    );
  }
  const command = raw ?? commandFromArgv(argv);
  const identity = identityOf(secret, as);
  const exec = withStdin(sudoCommand(command, identity), stdin);
  const conn = new Client();

  return await new Promise((resolve, reject) => {
    let done = false;
    let channel = null;
    let timer = null;
    const finish = (err, code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        channel?.close();
      } catch {}
      try {
        conn.end();
      } catch {}
      if (err) reject(err);
      else resolve(code);
    };

    // timeout complessivo: copre handshake + exec (non solo il connect)
    timer = setTimeout(() => finish(new YError('TIMEOUT', `timeout di ${timeoutMs}ms superato`)), timeoutMs);

    conn.on('ready', () => {
      conn.exec(exec.command, (err, stream) => {
        if (err) return finish(new YError('SSH_FAILED', `exec rifiutato: ${err.message}`));
        channel = stream;
        stream.on('data', (d) => onStdout(d.toString('utf8')));
        stream.stderr.on('data', (d) => onStderr(d.toString('utf8')));
        stream.on('close', (code) => finish(null, code ?? 0));
        // stdin serve alla password di sudo: si scrive e si chiude, senza mostrarla
        if (exec.stdin !== undefined) stream.end(exec.stdin);
      });
    });
    conn.on('error', (e) => finish(mapSshError(e)));
    conn.on('timeout', () => finish(new YError('TIMEOUT', 'timeout durante la connessione ssh')));

    const cfg = {
      host: secret.host,
      port: secret.port,
      username: identity.user,
      readyTimeout: timeoutMs,
      hostVerifier: (blob) => {
        const got = Buffer.from(blob);
        return keys.some((k) => k.equals(got));
      },
    };
    if (identity.auth.type === 'password') cfg.password = identity.auth.password;
    else {
      cfg.privateKey = identity.auth.privateKey;
      if (identity.auth.passphrase) cfg.passphrase = identity.auth.passphrase;
    }
    conn.connect(cfg);
    conn.setNoDelay(true);
  });
}
