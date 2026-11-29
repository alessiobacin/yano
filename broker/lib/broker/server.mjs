import http from 'node:http';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { YError } from '../errors.mjs';
import { appendAudit, readAudit } from '../audit.mjs';
import { makeRedactor } from '../redact.mjs';
import { secretValues } from '../model.mjs';
import { loadVault, vaultStamp, home as defaultHome } from '../vault.mjs';
import { bearer, json, readJson, sendError } from '../proto.mjs';
import { requireClient, scopedSecret } from './auth.mjs';
import { authenticate } from './policy.mjs';
import { classify, digest } from '../../../src/classify.mjs';
import { consumeApproval } from './approvals.mjs';
import { commandFromArgv, identityOf, openSession, runSsh, sudoCommand } from './ssh.mjs';
import { observeDeploy, planDeploy, sudoCommandsFrom } from './deploy.mjs';
import { runLogin } from './web.mjs';
import { engineKind } from './engine.mjs';

export const VERSION = '0.1.0';

function targetOf(s) {
  if (s.kind !== 'ssh') return { origin: s.kind === 'web' ? s.origin : undefined };
  return { host: s.host, port: s.port, user: s.deploy?.user ?? s.user };
}

function lastUsed(h, name) {
  const entries = readAudit(h, 500);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].secret === name && entries[i].result === 'ok') return entries[i].ts;
  }
  return null;
}

function validateArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) throw new YError('BAD_REQUEST', 'argv deve essere un array non vuoto');
  if (argv.length > 64) throw new YError('BAD_REQUEST', 'argv: massimo 64 argomenti');
  return argv.map((a) => {
    if (typeof a !== 'string' || a === '' || Buffer.byteLength(a) > 4096) throw new YError('BAD_REQUEST', 'argv: argomento non valido');
    return a;
  });
}

function validateCommand(command) {
  if (typeof command !== 'string' || !command.trim()) throw new YError('BAD_REQUEST', 'command deve essere una stringa non vuota');
  if (Buffer.byteLength(command) > 8192) throw new YError('BAD_REQUEST', 'command: massimo 8192 byte');
  return command;
}

function timeout(body, def, max) {
  if (body.timeoutMs === undefined) return def;
  const t = Number(body.timeoutMs);
  if (!Number.isFinite(t) || t <= 0 || t > max) throw new YError('BAD_REQUEST', `timeoutMs deve essere tra 1 e ${max}`);
  return t;
}

/**
 * Broker: unico detentore della cassaforte. Nessuna rotta amministrativa.
 * Due trasporti (socket Unix e 127.0.0.1) sullo stesso handler.
 */
