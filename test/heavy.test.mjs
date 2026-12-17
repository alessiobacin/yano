// Semaforo delle prove pesanti: una sola prova alla volta, coda FIFO, recupero dopo crash.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHeavyGate } from "../src/heavy.mjs";

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "heavy-")), "heavy.lock");
const sleeps = () => {
  const calls = [];
  // setImmediate, non promessa risolta: il ciclo d'attesa deve cedere il turno all'event loop.
  return { calls, sleep: (ms) => { calls.push(ms); return new Promise((r) => setImmediate(r)); } };
};
const tick = () => new Promise((r) => setImmediate(r));
// Nei test il clock di liveness è compresso: grazia nulla (recupero subito) e scadenza lunga,
// così i casi "proprietario vivo" non vengono scambiati per un PID riusato durante il test.
const noSleepGate = (file, extra = {}) => createHeavyGate({ file, pollMs: 1, sleep: tick, graceMs: 0, staleMs: 10_000, ...extra });

test("due callback concorrenti: attive non supera 1 e la coda resta FIFO", async () => {
  const file = tmpFile();
  const gate = noSleepGate(file);
  let active = 0;
  let maxActive = 0;
  const order = [];
  const work = (id) => gate.run({ taskId: id, kind: "suite" }, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push(id);
    await new Promise((r) => setTimeout(r, 15));
    active--;
    return id;
  });
  assert.deepEqual(await Promise.all([work("a"), work("b")]), ["a", "b"]);
  assert.equal(maxActive, 1, "al massimo una prova pesante alla volta");
  assert.deepEqual(order, ["a", "b"], "FIFO");
  assert.equal(fs.existsSync(file), false);
});

test("run esegue la prova e restituisce risultato ed errore invariati, lock rimosso", async () => {
  const file = tmpFile();
  const gate = noSleepGate(file);
  assert.equal(await gate.run({ taskId: "t", step: "s", kind: "suite" }, async () => 42), 42);
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(() => gate.run({ taskId: "t" }, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(fs.existsSync(file), false, "rilascio anche su eccezione");
});

test("lock: contenuto {version,pid,token,taskId,step,kind,at} e file 0600", async () => {
  const file = tmpFile();
  const gate = noSleepGate(file);
  let seen = null;
  await gate.run({ taskId: "t1", step: "backend", kind: "suite" }, async () => {
    seen = { raw: fs.readFileSync(file, "utf8"), mode: fs.statSync(file).mode & 0o777 };
  });
  assert.equal(seen.mode, 0o600);
  const lock = JSON.parse(seen.raw);
  assert.equal(lock.version, 1);
  assert.equal(lock.pid, process.pid);
  assert.equal(typeof lock.token, "string");
  assert.ok(lock.token.length >= 16, "token casuale");
  assert.equal(lock.taskId, "t1");
  assert.equal(lock.step, "backend");
  assert.equal(lock.kind, "suite");
  assert.ok(lock.at);
  // Il campo `token` è il nonce del lock, non una credenziale: qui si vieta che il lock contenga
  // materiale sensibile vero (chiavi, password, url con credenziali).
  assert.doesNotMatch(seen.raw, /sk-[A-Za-z0-9]{8,}|password\s*[:=]|Bearer\s+\S+|\/\/[^\s/]+:[^\s/]+@/i);
});

test("FIFO: il secondo aspetta il primo, onWait una sola volta con il proprietario", async () => {
  const file = tmpFile();
  const s = sleeps();
  const gate = createHeavyGate({ file, pollMs: 1, sleep: s.sleep });
  const order = [];
  let releaseFirst;
  const firstStarted = new Promise((r) => {
    releaseFirst = r;
  });
  const owners = [];
  const p1 = gate.run({ taskId: "a", step: "s", kind: "suite" }, async () => {
    order.push("first-in");
    await firstStarted;
    order.push("first-out");
    return "uno";
  });
  // La prima ha il lock: la seconda si accoda. Polling con limite: il timing d'acquisizione
  // (I/O async) non è in lock-step con i setImmediate del test.
  while (order.length === 0) await new Promise((r) => setImmediate(r));
  const p2 = gate.run({ taskId: "b", step: "s", kind: "suite", onWait: (o) => owners.push(o) }, async () => {
    order.push("second");
    return "due";
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["first-in"]);
  for (const end = Date.now() + 5000; owners.length === 0 && Date.now() < end;) await new Promise((r) => setImmediate(r));
  assert.equal(owners.length, 1, "onWait una sola volta");
  assert.equal(owners[0].taskId, "a");
  releaseFirst();
  assert.deepEqual([await p1, await p2], ["uno", "due"]);
  assert.deepEqual(order, ["first-in", "first-out", "second"]);
  assert.ok(s.calls.length > 0, "attesa con sleep asincrono, niente busy-wait");
  assert.equal(fs.existsSync(file), false);
});

test("PID vivo: il lock non viene mai rubato", async () => {
  const file = tmpFile();
  let live = true;
  const s = sleeps();
  const gate = createHeavyGate({ file, pollMs: 1, alive: () => live, sleep: s.sleep });
  const mine = { version: 1, pid: 999999, token: "vecchio-proprietario", taskId: "vecchio", at: "x" };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(mine) + "\n", { mode: 0o600 });
  let ran = false;
  const p = gate.run({ taskId: "nuovo", onWait: () => {} }, async () => { ran = true; });
  for (let i = 0; i < 20 && !ran; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ran, false, "proprietario vivo non scavalcato");
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(mine) + "\n");
  live = false; // il vecchio motore muore: la coda riprende da sola
  await p;
  assert.equal(ran, true);
  assert.equal(fs.existsSync(file), false);
});

test("PID morto o lock illeggibile: recupero anche all'acquisizione", async () => {
  for (const stale of ['{"version":1,"pid":1,"token":"x"}\n', "non-json{{{"]) {
    const file = tmpFile();
    const gate = noSleepGate(file, { alive: () => false });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, stale, { mode: 0o600 });
    assert.equal(await gate.run({ taskId: "t" }, async () => "ok"), "ok");
    assert.equal(fs.existsSync(file), false);
  }
});

