// Un corpo TRONCATO (write parziale) puo' essere JSON valido con pid assente => owner.pid undefined
// => alive(undefined)=false => il lock di un processo VIVO viene cancellato.
import { createHeavyGate } from "/work/tasks/t91/src/heavy.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "heavy-p-")), "heavy.lock");
const body = JSON.stringify({ version: 1, pid: process.pid, token: "t", taskId: "vivo", step: null, kind: "suite", at: new Date().toISOString() }) + "\n";
console.log("corpo completo:", body.trim());
// prefisso valido: "{}" non c'e', ma "{" non e' valido. Cerco un troncamento valido.
for (let i = 1; i < body.length; i++) { try { const o = JSON.parse(body.slice(0, i)); if (!o || o.pid === undefined) { console.log(`troncamento a ${i} => JSON valido ${JSON.stringify(o)}`); break; } } catch {} }
// caso diretto: lock con JSON valido ma senza pid
fs.writeFileSync(file, '{"version":1,"token":"x"}\n', { mode: 0o600 });
const gate = createHeavyGate({ file });
let ran = false;
await gate.run({ taskId: "altro", kind: "suite" }, async () => { ran = true; });
console.log("lock senza pid scavalcato:", ran, "| lock finale:", (() => { try { return JSON.parse(fs.readFileSync(file, "utf8"))?.taskId; } catch { return "assente"; } })());
