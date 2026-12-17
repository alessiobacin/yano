// Stale con LIVENESS REALE (default). Il lock stale ha un PID davvero morto.
// Chi recupera scrive poi il PROPRIO pid (vivo): l'altro lo vede vivo e aspetta.
// Se qui la concorrenza resta 1, la "corsa sul recupero" NON e' un difetto reale.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHeavyGate } from "/work/tasks/t91/src/heavy.mjs";
for (let round = 0; round < 200; round++) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "heavy-s4-")), "heavy.lock");
  fs.writeFileSync(file, JSON.stringify({ version: 1, pid: 999999999, token: "morto", taskId: "v" }) + "\n", { mode: 0o600 });
  const tick = () => new Promise((r) => setImmediate(r));
  const A = createHeavyGate({ file, pollMs: 0, sleep: tick });
  const B = createHeavyGate({ file, pollMs: 0, sleep: tick });
  let active = 0, max = 0;
  const work = (g, id) => g.run({ taskId: id, kind: "suite" }, async () => {
    active++; max = Math.max(max, active);
    await new Promise((r) => setTimeout(r, 3));
    active--;
  });
  await Promise.all([work(A, "a"), work(B, "b")]);
  if (max > 1) { console.log(`round ${round}: maxConcorrenza=${max} — DIFETTO`); break; }
  if (round === 199) console.log("200 round con liveness reale: maxConcorrenza sempre 1 (nessun difetto)");
}
