// Stale non atomico SENZA finestra da 0 byte: il lock stale ha gia' un corpo completo e valido,
// con un PID morto. Due gate entrano insieme solo per colpa del read->confronto->unlink.
// Barriera: aspetto che ENTRAMBI abbiano letto la conferma, poi li lascio andare.
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "heavy-s3-")), "heavy.lock");
const stale = JSON.stringify({ version: 1, pid: 999999999, token: "morto", taskId: "vecchio", step: null, kind: "suite", at: new Date().toISOString() }) + "\n";
fs.writeFileSync(file, stale, { mode: 0o600 });
const { createHeavyGate } = await import("/work/tasks/t91/src/heavy.mjs");
const origRead = fsp.readFile;
let confirms = 0, release;
const barrier = new Promise((r) => (release = r));
// readFile n.1 = primo (stale), n.2 = conferma. Blocco ogni conferma finche' sono arrivate entrambe.
fsp.readFile = async (...a) => {
  const r = await origRead(...a);
  if (r === stale) { if (++confirms >= 2) release(); await barrier; }
  return r;
};
const tick = () => new Promise((r) => setImmediate(r));
const A = createHeavyGate({ file, pollMs: 1, sleep: tick, alive: () => false });
const B = createHeavyGate({ file, pollMs: 1, sleep: tick, alive: () => false });
let active = 0, max = 0;
const work = (g, id) => g.run({ taskId: id, kind: "suite" }, async () => {
  active++; max = Math.max(max, active);
  await new Promise((r) => setTimeout(r, 80));
  active--;
});
await Promise.all([work(A, "a"), work(B, "b")]);
console.log(`maxConcorrenza=${max} (atteso 1)`);
