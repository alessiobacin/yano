import * as a from "../../src/apitools.mjs"; import * as m from "../../src/mcptools.mjs";
const big = (n) => {
  const paths = {};
  const areas = ["customers", "invoices", "subscriptions", "payments", "products", "shipments", "coupons", "reports"];
  for (let i = 0; i < n; i++) {
    const area = areas[i % areas.length];
    paths[`/${area}/{id}/op${i}`] = { post: { operationId: `${area}Action${i}`, summary: `Esegue l'azione ${i} su ${area}`, description: `Operazione sintetica numero ${i} dell'area ${area}, con parametri e risposta strutturata.`, tags: [area], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { name: "dryRun", in: "query", schema: { type: "boolean" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { note: { type: "string" }, amount: { type: "integer" }, meta: { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } } } } } } }, responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" }, status: { type: "string" } } } } } } } } };
  }
  return { openapi: "3.0.0", paths };
};

// Costo (stima locale, caratteri/4) di scoprire e descrivere UNA operazione contro il caricamento dell'intera specifica nel prompt.
const rows = [];
for (const n of [100, 1000, 5000]) {
  const spec = big(n);
  const { ops } = a.operationsFrom(spec, "big");
  const hits = a.search(ops, "azione 42 su customers", { limit: 5 });
  const used = m.estimateTokens(hits.map(a.line).join("\n")) + m.estimateTokens(a.describe(hits[0]));
  rows.push({ operations: n, specTokens: m.estimateTokens(JSON.stringify(spec)), searchPlusDescribeTokens: used });
}
console.log(JSON.stringify({ note: "stima locale, caratteri/4; specifica sintetica", rows }, null, 2));
