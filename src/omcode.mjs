// Grafo del codice su omni-memory: solo lettura per gli agenti, piu' l'indice del repo yano.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { omConfig, yanoScope, omCall } from "./omshim.mjs";
import { get as envGet } from "./env.mjs";

// Nel container (e sul Mac) gli agenti leggono dal gateway col token del team, mai con la chiave om.
// La chiave dedicata del motore (OMNI_CODE_KEY/URL) vince sulla configurazione om del computer.
export function codeConfig() {
  const gw = process.env.YANO_CODE_URL, token = process.env.YANO_TEAM_TOKEN;
  if (gw && token) return { url: gw.replace(/\/$/, ""), key: token };
  return engineCodeConfig();
}

export function engineCodeConfig() {
  const url = envGet("OMNI_CODE_URL"), key = envGet("OMNI_CODE_KEY");
  if (url && key) return { url: url.replace(/\/$/, ""), key };
  return omConfig();
}

export function codeScope() {
  const env = process.env.OMNI_YANO_SCOPE;
  // Un segnaposto non sostituito da pi vale come variabile assente.
  return env && !env.startsWith("${") ? env : yanoScope();
}

async function codeCall(op, params = {}, { cfg = codeConfig(), scope = codeScope() } = {}) {
  if (!cfg) throw new Error(`${op}: omni-memory non configurato (OMNI_CODE_URL e OMNI_CODE_KEY, oppure ~/.config/omni)`);
  if (!scope) throw new Error(`${op}: scope del progetto mancante (OMNI_YANO_SCOPE o .om/config.json)`);
  return omCall(cfg, op, { ...params, scopeId: scope }, 8000);
}

const read = (op) => (params = {}) => codeCall(op, params);
export const codeOverview = read("code_overview");
export const codeFind = read("code_find");
export const codeCallers = read("code_callers");
export const codeImpact = read("code_impact");
export const codeIndex = read("code_index");

function head(root) {
  const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

function readState(stateFile) {
  try { const s = JSON.parse(fs.readFileSync(stateFile, "utf8")); return s && typeof s.scopes === "object" ? s : { scopes: {} }; }
  catch { return { scopes: {} }; }
}

/** Reindicizza il repo se HEAD e' cambiato (dopo commit o merge). Non lancia mai: il motore non si ferma.
 * shortcut: reindex sincrono a ogni commit, se il repo cresce si passa a una coda; oggi ~1 chiamata HTTP. */
export async function reindexCode(root, { stateFile = path.join(process.env.YANO_HOME || path.join(process.env.HOME || ".", ".yano"), "code-index.json"), call = (op, params) => codeCall(op, params, { cfg: engineCodeConfig() }), log = () => {} } = {}) {
  const repo = path.resolve(root);
  const commit = head(repo);
  if (!commit) return { indexed: false, error: "commit corrente non leggibile" };
  const scope = codeScope();
  if (!scope) {
    const error = "scope del progetto mancante";
    log(`[code-index] ${error}`);
    return { indexed: false, commit, error };
  }
  const state = readState(stateFile);
  if (state.scopes[scope] === commit) return { indexed: false, commit };
  try {
    await call("code_index", { root: repo, commit });
    state.scopes[scope] = commit;
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmpFile = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(state));
    fs.renameSync(tmpFile, stateFile);
  } catch (err) {
    log(`[code-index] ${err.message}`);
    return { indexed: false, commit, error: err.message };
  }
  return { indexed: true, commit };
}
