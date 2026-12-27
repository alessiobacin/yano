import net from 'node:net';
import ssh2 from 'ssh2';

const { Server, utils } = ssh2;

/**
 * Server SSH finto per i test: host key generata, auth password o chiave, exec che rimanda
 * indietro ciò che riceve (utile per verificare la redazione).
 *
 * Il blob di known_hosts viene dal campo `public` (mai da getPublicSSH, che a volte manca) e
 * viene verificato con parseKey prima di usarlo: una chiave illeggibile è un errore del test.
 */
export async function startFakeSsh({
  port = 0, user = 'deploy', password = 'pw', acceptKey = false, authorizedKeys = [], onCommand,
} = {}) {
  const users = Array.isArray(user) ? user : [user];
  const { hostKey, keyB64, hostKeyBlob } = newHostKey();
  const seen = [];
  const execs = []; // comandi che il server ha davvero ricevuto
  const stdinByCommand = []; // { command, stdin }
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('error', () => {}); // un client rifiutato non deve abbattere il server di prova
    let authPassword;
    let authUser = null;
    client.on('authentication', (ctx) => {
      seen.push({ method: ctx.method, username: ctx.username });
      if (!users.includes(ctx.username)) return ctx.reject();
      if (ctx.method === 'password' && ctx.password === password) {
        authPassword = ctx.password;
        authUser = ctx.username;
        return ctx.accept();
      }
      if (ctx.method === 'publickey') {
        if (!acceptKey) return ctx.reject();
        if (authorizedKeys.length && !authorizedKeys.some((k) => Buffer.from(k).equals(ctx.key.data))) return ctx.reject();
        authUser = ctx.username;
        return ctx.accept();
      }
      return ctx.reject();
    });
    // l'utente si conosce solo dopo l'autenticazione: getter, non valore copiato
    const ctx = { get user() { return authUser; } };
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, rejectExec, info) => {
          execs.push(info.command);
          const stream = acceptExec();
          const entry = { command: info.command, stdin: '' };
          stdinByCommand.push(entry);
          stream.on('data', (d) => {
            entry.stdin += d.toString('utf8');
          });
          // Un gestore di comandi prende il controllo (server finto "vero"); altrimenti i comandi noti.
          if (onCommand) {
            Promise.resolve(onCommand(stream, info, entry, ctx)).catch(() => {
              stream.exit(1);
              stream.end();
            });
            return;
          }
          // La password di sudo arriva dopo: si aspetta la chiusura dello stdin prima di rispondere.
          if (/^(sudo -S|if sudo -n true)/.test(info.command)) {
            stream.on('end', () => {
              stream.write(`ran:${info.command}\n`);
              stream.exit(0);
              stream.end();
            });
            return;
          }
          if (info.command.startsWith('hang')) return; // comando che non termina mai: serve per il timeout
          if (info.command.startsWith('leak')) {
            stream.write(`stdout: password=${authPassword}\n`);
            stream.stderr.write(`stderr: password=${authPassword}\n`);
          } else {
            stream.write(`ran:${info.command}\n`);
          }
          stream.exit(info.command.includes('fail') ? 3 : 0);
          stream.end();
        });
      });
    });
  });

  // noDelay: senza, ogni comando ssh sul loopback aspetta l'ACK ritardato del TCP (~80 ms).
  const listener = net.createServer({ noDelay: true }, (socket) => server.injectSocket(socket));
  listener.on('error', (e) => server.emit('error', e));
  await new Promise((resolve) => listener.listen(port, '127.0.0.1', resolve));
  const address = listener.address();
  return {
    port: address.port,
    host: '127.0.0.1',
    keyB64,
    hostKeyBlob,
    keyPair: hostKey,
    seen,
    execs,
    stdinByCommand,
    knownHostsLine(host = '127.0.0.1') {
      const hostPart = address.port === 22 ? host : `[${host}]:${address.port}`;
      return `${hostPart} ssh-ed25519 ${keyB64}`;
    },
    close: () => new Promise((r) => listener.close(r)),
  };
}

/** Coppia host: privata per il server, blob wire per known_hosts, entrambi verificati. */
function newHostKey() {
  for (let i = 0; i < 5; i++) {
    const pair = utils.generateKeyPairSync('ed25519');
    const privatePart = utils.parseKey(pair.private);
    // il blob wire della chiave pubblica sta nel campo `public`: nessun getPublicSSH
    const publicBlob = String(pair.public).trim().split(/\s+/)[1];
    if (privatePart?.type !== 'ssh-ed25519' || !publicBlob) continue;
    const blob = Buffer.from(publicBlob, 'base64');
    const parsed = utils.parseKey(pair.public);
    if (parsed?.type !== 'ssh-ed25519') continue;
    return { hostKey: pair, keyB64: publicBlob, hostKeyBlob: blob };
  }
  throw new Error('chiave host finta non generabile');
}

export function clientKeyPair() {
  for (let i = 0; i < 5; i++) {
    const pair = utils.generateKeyPairSync('ed25519');
    if (utils.parseKey(pair.private)?.type === 'ssh-ed25519') return pair;
  }
  throw new Error('chiave client finta non generabile');
}
