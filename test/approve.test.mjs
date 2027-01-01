// Comando rischioso: l'agente lo chiede al motore, lo approva chi ha chiesto il lavoro e la decisione
// arriva al broker dei segreti, che è l'unico che esegue sui server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';

test('autorizzazione: solo il comando identico approvato passa, e il broker la riceve', { timeout: 30_000 }, async () => {
  const { Aedes } = await import('aedes');
  const aedes = await Aedes.createBroker();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yano-ok-'));
  process.env.YANO_HOME = path.join(tmp, 'home');
  process.env.YANO_WORK = path.join(tmp, 'work');
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
  const project = path.join(tmp, 'app');
  fs.mkdirSync(project);
  const git = (...a) => execFileSync('git', a, { cwd: project, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('commit', '--allow-empty', '-m', 'init');

  const { startDaemon } = await import('../src/daemon.mjs');
  const { connect, request } = await import('../src/bus.mjs');
  const real = await import('../src/herdr.mjs');
  const vault = await import('../src/vault.mjs');
  const teams = await import('../src/teams.mjs');
  const { loadTeam, teamRuleErrors, teamDir } = await import('../src/config.mjs');
  // Un team di prova, generico, installato fuori dalla repo: il motore non conosce nomi di team.
  const fixture = new URL('./fixtures/team-ops', import.meta.url).pathname;
  teams.importTeam(teams.readSource(fixture)[0], { outside: true });
  assert.ok(teamDir('ops').startsWith(path.join(tmp, 'work')));
  assert.deepEqual(teamRuleErrors(loadTeam('ops')), []);
  // il team lavora in container: qui non si costruiscono immagini, conta il flusso di approvazione
  let n = 0;
  const scripts = [];
  const fake = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: ({ script }) => (scripts.push(script), { tab: `w:${++n}` }), closeTab: () => {}, alert: () => {} };
  const ok = async () => ({ name: 'x', ok: true });
  const health = { checkBroker: ok, checkLlm: ok, checkTeam: async () => [], checkAll: async () => [], report: () => '', startBroker: async () => {} };
  const daemon = startDaemon({ tests: { sandbox: false }, herdr: fake, health, log: () => {}, tickMs: 0, boxed: () => false });
  const client = connect();
  const call = async (msg) => {
    const r = await request(client, msg, 5000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  await new Promise((r) => client.once('connect', r));
  await new Promise((r) => setTimeout(r, 200));

  const task = await call({ op: 'create', title: 'sito giù', team: 'ops', project, requestedBy: 'MCP monitor' });
  assert.equal(scripts.length, 1, 'team su richiesta: parte solo chi ha un incarico');
  // niente più ssh sul Mac: i server si raggiungono dal broker, col token del team
  assert.doesNotMatch(fs.readFileSync(scripts[0], 'utf8'), /YANO_REMOTE|YANO_SSH_USERS/);

  const guard = (command, server = 'web1') => call({ op: 'guard', taskId: task.id, role: 'triage', server, command, why: 'cancella file' });
  await assert.rejects(call({ op: 'approve', taskId: task.id }), /task[\s\S]*has nothing to authorize|a credential is missing:[\s\S]*\(there is nothing to authorize\)/);
  assert.deepEqual(await guard('comando A'), { allowed: false });
  const pending = (await call({ op: 'status', taskId: task.id })).pending;
  assert.equal(pending.label, '[web1] comando A');
  assert.equal(pending.server, 'web1');
  assert.equal(pending.command, 'comando A');

  const live = daemon.tasks.get(task.id);
  await call({ op: 'submit', taskId: task.id, role: 'triage', result: { assignmentId: live.assignments.triage.id, verdict: 'needs_user', summary: 'posso?', models: ['a'] } });
  assert.equal(live.steps.diagnose.status, 'blocked');
  await call({ op: 'approve', taskId: task.id, ok: true, by: 'MCP monitor' });
  assert.equal(live.steps.diagnose.status, 'working');
  assert.deepEqual(await guard('comando A'), { allowed: true, denied: false });
  assert.deepEqual(await guard('comando A', 'web2'), { allowed: false }, 'lo stesso comando su un altro server non è approvato');
  // Una richiesta diversa si mette in coda accanto a quella in attesa, e un «sì» senza numero non vale più.
  assert.deepEqual(await guard('comando A --altro'), { allowed: false });
  const two = await call({ op: 'status', taskId: task.id });
  assert.equal(two.pending.label, '[web2] comando A');
  assert.deepEqual(two.requests.map((r) => r.label), ['[web1] comando A --altro']);
  await assert.rejects(call({ op: 'approve', taskId: task.id, ok: true }), /say which request: yano approve/);
  await call({ op: 'approve', taskId: task.id, request: two.pending.id, ok: false, by: 'MCP monitor' });
  assert.equal((await call({ op: 'status', taskId: task.id })).pending.label, '[web1] comando A --altro', 'la seconda sale al primo posto');
  await call({ op: 'approve', taskId: task.id, ok: true, by: 'MCP monitor' });

  // la decisione sta dove la legge il broker: comando + server, monouso
  const approvals = JSON.parse(fs.readFileSync(path.join(vault.dir, 'approvals.json'), 'utf8')).requests;
  const entry = approvals.find((a) => a.secret === 'web1' && a.command === 'comando A');
  assert.equal(entry.ok, true);
  assert.equal(entry.by, 'MCP monitor');
  assert.equal(entry.taskId, task.id);
  assert.equal(entry.usedAt, null, 'la consuma il broker quando il comando parte davvero');

  await guard('comando B');
  await call({ op: 'approve', taskId: task.id, ok: false, by: 'MCP monitor' });
  assert.deepEqual(await guard('comando B'), { allowed: false, denied: true });
  const denied = JSON.parse(fs.readFileSync(path.join(vault.dir, 'approvals.json'), 'utf8')).requests.find((a) => a.command === 'comando B');
  assert.equal(denied.ok, false);

  // Un comando sul Mac (non su un server) non deve finire nel registro delle approvazioni del broker.
  const local = await call({ op: 'guard', taskId: task.id, role: 'triage', server: 'locale', command: 'rm -rf /tmp/x', why: 'cancella file' });
  assert.deepEqual(local, { allowed: false });
  await call({ op: 'approve', taskId: task.id, ok: true, by: 'MCP monitor' });
  const after = JSON.parse(fs.readFileSync(path.join(vault.dir, 'approvals.json'), 'utf8')).requests;
  assert.equal(after.some((a) => a.secret === 'locale'), false, 'le approvazioni locali non entrano nel broker');

  // Un agente in container può chiedere il permesso al motore, non approvarlo.
  const { TEAM_OPS } = await import('../src/daemon.mjs');
  assert.equal(TEAM_OPS.has('guard'), true);
  assert.equal(TEAM_OPS.has('approve'), false);

  const log = fs.readFileSync((await call({ op: 'status', taskId: task.id })).diary, 'utf8');
  assert.match(log, /approvato da MCP monitor: `\[web1\] comando A`/);
  assert.match(log, /negato da MCP monitor/);

  client.end(true);
  await daemon.stop();
  aedes.close();
  server.close();
});
