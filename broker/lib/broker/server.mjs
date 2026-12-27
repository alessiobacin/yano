import http from 'node:http';
import https from 'node:https';
import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { YError } from '../errors.mjs';
import { appendAudit, readAudit } from '../audit.mjs';
import { makeRedactor, redactDeep } from '../redact.mjs';
import { secretValues } from '../model.mjs';
import { loadVault, vaultStamp, home as defaultHome } from '../vault.mjs';
import { bearer, json, readJson, readRaw, sendError } from '../proto.mjs';
import { canUse, scopedSecret } from './auth.mjs';
import { authenticate } from './policy.mjs';
import { classify, classifyHttp, dbReadOnly, digest, httpCommand } from '../../../src/classify.mjs';
import { armFirewall, assess, guardDelicate, makeBackups, FIREWALL_GRACE_SEC } from './managed.mjs';
import { FACTS_SCRIPT, parseFacts } from './facts.mjs';
import { REV } from '../../../src/rev.mjs';
import { consumeApproval, peekApproval } from './approvals.mjs';
import { commandFromArgv, identityOf, openSession, runSsh, sudoCommand } from './ssh.mjs';
import { observeDeploy, planDeploy, sudoCommandsFrom } from './deploy.mjs';
import { runLogin } from './web.mjs';
import { engineKind } from './engine.mjs';
import { callHttp } from './http.mjs';
import { classifyDbBody, dbCommand, defaultConnect, runDb, validateDb } from './db.mjs';
import { McpProxy, runProgram, useOf } from './program.mjs';
import { callMcpHttp } from './mcphttp.mjs';
import { checkRpc, filterToolsList } from './androidmcp.mjs';
import { makeRateLimiter } from './ratelimit.mjs';
import { createSmsStore, handleSmsHook } from '../mfa/sms.mjs';
import { assertTailnetBind } from '../mfa/tailnet.mjs';
import { appConfig, defaultDeps, preflight, readState, runPromote, runRollback, runStaging, statusOf } from './release.mjs';

export const VERSION = '0.1.0';

function targetOf(s) {
  if (s.kind === 'ssh') return { host: s.host, port: s.port, user: s.deploy?.user ?? s.user };
  if (s.kind === 'web' || s.kind === 'api') return { origin: s.origin };
  if (s.kind === 'storage') return { share: s.share };
  if (s.kind === 'db') return { engine: s.engine, host: s.host, port: s.port, database: s.database };
  // di un seed TOTP escono solo i metadati: il seed non compare mai
  if (s.kind === 'totp') return { issuer: s.issuer ?? null, account: s.account ?? null, digits: s.digits, period: s.period };
  return {};
}

// Un generic custodito ma senza modo d'uso non è usabile dagli agenti.
const usable = (s) => s.kind !== 'generic' || !!s.use;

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
 * TLS del listener dei webhook: obbligatorio col bind, rifiutato senza. Nessuna verifica disattivata.
 * Con bind configurato e certificato mancante l'avvio fallisce (fail-closed).
 */
export function hooksTls({ address, cert, key }) {
  if (!address) {
    if (cert || key) throw new YError('BAD_REQUEST', 'certificato/chiave TLS senza YSECRET_HOOKS_BIND: configurazione non valida');
    return null;
  }
  if (!cert || !key) throw new YError('BAD_REQUEST', 'il webhook SMS richiede HTTPS: servono YSECRET_HOOKS_TLS_CERT e YSECRET_HOOKS_TLS_KEY');
  try {
    return { cert: readFileSync(cert), key: readFileSync(key) };
  } catch (e) {
    throw new YError('BAD_REQUEST', `certificato o chiave TLS non leggibili: ${e.message}`);
  }
}

/** Fabbrica del listener HTTPS dei webhook: provabile su loopback isolato, senza guard Tailscale. */
export async function startHooksListener({ bind, port, tls, handler }) {
  const server = https.createServer(tls, handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, bind, resolve);
  });
  return server;
}

