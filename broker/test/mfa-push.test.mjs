import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSecret } from '../lib/model.mjs';
import { awaitPushApproval } from '../lib/mfa/push.mjs';
import { startFakeMcp } from './helpers/fakemcp.mjs';

const API_KEY = ['k', 'mcp', 'android', '0001'].join('-');
const APP = 'com.banca.app';
const TEXT = 'Conferma accesso';

// il segreto api che descrive l'endpoint dell'MCP: credenziale del broker, non dell'agente
function apiSecret(origin) {
  return normalizeSecret('ANDROID_MCP', {
    kind: 'api',
    origin,
    auth: { type: 'header', name: 'Authorization', scheme: 'Bearer' },
    key: API_KEY,
    allow: { methods: ['POST'], paths: ['/mcp'] },
    allowPrivate: true,
  });
}

const cfgOf = (over = {}) => normalizeSecret('BANCA', {
  kind: 'web',
  origin: 'https://app.test',
  loginUrl: 'https://app.test/login',
  fields: { user: '#u', pass: '#p', submit: '#s' },
  username: 'u',
  password: 'p',
  mfa: { method: 'push', push: { mcp: 'ANDROID_MCP', app: APP, textPattern: TEXT, timeoutSec: 5, clockSkewSec: 60, ...over } },
}).mfa.push;

test('push: telefono collegato, notifica in allowlist approvata una volta sola', async () => {
  const mcp = await startFakeMcp();
  try {
    const out = await awaitPushApproval({ cfg: cfgOf(), secret: apiSecret(mcp.origin), submittedAt: Date.now() });
    assert.deepEqual(out, { method: 'push' });
    assert.deepEqual(mcp.approvals, ['n-1']);
    const waits = mcp.calls.filter((c) => c.name === 'wait_notification');
    assert.equal(waits.length, 1);
    assert.equal(waits[0].args.app, APP);
    assert.equal(waits[0].args.text, TEXT);
    // notBefore = submitAt - clockSkewSec: assorbe lo sfasamento del telefono
    assert.ok(Date.parse(waits[0].args.notBefore) < Date.now() - 55_000);
  } finally {
    await mcp.close();
  }
});

test('push: telefono assente → 424 MFA_UNAVAILABLE, nessuna approvazione', async () => {
  const mcp = await startFakeMcp({ connected: false });
  try {
    await assert.rejects(awaitPushApproval({ cfg: cfgOf(), secret: apiSecret(mcp.origin), submittedAt: Date.now() }), (e) => e.code === 'MFA_UNAVAILABLE' && e.status === 424);
    assert.deepEqual(mcp.approvals, []);
  } finally {
    await mcp.close();
  }
});

test('push: rifiuto dell utente → 403 MFA_APPROVAL_DENIED', async () => {
  const mcp = await startFakeMcp({ approval: 'denied' });
  try {
    await assert.rejects(awaitPushApproval({ cfg: cfgOf(), secret: apiSecret(mcp.origin), submittedAt: Date.now() }), (e) => e.code === 'MFA_APPROVAL_DENIED' && e.status === 403);
  } finally {
    await mcp.close();
  }
});

test('push: notifica di un altra app o con altro testo non viene approvata → 504 TIMEOUT', async () => {
  for (const notification of [
    { notificationId: 'x', app: 'com.altra.app', text: `${TEXT} a Banca`, postedAt: new Date().toISOString() },
    { notificationId: 'x', app: APP, text: 'Tutto altro testo', postedAt: new Date().toISOString() },
    // notifica vecchia: prima di notBefore
    { notificationId: 'x', app: APP, text: TEXT, postedAt: new Date(Date.now() - 3600_000).toISOString() },
  ]) {
    const mcp = await startFakeMcp({ notification });
    try {
      await assert.rejects(awaitPushApproval({ cfg: cfgOf(), secret: apiSecret(mcp.origin), submittedAt: Date.now(), timeoutMs: 1500 }), (e) => e.code === 'TIMEOUT' && e.status === 504);
      assert.deepEqual(mcp.approvals, []);
    } finally {
      await mcp.close();
    }
  }
});

test('push: MCP lontano dai tool richiesti o irraggiungibile → 424', async () => {
  const partial = await startFakeMcp({ tools: ['get_device_status'] });
  try {
    await assert.rejects(awaitPushApproval({ cfg: cfgOf(), secret: apiSecret(partial.origin), submittedAt: Date.now() }), (e) => e.code === 'MFA_UNAVAILABLE');
  } finally {
    await partial.close();
  }
  const dead = apiSecret('http://127.0.0.1:9');
  await assert.rejects(awaitPushApproval({ cfg: cfgOf(), secret: dead, submittedAt: Date.now(), timeoutMs: 1500 }), (e) => e.code === 'MFA_UNAVAILABLE');
});

test('push: segreto MCP senza la forma attesa (non api, o più percorsi) → 424, fail-closed', async () => {
  const mcp = await startFakeMcp();
  try {
    const notApi = normalizeSecret('ANDROID_MCP', { kind: 'generic', value: 'x' });
    await assert.rejects(awaitPushApproval({ cfg: cfgOf(), secret: notApi, submittedAt: Date.now() }), (e) => e.code === 'MFA_UNAVAILABLE');
    const twoPaths = normalizeSecret('ANDROID_MCP', { kind: 'api', origin: mcp.origin, auth: { type: 'header', name: 'X' }, key: API_KEY, allow: { methods: ['POST'], paths: ['/mcp', '/altro'] }, allowPrivate: true });
    await assert.rejects(awaitPushApproval({ cfg: cfgOf(), secret: twoPaths, submittedAt: Date.now() }), (e) => e.code === 'MFA_UNAVAILABLE');
  } finally {
    await mcp.close();
  }
});