test("errori I/O non di contesa risalgono, niente percorso non serializzato", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-"));
  const gate = noSleepGate(path.join(dir, "sub", "heavy.lock"));
  fs.rmSync(path.join(dir, "sub"), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, "sub"), "non una cartella"); // mkdir fallisce: ENOTDIR
  await assert.rejects(() => gate.run({ taskId: "t" }, async () => "mai"), /ENOTDIR/);
});

test("un errore/timeout non avvelena il turno successivo e rilascia il lock", async () => {
  const file = tmpFile();
  const gate = noSleepGate(file);
  await assert.rejects(() => gate.run({ taskId: "t" }, async () => { const e = new Error("ETIMEDOUT"); e.code = "ETIMEDOUT"; throw e; }), /ETIMEDOUT/);
  assert.equal(fs.existsSync(file), false, "rilascio dopo timeout");
  assert.equal(await gate.run({ taskId: "t" }, async () => "dopo"), "dopo");
  assert.equal(fs.existsSync(file), false);
});

test("token vecchio non cancella il lock del nuovo proprietario", async () => {
  const file = tmpFile();
  // Il lock è di un proceso vivo: nessun altro gate può scriverlo, nemmeno con un token diverso.
  const gate = noSleepGate(file);
  const mine = { version: 1, pid: process.pid, token: "nuovo-proprietario", taskId: "nuovo", at: new Date().toISOString() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(mine) + "\n", { mode: 0o600 });
  let ran = false;
  const pending = gate.run({ taskId: "aspirante", onWait: () => {} }, async () => { ran = true; });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ran, false, "lock del proprietario vivo intatto");
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(mine) + "\n");
  fs.unlinkSync(file); // il proprietario reale ha finito: la coda riprende
  assert.equal(await pending, undefined);
  assert.equal(ran, true);
});

test("PID morto: recupero subito, senza attendere la grazia", async () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // pid 999999999 non esiste: il corpo è completo, quindi è stale da subito.
  fs.writeFileSync(file, JSON.stringify({ version: 1, pid: 999999999, token: "morto", taskId: "v" }) + "\n", { mode: 0o600 });
  const gate = noSleepGate(file, { graceMs: 5_000 });
  const t0 = Date.now();
  assert.equal(await gate.run({ taskId: "t" }, async () => "ok"), "ok");
  assert.ok(Date.now() - t0 < 1_000, "recupero immediato, la coda non resta appesa");
});

// Il file di sezione critica del recupero non ha proprietario vivo (il recuperatore è morto dentro):
// senza una scadenza su di lui un solo crash nel recupero lascerebbe la coda appesa per sempre.
test(".recover orfano di un recuperatore morto: oltre la grazia la coda riprende", async () => {
  for (const old of [true, false]) {
    const file = tmpFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, pid: 999999999, token: "morto", taskId: "v" }) + "\n", { mode: 0o600 });
    fs.writeFileSync(`${file}.recover`, "", { mode: 0o600 });
    const t = old ? new Date(Date.now() - 3_600_000) : new Date();
    fs.utimesSync(`${file}.recover`, t, t);
    const gate = noSleepGate(file, { graceMs: 50 });
    if (old) {
      assert.equal(await gate.run({ taskId: "t" }, async () => "ok"), "ok", "orfano vecchio: si recupera");
      assert.equal(fs.existsSync(file), false);
      assert.equal(fs.existsSync(`${file}.recover`), false, "sezione critica pulita");
    } else {
      // Appena creato: è di un recuperatore vivo al lavoro, non si tocca.
      let ran = false;
      const p = gate.run({ taskId: "t" }, async () => { ran = true; });
      for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
      assert.equal(ran, false, "sezione critica fresca: si aspetta il recuperatore");
      fs.unlinkSync(`${file}.recover`);
      await p;
      assert.equal(ran, true);
    }
  }
});

