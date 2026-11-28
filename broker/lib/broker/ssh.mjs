import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

/**
 * Esegue il comando sull'host/utente registrati. Nessuna opzione ssh arriva dal client.
 * Risolve con il codice di uscita remoto.
 */
export async function runSsh({ secret, argv, command: raw, home: h, timeoutMs, onStdout, onStderr }) {
  const keys = lookupHostKeys(h, secret.host, secret.port);
  if (!keys.length) {
    throw new YError(
      'UNKNOWN_HOST_KEY',
      `host key di ${secret.host}:${secret.port} non nota: aggiungila con "ysecret hostkey add ${secret.host}"`,
    );
  }
  const command = raw ?? commandFromArgv(argv);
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
      conn.exec(command, (err, stream) => {
        if (err) return finish(new YError('SSH_FAILED', `exec rifiutato: ${err.message}`));
        channel = stream;
        stream.on('data', (d) => onStdout(d.toString('utf8')));
        stream.stderr.on('data', (d) => onStderr(d.toString('utf8')));
        stream.on('close', (code) => finish(null, code ?? 0));
      });
    });
    conn.on('error', (e) => finish(mapSshError(e)));
    conn.on('timeout', () => finish(new YError('TIMEOUT', 'timeout durante la connessione ssh')));

    const cfg = {
      host: secret.host,
      port: secret.port,
      username: secret.user,
      readyTimeout: timeoutMs,
      hostVerifier: (blob) => {
        const got = Buffer.from(blob);
        return keys.some((k) => k.equals(got));
      },
    };
    if (secret.auth.type === 'password') cfg.password = secret.auth.password;
    else {
      cfg.privateKey = secret.auth.privateKey;
      if (secret.auth.passphrase) cfg.passphrase = secret.auth.passphrase;
    }
    conn.connect(cfg);
  });
}
