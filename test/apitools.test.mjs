import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as a from "../src/apitools.mjs";
import * as m from "../src/mcptools.mjs";

const SHOP = {
  openapi: "3.0.3",
  servers: [{ url: "https://api.shop.example" }],
  components: { schemas: {
    Item: { type: "object", required: ["sku", "qty"], properties: { sku: { type: "string" }, qty: { type: "integer" } } },
    Order: { type: "object", properties: { id: { type: "string" }, items: { type: "array", items: { $ref: "#/components/schemas/Item" } }, parent: { $ref: "#/components/schemas/Order" }, status: { type: "string", enum: ["open", "paid", "refunded"] } } },
    Limit: { name: "limit", in: "query", schema: { type: "integer" }, description: "massimo di elementi" },
  } },
  paths: {
    "/orders": {
      get: { operationId: "listOrders", summary: "Elenca gli ordini", tags: ["orders"], parameters: [{ $ref: "#/components/schemas/Limit" }, { name: "status", in: "query", schema: { type: "string", enum: ["open", "paid"] } }], responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Order" } } } } } } },
      post: { operationId: "createOrder", summary: "Crea un ordine", tags: ["orders"], requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["items"], properties: { items: { type: "array", items: { $ref: "#/components/schemas/Item" } } } } } } }, responses: { 201: { description: "creato" } } },
    },
    "/orders/{orderId}": {
      parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "string" } }],
      get: { operationId: "getOrder", summary: "Legge un ordine", responses: { 200: { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } } } },
      delete: { operationId: "deleteOrder", summary: "Cancella un ordine", responses: { 204: { description: "ok" } } },
    },
    "/orders/{orderId}/refund": { post: { operationId: "refundPayment", summary: "Rimborsa il pagamento di un ordine", description: "Restituisce il denaro al cliente", parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "string" } }, { name: "X-Trace", in: "header", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } },
  },
};
const shop = () => a.operationsFrom(structuredClone(SHOP), "shop");
const byName = (ops, n) => ops.find((o) => o.name === n);

test("catalogo: operazioni, id stabili, nomi unici, descrizioni non OpenAPI rifiutate", () => {
  const { ops, hash } = shop();
  assert.deepEqual(ops.map((o) => o.id).sort(), ["shop.create_order", "shop.delete_order", "shop.get_order", "shop.list_orders", "shop.refund_payment"]);
  assert.equal(byName(ops, "get_order").method, "GET");
  assert.equal(shop().hash, hash, "lo stesso schema dà lo stesso hash");
  const changed = structuredClone(SHOP);
  changed.paths["/orders"].get.parameters.push({ name: "page", in: "query", schema: { type: "integer" } });
  assert.notEqual(a.operationsFrom(changed, "shop").hash, hash, "cambia lo schema, cambia l'hash");
  const dup = structuredClone(SHOP);
  dup.paths["/x"] = { get: { operationId: "listOrders" } };
  assert.ok(a.operationsFrom(dup, "shop").ops.some((o) => o.name === "list_orders_2"));
  assert.throws(() => a.operationsFrom({ swagger: "2.0", paths: {} }, "x"), /OpenAPI 3/);
  assert.throws(() => a.operationsFrom(null, "x"), /OpenAPI 3/);
});

test("riferimenti: i $ref locali si risolvono, i cicli e quelli esterni non rompono nulla", () => {
  const { ops } = shop();
  assert.equal(byName(ops, "list_orders").params.find((p) => p.name === "limit").in, "query", "parametro da $ref");
  assert.equal(byName(ops, "get_order").params[0].name, "orderId", "parametro condiviso del percorso");
  const out = a.compact(a.deref(SHOP, { $ref: "#/components/schemas/Order" }));
  assert.match(out, /items\?: \[\{ sku: string, qty: integer \}\]/);
  assert.match(out, /parent\?: object|ricorsivo|\{…\}|parent\?:/, "il ciclo Order→Order si ferma");
  assert.match(JSON.stringify(a.deref(SHOP, { $ref: "https://altro.example/x.json#/A" })), /esterno non risolto/);
  assert.equal(a.compact({ type: "string", enum: ["a", "b"] }), '"a"|"b"');
});

test("ricerca: per parole, deterministica, rispetta i permessi e il limite", () => {
  const { ops } = shop();
  assert.equal(a.search(ops, "rimborsa pagamento", { limit: 3 })[0].name, "refund_payment");
  assert.equal(a.search(ops, "refund payment")[0].name, "refund_payment", "anche sul nome in inglese");
  assert.equal(a.search(ops, "elenca ordini")[0].name, "list_orders");
  assert.equal(a.search(ops, "", {}).length, 0);
  assert.equal(a.search(ops, "zzzz inesistente").length, 0);
  assert.equal(a.search(ops, "ordine", { limit: 2 }).length, 2);
  assert.deepEqual(a.search(ops, "ordine").map((o) => o.id), a.search(ops, "ordine").map((o) => o.id), "stesso risultato a ogni giro");
  const policy = { deny: ["shop.delete_*", "shop.refund_*"] };
  const allowed = (o) => m.decideId(policy, o.secret, o.name).action !== "deny";
  const names = a.search(ops, "ordine rimborsa cancella", { limit: 10, allowed }).map((o) => o.name);
  assert.ok(!names.includes("delete_order") && !names.includes("refund_payment"), "la ricerca non mostra ciò che non è consentito");
  assert.ok(names.includes("get_order"));
});

