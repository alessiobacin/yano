// Una misura in un processo a sé: la pagina ostile, il proxy e il browser non stanno dentro il motore.
import { spawn } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { measure } from "./index.mjs";

const SELF = fileURLToPath(import.meta.url);
const MAX = 80 * 1024 * 1024;

// Un browser alla volta: la memoria del Mac è la ragione di tutto questo.
let turn = Promise.resolve();
export function measureIsolated(request, options, settings) {
  const run = turn.then(() => spawnMeasure(request, options, settings));
  turn = run.catch(() => {});
  return run;
}

function spawnMeasure(request, options, { timeoutMs = 150_000, script = SELF } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (d) => { out += d; if (out.length > MAX) child.kill("SIGTERM"); });
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(out);
        if (reply.error) return reject(new Error(reply.error));
        resolve(reply.data);
      } catch { reject(new Error(`the Mac browser stopped without an answer${err ? `: ${err.trim().split("\n").pop()}` : ""}`)); }
    });
    child.stdin.end(JSON.stringify({ request, options }));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let input = "";
  for await (const c of process.stdin) input += c;
  let reply;
  try {
    const { request, options } = JSON.parse(input);
    const data = await measure(request, options);
    for (const r of data.results ?? []) if (r.png) r.png = r.png.toString("base64");
    reply = { data };
  } catch (err) { reply = { error: String(err.message).slice(0, 300) }; }
  process.stdout.write(JSON.stringify(reply), () => process.exit(0));
}
