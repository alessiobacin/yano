import { YError } from '../errors.mjs';
import * as admin from './admin.mjs';
import { cmdBroker } from './broker.mjs';
import { cmdList, cmdLogin, cmdSsh } from './client.mjs';

const USAGE = `ysecret — i segreti si usano, non si leggono

Amministrazione (solo in locale, con passphrase):
  ysecret init                              crea la cassaforte
  ysecret add <nome> [opzioni]              aggiunge un segreto (inserimento nascosto)
  ysecret rm <nome>                         elimina un segreto
ysecret token add <team>/<agente> [--allow a,b]  token e permessi di un agente
ysecret token rm <team>/<agente>                 revoca token e permessi
  ysecret hostkey add <host[:porta]>        aggiunge una host key (riga known_hosts da stdin)
  ysecret audit [n]                         ultime n righe del registro
  ysecret list                              elenco (locale, oppure via broker se YSECRET_TOKEN è impostato)
  ysecret broker [--port 3200] [--no-tcp]   avvia il demone

Uso da parte degli agenti (parlano solo col broker, mai con i valori):
  ysecret ssh <nome> -- <comando> [args]    esegue ssh verso l'host registrato
  ysecret login <nome> --out <file>         login web e salvataggio della sola sessione
  ysecret list                              segreti disponibili per il token

Opzioni di add:
  --kind ssh|web  --host --port --user  --auth password|key  --key-file <file>
  --origin --login-url --user-selector --pass-selector --submit-selector --username
  --password-stdin        (valore letto da stdin, per automazione; altrimenti prompt nascosto)

Ambiente: YSECRET_HOME, YSECRET_TOKEN, YSECRET_PORT, YSECRET_BROWSER=obscura|chromium,
          YSECRET_OBSCURA_PATH, YSECRET_CHROMIUM_PATH, YSECRET_PASSPHRASE.`;

export function parseArgs(argv) {
  const BOOLEAN = new Set(['password-stdin', 'no-tcp', 'no-socket', 'help']);
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=');
      if (inline !== undefined) flags[k] = inline;
      else if (BOOLEAN.has(k)) flags[k] = true;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

export async function main(argv) {
  const [cmd, ...tail] = argv;
  const { flags, rest } = parseArgs(tail);
  const out = (s) => process.stdout.write(s);

  switch (cmd) {
    case 'init':
      return admin.cmdInit();
    case 'add':
      return admin.cmdAdd(rest[0], flags);
    case 'rm':
    case 'remove':
      return admin.cmdRm(rest[0]);
    case 'token':
      return admin.cmdToken(rest[0], rest[1], flags);
    case 'hostkey':
      return admin.cmdHostkey(rest[1]);
    case 'audit':
      return admin.cmdAudit(rest[0]);
    case 'list':
      return process.env.YSECRET_TOKEN ? cmdList() : admin.cmdListLocal();
    case 'broker':
      return cmdBroker(flags);
    case 'ssh': {
      const name = rest[0];
      const command = rest.slice(1);
      if (!name || !command.length) throw new YError('BAD_REQUEST', 'uso: ysecret ssh <nome> -- <comando> [args]');
      return cmdSsh(name, command);
    }
    case 'login':
      return cmdLogin(rest[0], flags.out);
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      out(USAGE + '\n');
      return cmd === undefined ? 2 : 0;
    default:
      process.stderr.write(`comando sconosciuto: ${cmd}\n\n${USAGE}\n`);
      return 2;
  }
}
