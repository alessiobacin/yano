// Esecuzione di comandi senza fermare il loop: `run` restituisce sempre un risultato (anche un'uscita
// diversa da 0 lo è), `runOrThrow` alza con gli stessi campi che i chiamanti leggono da execFileSync.
import { spawn } from "node:child_process";

const MAX = 64 * 1024 * 1024;

export function run(cmd, args, { cwd, env, input, encoding = "utf8", maxBuffer = MAX, timeout, killSignal = "SIGTERM", stdio } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: stdio ?? ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let size = 0;
    let truncated = false;
    let error = null;
    let timer;
    const collect = (sink) => (chunk) => {
      // Oltre il tetto si smette di accumulare: il chiamante sa che l'uscita è incompleta.
      if (truncated || (size += chunk.length) > maxBuffer) {
        truncated = true;
        return;
      }
      sink.push(chunk);
    };
    child.stdout?.on("data", collect(out));
    child.stderr?.on("data", collect(err));
    if (timeout) {
      timer = setTimeout(() => {
        error = Object.assign(new Error(`${cmd}: tempo scaduto dopo ${timeout} ms`), { code: "ETIMEDOUT" });
        child.kill(killSignal ?? "SIGTERM");
      }, timeout);
      timer.unref?.();
    }
    child.on("error", (e) => { error = e; });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      const decode = (chunks) => (encoding === null ? Buffer.concat(chunks) : Buffer.concat(chunks).toString(encoding ?? "utf8"));
      resolve({ status, signal, stdout: decode(out), stderr: decode(err), error, truncated });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

export async function runOrThrow(cmd, args, options) {
  const r = await run(cmd, args, options);
  if (r.error || r.status !== 0) {
    const why = r.error?.code ?? (r.signal ? `ucciso da ${r.signal}` : `uscita ${r.status}`);
    const err = new Error(`${cmd} ${args.join(" ")}: ${why}\n${r.stderr ?? ""}`.trim());
    Object.assign(err, { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, code: r.error?.code });
    throw err;
  }
  return r.stdout;
}