test("descrizione: compatta, con argomenti, corpo, risposte e come chiamare", () => {
  const { ops } = shop();
  const d = a.describe(byName(ops, "create_order"));
  assert.match(d, /POST \/orders  \[shop\.create_order\]/);
  assert.match(d, /body \(obbligatorio\): \{ items: \[\{ sku: string, qty: integer \}\] \}/);
  assert.match(d, /yano_api_call\(\{ id: "shop\.create_order", args: \{ body: … \} \}\)/);
  const refund = a.describe(byName(ops, "refund_payment"));
  assert.match(refund, /orderId \(path, obbligatorio\)/);
  assert.match(refund, /parametri non supportati \(header:X-Trace\)/, "un parametro header obbligatorio si dichiara");
  assert.match(a.describe(byName(ops, "list_orders")), /status \(query\): "open"\|"paid"/);
  assert.match(a.describe(byName(ops, "list_orders"), { max: 60 }), /descrizione troncata a 60 caratteri/);
});

test("richiesta: percorso codificato, query, corpo JSON, e le richieste sbagliate si fermano prima del broker", () => {
  const { ops } = shop();
  assert.deepEqual(a.buildRequest(byName(ops, "get_order"), { orderId: "a/b c" }), { method: "GET", path: "/orders/a%2Fb%20c", query: {}, headers: { accept: "application/json" } });
  assert.throws(() => a.buildRequest(byName(ops, "get_order"), { orderId: ".." }), /orderId: value not allowed in the path/);
  assert.throws(() => a.buildRequest(byName(ops, "get_order"), { orderId: "" }), /not allowed/);
  assert.throws(() => a.buildRequest(byName(ops, "get_order"), {}), /missing required arguments.*orderId/);
  assert.throws(() => a.buildRequest(byName(ops, "get_order"), { orderId: "1", foo: 1 }), /unknown arguments.*foo/);
  assert.throws(() => a.buildRequest(byName(ops, "list_orders"), { limit: "tanti" }), /limit: expected integer/);
  assert.deepEqual(a.buildRequest(byName(ops, "list_orders"), { limit: 10, status: "open" }).query, { limit: "10", status: "open" });
  const post = a.buildRequest(byName(ops, "create_order"), { body: { items: [{ sku: "A", qty: 2 }] } });
  assert.equal(post.body, '{"items":[{"sku":"A","qty":2}]}');
  assert.equal(post.headers["content-type"], "application/json");
  assert.throws(() => a.buildRequest(byName(ops, "create_order"), {}), /body/);
  assert.throws(() => a.buildRequest(byName(ops, "get_order"), null), /oggetto/);
});

test("risposta: JSON compattato, errori segnalati, tetto con indicatore e integrale", () => {
  const ok = a.formatResponse({ status: 200, body: '{\n  "id": "o1"\n}' });
  assert.equal(ok.isError, false);
  assert.equal(ok.text, 'HTTP 200\n{"id":"o1"}');
  assert.equal(a.formatResponse({ status: 404, body: "no" }).isError, true);
  assert.equal(a.formatResponse({ status: 0 }).isError, true);
  assert.match(a.formatResponse({ status: 200, body: "x", truncated: true }).text, /troncata dal broker/);
  let saved = "";
  const big = a.formatResponse({ status: 200, body: JSON.stringify({ rows: "r".repeat(30000) }) }, { max: 2000, save: (t) => ((saved = t), "/work/full.txt") });
  assert.ok(big.text.length < 2600);
  assert.match(big.text, /Integrale in \/work\/full\.txt/);
  assert.ok(saved.length > 30000);
  assert.match(a.formatResponse({ status: 200, bodyBase64: "AAAA", bodyBytes: 3 }).text, /binario, 3 byte/);
});

test("cartella: un file per segreto, i file rotti si saltano e si segnalano", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-apis-"));
  fs.writeFileSync(path.join(dir, "shop.json"), JSON.stringify(SHOP));
  fs.writeFileSync(path.join(dir, "rotto.json"), "{ non json");
  fs.writeFileSync(path.join(dir, "vecchio.json"), JSON.stringify({ swagger: "2.0", paths: {} }));
  fs.writeFileSync(path.join(dir, "nota.txt"), "x");
  fs.writeFileSync(path.join(dir, "con spazi.json"), "{}");
  const c = a.loadCatalog(dir);
  assert.equal(c.ops.length, 5);
  assert.equal(c.bySecret.shop.operations, 5);
  assert.deepEqual(c.problems.map((p) => p.split(":")[0]).sort(), ["rotto.json", "vecchio.json"]);
  assert.deepEqual(a.loadCatalog(path.join(dir, "non-esiste")).ops, []);
});

