// Pagina di stato: sola lettura, solo con chiave, niente segreti (contratto t66).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-page-"));
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.YANO_HOME = path.join(tmp, "home");
const home = process.env.YANO_HOME;
fs.mkdirSync(home, { recursive: true });

const { writeJson } = await import("../src/config.mjs");
const queue = await import("../src/queue.mjs");
const statuspage = await import("../src/statuspage.mjs");

// Porte effimere: nessun test tiene una porta fissa (suite-isolation).
import net from "node:net";
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
const PORT = await freePort();
const base = `http://127.0.0.1:${PORT}`;
const iso = (min = 0) => new Date(Date.UTC(2025, 11, 1, 10, min)).toISOString();
const key = statuspage.addKey("telefono", home);

const task = (id, title, over = {}) => ({
  id,
  title,
  team: "dev",
  root: "/tmp/app",
  status: "running",
  createdAt: iso(0),
  playbook: { escalateTo: "cto", steps: [{ id: "plan", role: "backend" }, { id: "backend", role: "backend" }] },
  steps: {
    plan: { status: "done", round: 0, usage: { inferences: 1, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, maxContext: 4000, compactions: 0 } },
    backend: { status: "working", round: 1 },
  },
  history: [{ at: iso(10), type: "assign", step: "plan" }],
  pending: { kind: "credentials", step: "backend", label: "servono credenziali: API_KEY", commands: ["yano env set API_KEY"], at: iso(5) },
  ...over,
});

writeJson(path.join(home, "tasks", "t1.json"), task("t1", "le note non si salvano"));
const state = queue.empty();
queue.block(state, "docker non risponde", Date.UTC(2025, 0, 2, 3, 4, 5));
state.items.push({ id: "q3", project: "/tmp/sito", title: "restyling", status: "waiting_user", needsUser: true, createdAt: iso(2), reason: "aspetta te: yano queue start q3", after: [] });
writeJson(path.join(home, "queue.json"), state);

const server = await statuspage.listenPage({ port: PORT, host: "127.0.0.1", home, log: () => {} });
test.after(() => {
  server.closeAllConnections();
  server.close();
});

// QA visuale: l'app deve partire da sola, senza chiave, rete o servizi esterni, e senza toccare ~/.yano.
const DEMO_PORT = await freePort();
const demoBase = `http://127.0.0.1:${DEMO_PORT}`;
const demoHome = path.join(tmp, "demo-home");
fs.mkdirSync(demoHome);
const env = { ...process.env, YANO_HOME: demoHome, PORT: undefined };
// Esattamente il comando dichiarato alla QA: `node bin/yano.mjs page serve --host 127.0.0.1 --port {port}`.
const demo = (port = DEMO_PORT, extra = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "bin", "yano.mjs"), "page", "serve", "--host", "127.0.0.1", "--port", String(port)], { env: { ...env, ...extra }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (c) => (err += c));
    const tries = Array.from({ length: 50 }, (_, i) => 120 * (i + 1));
    for (const delay of tries)
      setTimeout(async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/`);
          if (r.ok) return resolve({ child, err: () => err });
        } catch {
          if (delay === tries.at(-1)) reject(new Error(`la pagina demo non parte: ${err}`));
        }
      }, delay);
  });

const demoApp = await demo();
demoApp.child.on("exit", () => {});
test.after(() => demoApp.child.kill());

test("page serve su loopback senza chiavi: la pagina parte e mostra i dati finti", async () => {
  const page = await fetch(`${demoBase}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /le note non si salvano/);
  assert.equal((await fetch(`${demoBase}/page.css`)).status, 200);
  const api = await fetch(`${demoBase}/api/status`);
  assert.equal(api.status, 200);
  assert.equal((await api.json()).version, 1);
  assert.equal((await fetch(`${demoBase}/`, { method: "POST" })).status, 405);
  assert.deepEqual(walk(demoHome), {}, "la demo non tocca YANO_HOME");
});

test("page serve: un host non ammesso è un errore", async () => {
  const child = spawn(process.execPath, [path.join(root, "bin", "yano.mjs"), "page", "serve", "--host", "0.0.0.0", "--port", String(DEMO_PORT + 1)], { env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (c) => (err += c));
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.notEqual(code, 0);
  assert.match(err, /host non ammesso/);
});

const auth = (extra = {}) => ({ authorization: `Bearer ${key}`, ...extra });

test("bindHost: solo IPv4 Tailscale o loopback esplicito", () => {
  const interfaces = {
    en0: [{ family: "IPv4", address: "192.168.1.2" }],
    utun: [{ family: "IPv4", address: "100.101.102.103" }],
  };
  assert.equal(statuspage.bindHost({ interfaces }), "100.101.102.103");
  assert.equal(statuspage.bindHost({ interfaces: { en0: [{ family: "IPv4", address: "192.168.1.2" }] } }), undefined);
  assert.equal(statuspage.bindHost({ interfaces, host: "127.0.0.1" }), "127.0.0.1");
  assert.throws(() => statuspage.bindHost({ interfaces, host: "0.0.0.0" }), /host non ammesso/);
  assert.throws(() => statuspage.bindHost({ interfaces, host: "192.168.1.2" }), /host non ammesso/);
});

test("senza chiave: 401 e zero dati", async () => {
  const r = await fetch(`${base}/`);
  assert.equal(r.status, 401);
  assert.deepEqual(await r.json(), { error: "chiave mancante o non valida" });
  const wrong = await fetch(`${base}/api/status`, { headers: auth({ authorization: "Bearer nope" }) });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.text()).includes("le note"), false);
});

