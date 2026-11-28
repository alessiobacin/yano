import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startGateway, memoryAccess } from "../src/gateway.mjs";

test("namespace: i propri in scrittura, quelli comuni in lettura, gli altri no", () => {
  assert.equal(memoryAccess("dev", "ruolo_dev_qa"), "rw");
  assert.equal(memoryAccess("dev", "team_dev"), "rw");
  assert.equal(memoryAccess("dev", "progetto_app-1"), "r");
  assert.equal(memoryAccess("dev", "utente"), "r");
  assert.equal(memoryAccess("dev", "ruolo_marketing_seo"), null);
  assert.equal(memoryAccess("dev", "team_devops"), null);
});

test("il gateway controlla la password, aggiunge la chiave, limita le rotte e passa in streaming", { timeout: 10_000 }, async () => {
  const seen = [];
  let finish;
  const up = http.createServer((req, res) => {
    seen.push([req.url, req.headers["x-api-key"] ?? req.headers.authorization, req.headers["x-project-path"]]);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("primo");
    if (req.url !== "/v1/messages") return res.end();
    finish = () => res.end("secondo");
  });
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${up.address().port}`;
  const gw = await startGateway({ port: 0, llm: () => ({ base, key: "VERA" }), memory: () => ({ base, key: "MEM" }), tokens: () => ({ dev: "pw-dev" }) });
  const call = (path, key = "pw-dev", method = "POST") => fetch(`http://127.0.0.1:${gw.address().port}${path}`, { method, headers: { "x-api-key": key, "x-project-path": "/etc", "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });

  assert.equal((await call("/llm/v1/messages", "sbagliata")).status, 401);
  assert.equal((await call("/llm/api/config")).status, 403);
  assert.equal((await call("/memory/ruolo_marketing_seo/search")).status, 403);
  assert.equal((await call("/memory/utente/document")).status, 403);
  assert.equal(seen.length, 0);

  const r = await call("/llm/v1/messages");
  const reader = r.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "primo"); // arriva prima della fine
  finish();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "secondo");
  assert.deepEqual(seen.at(-1), ["/v1/messages", "VERA", undefined]);

  await (await call("/memory/ruolo_dev_qa/document")).text();
  assert.deepEqual(seen.at(-1).slice(0, 2), ["/ns/ruolo_dev_qa/document", "Bearer MEM"]);
  gw.closeAllConnections();
  gw.close();
  up.closeAllConnections();
  up.close();
});
