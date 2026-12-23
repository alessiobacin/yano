// Inventario deterministico: voci per tipo, hash stabile, incompleto o bloccato (K2, K3).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { inventory } = await import("../src/inventory.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-inv-"));
const write = (dir, file, content) => (fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }), fs.writeFileSync(path.join(dir, file), content));

function project(name, extra = {}) {
  const dir = path.join(tmp, name);
  write(dir, "package.json", JSON.stringify({ name, dependencies: { stripe: "1.0.0" } }));
  write(dir, "app/prezzi/page.tsx", "export default function Page() { return null; }\n");
  write(dir, "app/api/ordini/route.ts", "export async function POST(req) { return new Response('ok'); }\n");
  write(dir, "src/routes.mjs", 'router.get("/dashboard", h);\nrouter.get("/api/ordini", h);\n');
  write(dir, "jobs/expire-sessions.mjs", 'cron.schedule("*/5 * * * *", tick);\n');
  write(dir, "prisma/schema.prisma", "model Order {\n  id Int\n  total Int\n}\n");
  write(dir, "src/config.mjs", "export const key = process.env.STRIPE_KEY;\n");
  write(dir, ".env.example", "SECRET_TOKEN=s3cr3tvalue-non-mettere-nel-referto\n");
  for (const [f, c] of Object.entries(extra)) write(dir, f, c);
  return dir;
}

test("inventario: estrazione per tipo, ordine e hash stabile", () => {
  const dir = project("completo");
  const a = inventory(dir);
  assert.equal(a.complete, true);
  assert.ok(a.hash && /^[0-9a-f]{64}$/.test(a.hash));
  const ids = a.entries.map((e) => e.id);
  assert.deepEqual(ids, [...ids].sort());
  for (const expected of [
    "page:/app/prezzi/page.tsx",
    "api:POST /api/ordini",
    "api:GET /api/ordini",
    "route:/dashboard",
    "job:expire-sessions",
    "db:table:Order",
    "db:column:Order.id",
    "env:STRIPE_KEY",
    "env:SECRET_TOKEN",
    "integration:stripe",
  ]) assert.ok(ids.includes(expected), `manca ${expected} in ${ids.join(", ")}`);
  // Due esecuzioni sullo stesso progetto: stesso hash. Mai valori di variabili nel referto.
  assert.equal(inventory(dir).hash, a.hash);
  assert.ok(!JSON.stringify(a).includes("s3cr3tvalue-non-mettere-nel-referto"));
});

test("inventario: cambiare una rotta cambia l'hash", () => {
  const dir = project("hash");
  const before = inventory(dir).hash;
  write(dir, "src/routes.mjs", 'router.get("/dashboard2", h);\n');
  assert.notEqual(inventory(dir).hash, before);
});

test("inventario: un costrutto non riconosciuto ⇒ incompleto, hash null", () => {
  const dir = project("incompleto", { "src/bad.mjs": "router.get(percorsoDinamico, h);\n" });
  const inv = inventory(dir);
  assert.equal(inv.complete, false);
  assert.equal(inv.hash, null);
  assert.ok(inv.unrecognized.length >= 1);
  assert.match(inv.unrecognized[0].source, /^src\/bad\.mjs:\d+$/);
  assert.match(inv.unrecognized[0].reason, /route[\s\S]*without a literal path/);
});

test("inventario: le esclusioni dichiarate contano e tolgono dal perimetro", () => {
  const dir = project("escluso", { "vendor/bad.mjs": "router.get(percorsoDinamico, h);\n", ".refactor/inventory.json": JSON.stringify({ version: 1, exclude: ["vendor/"] }) });
  const inv = inventory(dir);
  assert.equal(inv.complete, true);
  assert.ok(inv.hash);
  assert.deepEqual(inv.excluded, [{ glob: "vendor/", count: 1 }]);
});

test("inventario: un percorso che non è un progetto è un errore", () => {
  const dir = path.join(tmp, "vuoto");
  fs.mkdirSync(dir, { recursive: true });
  assert.throws(() => inventory(dir), /is not a project \(package\.json is missing\)/);
});