test("?k= valida: 303, cookie HttpOnly/SameSite=Strict, poi 200 senza script", async () => {
  const r = await fetch(`${base}/?k=${encodeURIComponent(key)}`, { redirect: "manual" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/");
  const setCookie = r.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Max-Age=43200/);
  const cookie = setCookie.split(";")[0];
  const page = await fetch(`${base}/`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /^text\/html; charset=utf-8/);
  const html = await page.text();
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<meta http-equiv="refresh" content="30">/);
  assert.ok(!html.includes("<script"), "la pagina non deve avere script");
});

test("sessions: quelle scadute vengono potato e non valgono più", async () => {
  const login = () => fetch(`${base}/?k=${encodeURIComponent(key)}`, { redirect: "manual" });
  const first = await login();
  const cookie = first.headers.get("set-cookie").split(";")[0];
  for (const id of server.sessions.keys()) server.sessions.set(id, { ...server.sessions.get(id), until: Date.now() - 1000 }); // sessione di 12 h già scaduta
  assert.equal((await login()).status, 303);
  assert.equal(server.sessions.size, 1, "le sessioni scadute non vengono potate: la mappa cresce a ogni login");
  // Un cookie scaduto non autentica e sparisce dalla mappa invece di restare per sempre.
  assert.equal((await fetch(`${base}/`, { headers: { cookie } })).status, 401);
  assert.equal(server.sessions.size, 1);
});

test("revoca chiave: la sua sessione cookie muore subito, un'altra chiave resta", async () => {
  const revokeHome = path.join(tmp, "revoke-home");
  fs.mkdirSync(revokeHome, { recursive: true });
  const keyA = statuspage.addKey("telefono", revokeHome);
  const keyB = statuspage.addKey("laptop", revokeHome);
  const port = await freePort();
  const srv = await statuspage.listenPage({ port, host: "127.0.0.1", home: revokeHome, log: () => {} });
  const url = `http://127.0.0.1:${port}`;
  try {
    const login = await fetch(`${url}/?k=${encodeURIComponent(keyA)}`, { redirect: "manual" });
    assert.equal(login.status, 303);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(`${url}/`, { headers: { cookie } })).status, 200);
    statuspage.removeKey("telefono", revokeHome);
    // La sessione è legata alla chiave che l'ha emessa: revocata quella, il cookie non vale più.
    assert.equal((await fetch(`${url}/`, { headers: { cookie } })).status, 401, "la sessione della chiave revocata resta valida");
    assert.equal((await fetch(`${url}/`, { headers: { authorization: `Bearer ${keyA}` } })).status, 401, "la chiave revocata autentica ancora");
    assert.equal((await fetch(`${url}/`, { headers: { authorization: `Bearer ${keyB}` } })).status, 200, "la chiave ancora attiva deve restare valida");
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test("Bearer: biblioteca e CSS", async () => {
  const r = await fetch(`${base}/page.css`, { headers: auth() });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /^text\/css/);
  assert.match(await r.text(), /@media/);
});

test("GET /api/status: forma E con task, passi, coda, attese, durata e consumo", async () => {
  const r = await fetch(`${base}/api/status`, { headers: auth() });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /^application\/json/);
  const data = await r.json();
  assert.equal(data.version, 1);
  assert.equal(typeof data.generatedAt, "string");
  assert.equal(data.tasks.length, 1);
  const t = data.tasks[0];
  assert.equal(t.id, "t1");
  assert.equal(t.team, "dev");
  assert.equal(t.project, "app");
  assert.deepEqual(t.steps, [{ id: "plan", status: "done", round: 0 }, { id: "backend", status: "working", round: 1 }]);
  assert.equal(t.usage.input, 1000);
  assert.equal(t.usage.output, 200);
  assert.equal(typeof t.durationMs, "number");
  assert.deepEqual(t.manager, { role: "cto", calls: 0 });
  assert.deepEqual(t.waiting.map((w) => w.kind), ["credentials"]);
  assert.deepEqual(data.queue.blocked, { at: new Date(Date.UTC(2025, 0, 2, 3, 4, 5)).toISOString(), reason: "docker non risponde" });
  assert.deepEqual(data.totals.tasks, 1);
  assert.deepEqual(data.waiting.map((w) => w.kind).sort(), ["credentials", "queue"]);
});

