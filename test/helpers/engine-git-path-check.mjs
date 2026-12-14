// Difetto "unit non eseguito: spawnSync git ENOENT": il launcher dei controlli può passare
// un PATH con solo node. Ogni comando git del motore, compreso diffRange, deve trovare git.
import path from "node:path";

const { changedFiles, diffRange } = await import("../../src/git.mjs");
const previous = process.env.PATH;
const expectedFiles = changedFiles(process.cwd(), "HEAD");
const expectedDiff = diffRange(process.cwd(), "HEAD");
process.env.PATH = path.dirname(process.execPath);
try {
  const files = changedFiles(process.cwd(), "HEAD");
  if (files !== expectedFiles) throw new Error(`changedFiles con PATH ristretto ha letto un risultato diverso: ${files}`);
  const diff = diffRange(process.cwd(), "HEAD");
  if (diff !== expectedDiff) throw new Error("diffRange con PATH ristretto ha prodotto un diff diverso");
  console.log(`OK: git con PATH ristretto (${process.env.PATH})`);
} catch (err) {
  console.error(`FAIL: ${err?.code ? `spawnSync git ${err.code}` : err.message}`);
  process.exitCode = 1;
} finally {
  process.env.PATH = previous;
}
