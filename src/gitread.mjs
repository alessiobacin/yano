// git in sola lettura: argv fisso, nessuna opzione scelta dall'agente, e niente codice preso dalla
// config del repository (pager, hook, textconv, driver esterni, fsmonitor).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectRoot, secretPath } from "./projects.mjs";

const LIMIT = 64 * 1024;
const REV = /^[A-Za-z0-9._~^/@-]+$/;

export const validRev = (rev) => typeof rev === "string" && rev !== "" && rev.length <= 200 && REV.test(rev) && !rev.startsWith("-");
// Il filesystem di macOS e Windows non distingue maiuscole: `.GIT` è `.git`.
export const validPath = (rel) => {
  if (typeof rel !== "string" || path.isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).some((s) => ["..", ".git"].includes(s.toLowerCase()));
};

// Il percorso si guarda per segmenti: `creds/secrets.json` è un segreto, non solo `.env` in radice.
const secretToken = (token) => secretPath(token.replace(/^[ab]\//, "").replace(/^"|"$/g, ""));

// Le righe che nominano un file escluso spariscono; per i diff sparisce il blocco intero.
export function filterExcluded(text) {
  const out = [];
  let skip = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ") || line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      skip = line.split(/\s+/).slice(2).some((t) => t !== "a/" && t !== "b/" && secretToken(t));
    } else if (line.startsWith("Binary files ")) {
      skip = line.split(/\s+/).some((t) => secretToken(t));
    }
    if (skip) continue;
    if (line.startsWith("diff --git ")) { out.push(line); continue; }
    // status: "XY percorso" oppure "XY vecchio -> nuovo"
    if (/^(.{2}|\?\?) /.test(line) && line.split(/\s+/).slice(1).some((t) => t !== "->" && secretToken(t))) continue;
    out.push(line);
  }
  return out.join("\n");
}

function argv(action, { rev, rel, lines }) {
  const n = Math.min(50, Math.max(1, Number.isInteger(lines) ? lines : 50));
  const devNull = os.devNull;
  // Opzioni globali: niente pager, e la config del repository non può far eseguire comandi.
  const base = ["--no-pager", "-c", "core.pager=cat", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, "-c", "diff.external="];
  const after = rel ? ["--", rel] : [];
  if (action === "status") return [...base, "status", "--porcelain=v1", "--branch", "--untracked-files=normal", ...after];
  if (action === "log") return [...base, "log", `--max-count=${n}`, "--format=%h %ad %s", "--date=short", ...after];
  if (action === "diff") return [...base, "diff", "--no-ext-diff", "--no-textconv", ...(rev && rev !== "HEAD" ? [rev] : []), ...after];
  if (action === "show") return [...base, "show", "--no-ext-diff", "--no-textconv", rev ?? "HEAD", ...after];
  throw new Error(`azione sconosciuta: ${action}`);
}

export function gitRead({ project, action = "status", path: rel, rev = "HEAD", lines = 50 } = {}) {
  const root = projectRoot(project);
  if (!fs.existsSync(path.join(root, ".git"))) throw new Error(`il progetto non è un repository git: ${root}`);
  if (rev !== undefined && !validRev(rev)) throw new Error(`opzione non ammessa: ${rev}`);
  if (rel !== undefined && !validPath(rel)) throw new Error(`opzione non ammessa: ${rel}`);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" };
  delete env.GIT_EXTERNAL_DIFF;
  delete env.PAGER;
  let out;
  try {
    out = execFileSync("git", argv(action, { rev, rel, lines }), { cwd: root, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    throw new Error(`git: ${String(err.stderr || err.message).split("\n")[0].slice(0, 300)}`);
  }
  const text = filterExcluded(String(out).trimEnd());
  return { project: root, action, text: text.length > LIMIT ? `${text.slice(0, LIMIT)}\n[troncato a ${LIMIT} byte]` : text };
}
