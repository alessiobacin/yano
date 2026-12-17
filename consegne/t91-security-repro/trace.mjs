// Traccia le chiamate fs del gate (patch runtime, heavy.mjs intatto) e decide la sovrapposizione con
// un marker ATOMICO (open "wx"), non con i timestamp: processi diversi hanno t0 diversi e gli orologi
// non si confrontano. Un CLASH e' chi trova il marker gia' di un altro.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-tr-"));
const file = path.join(dir, "heavy.lock");
const N = Number(process.argv[2] ?? 250);
const HOGS = Number(process.argv[3] ?? 12);
fs.writeFileSync(path.join(dir, "w.mjs"), `
import fs from "node:fs";
import { promises as fsp } from "node:fs";
const [file, id, n, tlog] = process.argv.slice(2);
const marker = file + ".inside";
const log = (op, extra = "") => fs.appendFileSync(tlog, JSON.stringify({ pid: process.pid, id, at: Date.now(), op, extra }) + "\\n");
const wrap = (name, fmt) => { const orig = fsp[name]; if (!orig) return; fsp[name] = async (...a) => { try { const r = await orig(...a); log(name, fmt ? fmt(a, r) : ""); return r; } catch (e) { log(name + "!" + (e.code ?? e.name), fmt ? fmt(a, null) : ""); throw e; } }; };
wrap("open", (a) => String(a[1] ?? ""));
wrap("readFile", (a, r) => typeof r === "string" ? r.replace(/\\s+/g, "").slice(0, 32) : "");
wrap("unlink", () => "");
wrap("link", (a) => String(a[1] ?? ""));
fs.appendFileSync(tlog, JSON.stringify({ pid: process.pid, id, at: Date.now(), op: "START", extra: "" }) + "\\n");
const { createHeavyGate } = await import("/work/tasks/t91/src/heavy.mjs");
const gate = createHeavyGate({ file });
for (let i = 0; i < Number(n); i++) {
  const me = id + i;
  await gate.run({ taskId: me, kind: "suite" }, async () => {
    log("ENTER", me);
    let clash = null;
    try { const m = fs.openSync(marker, "wx", 0o600); fs.writeSync(m, String(process.pid)); fs.closeSync(m); }
    catch (e) { if (e.code === "EEXIST") { clash = fs.readFileSync(marker, "utf8"); log("CLASH", me + " owner=" + clash); } else log("MARKER!" + e.code); }
    await new Promise((r) => setTimeout(r, 2));
    if (!clash) fs.unlinkSync(marker);
    log("EXIT", me);
  });
}
`);
const tlog = path.join(dir, "trace.jsonl");
fs.writeFileSync(tlog, "");
const hogs = Array.from({ length: HOGS }, () => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
await Promise.all(["a", "b"].map((id) => new Promise((res) => {
  const p = spawn(process.execPath, [path.join(dir, "w.mjs"), file, id, String(N), tlog], { stdio: "inherit" });
  p.on("exit", res);
})));
hogs.forEach((h) => h.kill("SIGKILL"));
const ev = fs.readFileSync(tlog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse).sort((x, y) => x.at - y.at);
const clashes = ev.filter((e) => e.op === "CLASH");
if (!clashes.length) console.log("nessuna sovrapposizione: il marker atomico non ha mai trovato un secondo dentro");
else {
  const c = clashes[0];
  console.log("VIOLAZIONE:", c.id, "dentro il marker di", c.extra);
  for (const e of ev.filter((x) => Math.abs(x.at - c.at) <= 15)) console.log(`${e.at} ${e.pid} ${e.id} ${e.op} ${e.extra}`);
}
