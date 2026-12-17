// Meccanismo: strumento SOLO l'fs (heavy.mjs intatto) e registro ogni unlink fatto dal gate,
// con la dimensione del file al momento dell'unlink. size=0 => il gate ha considerato "stale"
// (illeggibile) un lock che un altro processo aveva creato e non ancora scritto, e lo ha cancellato.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import os from "node:os";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-mech-"));
const file = path.join(dir, "heavy.lock");
const tlog = path.join(dir, "mech.jsonl");
const N = Number(process.argv[2] ?? 300);
const HOGS = Number(process.argv[3] ?? 12);
fs.writeFileSync(path.join(dir, "w.mjs"), `
import fs from "node:fs";
import { promises as fsp } from "node:fs";
const [file, id, n, tlog] = process.argv.slice(2);
const log = (o) => fs.appendFileSync(tlog, JSON.stringify({ pid: process.pid, id, t: Date.now(), ...o }) + "\\n");
const unlink = fsp.unlink;
fsp.unlink = async (p) => { let size = null; try { size = fs.statSync(p).size; } catch {} log({ op: "unlink", size }); return unlink(p); };
const open = fsp.open;
fsp.open = async (...a) => { try { const h = await open(...a); log({ op: "open-ok", flags: String(a[1]) }); return h; } catch (e) { log({ op: "open-" + (e.code ?? "err"), flags: String(a[1]) }); throw e; } };
const { createHeavyGate } = await import("/work/tasks/t91/src/heavy.mjs");
const gate = createHeavyGate({ file });
for (let i = 0; i < Number(n); i++) {
  const me = id + i;
  await gate.run({ taskId: me, kind: "suite" }, async () => { log({ op: "ENTER", me }); await new Promise((r) => setTimeout(r, 2)); log({ op: "EXIT", me }); });
}
`);
fs.writeFileSync(tlog, "");
const hogs = Array.from({ length: HOGS }, () => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
await Promise.all(["a", "b"].map((id) => new Promise((res) => {
  const p = spawn(process.execPath, [path.join(dir, "w.mjs"), file, id, String(N), tlog], { stdio: "inherit" });
  p.on("exit", res);
})));
hogs.forEach((h) => h.kill("SIGKILL"));
const ev = fs.readFileSync(tlog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse).sort((x, y) => x.t - y.t);
const zero = ev.filter((e) => e.op === "unlink" && e.size === 0);
console.log(`unlink totali=${ev.filter((e) => e.op === "unlink").length} di cui su file VUOTO(0 byte)=${zero.length}`);
const winners = new Map();
for (const e of ev) if (e.op === "ENTER") winners.set(e.pid, e.me);
if (zero.length) {
  const z = zero[0];
  console.log("esempio:", JSON.stringify(z));
  for (const e of ev.filter((x) => x.t >= z.t - 6 && x.t <= z.t + 10)) console.log(new Date(e.t).toISOString().slice(17), e.pid, e.id, e.op, e.size ?? "", e.me ?? "");
}
