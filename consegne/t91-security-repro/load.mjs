// Due processi con gate REALE, config di DEFAULT, sotto carico CPU: il descheduling allarga
// la finestra reale fra fsp.open("wx") e handle.writeFile(). Nessuna simulazione.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-load-"));
const file = path.join(dir, "heavy.lock");
const out = path.join(dir, "t.jsonl");
const N = Number(process.argv[2] ?? 300);
const HOGS = Number(process.argv[3] ?? 8);
fs.writeFileSync(path.join(dir, "w.mjs"), `
import fs from "node:fs";
import { createHeavyGate } from "/work/tasks/t91/src/heavy.mjs";
const [file, out, id, n] = process.argv.slice(2);
const gate = createHeavyGate({ file });
for (let i = 0; i < Number(n); i++) {
  const me = id + i;
  await gate.run({ taskId: me, kind: "suite" }, async () => {
    const start = Date.now();
    let owner;
    try { owner = JSON.parse(fs.readFileSync(file, "utf8")).taskId; } catch (e) { owner = "ERR:" + (e.code ?? e.name); }
    await new Promise((r) => setTimeout(r, 2));
    fs.appendFileSync(out, JSON.stringify({ me, owner, start, end: Date.now() }) + "\\n");
  });
}
`);
fs.writeFileSync(out, "");
const hogs = Array.from({ length: HOGS }, () => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
await Promise.all(["a", "b"].map((id) => new Promise((res) => {
  const p = spawn(process.execPath, [path.join(dir, "w.mjs"), file, out, id, String(N)], { stdio: "inherit" });
  p.on("exit", res);
})));
hogs.forEach((h) => h.kill("SIGKILL"));
const rows = fs.readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const stolen = rows.filter((r) => r.owner !== r.me);
rows.sort((x, y) => x.start - y.start);
let overlap = 0;
for (let i = 1; i < rows.length; i++) if (rows[i].start < rows[i - 1].end) overlap++;
console.log(`prove=${rows.length} entrateSenzaLock=${stolen.length} coppieSovrapposte=${overlap}`);
stolen.slice(0, 5).forEach((r) => console.log(`  ${r.me}: dentro con lock di ${r.owner}`));
