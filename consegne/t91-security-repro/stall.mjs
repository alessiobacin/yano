// Lock rimasto da un motore morto il cui PID ora appartiene a un processo vivo (riuso PID):
// il gate non recupera MAI e la coda resta appesa per sempre (nessun timeout).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHeavyGate } from "/work/tasks/t91/src/heavy.mjs";
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "heavy-st-")), "heavy.lock");
// pid 1 esiste sempre e non e' il nostro daemon: e' il caso "PID riusato dopo un riavvio"
fs.writeFileSync(file, JSON.stringify({ version: 1, pid: 1, token: "morto", taskId: "vecchio-motore", at: new Date().toISOString() }) + "\n", { mode: 0o600 });
// staleMs compresso: la scadenza vera è 60 s, qui si dimostra che la coda riparte.
const gate = createHeavyGate({ file, staleMs: 400 });
let ran = false, waited = 0;
const p = gate.run({ taskId: "t", kind: "suite", onWait: () => waited++ }, async () => { ran = true; });
const t0 = Date.now();
await new Promise((r) => setTimeout(r, 3000));
console.log(`dopo 3 s: prova eseguita=${ran} onWait chiamato=${waited} (con la patch deve diventare true)`);
process.exit(0);
