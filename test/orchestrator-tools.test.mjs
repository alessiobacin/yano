// L'orchestratore senza shell: elenco unico degli strumenti, script di lancio e prova in un pty vero.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-orch-tools-"));
process.env.YANO_HOME = path.join(tmp, "home");
process.env.YANO_WORK = path.join(tmp, "work");
const HOME = process.env.YANO_HOME;

const herdr = await import("../src/herdr.mjs");
const daemon = await import("../src/daemon.mjs");

const EXPECTED = [
  "yano_teams", "yano_status", "yano_queue", "yano_health", "yano_create_task", "yano_choice", "yano_retry", "yano_extend",
  "yano_approve", "yano_close", "yano_recurring", "yano_projects", "yano_git", "yano_service", "yano_logs",
  "yano_design", "yano_team_import", "yano_app", "yano_app_environments", "yano_queue_add", "yano_memory_search",
];
const BASE = ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode", "tool_search"];

test("elenco unico: i 21 strumenti ammessi, nessun base, nessun doppione", () => {
  assert.deepEqual([...herdr.ORCHESTRATOR_TOOLS].sort(), [...EXPECTED].sort());
  assert.equal(new Set(herdr.ORCHESTRATOR_TOOLS).size, herdr.ORCHESTRATOR_TOOLS.length);
  for (const b of BASE) assert.ok(!herdr.ORCHESTRATOR_TOOLS.includes(b), `${b} non è ammesso`);
});

test("script di lancio: niente strumenti base, estensioni solo quelle scelte da yano", () => {
  const runtime = path.join(tmp, "runtime");
  const promptSource = path.join(tmp, "prompt.md");
  fs.writeFileSync(promptSource, "sei l'orchestratore di {{owner}}");
  const plan = daemon.prepareOrchestrator({
    runtime, promptSource, owner: "tizio", model: "group:kimi-k3.1-pro",
    gatewayUrl: "http://127.0.0.1:7046/llm", gatewayKey: ["fake", "gateway"].join("-"),
  });
  const script = fs.readFileSync(plan.script, "utf8");
  assert.doesNotMatch(script, /sandbox-exec/, "la sandbox di sistema non deve più esserci");
  assert.doesNotMatch(script, /GIT_TEMPLATE_DIR/);
  assert.match(script, /--no-builtin-tools/);
  assert.match(script, /--no-extensions/);
  assert.match(script, /--no-skills/);
  assert.match(script, /--no-context-files/);
  // `--tools` sostituisce l'intera selezione: l'elenco è quello, intero.
  const given = script.match(/'--tools' '([^']+)'/)?.[1];
  assert.equal(given, herdr.ORCHESTRATOR_TOOLS.join(","), "l'elenco in --tools non è quello unico");
  assert.match(script, /extension\/yano\.ts/);
  assert.match(script, /pi-caveman/);
});

