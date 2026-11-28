import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { YError } from '../errors.mjs';
import { home as defaultHome } from '../vault.mjs';

/** Release ufficiale fissata: versione + sha256 per piattaforma (variante senza stealth). */
export const OBSCURA = {
  version: '0.2.7',
  baseUrl: 'https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.7',
  assets: {
    'linux-x64': { file: 'obscura-x86_64-linux.tar.gz', sha256: '11b53d27cd743e00e196e216920e7f3f794cf378e3f1792b8d25d3beabaf9cad' },
    'linux-arm64': { file: 'obscura-aarch64-linux.tar.gz', sha256: '4ee0aeeb38fa8bb2cb004ba104abe1c79f1bdfd02f51672c694e8234a5ae0e5c' },
    'darwin-x64': { file: 'obscura-x86_64-macos.tar.gz', sha256: 'c47383e5b5551e09d2055ee7bdcce788af409fb4394e39bdaf179734df18e829' },
    'darwin-arm64': { file: 'obscura-aarch64-macos.tar.gz', sha256: 'fc7e73f23058f18d6d5be983d83b24ba374d12167677657a307a9476c0f5a7c1' },
  },
};

export function platformKey() {
  return `${process.platform}-${process.arch}`;
}

export function engineKind() {
  return process.env.YSECRET_BROWSER === 'chromium' ? 'chromium' : 'obscura';
}

function isExecutable(p) {
  try {
    return statSync(p).isFile() && (statSync(p).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function resolveObscura(h = defaultHome()) {
  const explicit = process.env.YSECRET_OBSCURA_PATH;
  if (explicit) {
    if (isExecutable(explicit)) return explicit;
    throw new YError('ENGINE_UNAVAILABLE', `YSECRET_OBSCURA_PATH non è un eseguibile: ${explicit}`);
  }
  const local = join(h, 'engines', `obscura-${OBSCURA.version}`, 'obscura');
  if (isExecutable(local)) return local;
  throw new YError(
    'ENGINE_UNAVAILABLE',
    `motore obscura ${OBSCURA.version} non installato: esegui "node scripts/install-obscura.mjs" oppure imposta YSECRET_OBSCURA_PATH`,
  );
}

export function resolveChromium() {
  const explicit = process.env.YSECRET_CHROMIUM_PATH;
  if (explicit) {
    if (isExecutable(explicit)) return explicit;
    throw new YError('ENGINE_UNAVAILABLE', `YSECRET_CHROMIUM_PATH non è un eseguibile: ${explicit}`);
  }
  for (const base of ['/opt/ms-playwright', join(process.env.HOME || '', '.cache', 'ms-playwright')]) {
    if (!existsSync(base)) continue;
    for (const dir of readdirSync(base).filter((d) => d.startsWith('chromium-')).sort().reverse()) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const p = join(base, dir, rel);
        if (isExecutable(p)) return p;
      }
    }
  }
  throw new YError('ENGINE_UNAVAILABLE', 'Chromium non trovato: imposta YSECRET_CHROMIUM_PATH');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForEndpoint(port, child, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr = (stderr + d.toString()).slice(-2000);
  });
  child.on('exit', (code) => {
    stderr += `\n[engine exited with ${code}]`;
  });
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) {
        const info = await r.json();
        if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl;
      }
    } catch {}
    if (child.exitCode !== null) {
      throw new YError('ENGINE_UNAVAILABLE', `il motore è terminato subito: ${stderr.trim().slice(-500)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new YError('ENGINE_UNAVAILABLE', `il motore non ha esposto CDP entro ${timeoutMs}ms: ${stderr.trim().slice(-500)}`);
}

/**
 * Avvia il motore headless come processo figlio su porta loopback effimera.
 * Stealth/antidetect mai attivato: nessun flag --stealth.
 */
export async function startEngine({ kind = engineKind(), home: h = defaultHome(), allowPrivateNetwork = false } = {}) {
  const port = await freePort();
  let cmd;
  let args;
  let tempProfile = null;
  if (kind === 'obscura') {
    cmd = resolveObscura(h);
    args = ['serve', '--port', String(port)];
    if (allowPrivateNetwork) args.push('--allow-private-network'); // serve solo per host interni/loopback registrati
  } else {
    cmd = resolveChromium();
    tempProfile = mkdtempSync(join(tmpdir(), 'ysecret-browser-'));
    args = [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${tempProfile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-background-networking',
      'about:blank',
    ];
  }
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([new Promise((r) => child.once('exit', r)), new Promise((r) => setTimeout(r, 3000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
    if (tempProfile) rmSync(tempProfile, { recursive: true, force: true });
  };
  try {
    const wsUrl = await waitForEndpoint(port, child);
    return { kind, wsUrl, port, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