/**
 * Broker: unico detentore della cassaforte. Nessuna rotta amministrativa.
 * Due trasporti (socket Unix e 127.0.0.1) sullo stesso handler, più il listener dei webhook SMS
 * che sta solo sulla tailnet.
 */
export async function startBroker({
  home = defaultHome(),
  controlDir = process.env.YSECRET_CONTROL || home,
  passphrase,
  port = 3200,
  socketPath = join(home, 'broker.sock'),
  tcp = true,
  engine = engineKind(),
  connect = defaultConnect(),
  lookup,
  hooksBind = process.env.YSECRET_HOOKS_BIND,
  hooksPort = Number(process.env.YSECRET_HOOKS_PORT || 3201),
  hooksTlsCert = process.env.YSECRET_HOOKS_TLS_CERT,
  hooksTlsKey = process.env.YSECRET_HOOKS_TLS_KEY,
  allowLoopbackHooks = false, // solo per i test: il guard Tailscale resta davanti al wiring vero
  login = runLogin,
  mfaDeps = {},
  firewallGraceSec = FIREWALL_GRACE_SEC,
  // Rilascio (contratto t67): i test iniettano le loro dipendenze, nessun ssh vero.
  appsFile = join(dirname(controlDir), 'apps.json'),
  release = null,
} = {}) {
  let vault = loadVault(home, passphrase);
  // un bind fuori dalla tailnet va rifiutato prima di aprire qualunque listener
  const hooksAddr = assertTailnetBind(hooksBind, { allowAny: allowLoopbackHooks });
  const hooksCrypto = hooksTls({ address: hooksAddr, cert: hooksTlsCert, key: hooksTlsKey });
  let stamp = vaultStamp(home);
  const startedAt = Date.now();
  const limiter = makeRateLimiter();
  // un codice SMS vive solo qui, in memoria: chi ha il processo ha già la cassaforte
  const smsStore = createSmsStore();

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

  // Ponte MCP: un processo per segreto, avviato dal broker col valore nel suo ambiente.
  const mcp = new McpProxy({
    home,
    redact: (s) => makeRedactor(Object.entries(current().secrets).flatMap(([n, x]) => secretValues(n, x)))(s),
    onLine: (line) => appendAudit({ ts: new Date().toISOString(), action: 'mcp', client: 'broker', result: 'output', line }, home),
  });

  const backups = makeBackups({ home });

  const releaseDeps = release ?? defaultDeps({ secretOf: (n) => current().secrets?.[n], home, connect });
  // La destinazione del DB di production serve alla terza sonda dell'egress (contratto t67, D).
  const dbTarget = release?.dbTarget ?? ((name) => {
    const s = current().secrets?.[name];
    return s?.host && s?.port ? { host: s.host, port: s.port } : null;
  });
  const httpGet = release?.httpGet ?? (async (url) => {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    return { status: r.status, json: await r.json().catch(() => null) };
  });

  const handler = async (req, res, opts = {}) => {
    const vaultNow = current();
    const redact = makeRedactor(Object.entries(vaultNow.secrets).flatMap(([n, s]) => secretValues(n, s)));
    let client = 'unknown';
    let team;
    let agent;
    let secretName;
    let task;
    let action;
    let approved;
    let logged; // il comando, registrato solo per i server in gestione completa
    let audited = false;
    const audit = (fields) => {
      if (audited) return;
      audited = true;
      const entry = { ts: new Date().toISOString(), client, team, agent, task, ...(logged ? { command: logged } : {}), ...fields };
      for (const [k, v] of Object.entries(entry)) if (typeof v === 'string') entry[k] = redact(v);
      appendAudit(
        Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)),
        home,
      );
    };

    // Classificazione e approvazione: le applica il broker, non l'agente.
    const gate = (secret, command, risk = classify(command)) => {
      const { level, why } = risk;
      if (level === 'safe') return;
      const key = digest(secretName, command);
      const verdict = consumeApproval({ home: controlDir, secret: secretName, command, agent: agent ?? null });
      if (verdict === 'ok') {
        approved = key;
        return;
      }
      if (verdict === 'denied') throw new YError('APPROVAL_DENIED', `l'utente non autorizza questo comando su ${secretName}: ${why}`, { digest: key, secret: secretName, reason: level });
      throw new YError('APPROVAL_REQUIRED', `comando fermato, serve l'autorizzazione di chi ha chiesto il lavoro: ${why}`, { digest: key, secret: secretName, reason: level });
    };

    // Server in gestione completa: tutto passa, tranne ciò che è delicato (backup, poi il sì) e il
    // firewall, che passa con il ripristino automatico. Restituisce come eseguire il comando.
    const managedGate = async (secret, command, timeoutMs) => {
      logged = command.slice(0, 2000);
      const risk = await assess({ secret, home, command });
      if (risk.level === 'delicate') {
        const key = digest(secretName, command);
        const q = { home: controlDir, secret: secretName, command, agent: agent ?? null };
        await guardDelicate({ backups, name: secretName, secret, key, risk, decision: peekApproval(q), consume: () => { if (consumeApproval(q) !== 'ok') throw new YError('APPROVAL_REQUIRED', risk.why, { digest: key, secret: secretName }); } });
        approved = key;
      }
      if (!risk.firewall) return (run) => run;
      const net = await armFirewall({ secret, home, windowSec: Math.ceil(timeoutMs / 1000) + firewallGraceSec });
      return (run) => async (cb) => {
        let kept = false;
        try {
          return await run(cb);
        } finally {
          kept = await net.confirm();
          cb.onStderr(kept
            ? 'yano: the server still answers, the firewall change is kept\n'
            : `yano: the server stopped answering: the previous firewall rules come back within ${net.windowSec} s\n`);
        }
      };
    };

    // Limite di frequenza: vale anche per le rotte che avviano lavoro costoso (browser, IMAP, ssh).
    const limit = (name, secret) => {
      const rate = limiter.take(`${name}\u0000${client}`, secret.rate ?? { max: 60, windowSec: 60 });
      if (rate.ok) return;
      res.setHeader('retry-after', String(rate.retryAfterSec));
      throw new YError('RATE_LIMITED', `troppe richieste: riprova fra ${rate.retryAfterSec} s`, { retryAfterSec: rate.retryAfterSec });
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

      // Webhook del gateway SMS: autenticato dalla firma HMAC, non dal token dell'agente.
      // Vive solo sul listener tailnet: su loopback e socket unix la rotta non esiste.
      const hook = /^\/v1\/hooks\/sms\/([^/]+)$/.exec(path);
      if (hook && opts.hooks) {
        action = 'mfa-hook';
        client = 'gateway';
        secretName = decodeURIComponent(hook[1]);
        if (req.method !== 'POST') throw new YError('METHOD_NOT_ALLOWED', `il webhook SMS accetta solo POST: ${req.method}`);
        const raw = (await readRaw(req, 64 * 1024)).toString('utf8');
        try {
          const out = handleSmsHook({ service: secretName, raw, headers: req.headers, secrets: vaultNow.secrets, store: smsStore });
          // nessun valore: solo che il webhook è stato accettato
          audit({ secret: secretName, action, mfa: 'sms', result: 'ok' });
          return json(res, 200, out);
        } catch (e) {
          // un webhook rifiutato si registra senza corpo e senza dettagli
          audit({ secret: secretName, action, mfa: 'sms', result: 'error', errorCode: e?.code ?? 'INTERNAL' });
          throw e;
        }
      }

      // Sui listener dell'agente (loopback e socket unix) la rotta del webhook non esiste proprio.
      if (/^\/v1\/hooks\/sms\/[^/]+$/.test(path) && !opts.hooks) throw new YError('NOT_FOUND', `rotta non disponibile: ${req.method} ${path}`);

      const token = bearer(req);
      // Identità solo dalla policy: la coppia team/agente è attestata dal token. I token v1 della
      // cassaforte (per team) non autenticano più: nessun permesso ereditato dal team.
      const id = authenticate({ home: controlDir, token });
      if (!id) throw new YError('UNAUTHORIZED', 'token assente o non valido');
      client = id.client;
      team = id.team ?? undefined;
      agent = id.agent ?? undefined;

      if (req.method === 'GET' && path === '/v1/health') {
        return json(res, 200, { ok: true, version: VERSION, rev: REV, engine, uptimeSec: Math.round((Date.now() - startedAt) / 1000), policy: true, vault: true });
      }

      if (req.method === 'GET' && path === '/v1/secrets') {
        const secrets = Object.entries(vaultNow.secrets)
          .filter(([n, s]) => canUse(id, n, s))
          .map(([name, s]) => ({ name, kind: s.kind, target: targetOf(s), lastUsedAt: lastUsed(home, name), usable: usable(s), use: s.kind === 'generic' ? (s.use ? { mode: s.use.mode } : null) : null }));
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
        limit(secretName, secret);
        const wrap = secret.management === 'full' ? await managedGate(secret, command, timeoutMs) : (gate(secret, command), (run) => run);
        // sudo si valida prima di aprire il canale: senza configurazione nessuna connessione
        sudoCommand(command, identityOf(secret, 'deploy'));
        return await runStream({ secret, target, timeoutMs, invoke: wrap((cb) => runSsh({ secret, command, home, timeoutMs, ...cb })) });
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
        limit(secretName, secret);
        const wrap = secret.management === 'full' ? await managedGate(secret, command, timeoutMs) : (gate(secret, command), (run) => run);
        sudoCommand(command, identityOf(secret, 'deploy'));
        return await runStream({ secret, target, timeoutMs, invoke: wrap((cb) => runSsh({ secret, command, home, timeoutMs, ...cb })) });
      }

      // Capacità di un server, in sola lettura: nessuna rotta amministrativa, nessuna scrittura.
      // Lo stato di un server per il controllo automatico: comando fisso, sola lettura, solo l'host.
      // Si registra solo quando fallisce: un controllo ogni pochi minuti riempirebbe il registro.
      if (req.method === 'POST' && path === '/v1/health') {
        action = 'health';
        const body = await readJson(req);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        if (id.kind !== 'host') throw new YError('FORBIDDEN', 'il controllo dei server è del motore');
        const secret = scopedSecret(vaultNow, id, body.secret);
        if (secret.kind !== 'ssh' || secret.management !== 'full') throw new YError('BAD_REQUEST', 'il controllo vale per i server in gestione completa');
        const session = await openSession({ secret, home, as: 'deploy', timeoutMs: 60000 });
        try {
          const r = await session.run('sudo -n bash -s', { stdin: FACTS_SCRIPT });
          const facts = parseFacts(r.stdout);
          if (!facts.complete) throw new YError('SSH_FAILED', `controllo incompleto: ${redact(r.stderr).trim().slice(0, 200)}`);
          return json(res, 200, { name: secretName, facts });
        } finally {
          session.close();
        }
      }

      if (req.method === 'POST' && path === '/v1/check') {
        action = 'check';
        const body = await readJson(req);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        const timeoutMs = timeout(body, 30000, 120000);
        const secret = scopedSecret(vaultNow, id, body.secret);
        if (secret.kind !== 'ssh' && secret.kind !== 'web') throw new YError('BAD_REQUEST', 'il segreto non è di tipo ssh o web');
        limit(secretName, secret);
        const checkedAt = new Date().toISOString();
        const target = targetOf(secret);
        if (secret.kind === 'web') {
          audit({ secret: secretName, action, target: secret.origin, result: 'ok' });
          return json(res, 200, { name: secretName, kind: 'web', target: { origin: secret.origin }, ok: true, reason: null, checkedAt });
        }
        const failure = (why) => `${secretName}: ${why} — yano server check ${secretName}`;
        const profile = { user: secret.deploy?.user ?? 'deploy', appDir: secret.deploy?.appDir ?? '/var/www', docker: secret.deploy?.docker ?? false, full: secret.management === 'full' };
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
          ? planDeploy(observed, { user: secret.deploy?.user ?? 'deploy', appDir: secret.deploy?.appDir ?? '/var/www', docker: !!secret.deploy?.docker, publicKey: secret.deploy?.publicKey, full: profile.full })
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
        // ogni login avvia un browser e legge la posta: il limite vale anche qui
        limit(secretName, secret);
        // bonifico lo storage state coi soli valori di questo segreto: redigere con quelli
        // di tutti i segreti potrebbe rompere una sessione legittima per collisione
        const redactSecret = makeRedactor(secretValues(secretName, secret));
        try {
          const out = await login({ secret, home, timeoutMs, kind: engine, redact: redactSecret, mfa: { secretName, secrets: vaultNow.secrets, store: smsStore, deps: mfaDeps, lookup } });
          // il metodo usato resta un metadato del registro: la risposta non cambia (contratto v2)
          const { mfa: usedMfa, ...loginOut } = out;
          audit({ secret: secretName, action, target: secret.origin, result: 'ok', mfa: usedMfa ?? undefined });
          return json(res, 200, { secret: secretName, ...loginOut });
        } catch (e) {
          audit({ secret: secretName, action, target: secret.origin, result: 'error', errorCode: e?.code ?? 'INTERNAL', mfa: secret.mfa?.method });
          throw e;
        }
      }

      // --- Segreti usati dal broker per conto dell'agente (v16) ---
      if (req.method === 'POST' && path === '/v1/http') {
        action = 'http';
        const body = await readJson(req, 320 * 1024);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        const secret = scopedSecret(vaultNow, id, body.secret);
        if (secret.kind === 'generic') useOf(secret);
        if (secret.kind !== 'api') throw new YError('BAD_REQUEST', 'il segreto non è di tipo api');
        // un segreto MCP ristretto si usa solo dalla sua rotta, altrimenti il filtro dei tool si aggira
        if (secret.mcp) throw new YError('USAGE_UNDECLARED', 'questo segreto è dichiarato per MCP HTTP: usa /v1/mcp-http/<nome>');
        if (!secret.origin) throw new YError('USAGE_UNDECLARED', 'il segreto non ha un origine dichiarata');
        const method = String(body.method ?? 'GET').toUpperCase();
        // l'autorizzazione lega metodo, percorso, query, header e corpo: il digest non copre solo il path
        const command = httpCommand({ method, path: String(body.path ?? ''), query: body.query ?? {}, headers: body.headers ?? {}, body: body.body, bodyBase64: body.bodyBase64 });
        gate(secret, command, classifyHttp(method, body.path));
        const rate = limiter.take(`${secretName}\u0000${client}`, secret.rate);
        if (!rate.ok) {
          res.setHeader('retry-after', String(rate.retryAfterSec));
          throw new YError('RATE_LIMITED', `troppe richieste: riprova fra ${rate.retryAfterSec} s`, { retryAfterSec: rate.retryAfterSec });
        }
        const out = await callHttp({ secret, body, redact, values: secretValues(secretName, secret), lookup });
        audit({ secret: secretName, action, method, path: String(body.path ?? '').split('?')[0], status: out.status, result: 'ok', digest: approved });
        return json(res, 200, { ...out, rateRemaining: rate.remaining });
      }

      if (req.method === 'POST' && path === '/v1/db') {
        action = 'db';
        const body = await readJson(req, 128 * 1024);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        const secret = scopedSecret(vaultNow, id, body.secret);
        if (secret.kind === 'generic') useOf(secret);
        if (secret.kind !== 'db') throw new YError('BAD_REQUEST', 'il segreto non è di tipo db');
        const reqDb = validateDb(body, secret);
        // readOnly: allowlist delle operazioni di lettura, non una blocklist da inseguire
        if (secret.readOnly) {
          const allowed = dbReadOnly(body);
          if (!allowed.ok) throw new YError('READ_ONLY', `questo segreto è in sola lettura: ${allowed.why}`);
        }
        const verdict = classifyDbBody(body);
        gate(secret, dbCommand(body), verdict);
        const rate = limiter.take(`${secretName}\u0000${client}`, secret.rate ?? { max: 60, windowSec: 60 });
        if (!rate.ok) {
          res.setHeader('retry-after', String(rate.retryAfterSec));
          throw new YError('RATE_LIMITED', `troppe richieste: riprova fra ${rate.retryAfterSec} s`, { retryAfterSec: rate.retryAfterSec });
        }
        const out = await runDb({ secret, req: reqDb, connect });
        audit({ secret: secretName, action, method: body.op, result: 'ok', digest: approved });
        return json(res, 200, redactDeep(redact, out));
      }

      if (req.method === 'POST' && path === '/v1/program') {
        action = 'program';
        const body = await readJson(req, 128 * 1024);
        secretName = typeof body.secret === 'string' ? body.secret : undefined;
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        const secret = scopedSecret(vaultNow, id, body.secret);
        const use = useOf(secret);
        if (use.mode !== 'exec') throw new YError('BAD_REQUEST', 'questo segreto è dichiarato per l uso mcp: usa /v1/mcp/<nome>');
        const rate = limiter.take(`${secretName}\u0000${client}`, secret.rate ?? { max: 60, windowSec: 60 });
        if (!rate.ok) {
          res.setHeader('retry-after', String(rate.retryAfterSec));
          throw new YError('RATE_LIMITED', `troppe richieste: riprova fra ${rate.retryAfterSec} s`, { retryAfterSec: rate.retryAfterSec });
        }
        return await runStream({ secret, target: use.command, timeoutMs: 120000, invoke: (cb) => runProgram({ secret, body, home, ...cb }) });
      }

      const mcpHttpPath = /^\/v1\/mcp-http\/([^/]+)$/.exec(path);
      if (mcpHttpPath) {
        action = 'mcp';
        secretName = decodeURIComponent(mcpHttpPath[1]);
        // Nessun canale server→client: l'upstream non può sollecitare il client.
        if (req.method !== 'POST') throw new YError('METHOD_NOT_ALLOWED', `MCP HTTP accetta solo POST: ${req.method}`);
        const body = await readRaw(req, 1024 * 1024);
        const secret = scopedSecret(vaultNow, id, secretName);
        const rate = limiter.take(`${secretName}\u0000${client}`, secret.rate ?? { max: 60, windowSec: 60 });
        if (!rate.ok) {
          res.setHeader('retry-after', String(rate.retryAfterSec));
          throw new YError('RATE_LIMITED', `troppe richieste: riprova fra ${rate.retryAfterSec} s`, { retryAfterSec: rate.retryAfterSec });
        }
        // elenco chiuso: metodo o tool fuori lista non arrivano al telefono
        const rpc = secret.mcp ? checkRpc(secret, body) : null;
        const out = await callMcpHttp({ secret, headers: req.headers, body, redact, lookup });
        // il client vede solo i tool dichiarati, non quelli che il telefono offre davvero
        if (rpc?.method === 'tools/list') out.body = Buffer.from(filterToolsList(secret, out.body.toString('utf8')));
        audit({ secret: secretName, action, status: out.status, result: 'ok' });
        // 202: notifica accettata, nessun corpo. Il resto torna tal quale all'upstream.
        if (out.status === 202) {
          res.writeHead(202, { 'cache-control': 'no-store' });
          return res.end();
        }
        const headers = { 'cache-control': 'no-store' };
        if (out.contentType) headers['content-type'] = out.contentType;
        if (out.sessionId) headers['mcp-session-id'] = out.sessionId;
        res.writeHead(out.status, headers);
        return res.end(out.body);
      }

      const mcpPath = /^\/v1\/mcp\/([^/]+)$/.exec(path);
      if (req.method === 'POST' && mcpPath) {
        action = 'mcp';
        secretName = decodeURIComponent(mcpPath[1]);
        const body = await readJson(req, 1024 * 1024);
        const secret = scopedSecret(vaultNow, id, secretName);
        const use = useOf(secret);
        if (use.mode !== 'mcp') throw new YError('USAGE_UNDECLARED', 'questo segreto è dichiarato per l uso exec: usa /v1/program');
        const rate = limiter.take(`${secretName}\u0000${client}`, secret.rate ?? { max: 60, windowSec: 60 });
        if (!rate.ok) {
          res.setHeader('retry-after', String(rate.retryAfterSec));
          throw new YError('RATE_LIMITED', `troppe richieste: riprova fra ${rate.retryAfterSec} s`, { retryAfterSec: rate.retryAfterSec });
        }
        const out = await mcp.call(secretName, secret, body);
        audit({ secret: secretName, action, result: 'ok' });
        if (out.notification) {
          res.writeHead(202, { 'cache-control': 'no-store' });
          return res.end();
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(out.reply);
      }


      // --- Rilasci (contratto t67, D): host-only, mai un agente. ---
      const releasePath = /^\/v1\/release\/(preflight|staging|promote|rollback|status)$/.exec(path);
      if (req.method === 'POST' && releasePath) {
        action = 'release';
        // Nessun token di team, nessun orchestratore: il rilascio lo comanda solo il Mac.
        if (id.kind !== 'host') throw new YError('HOST_ONLY', 'le rotte di rilascio sono solo del Mac');
        const body = await readJson(req);
        task = typeof body.taskId === 'string' ? body.taskId.slice(0, 40) : undefined;
        const name = typeof body.app === 'string' ? body.app : '';
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new YError('BAD_REQUEST', 'app non valida');
        const app = appConfig({ appsFile, name });
        const phase = releasePath[1];
        const deps = { remote: releaseDeps.remote, db: releaseDeps.db, httpGet, dbTarget };
        let out;
        if (phase === 'preflight') {
          out = await preflight({ ...deps, app: { ...app, nameHint: name }, state: readState(controlDir, name), name });
        } else if (phase === 'staging') {
          out = await runStaging({ ...deps, controlDir, app, name, commit: body.commit, taskId: body.taskId });
        } else if (phase === 'promote') {
          out = await runPromote({ ...deps, controlDir, app, name, commit: body.commit, digest: body.digest, taskId: body.taskId });
        } else if (phase === 'rollback') {
          out = await runRollback({ ...deps, controlDir, app, name, to: body.to });
        } else {
          out = statusOf({ state: readState(controlDir, name), app, name });
        }
        audit({ action, phase, result: 'ok' });
        return json(res, 200, out);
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

  // Listener dei webhook: solo tailnet, verificato qui, e solo HTTPS (il gateway lo pretende).
  // Assente = hook disabilitato.
  let hooksServer = null;
  if (hooksAddr) {
    hooksServer = await startHooksListener({
      bind: hooksAddr,
      port: hooksPort,
      tls: hooksCrypto,
      handler: async (req, res) => {
        const path = new URL(req.url, 'http://broker').pathname;
        if (!/^\/v1\/hooks\/sms\/[^/]+$/.test(path)) return sendError(res, new YError('NOT_FOUND', `rotta non disponibile: ${req.method} ${path}`));
        return handler(req, res, { hooks: true });
      },
    });
    servers.push(hooksServer);
  }

  const addr = tcp ? server.address() : null;
  return {
    port: addr ? addr.port : null,
    hooksPort: hooksServer ? hooksServer.address().port : null,
    socketPath: seenSocket,
    engine,
    close: async () => {
      mcp.close();
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      if (seenSocket && existsSync(seenSocket)) unlinkSync(seenSocket);
    },
  };
}