// Catalogo grande: i token che entrano nel contesto non dipendono dal numero di operazioni.
const big = (n) => {
  const paths = {};
  const areas = ["customers", "invoices", "subscriptions", "payments", "products", "shipments", "coupons", "reports"];
  for (let i = 0; i < n; i++) {
    const area = areas[i % areas.length];
    paths[`/${area}/{id}/op${i}`] = { post: { operationId: `${area}Action${i}`, summary: `Esegue l'azione ${i} su ${area}`, description: `Operazione sintetica numero ${i} dell'area ${area}, con parametri e risposta strutturata.`, tags: [area], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { name: "dryRun", in: "query", schema: { type: "boolean" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { note: { type: "string" }, amount: { type: "integer" }, meta: { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } } } } } } }, responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" }, status: { type: "string" } } } } } } } } };
  }
  return { openapi: "3.0.0", paths };
};

test("token: una ricerca più una descrizione costano una frazione minima della descrizione intera", () => {
  for (const n of [100, 1000, 5000]) {
    const spec = big(n);
    const { ops } = a.operationsFrom(spec, "big");
    assert.equal(ops.length, n);
    const hits = a.search(ops, "azione 42 su customers", { limit: 5 });
    const used = m.estimateTokens(hits.map(a.line).join("\n")) + m.estimateTokens(a.describe(hits[0]));
    const whole = m.estimateTokens(JSON.stringify(spec));
    assert.ok(used < 700, `n=${n}: ${used} token per una ricerca e una descrizione`);
    assert.ok(used / whole < (n >= 1000 ? 0.01 : 0.1), `n=${n}: ${used} contro ${whole}`);
  }
});

test("permessi: lo stesso profilo MCP vale per `segreto.operazione`", () => {
  const policy = { allowedServers: ["shop"], deniedTools: ["shop.delete_*"], approvalRequired: ["shop.refund_*", "shop.create_order"] };
  assert.equal(m.decideId(policy, "shop", "list_orders").action, "allow");
  assert.equal(m.decideId(policy, "shop", "delete_order").action, "deny");
  assert.equal(m.decideId(policy, "shop", "refund_payment").action, "approve");
  assert.equal(m.decideId(policy, "altro", "list").action, "deny", "segreto non consentito");
  assert.equal(m.decideId(null, "x", "y").action, "allow");
});

test("strumenti: cerca, descrivi, chiama passano dal broker; permessi, approvazioni e metriche", async () => {
  const catalog = { ops: shop().ops, bySecret: {}, problems: [] };
  const sent = [], rec = [], refused = [];
  const mk = (policy, extra = {}) => a.createApiTools({
    catalog, policy: m.normalizePolicy(policy),
    usable: async () => new Set(["shop"]),
    broker: async (secret, req, command) => { sent.push({ secret, req, command }); return { status: 200, body: '{"id":"o1"}' }; },
    refuse: async (secret, command, why) => { refused.push({ secret, command, why }); return null; },
    record: (r) => rec.push(r), ...extra,
  });
  const t = mk({ deny: ["shop.delete_order"], approve: ["shop.refund_payment"] });
  const found = await t.search({ query: "ordine rimborso" });
  assert.match(found, /shop\.get_order/);
  assert.doesNotMatch(found, /delete_order/, "le operazioni vietate non si vedono nemmeno");
  assert.match(await t.describe({ id: "shop.get_order" }), /orderId/);
  await assert.rejects(() => t.describe({ id: "shop.delete_order" }), /non consentita/);
  const out = await t.call({ id: "shop.get_order", args: { orderId: "a/b" } });
  assert.match(out, /^HTTP 200\n\{"id":"o1"\}/);
  assert.equal(sent[0].req.path, "/orders/a%2Fb");
  assert.equal(sent[0].secret, "shop");
  await assert.rejects(() => t.call({ id: "shop.delete_order", args: { orderId: "1" } }), /non consentita/);
  assert.equal(sent.length, 1, "la chiamata vietata non arriva al broker");
  await assert.rejects(() => t.call({ id: "shop.get_order", args: {} }), /orderId/);
  assert.equal(sent.length, 1, "argomenti sbagliati si fermano prima del broker");
  await t.call({ id: "shop.refund_payment", args: { orderId: "9" } }).catch(() => {});
  assert.equal(refused.length, 1, "approve chiede l'autorizzazione prima di chiamare");
  assert.ok(rec.length >= 5 && rec.every((r) => r.via === "api" && !("args" in r)));
  const denied = mk(null, { refuse: async () => "Negato: no" });
  const p = mk({ approve: ["shop.*"] }, { refuse: async () => "Negato: no" });
  await assert.rejects(() => p.call({ id: "shop.get_order", args: { orderId: "1" } }), /Negato/);
  const nogrant = mk(null, { usable: async () => new Set(["altro"]) });
  assert.match(await nogrant.search({ query: "ordine" }), /Nessuna operazione/, "un segreto non concesso al team non si vede");
  const err = mk(null, { broker: async () => ({ status: 404, body: '{"error":"x"}' }) });
  await assert.rejects(() => err.call({ id: "shop.get_order", args: { orderId: "1" } }), /HTTP 404/);
  void denied;
});