test("processo figlio reale: vivo blocca, ucciso diventa stale recuperabile", async () => {
  const file = tmpFile();
  const gate = noSleepGate(file);
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = { version: 1, pid: child.pid, token: "figlio", taskId: "figlio", at: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(mine) + "\n", { mode: 0o600 });
  let ran = false;
  const pending = gate.run({ taskId: "nuovo", onWait: () => {} }, async () => { ran = true; });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ran, false, "PID vivo non scavalcato");
  child.kill("SIGKILL");
  await new Promise((r) => child.once("exit", r));
  assert.equal(await pending, undefined);
  assert.equal(ran, true, "dopo la morte del processo la coda riprende");
  assert.equal(fs.existsSync(file), false);
});

test("lock a 0 byte (creazione in corso) non viene rubato dentro la grazia", async () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "wx", 0o600); // come un altro motore fra creazione e scrittura
  const gate = noSleepGate(file, { graceMs: 40 });
  let entered = false;
  const pending = gate.run({ taskId: "b" }, async () => { entered = true; });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(entered, false, "dentro la grazia il lock vuoto è di chi lo sta creando");
  fs.writeSync(fd, '{"version":1,"pid":' + process.pid + ',"token":"a","taskId":"a"}\n');
  fs.closeSync(fd);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(entered, false, "il corpo è del proprietario vivo: si aspetta");
  fs.unlinkSync(file);
  await pending;
  assert.equal(entered, true);
});

test("PID vivo ma lock fermo oltre la scadenza: PID riusato, la coda riprende", async () => {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // pid 1: esiste sempre e non è il nostro motore: il caso del PID riusato dopo un riavvio.
  const dead = { version: 1, pid: 1, token: "vecchio-motore", taskId: "vecchio", at: "x" };
  fs.writeFileSync(file, JSON.stringify(dead) + "\n", { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  let entered = false;
  await noSleepGate(file, { staleMs: 20 }).run({ taskId: "t" }, async () => { entered = true; });
  assert.equal(entered, true, "niente coda appesa per sempre");
  assert.equal(fs.existsSync(file), false);
});

test("heartbeat: una prova lunga non viene scavalcata, a fine prova il turno passa", async () => {
  const file = tmpFile();
  const gate = noSleepGate(file, { staleMs: 2000, heartbeatMs: 40 });
  let entered = 0;
  const order = [];
  const p1 = gate.run({ taskId: "a" }, async () => {
    entered++;
    order.push("a-in");
    await new Promise((r) => setTimeout(r, 4500)); // tre volte la scadenza (margini larghi: sotto carico i 40 ms saltavano)
    order.push("a-out");
  });
  while (!order.length) await new Promise((r) => setImmediate(r));
  const p2 = gate.run({ taskId: "b" }, async () => { entered++; order.push("b"); });
  await new Promise((r) => setTimeout(r, 3500));
  assert.deepEqual(order, ["a-in"], "il proprietario rinfresca il lock: nessuno scavalca");
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ["a-in", "a-out", "b"]);
  assert.equal(entered, 2);
});

// Contesa vera fra processi: nessuna iniezione, liveness reale. Ogni worker che entra scrive un
// marker con flag "wx" (fallisce se esiste già) e lo tiene per un attimo: due che ci riescono
// insieme significano due prove pesanti in parallelo. Riproduce la finestra del lock letto a metà.
test("contesa fra processi reali: mai due dentro insieme, lock letto durante l'acquisizione", { timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-mp-"));
  const file = path.join(dir, "heavy.lock");
  const marker = path.join(dir, "dentro");
  const worker = path.join(dir, "worker.mjs");
  fs.writeFileSync(worker, `
import fs from "node:fs";
import { createHeavyGate } from ${JSON.stringify(new URL("../src/heavy.mjs", import.meta.url).href)};
const [file, marker, id] = process.argv.slice(2);
const gate = createHeavyGate({ file, pollMs: 5 });
let clash = 0;
try {
  await gate.run({ taskId: id, kind: "suite" }, async () => {
    try { fs.writeFileSync(marker, id, { flag: "wx" }); } catch { clash = 1; }
    await new Promise((r) => setTimeout(r, 40));
    try { fs.unlinkSync(marker); } catch {}
  });
} catch (e) { console.error("ERRORE", e?.code ?? e); process.exit(2); }
process.exit(clash);
`);
  const kids = Array.from({ length: 6 }, (_, i) => new Promise((resolve) => {
    const child = spawn(process.execPath, [worker, file, marker, `w${i}`], { stdio: ["ignore", "ignore", "inherit"] });
    child.on("exit", (code) => resolve(code));
  }));
  const codes = await Promise.all(kids);
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0], `nessuna sovrapposizione fra processi (exit ${codes.join(",")})`);
  assert.equal(fs.existsSync(file), false, "lock rilasciato da tutti");
});