export async function startBroker({
  home = defaultHome(),
  controlDir = process.env.YSECRET_CONTROL || home,
  passphrase,
  port = 3200,
  socketPath = join(home, 'broker.sock'),
  tcp = true,
  engine = engineKind(),
} = {}) {
  let vault = loadVault(home, passphrase);
  let stamp = vaultStamp(home);
  const startedAt = Date.now();

  // la cassaforte può essere modificata solo dall'amministrazione locale: si ricarica su cambiamento
  const current = () => {
    try {
      const s = vaultStamp(home);
      if (s !== stamp) {
        vault = loadVault(home, passphrase);
        stamp = s;
      }
    } catch {}
    return vault;
  };

  const handler = async (req, res) => {
    const vaultNow = current();
    const redact = makeRedactor(Object.entries(vaultNow.secrets).flatMap(([n, s]) => secretValues(n, s)));
    let client = 'unknown';
    let team;
    let secretName;
    let task;
    let action;
    let approved;
    let audited = false;
    const audit = (fields) => {
      if (audited) return;
      audited = true;
      const entry = { ts: new Date().toISOString(), client, team, task, ...fields };
      for (const [k, v] of Object.entries(entry)) if (typeof v === 'string') entry[k] = redact(v);
      appendAudit(
        Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)),
        home,
      );
    };

    // Classificazione e approvazione: le applica il broker, non l'agente.
    const gate = (secret, command) => {
      const { level, why } = classify(command);
      if (level === 'safe') return;
      const key = digest(secretName, command);
      const verdict = consumeApproval({ home: controlDir, secret: secretName, command });
      if (verdict === 'ok') {
        approved = key;
        return;
      }
      if (verdict === 'denied') throw new YError('APPROVAL_DENIED', `l'utente non autorizza questo comando su ${secretName}: ${why}`, { digest: key, secret: secretName, reason: level });
      throw new YError('APPROVAL_REQUIRED', `comando fermato, serve l'autorizzazione di chi ha chiesto il lavoro: ${why}`, { digest: key, secret: secretName, reason: level });
    };

    // Stream NDJSON: finché non arriva output non scrivo l'header, così gli errori prima dello
    // stream (host key, auth, timeout) restano JSON con lo status del contratto.
    const runStream = async ({ secret, target, timeoutMs, invoke }) => {
      let streamed = false;
      const startStream = () => {
        if (streamed) return;
        streamed = true;
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
      };
      const frame = (o) => {
        startStream();
        res.write(JSON.stringify(o) + '\n');
      };
      try {
        const code = await invoke({ onStdout: (d) => frame({ type: 'stdout', data: redact(d) }), onStderr: (d) => frame({ type: 'stderr', data: redact(d) }) });
        frame({ type: 'exit', code });
        audit({ secret: secretName, action, target, result: 'ok', exitCode: code, digest: approved });
        return res.end();
      } catch (e) {
        const err = new YError(e?.code ?? 'INTERNAL', redact(e?.message ?? String(e)));
        audit({ secret: secretName, action, target, result: 'error', errorCode: err.code, digest: approved });
        if (!streamed) return sendError(res, err);
        frame({ type: 'error', code: err.code, message: err.message });
        return res.end();
      }
    };

    try {
      const path = new URL(req.url, 'http://broker').pathname;
      const token = bearer(req);
      // Identità: token del team (policy) oppure token della cassaforte creato dall'amministrazione locale.
      const policyId = authenticate({ home: controlDir, token });
      const id = policyId ?? { ...requireClient(vaultNow, token), web: true };
      client = id.client;
      team = id.team ?? undefined;

      if (req.method === 'GET' && path === '/v1/health') {
        return json(res, 200, { ok: true, version: VERSION, engine, uptimeSec: Math.round((Date.now() - startedAt) / 1000), policy: true, vault: true });
      }

      if (req.method === 'GET' && path === '/v1/secrets') {
        const secrets = Object.entries(vaultNow.secrets)
          .filter(([n]) => id.allow.includes('*') || id.allow.includes(n))
          .map(([name, s]) => ({ name, kind: s.kind, target: targetOf(s), lastUsedAt: lastUsed(home, name) }));
        return json(res, 200, { secrets });
      }

      if (req.method === 'POST' && path === '/v1/ssh') {
        action = 'ssh';
        const body = await readJson(req);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        const secret = scopedSecret(vaultNow, id, body.secret);
        if (secret.kind !== 'ssh') throw new YError('BAD_REQUEST', 'il segreto non è di tipo ssh');
        const argv = validateArgv(body.argv);
        const timeoutMs = timeout(body, 30000, 300000);
        const target = `${identityOf(secret, 'deploy').user}@${secret.host}:${secret.port}`;
        const command = commandFromArgv(argv);
        gate(secret, command);
        // sudo si valida prima di aprire il canale: senza configurazione nessuna connessione
        sudoCommand(command, identityOf(secret, 'deploy'));
        return await runStream({ secret, target, timeoutMs, invoke: (cb) => runSsh({ secret, command, home, timeoutMs, ...cb }) });
      }

      if (req.method === 'POST' && path === '/v1/exec') {
        action = 'exec';
        const body = await readJson(req);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        const secret = scopedSecret(vaultNow, id, body.secret);
        if (secret.kind !== 'ssh') throw new YError('BAD_REQUEST', 'il segreto non è di tipo ssh: per un login web usa /v1/login');
        const command = validateCommand(body.command);
        const timeoutMs = timeout(body, 120000, 900000);
        const target = `${identityOf(secret, 'deploy').user}@${secret.host}:${secret.port}`;
        gate(secret, command);
        sudoCommand(command, identityOf(secret, 'deploy'));
        return await runStream({ secret, target, timeoutMs, invoke: (cb) => runSsh({ secret, command, home, timeoutMs, ...cb }) });
      }

      // Capacità di un server, in sola lettura: nessuna rotta amministrativa, nessuna scrittura.
      if (req.method === 'POST' && path === '/v1/check') {
        action = 'check';
        const body = await readJson(req);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        const timeoutMs = timeout(body, 30000, 120000);
        const secret = scopedSecret(vaultNow, id, body.secret);
        if (secret.kind !== 'ssh' && secret.kind !== 'web') throw new YError('BAD_REQUEST', 'il segreto non è di tipo ssh o web');
        const checkedAt = new Date().toISOString();
        const target = targetOf(secret);
        if (secret.kind === 'web') {
          audit({ secret: secretName, action, target: secret.origin, result: 'ok' });
          return json(res, 200, { name: secretName, kind: 'web', target: { origin: secret.origin }, ok: true, reason: null, checkedAt });
        }
        const failure = (why) => `${secretName}: ${why} — yano server check ${secretName}`;
        const profile = { user: secret.deploy?.user ?? 'deploy', appDir: secret.deploy?.appDir ?? '/var/www', docker: secret.deploy?.docker ?? false };
        // una connessione per fase: l'osservazione è di sola lettura, tanti comandi brevi
        let ssh = 'unknown';
        let sudo = 'unknown';
        let observed = null;
        let agent = null;
        try {
          agent = await openSession({ secret, home, as: 'deploy', timeoutMs });
          ssh = (await agent.run('id -u')).code === 0 ? 'ok' : 'unknown';
        } catch (e) {
          // host key assente o diversa, e timeout, restano gli errori del contratto
          if (['UNKNOWN_HOST_KEY', 'HOST_KEY_MISMATCH', 'TIMEOUT'].includes(e?.code)) throw e;
          ssh = e?.code === 'SSH_AUTH_FAILED' ? 'denied' : 'unknown';
        } finally {
          agent?.close();
        }
        let admin = null;
        try {
          admin = await openSession({ secret, home, as: 'admin', timeoutMs });
          if (!secret.sudo) sudo = 'no';
          else sudo = (await admin.run('sudo true')).code === 0 ? secret.sudo.mode : 'unknown';
          observed = await observeDeploy((c, o) => admin.run(c, o), profile);
        } catch {
          observed = null;
        } finally {
          admin?.close();
        }
        // lo stato viene dallo stesso piano che applica la CLI: anche differs è un esito vero
        const plan = observed
          ? planDeploy(observed, { user: secret.deploy?.user ?? 'deploy', appDir: secret.deploy?.appDir ?? '/var/www', docker: !!secret.deploy?.docker, publicKey: secret.deploy?.publicKey })
          : null;
        const state = !secret.deploy ? 'absent' : !plan ? 'unknown' : plan.state;
        const ready = state === 'ready';
        let reason = null;
        if (ssh !== 'ok') reason = failure(ssh === 'denied' ? 'accesso ssh rifiutato' : 'connessione ssh non riuscita');
        else if (!secret.deploy) reason = failure('utente deploy non configurato');
        else if (sudo === 'no' || sudo === 'unknown') reason = failure('sudo non utilizzabile');
        else if (state === 'missing') reason = failure('utente deploy assente');
        else if (state === 'unmanaged') reason = failure('utente deploy esistente senza marker di yano');
        else if (!ready) reason = failure(`controllo fallito (deploy ${state})`);
        const out = {
          name: secretName,
          kind: 'ssh',
          target,
          ok: ssh === 'ok' && (sudo === 'password' || sudo === 'nopasswd') && ready,
          ssh,
          sudo,
          deploy: {
            state,
            user: secret.deploy?.user ?? 'deploy',
            appDir: secret.deploy?.appDir ?? null,
            docker: secret.deploy?.docker ?? false,
            sudo: observed ? sudoCommandsFrom(observed.sudoers.content, secret.deploy?.user ?? 'deploy') : [],
          },
          reason: ssh === 'ok' && (sudo === 'password' || sudo === 'nopasswd') && ready ? null : reason,
          checkedAt,
        };
        audit({ secret: secretName, action, target: `${target.user}@${target.host}:${target.port}`, result: out.ok ? 'ok' : 'error', errorCode: out.ok ? undefined : out.deploy.state });
        return json(res, 200, out);
      }

      if (req.method === 'POST' && path === '/v1/login') {
        action = 'login';
        const body = await readJson(req);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        if (!id.web) throw new YError('WEB_NOT_ALLOWED', `il login web non è concesso a ${id.client}`);
        const secret = scopedSecret(vaultNow, id, body.secret);
        if (secret.kind !== 'web') throw new YError('BAD_REQUEST', 'il segreto non è di tipo web');
        const timeoutMs = timeout(body, 60000, 180000);
        // bonifico lo storage state coi soli valori di questo segreto: redigere con quelli
        // di tutti i segreti potrebbe rompere una sessione legittima per collisione
        const redactSecret = makeRedactor(secretValues(secretName, secret));
        try {
          const out = await runLogin({ secret, home, timeoutMs, kind: engine, redact: redactSecret });
          audit({ secret: secretName, action, target: secret.origin, result: 'ok' });
          return json(res, 200, { secret: secretName, ...out });
        } catch (e) {
          audit({ secret: secretName, action, target: secret.origin, result: 'error', errorCode: e?.code ?? 'INTERNAL' });
          throw e;
        }
      }

      throw new YError('NOT_FOUND', `rotta non disponibile: ${req.method} ${path}`);
    } catch (e) {
      const err = new YError(e?.code ?? 'INTERNAL', redact(e?.message ?? String(e)), e?.details);
      const result = err.code === 'APPROVAL_REQUIRED' ? 'approval_required' : err.code === 'APPROVAL_DENIED' ? 'denied' : 'error';
      audit({ secret: secretName, action, result, errorCode: err.code, digest: err.details?.digest });
      sendError(res, err);
    }
  };

  const server = http.createServer(handler);
  const servers = [];
  if (tcp) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    servers.push(server);
  }
  let seenSocket = null;
  if (socketPath) {
    if (existsSync(socketPath)) unlinkSync(socketPath);
    const sock = http.createServer(handler);
    await new Promise((resolve, reject) => {
      sock.once('error', reject);
      sock.listen(socketPath, resolve);
    });
    chmodSync(socketPath, 0o600);
    seenSocket = socketPath;
    servers.push(sock);
  }

  const addr = tcp ? server.address() : null;
  return {
    port: addr ? addr.port : null,
    socketPath: seenSocket,
    engine,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      if (seenSocket && existsSync(seenSocket)) unlinkSync(seenSocket);
    },
  };
}