test("estensione: yano_submit dichiara ogni parametro una volta sola", () => {
  const src = fs.readFileSync(new URL("../extension/yano.ts", import.meta.url), "utf8");
  const start = src.indexOf('name: "yano_submit"');
  assert.ok(start > 0, "yano_submit non trovato nell'estensione");
  const block = src.slice(start, src.indexOf("async execute", start));
  const keys = [...block.matchAll(/^ {6}(\w+): Type/gm)].map((m) => m[1]);
  assert.ok(keys.length >= 5, `schema non letto: ${keys.join(",")}`);
  assert.deepEqual(keys.filter((k, i) => keys.indexOf(k) !== i), [], "parametri duplicati in yano_submit");
  // Il canale dei bug della vecchia app: dichiarato una volta e inoltrato immutato (K15).
  assert.equal(keys.filter((k) => k === "oldBugs").length, 1, "oldBugs dichiarato una volta sola");
  assert.match(src.slice(src.indexOf("async execute", start)), /result: \{ \.\.\.p/, "i parametri arrivano al motore immutati");
});

test("estensione: yano_team_import non promette parametri che il motore ignora", () => {
  const src = fs.readFileSync(new URL("../extension/yano.ts", import.meta.url), "utf8");
  const start = src.indexOf('tool("yano_team_import"');
  assert.ok(start > 0, "yano_team_import non trovato nell'estensione");
  const block = src.slice(start, src.indexOf("async (p) =>", start));
  // L'import dell'orchestratore va sempre fuori dalla repo di yano: `outside` non è una scelta.
  assert.doesNotMatch(block, /\boutside:/, "lo schema dichiara outside, che il motore ignora");
  for (const name of ["source:", "names:", "all:", "into:"]) assert.match(block, new RegExp(`\\b${name}`), `manca ${name}`);
});

test("estensione: yano_app è registrato e manda op app (nessuna deriva con l'elenco)", () => {
  const src = fs.readFileSync(new URL("../extension/yano.ts", import.meta.url), "utf8");
  const start = src.indexOf('tool("yano_app"');
  assert.ok(start > 0, "yano_app non è registrato nell'estensione");
  const block = src.slice(start, src.indexOf("\n", start));
  assert.match(block, /op:\s*"app"/, "yano_app non manda op:app");
  for (const name of ["taskId:", "argv:", "remove:"]) assert.match(block, new RegExp(`\\b${name}`), `manca ${name}`);
  assert.ok(herdr.ORCHESTRATOR_TOOLS.includes("yano_app"), "yano_app non è nell'elenco passato con --tools");
});

// --- prova in un pty vero, con un modello finto in locale ---
// Ogni evento SSE si chiude con una riga vuota: senza, il client legge il corpo come errore.
const SSE = (text) => [
  `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "group:kimi-k3.1-pro", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } })}\n`,
  `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n`,
  `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })}\n`,
  `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n`,
].join("\n");

const ANSWER = "RISPOSTA-DEL-MODELLO-FINTO";

test("pty vero: parte, resta vivo, risponde, e il modello vede solo i 20 strumenti", { timeout: 90_000 }, async () => {
  const tools = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* corpo vuoto */ }
      if (req.url.includes("/v1/messages")) tools.push((parsed.tools ?? []).map((t) => t.name).sort());
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(SSE(ANSWER));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  let child;
  try {
    const runtime = path.join(tmp, "runtime-pty");
    const promptSource = path.join(tmp, "prompt-pty.md");
    fs.writeFileSync(promptSource, "sei l'orchestratore di {{owner}}");
    const plan = daemon.prepareOrchestrator({
      runtime, promptSource, owner: "tizio", model: "group:kimi-k3.1-pro",
      gatewayUrl: `http://127.0.0.1:${port}/llm`, gatewayKey: "fake-key",
      home: HOME,
    });
    const env = { ...process.env, ...plan.env, HOME, PI_OFFLINE: "1", TERM: "xterm-256color" };
    // pty vero, come il terminale dell'utente. Su macOS `script` è quello BSD (niente -c, e non
    // accetta uno stdin che non sia un terminale): il pty lo alloca python.
    const cmd = `stty cols 160 rows 48; exec bash '${plan.script}'`;
    const [bin, args] = process.platform === "darwin"
      ? ["python3", ["-c", "import pty, sys; pty.spawn(['sh', '-c', sys.argv[1]])", cmd]]
      : ["script", ["-qec", cmd, "/dev/null"]];
    child = spawn(bin, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const waitFor = async (what, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (what()) return true;
        await new Promise((r) => setTimeout(r, 250));
      }
      return false;
    };
    const booted = await waitFor(() => /llmproxy|orchestrator/.test(out), 40_000);
    assert.ok(booted, `il pty non si è avviato:\n${out.slice(-2000)}`);
    // L'interfaccia ha bisogno di un attimo prima di accettare l'invio.
    await new Promise((r) => setTimeout(r, 4000));
    // Un messaggio dell'utente: il pty vuole \r, non \n.
    child.stdin.write("ciao\r");
    assert.ok(await waitFor(() => out.includes(ANSWER), 40_000), `il modello finto non ha risposto:\n${out.slice(-2000)}`);
    assert.equal(child.exitCode, null, "il processo non deve essere morto");
    assert.ok(tools.length > 0, "nessuna richiesta al modello");
    for (const list of tools) {
      assert.deepEqual(list, [...EXPECTED].sort(), `il modello ha visto strumenti diversi: ${list.join(",")}`);
    }
    child.stdin.end();
  } finally {
    child?.kill("SIGKILL");
    server.close();
  }
});
