// CLI del rilascio (contratto t67, criteri 20/26): tutto su YANO_HOME temporanea, mai ~/.yano.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-release-cli-"));
process.env.YANO_HOME = path.join(tmp, "home");
// Il finto broker sceglie la porta vera dopo il bind; qui intanto un valore innocuo.
process.env.YANO_VAULT_PORT = "0";
const bin = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));
const project = path.join(tmp, "sito");
fs.mkdirSync(project, { recursive: true });

// Spawn asincrono: serve quando il finto broker vive in questo processo.
const yanoAsync = (args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, YANO_HOME: process.env.YANO_HOME, YANO_VAULT_PORT: process.env.YANO_VAULT_PORT }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.on("close", (status) => resolve({ status, stdout, stderr }));
});

// Finto broker sulla porta della cassaforte: risponde a /v1/check e a /v1/release/*.
const fakeBroker = (handler) =>
  new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const payload = body ? JSON.parse(body) : {};
        seen.push({ url: req.url, auth: req.headers.authorization, body: payload });
        const [status, out] = handler(req.url, payload);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      process.env.YANO_VAULT_PORT = String(server.address().port);
      resolve({ seen, close: () => new Promise((r) => server.close(r)) });
    });
  });

const yano = (args) => spawnSync(process.execPath, [bin, ...args], { input: "", encoding: "utf8", env: { ...process.env, YANO_HOME: process.env.YANO_HOME, YANO_VAULT_PORT: process.env.YANO_VAULT_PORT } });
// Le dipendenze del progetto (mqtt, ssh2) possono mancare in un checkout appena clonato.
const available = spawnSync(process.execPath, [bin], { encoding: "utf8" }).status === 0;
const skip = available ? false : "dipendenze del progetto non installate";

const config = (over = {}) => ({
  deploy: { kind: "files" },
  staging: { server: "STAGING", url: "https://staging.example.internal", access: "tailnet", env: { SMTP_HOST: "sandbox" }, egressAllow: ["sandbox-mail.example.internal:587"] },
  production: { server: "COMMON", url: "https://example.com", live: false },
  integrations: { email: "sandbox", sms: "off", push: "off", webhooks: "off", payments: "sandbox" },
  scheduledJobs: "off",
  database: { engine: "postgres", stagingSecret: "STAGING_DB", productionSecret: "COMMON_DB" },
  personal: { tables: { users: { columns: { email: "email" }, noPersonal: ["id"] } } },
  seed: "npm run seed:fake",
  ...over,
});

const writeConfig = (value) => {
  const file = path.join(tmp, `config-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};

test("app add senza production.live è un errore, e non scrive niente", { skip }, () => {
  assert.equal(yano(["vault", "init"]).status, 0);
  const app = config();
  delete app.production.live;
  const r = yano(["app", "add", "sito", project, "--config", writeConfig(app)]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /production\.live/);
  assert.equal(fs.existsSync(path.join(process.env.YANO_HOME, "apps.json")), false);
});

// I server dell'app sono segreti ssh registrati: senza, `yano app add` non deve scrivere niente.
const registerServers = async () => {
  const vault = await import("../src/vault.mjs");
  const pw = ["pw", "finta", "ssh"].join("-");
  for (const [name, host] of [["STAGING", "staging.example.internal"], ["COMMON", "example.com"]]) {
    vault.addSecret(name, { kind: "ssh", host, port: 22, user: "deploy", auth: { type: "password", password: pw } });
  }
};

test("app add senza server check verde non salva niente", { skip }, async () => {
  await registerServers();
  const broker = await fakeBroker(() => [200, { ok: false, kind: "ssh", reason: "sudo non utilizzabile", deploy: { state: "differs" } }]);
  try {
    const r = await yanoAsync(["app", "add", "altra", project, "--config", writeConfig(config())]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /server STAGING \(staging\): sudo non utilizzabile/);
    const file = path.join(process.env.YANO_HOME, "apps.json");
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { apps: {} };
    assert.equal(saved.apps.altra, undefined, "un'app senza server verificato non si salva");
  } finally {
    await broker.close();
  }
});

test("app add valida, controlla i server e salva con 0600; app list la mostra", { skip }, async () => {
  const broker = await fakeBroker(() => [200, { ok: true, kind: "ssh", reason: null, deploy: { state: "ready" } }]);
  try {
    const r = await yanoAsync(["app", "add", "sito", project, "--config", writeConfig(config())]);
    assert.equal(r.status, 0, r.stderr);
    // il controllo è `yano server check` su staging e production, col token del Mac
    assert.deepEqual(broker.seen.filter((s) => s.url === "/v1/check").map((s) => s.body.secret).sort(), ["COMMON", "STAGING"]);
  } finally {
    await broker.close();
  }
  const file = path.join(process.env.YANO_HOME, "apps.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const list = yano(["app", "list"]);
  assert.match(list.stdout, /sito: /);
});

test("release rollback chiede al broker col token del Mac e stampa l'esito", { skip }, async () => {
  const token = JSON.parse(fs.readFileSync(path.join(process.env.YANO_HOME, "broker", "agent-tokens.json"), "utf8")).__host;
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, from: "sito-def5678-1", commit: null, digest: null }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.YANO_VAULT_PORT = String(server.address().port);
  try {
    const r = await yanoAsync(["release", "rollback", "sito", "--to", "sito-def5678-1"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(seen[0].body, { app: "sito", to: "sito-def5678-1" });
    assert.equal(seen[0].auth, `Bearer ${token}`, "il rollback passa dall identità host");
    assert.equal(seen[0].url, "/v1/release/rollback");
    assert.match(r.stdout, /rollback sito: sito-def5678-1/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("yano release mostra la versione per ambiente; adottata è (fuori yano)", { skip }, () => {
  const before = yano(["release"]);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /development: /);
  assert.match(before.stdout, /production: —/);
  assert.equal(yano(["app", "env", "sito", "--live", "--label", "v1.4.2"]).status, 0);
  const after = yano(["release"]);
  assert.match(after.stdout, /production: v1\.4\.2 \(fuori yano\)/);
  assert.notEqual(yano(["app", "env", "sito"]).status, 0, "senza --live/--no-live non si cambia niente");
});
