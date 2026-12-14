// Difetto "unit non eseguito: spawnSync git ENOENT": il launcher dei controlli può passare
// un PATH con solo node. Ogni comando git del motore, compreso diffRange, deve trovare git.
import path from "node:path";

const { changedFiles, diffRange } = await import("../../src/git.mjs");
const previous = process.env.PATH;
process.env.PATH = path.dirname(process.execPath);
try {
  const files = changedFiles(process.cwd(), "HEAD");
  if (!files.includes("git.mjs")) throw new Error(`changedFiles non ha letto le modifiche: ${files}`);
  const diff = diffRange(process.cwd(), "HEAD");
  if (!diff.includes("diff --git")) throw new Error("diffRange non ha prodotto un diff con PATH ristretto");
  console.log(`OK: git con PATH ristretto (${process.env.PATH})`);
} catch (err) {
  console.error(`FAIL: ${err?.code ? `spawnSync git ${err.code}` : err.message}`);
  process.exitCode = 1;
} finally {
  process.env.PATH = previous;
}