test("metodi e percorsi: 405 e 404", async () => {
  const post = await fetch(`${base}/`, { method: "POST", headers: auth() });
  assert.equal(post.status, 405);
  assert.deepEqual(await post.json(), { error: "solo GET" });
  const missing = await fetch(`${base}/altro`, { headers: auth() });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "non trovato" });
});

test("CSS: misure lette, badge leggibili e colonna centrata sui desktop larghi", async () => {
  const css = await (await fetch(`${base}/page.css`, { headers: auth() })).text();
  assert.doesNotMatch(css, /<meta|<script/, "il CSS non deve contenere markup");
  assert.match(css, /max-width: 1200px; margin-inline: auto/, "la colonna non era centrata: a 1920 px restava a sinistra");
  assert.doesNotMatch(css, /text-transform: uppercase/, "i vecchi heading maiuscoli e tracciati tornerebbero");
  // I badge stanno su sfondo var(--line): --muted e --warn devono restare >= 4.5:1 (erano 4.04 e 4.47).
  const vars = Object.fromEntries([...css.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/g)].map(([, k, v]) => [k, v]));
  const lum = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const [hi, lo] = [lum(vars[a]), lum(vars[b])].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  for (const name of ["muted", "warn", "accent", "bad"]) assert.ok(ratio(name, "line") >= 4.5, `${name} su --line sotto 4.5:1`);
});

test("misure reali: nessun overflow su telefono e tablet in emulazione touch", { skip: spawnSync("playwright-cli", ["--version"], { encoding: "utf8" }).status === 0 ? false : "playwright-cli non disponibile", timeout: 300_000, concurrency: false }, async () => {
  const { newSession } = await import("../src/visual/checks.mjs");
  const { MEASURES } = await import("../src/visual/measures.mjs");
  const session = newSession(`${demoBase}/`, { cwd: tmp, mobile: true });
  try {
    for (const m of MEASURES.filter((x) => x.phase === "mobile")) {
      assert.deepEqual(await session.page.overflow(m), [], `overflow a ${m.id}`);
      assert.equal(await session.page.hscroll(m), false, `scorrimento orizzontale a ${m.id}`);
    }
  } finally { session.close(); }
});

test("intestazioni di sicurezza su ogni risposta", async () => {
  await new Promise((r) => setTimeout(r, 100)); // dns.lookup del browser lascia una connessione in sospeso: attende il drain
  const r = await fetch(`${base}/`, { headers: auth() });
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'");
  assert.equal(r.headers.get("access-control-allow-origin"), null);
});

test("titolo con markup: escapato in HTML, mai tag", async () => {
  const evil = `<script>alert(1)</script>`;
  writeJson(path.join(home, "tasks", "t2.json"), task("t2", evil));
  const html = await (await fetch(`${base}/`, { headers: auth() })).text();
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "manca il titolo escapato");
  assert.ok(!html.includes(evil), "il tag è arrivato intero");
  fs.rmSync(path.join(home, "tasks", "t2.json"));
});

test("redazione: il segreto finto non compare in HTML né JSON", async () => {
  const secret = ["valore", "segreto", "t66", "abcdef"].join("-");
  fs.writeFileSync(path.join(home, ".env"), `FAKE_API_KEY=${secret}\n`);
  writeJson(path.join(home, "tasks", "t3.json"), task("t3", `titolo con ${secret}`));
  const html = await (await fetch(`${base}/`, { headers: auth() })).text();
  const json = await (await fetch(`${base}/api/status`, { headers: auth() })).text();
  assert.ok(!html.includes(secret), "segreto nell'HTML");
  assert.ok(!json.includes(secret), "segreto nel JSON");
  assert.match(html, /\*\*\*/);
  fs.rmSync(path.join(home, "tasks", "t3.json"));
  fs.rmSync(path.join(home, ".env"));
});

test("una raffica di richieste non cambia ~/.yano", async () => {
  const before = walk(home);
  for (const p of ["/", "/api/status", "/page.css", "/nope"]) {
    await fetch(`${base}${p}`, { headers: auth() });
  }
  await fetch(`${base}/`, { method: "POST", headers: auth() });
  assert.deepEqual(walk(home), before);
});

test("chiavi: page.json è 0600 e contiene solo impronte", () => {
  const file = path.join(home, "page.json");
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes(key), "la chiave in chiaro è finita sul disco");
  assert.equal(JSON.parse(raw).keys[0].name, "telefono");
});

function walk(dir) {
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, walk(full));
    else out[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
  }
  return out;
}
