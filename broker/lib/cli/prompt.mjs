import readline from 'node:readline';

// In pipe/stdin non interattivo leggiamo tutto una volta e serviamo le righe in ordine:
// una sequenza di domande non deve perdere righe o appendersi a metà.
let pipedLines = null;

async function readAllStdin() {
  if (pipedLines) return pipedLines;
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  pipedLines = Buffer.concat(chunks).toString('utf8').split('\n');
  return pipedLines;
}

async function nextPipedLine() {
  const lines = await readAllStdin();
  return lines.length ? lines.shift() : '';
}

/** Lettura nascosta: niente eco, niente storico, niente argv. */
export async function hidden(prompt) {
  if (!process.stdin.isTTY) {
    if (prompt) process.stderr.write(prompt);
    return (await nextPipedLine()).replace(/\r$/, '');
  }
  process.stderr.write(prompt);
  const stdin = process.stdin;
  return await new Promise((resolve) => {
    stdin.setRawMode(true);
    stdin.resume();
    let buf = '';
    const onData = (c) => {
      for (const ch of c.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stderr.write('\n');
          return resolve(buf);
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

export async function ask(prompt, def = '') {
  const answer = process.stdin.isTTY ? await readlineQuestion(prompt) : (await nextPipedLine()).trim();
  return answer.trim() || def;
}

function readlineQuestion(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => rl.question(prompt, (a) => {
    rl.close();
    resolve(a);
  }));
}

/** Passphrase dell'amministrazione: da env (avvio demone) o da prompt nascosto. */
export async function passphrase() {
  const env = process.env.YSECRET_PASSPHRASE;
  if (env) return env;
  return hidden('Passphrase cassaforte: ');
}
