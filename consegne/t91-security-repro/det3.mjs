// TEST DETERMINISTICO MINIMO (niente concorrenza fortunata).
// Un lock esiste ed e' 0 byte: e' esattamente lo stato che heavy.mjs crea fra open("wx") e
// handle.writeFile (righe 39-41). Un altro gate deve ASPETTARE: il lock c'e'.
// Se entra subito, due prove pesanti girano insieme.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHeavyGate } from "/work/tasks/t91/src/heavy.mjs";
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "heavy-d3-")), "heavy.lock");
const gate = createHeavyGate({ file, pollMs: 5 });
const fd = fs.openSync(file, "wx", 0o600); // passo 1 di acquire(): il file esiste, VUOTO
let entered = false;
const p = gate.run({ taskId: "b", kind: "suite" }, async () => { entered = true; });
await new Promise((r) => setTimeout(r, 200)); // 200 ms: il primo ha tutto il tempo di scrivere
console.log(`lock da 0 byte: il secondo gate e' entrato? ${entered} (atteso false)`);
fs.writeSync(fd, '{"version":1,"pid":' + process.pid + ',"token":"a","taskId":"a"}\n');
fs.closeSync(fd);
await new Promise((r) => setTimeout(r, 300));
console.log(`dopo che il primo ha scritto il corpo: entrato=${entered}`);
process.exit(0);
