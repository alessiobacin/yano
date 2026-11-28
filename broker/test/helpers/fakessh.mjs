import ssh2 from 'ssh2';

const { Server, utils } = ssh2;

/**
 * Server SSH finto per i test: host key generata, auth password o chiave,
 * exec che rimanda indietro ciò che riceve (utile per verificare la redazione).
 */
export async function startFakeSsh({ port = 0, user = 'deploy', password = 'pw', acceptKey = false } = {}) {
  const hostKey = utils.generateKeyPairSync('ed25519');
  // il blob di known_hosts è la chiave pubblica in formato wire, non hostKey.public
  const keyB64 = Buffer.from(utils.parseKey(hostKey.private).getPublicSSH()).toString('base64');
  const seen = [];
  const execs = []; // comandi che il server ha davvero ricevuto
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('error', () => {}); // un client rifiutato non deve abbattere il server di prova
    let authPassword;
    client.on('authentication', (ctx) => {
      seen.push({ method: ctx.method, username: ctx.username });
      if (ctx.username !== user) return ctx.reject();
      if (ctx.method === 'password' && ctx.password === password) {
        authPassword = ctx.password;
        return ctx.accept();
      }
      if (ctx.method === 'publickey') return ctx.accept();
      return ctx.reject();
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, rejectExec, info) => {
          execs.push(info.command);
          const stream = acceptExec();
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

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  return {
    port: address.port,
    host: '127.0.0.1',
    keyB64,
    hostKeyBlob: Buffer.from(keyB64, 'base64'),
    keyPair: hostKey,
    seen,
    execs,
    knownHostsLine(host = '127.0.0.1') {
      const hostPart = address.port === 22 ? host : `[${host}]:${address.port}`;
      return `${hostPart} ssh-ed25519 ${keyB64}`;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

export function clientKeyPair() {
  return utils.generateKeyPairSync('ed25519');
}
