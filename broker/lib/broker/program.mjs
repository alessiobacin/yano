// Programmi che pretendono la variabile: li esegue il broker con il segreto nel loro ambiente.
// L'agente non sceglie comando né ambiente; per MCP il broker fa da ponte JSON-RPC stdio.
import { spawn } from 'node:child_process';
import { YError } from '../errors.mjs';

const MIN_TIMEOUT = 1000;
const MAX_TIMEOUT = 900000;

export function useOf(secret) {
  if (secret.kind !== 'generic') throw new YError('BAD_REQUEST', 'il segreto non è di tipo generic');
  if (!secret.use) throw new YError('USAGE_UNDECLARED', 'il segreto è custodito ma non ha un modo di uso dichiarato (yano vault use)');
  return secret.use;
}

/** Ambiente minimo: solo PATH e la variabile del segreto. */
export function programEnv(secret) {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', [secret.use.env]: secret.value };
}

export function validateArgs(secret, args) {
  if (args === undefined) return [];
  if (!Array.isArray(args) || args.length > 64) throw new YError('BAD_REQUEST', 'args deve essere un elenco di massimo 64 voci');
  for (const a of args) {
    if (typeof a !== 'string' || a === '' || Buffer.byteLength(a) > 4096 || /[\r\n]/.test(a)) throw new YError('BAD_REQUEST', 'argomento non valido');
  }
  const forbidden = args.filter((a) => !secret.use.allowArgs.includes(a));
  if (forbidden.length) throw new YError('FORBIDDEN_ARG', `argomenti non ammessi: ${forbidden.join(' ')}`);
  return args;
}

export function programTimeout(body) {
  if (body.timeoutMs === undefined) return 120000;
  const t = Number(body.timeoutMs);
  if (!Number.isFinite(t) || t < MIN_TIMEOUT || t > MAX_TIMEOUT) throw new YError('BAD_REQUEST', `timeoutMs deve essere tra ${MIN_TIMEOUT} e ${MAX_TIMEOUT}`);
  return t;
}

