import http from 'node:http';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { YError } from '../errors.mjs';
import { home } from '../vault.mjs';

function connectOptions() {
  const socketPath = join(home(), 'broker.sock');
  if (existsSync(socketPath)) return { socketPath };
  return { host: '127.0.0.1', port: Number(process.env.YSECRET_PORT || 3200) };
}

function call(path, body) {
  const token = process.env.YSECRET_TOKEN;
  if (!token) throw new YError('UNAUTHORIZED', 'YSECRET_TOKEN non impostato: il client non ha un token');
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...connectOptions(),
        path,
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      resolve,
    );
    req.on('error', (e) => reject(new YError('INTERNAL', `broker non raggiungibile: ${e.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

async function readError(res) {
  const text = await new Response(res).text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new YError('INTERNAL', `risposta non conforme dal broker (porta sbagliata o servizio estraneo?): ${text.slice(0, 80)}`);
  }
  const e = parsed.error;
  if (!e) throw new YError('INTERNAL', `risposta non conforme dal broker: ${text.slice(0, 80)}`);
  throw new YError(e.code, e.message);
}

/** `ysecret ssh`: il broker esegue, noi stampiamo solo ciò che torna (già redatto). */
export async function cmdSsh(name, argv) {
  const res = await call('/v1/ssh', { secret: name, argv });
  if (res.statusCode !== 200) await readError(res);
  let exitCode = 0;
  let buffer = '';
  for await (const chunk of res) {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const frame = JSON.parse(line);
      if (frame.type === 'stdout') process.stdout.write(frame.data);
      else if (frame.type === 'stderr') process.stderr.write(frame.data);
      else if (frame.type === 'exit') exitCode = frame.code;
      else if (frame.type === 'error') {
        process.stderr.write(`ysecret: ${frame.code}: ${frame.message}\n`);
        exitCode = 1;
      }
    }
  }
  return exitCode;
}

/** `ysecret login --out <file>`: il broker consegna solo la sessione, noi la scriviamo 0600. */
export async function cmdLogin(name, outFile) {
  const res = await call('/v1/login', { secret: name });
  if (res.statusCode !== 200) await readError(res);
  const body = JSON.parse(await new Response(res).text());
  if (!outFile) throw new YError('BAD_REQUEST', 'serve --out <file>');
  writeFileSync(outFile, JSON.stringify(body.storageState, null, 2) + '\n', { mode: 0o600 });
  chmodSync(outFile, 0o600);
  process.stdout.write(
    `sessione per ${body.secret} salvata in ${outFile}\norigine: ${body.origin} (finale ${body.finalUrl})\nmotore: ${body.engine}\ncookie: ${body.storageState.cookies.length}, origini con storage: ${body.storageState.origins.length}\n`,
  );
  return 0;
}

export async function cmdList() {
  const res = await call('/v1/secrets');
  if (res.statusCode !== 200) await readError(res);
  const { secrets } = JSON.parse(await new Response(res).text());
  if (!secrets.length) {
    process.stdout.write('nessun segreto disponibile per questo token\n');
    return 0;
  }
  for (const s of secrets) {
    const where = s.kind === 'ssh' ? `${s.target.user}@${s.target.host}:${s.target.port}` : s.target.origin;
    process.stdout.write(`${s.name}\t${s.kind}\t${where}\tultimo uso: ${s.lastUsedAt ?? 'mai'}\n`);
  }
  return 0;
}