/** spawn senza shell del solo comando dichiarato; risolve col codice di uscita. */
export function runProgram({ secret, body = {}, args, home, onStdout = () => {}, onStderr = () => {} }) {
  const use = useOf(secret);
  const allArgs = [...use.args, ...validateArgs(secret, args ?? body.args)];
  const timeoutMs = programTimeout(body);
  return new Promise((resolve, reject) => {
    const child = spawn(use.command, allArgs, {
      cwd: use.cwd ?? home,
      env: programEnv(secret),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new YError('TIMEOUT', `il programma non ha finito entro ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => onStdout(d.toString('utf8')));
    child.stderr.on('data', (d) => onStderr(d.toString('utf8')));
    child.on('error', (e) => finish(reject, new YError('UPSTREAM_ERROR', `programma non avviato: ${e.message}`)));
    child.on('close', (code) => finish(resolve, code ?? 1));
  });
}

/**
 * Ponte MCP: un processo per segreto, richieste serializzate, risposte con lo stesso id.
 * Un riavvio dopo una caduta; se ricade subito, UPSTREAM_ERROR.
 */
export class McpProxy {
  constructor({ home, redact = (s) => s, onLine = () => {}, spawn: spawnFn = spawn } = {}) {
    this.home = home;
    this.spawn = spawnFn;
    this.redact = redact;
    this.onLine = onLine;
    this.procs = new Map(); // nome -> { child, pending: Map, buffer, failures }
    this.crashes = new Map(); // nome -> cadute consecutive senza una risposta valida
    this.queue = new Map(); // nome -> coda delle richieste (una per volta)
  }

  start(name, secret) {
    const use = useOf(secret);
    if (use.mode !== 'mcp') throw new YError('USAGE_UNDECLARED', 'il segreto non è dichiarato per l uso mcp');
    const child = this.spawn(use.command, use.args, {
      cwd: use.cwd ?? this.home,
      env: programEnv(secret),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    const st = { child, pending: new Map(), buffer: '' };
    // Un programma morto lascia il suo stdin chiuso: senza questo, una scrittura EPIPE farebbe
    // cadere il broker invece di fermare solo quella richiesta.
    child.stdin.on('error', (e) => this.#fail(name, st, new YError('UPSTREAM_ERROR', `stdin del programma chiuso: ${e.message}`)));
    child.stdout.on('data', (d) => this.#onStdout(name, st, d));
    child.stderr.on('data', (d) => this.onLine(this.redact(d.toString('utf8')).trim()));
    child.on('error', (e) => this.#fail(name, st, new YError('UPSTREAM_ERROR', `programma non avviato: ${e.message}`)));
    child.on('close', () => this.#fail(name, st, new YError('UPSTREAM_ERROR', 'il programma MCP è terminato')));
    this.procs.set(name, st);
    return st;
  }

  #fail(name, st, err) {
    for (const { reject, timer } of st.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    st.pending.clear();
    if (this.procs.get(name) === st) {
      this.procs.delete(name);
      this.crashes.set(name, (this.crashes.get(name) ?? 0) + 1);
    }
  }

  #onStdout(name, st, chunk) {
    st.buffer += chunk.toString('utf8');
    let at;
    while ((at = st.buffer.indexOf('\n')) >= 0) {
      const line = st.buffer.slice(0, at);
      st.buffer = st.buffer.slice(at + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.onLine(this.redact(line).slice(0, 500));
        continue;
      }
      const waiter = message?.id !== undefined ? st.pending.get(message.id) : null;
      if (waiter) {
        clearTimeout(waiter.timer);
        st.pending.delete(message.id);
        this.crashes.set(name, 0); // una risposta valida azzera le cadute
        waiter.resolve(this.redact(line));
      } else {
        this.onLine(this.redact(line).slice(0, 500));
      }
    }
  }

  /** Invia un messaggio. Con id attende la risposta; senza id torna subito (notifica). */
  call(name, secret, message, { timeoutMs = 60000 } = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return Promise.reject(new YError('BAD_REQUEST', 'messaggio JSON-RPC non valido'));
    const prev = this.queue.get(name) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.#callNow(name, secret, message, timeoutMs));
    this.queue.set(name, run.catch(() => {}));
    return run;
  }

  async #callNow(name, secret, message, timeoutMs) {
    if ((this.crashes.get(name) ?? 0) >= 2) throw new YError('UPSTREAM_ERROR', 'il programma MCP si è fermato più volte');
    let st = this.procs.get(name);
    if (!st) st = this.start(name, secret);
    const line = JSON.stringify(message);
    if (message.id === undefined) {
      this.#write(name, st, line);
      return { notification: true };
    }
    if (st.pending.has(message.id)) throw new YError('BAD_REQUEST', 'id già in attesa');
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        st.pending.delete(message.id);
        reject(new YError('TIMEOUT', `il programma MCP non ha risposto entro ${timeoutMs} ms`));
      }, timeoutMs);
      st.pending.set(message.id, { resolve, reject, timer });
      try {
        this.#write(name, st, line);
      } catch (e) {
        clearTimeout(timer);
        st.pending.delete(message.id);
        reject(e);
      }
    });
    return { notification: false, reply };
  }

  #write(name, st, line) {
    try {
      st.child.stdin.write(line + '\n');
    } catch (e) {
      const err = new YError('UPSTREAM_ERROR', `stdin del programma chiuso: ${e.message}`);
      this.#fail(name, st, err);
      throw err;
    }
    if (!this.procs.has(name)) throw new YError('UPSTREAM_ERROR', 'stdin del programma chiuso');
  }

  close() {
    for (const [name, st] of this.procs) {
      try {
        st.child.kill('SIGTERM');
      } catch {}
      this.procs.delete(name);
    }
  }
}
