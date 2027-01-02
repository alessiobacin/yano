// Un team in un file solo (yano-team/v1): controlli, impacchettamento, spacchettamento.
// Il file arriva da fuori: si accettano solo testi in cartelle note, mai Dockerfile né team che girano sul Mac.
import fs from "node:fs";
import path from "node:path";
import * as engine from "./engine.mjs";
import { ROOT, AUTO_MODEL, ENGINE_TYPES, readJson, writeJson, modelRuleErrors, resolveTeam, loadDeclaredLevels, validModelId } from "./config.mjs";
import { checkName } from "./env.mjs";
import { EXTENSIONS } from "./herdr.mjs";
import { fillShipped, isShipped } from "./shipped.mjs";

export const FORMAT = "yano-team/v1";
// Un agente da aggiungere a un team esistente: stessi vincoli, un ruolo solo.
export const AGENT_FORMAT = "yano-agent/v1";
const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const ALLOWED = /^(team\.json|README\.md|(prompts|skills|playbooks)\/[\w.-]+(\/[\w.-]+)*)$/;
const AGENT_ALLOWED = /^(README\.md|(prompts|skills)\/[\w.-]+(\/[\w.-]+)*)$/;
const APT = /^[a-z0-9][a-z0-9.+-]{1,80}$/;
// Versione esatta di Rust (es. 1.97.0): rustup la installa con rustfmt e clippy.
const RUST = /^\d+\.\d+\.\d+$/;
const NPM = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[\w.^~-]+)?$/;
const safePath = (f) => ALLOWED.test(f) && !f.split("/").includes("..");
const safeAgentPath = (f) => AGENT_ALLOWED.test(f) && !f.split("/").includes("..");

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.name === ".DS_Store" || e.isSymbolicLink()) return [];
    return e.isDirectory() ? walk(full, base) : [path.relative(base, full)];
  }).sort();
}

// Si percorre ogni playbook con agenti finti: deve arrivare al merge (contratto v36, A3.2).
function reachesMerge(playbook, team) {
  const stepOf = (task, status) => Object.keys(task.steps).find((id) => task.steps[id].status === status);
  const { task } = engine.createTask(playbook, { id: "sim", title: "sim", description: "", worktree: "/w", port: 1 });
  const done = (r) => r.ok;
  const total = () => (task.blocks?.list?.length ?? 1);
  for (let i = 0; i < 500 && task.status === "running"; i++) {
    // Una decisione in attesa va risolta e il rifiuto fa fallire la simulazione.
    if (task.pending) {
      const blocks = task.pending.kind === "proposal" ? [{ id: "b1", title: "tutto", inventory: task.inventory?.ids ?? [], paths: ["src/"] }] : undefined;
      if (!done(engine.decisionAwait(task, { kind: task.pending.kind, ok: true, by: "sim", blocks }))) return false;
      continue;
    }
    // Il gate dei percorsi (v17): dopo la dichiarazione si ammette il task.
    if (task.paths && task.admitted !== true) {
      if (!done(engine.admit(task))) return false;
      continue;
    }
    const merging = stepOf(task, "merging");
    if (merging) {
      engine.merged(task, merging, { ok: true });
      continue;
    }
    // I passi del motore: esito positivo simulato, con controllo di r.ok.
    const engineStep = (type, status, args) => {
      const id = stepOf(task, status);
      if (!id) return false;
      return done(args(id));
    };
    if (stepOf(task, "inventory")) { if (!engineStep("inventory", "inventory", (id) => engine.inventoryResult(task, id, { complete: true, hash: "h", entries: [{ id: "e1" }] }))) return false; continue; }
    if (stepOf(task, "stability")) { if (!done(engine.stabilityResult(task, stepOf(task, "stability"), { ok: true, hash: "h", resultsHash: "r", failures: [], tests: [] }))) return false; continue; }
    if (stepOf(task, "parity")) { if (!done(engine.parityResult(task, stepOf(task, "parity"), { verdict: "equal", coverage: { entries: 1, covered: 1, missing: [] } }))) return false; continue; }
    if (stepOf(task, "scanning")) { if (!done(engine.scanResult(task, stepOf(task, "scanning"), { status: "ok" }))) return false; continue; }
    if (stepOf(task, "visual_qa")) { if (!done(engine.visualResult(task, stepOf(task, "visual_qa"), { status: "skipped" }))) return false; continue; }
    const [role, a] = Object.entries(task.assignments)[0] ?? [];
    if (!role) return false;
    const d = playbook.steps.find((s) => s.id === a.step);
    const verdict = a.kind === "review" ? "approved" : a.kind === "gate" ? "passed" : "done";
    const args = { assignmentId: a.id, verdict, summary: "s", models: [team.agents[role]?.model] };
    // Consegne valide: il piano allowSkip esige paths e, se c'è design, il tipo frontend.
    if (a.kind === "work" && d.allowSkip) {
      args.paths = ["src/"];
      const plan = playbook.steps.find((s) => s.allowSkip)?.id;
      args.tests = (playbook.steps ?? []).filter((s) => !s.type && s.kind !== "gate" && !s.allowSkip && s.id !== plan).map((s) => ({ step: s.id, command: "node --test test/a.test.mjs", expected: "exit 0: i test passano" }));
      if (task.design?.types) args.frontend = "nessuna";
    }
    // I file finti di migration: servono all'ok di produzione (I2).
    if (d.id === "migration") args.files = ["consegne/refactoring/migrazione.md", "consegne/refactoring/rollback.md"];
    const sent = engine.submit(task, role, args);
    if (!sent.ok) return false;
    for (const e of sent.effects.filter((x) => x.type === "prove")) {
      const t = e.tests[0];
      const report = { step: e.step, command: t.command, expected: t.expected, status: "passed", exitCode: 0, durationMs: 1, output: "ok" };
      if (!engine.proofResult(task, e.step, { report }).ok) return false;
    }
  }
  return task.status === "done" || task.status === "review_pending";
}

export function validateTeam(dir) {
  const errors = [];
  const fail = (text) => errors.push(text);
  if (!fs.existsSync(path.join(dir, "team.json"))) return { errors: ["team.json is missing"], files: [] };
  let team;
  try {
    team = readJson(path.join(dir, "team.json"));
  } catch (err) {
    return { errors: [`team.json is not valid JSON: ${err.message}`], files: [] };
  }
  // Il Dockerfile di un team installato non viaggia: lo riscrive yano all'importazione.
  const files = walk(dir).filter((f) => f !== "Dockerfile");
  for (const f of files) {
    if (!safePath(f)) fail(`file not allowed: ${f} (only team.json, README.md, prompts/, skills/, playbooks/)`);
    else if (fs.statSync(path.join(dir, f)).size > 400_000 || fs.readFileSync(path.join(dir, f)).includes(0)) fail(`file troppo grande o binario: ${f}`);
  }
  if (!NAME.test(team.name ?? "")) fail("name: minuscole, numeri e trattini");
  if (!team.description) fail("description is missing");
  if (team.reportsTo !== undefined && team.reportsTo !== "cto" && team.reportsTo !== null) fail('reportsTo: only "cto" (or null) is allowed');
  const roles = Object.entries(team.agents ?? {});
  if (!roles.length) fail("no agent in agents");
  for (const [role, a] of roles) {
    if (!NAME.test(role)) fail(`invalid role: ${role}`);
    if (!a.prompt || !files.includes(`prompts/${a.prompt}`)) fail(`${role}: prompts/${a.prompt} is missing`);
    // L'id del modello arriva da fuori: si valida qui, non diventa mai un comando né un percorso.
    if (a.model && a.model !== AUTO_MODEL && !validModelId(a.model)) fail(`${role}: invalid model: ${a.model}`);
    for (const s of a.skills ?? []) if (!files.includes(`skills/${s}/SKILL.md`) && !isShipped(s)) fail(`${role}: skills/${s}/SKILL.md is missing`);
    for (const [name, m] of Object.entries(a.mcp ?? {})) if (!m.command && !m.url) fail(`${role}: MCP ${name} has neither command nor url`);
    // Capo dell'agente: solo per l'organigramma, ma deve indicare qualcuno che c'è e non chiudere un giro.
    if (a.reportsTo !== undefined) {
      const known = (r) => Object.hasOwn(team.agents, r) || (team.reportsTo === "cto" && r === "cto");
      const seen = new Set([role]);
      let boss = a.reportsTo;
      while (boss && boss !== "cto" && known(boss) && !seen.has(boss)) {
        seen.add(boss);
        boss = team.agents[boss].reportsTo;
      }
      if (!known(a.reportsTo)) fail(`${role}: reportsTo must be a role of the team${team.reportsTo === "cto" ? ' or "cto"' : ""}`);
      else if (seen.has(boss)) fail(`${role}: reportsTo goes in a circle`);
    }
  }
  // Mappa del design (§A del contratto v9): nomi di skill del team, mai percorsi arbitrari.
  if (team.design !== undefined) {
    const d = team.design && typeof team.design === "object" && !Array.isArray(team.design) ? team.design : null;
    const owned = new Set(roles.flatMap(([, a]) => a.skills ?? []));
    const slug = (v) => typeof v === "string" && /^[a-z0-9][a-z0-9-]*$/.test(v);
    if (!d) fail("design: it must be an object");
    else {
      const types = d.types ?? {};
      if (!Object.keys(types).length || typeof types !== "object") fail("design.types: at least one type is required");
      for (const [kind, skill] of Object.entries(types)) {
        if (!slug(kind)) fail(`design.types: invalid type: ${kind}`);
        if (!slug(skill)) fail(`design.types.${kind}: invalid skill name: ${skill}`);
        else if (!owned.has(skill)) fail(`design.types.${kind}: the team does not have the skill ${skill}`);
      }
      if (d.reserve !== undefined) {
        if (!slug(d.reserve)) fail(`design.reserve: invalid skill name: ${d.reserve}`);
        else if (!owned.has(d.reserve)) fail(`design.reserve: the team does not have the skill ${d.reserve}`);
      }
      if (d.brands !== undefined) {
        const b = d.brands ?? {};
        if (!/^[\w.-]+\/[\w.-]+$/.test(String(b.repository ?? ""))) fail("invalid design.brands.repository");
        if (!/^[0-9a-f]{40}$/.test(String(b.commit ?? ""))) fail("design.brands.commit: a commit of 40 hexadecimal characters is required");
        const tpl = String(b.path ?? "");
        if (tpl.split("{marchio}").length !== 2 || tpl.includes("..")) fail("design.brands.path: {marchio} is required once, without ..");
        if (!Number.isInteger(b.maxBytes) || b.maxBytes < 1 || b.maxBytes > 1048576) fail("design.brands.maxBytes: intero fra 1 e 1048576");
        const names = b.names;
        if (!Array.isArray(names) || !names.length) fail("design.brands.names: at least one brand is required");
        else {
          if (new Set(names).size !== names.length) fail("design.brands.names: no duplicates");
          for (const n of names) if (!/^[a-z0-9][a-z0-9.]*$/.test(String(n)) || String(n).includes("..")) fail(`design.brands.names: invalid brand: ${n}`);
        }
      }
      if (d.reference !== undefined) {
        const r = d.reference ?? {};
        if (!slug(String(r.tool ?? ""))) fail("design.reference.tool: a slug is required");
        if (!/^[0-9a-z][0-9a-z.+-]*$/.test(String(r.version ?? ""))) fail("design.reference.version: a pinned version is required");
      }
    }
  }
  for (const e of team.extensions ?? []) if (!EXTENSIONS[e]) fail(`unknown extension: ${e} (${Object.keys(EXTENSIONS).join(", ")})`);
  for (const p of team.dependencies?.apt ?? []) if (!APT.test(p)) fail(`invalid apt package: ${p}`);
  for (const p of team.dependencies?.npm ?? []) if (!NPM.test(p)) fail(`invalid npm package: ${p}`);
  if (team.dependencies?.rust !== undefined && !RUST.test(String(team.dependencies.rust))) fail(`invalid rust version: ${team.dependencies.rust} (x.y.z is required)`);
  for (const v of team.variables ?? []) {
    try {
      checkName(v.name);
    } catch (err) {
      fail(err.message);
    }
    if (/^LLMPROXY_|^TELEGRAM_/.test(v.name ?? "")) fail(`${v.name} is reserved to yano`);
    if (v.value || v.default) fail(`${v.name}: values do not go in the file, only name and description`);
  }
  // Valori scritti dove ci va ${NOME}: sarebbero segreti dentro il file.
  for (const [role, a] of roles) {
    for (const [name, m] of Object.entries(a.mcp ?? {})) {
      for (const [k, v] of Object.entries({ ...m.env, ...m.headers })) if (/KEY|TOKEN|SECRET|PASS|AUTH|CRED/i.test(k) && !/\$\{\w+\}/.test(String(v))) fail(`${role}/${name}: ${k} must reference a variable with \${NAME}`);
    }
  }
  const names = team.playbooks ?? [team.playbook];
  if (!names[0]) fail("playbook is missing");
  for (const name of names.filter(Boolean)) {
    const file = path.join(dir, "playbooks", `${name}.json`);
    if (!NAME.test(name) || !fs.existsSync(file)) {
      fail(`playbooks/${name}.json is missing`);
      continue;
    }
    try {
      const p = readJson(file);
      const ids = new Set(p.steps.map((s) => s.id));
      if (p.steps.at(-1)?.type !== "merge") fail(`${name}: the last step must have type merge`);
      // Il responsabile tecnico non è scritto nel team ma ne fa parte per chi dichiara `reportsTo`.
      const role = (r) => Boolean(team.agents?.[r]) || (team.reportsTo === "cto" && r === "cto");
      if (!role(p.escalateTo)) fail(`${name}: escalateTo must be a role of the team`);
      for (const s of p.steps) {
        for (const n of s.needs ?? []) if (!ids.has(n)) fail(`${name}/${s.id}: needs points to a step that does not exist (${n})`);
        if (!ENGINE_TYPES.has(s.type) && s.type !== "merge" && (!role(s.role) || !s.goal)) fail(`${name}/${s.id}: role (of the team) and goal are required`);
        if (!ENGINE_TYPES.has(s.type) && s.kind !== "gate" && !s.independent && !role(s.review)) fail(`${name}/${s.id}: review must be a role of the team`);
      }
      // Passi a blocchi (A3.3): id esistenti, perBlock, ruoli distinti, needs fuori dai blocchi.
      if (p.blocks !== undefined) {
        const list = p.blocks ?? [];
        if (!list.length) fail(`${name}: blocks vuoto`);
        const blockSteps = list.map((id) => p.steps.find((s) => s.id === id));
        if (blockSteps.some((s) => !s)) fail(`${name}: blocks names a step that does not exist (${list.filter((id) => !ids.has(id)).join(", ")})`);
        else {
          for (const s of blockSteps) if (!s.perBlock) fail(`${name}/${s.id}: in blocks but without perBlock`);
          const roles = blockSteps.map((s) => s.role);
          if (new Set(roles).size !== roles.length) fail(`${name}: i passi di blocks devono avere ruoli distinti`);
          for (const s of blockSteps) for (const n of s.needs ?? []) if (list.includes(n)) fail(`${name}/${s.id}: needs points to another blocks step`);
        }
      }
      // Una sola vista risolta (v32, B-bis): la usano le regole e la simulazione, che con i livelli
      // non troverebbe il modello scritto nel team.json.
      if (!errors.length) {
        let view;
        try {
          view = resolveTeam(team, p, loadDeclaredLevels());
        } catch (err) {
          fail(`${name}: ${err.message}`);
          continue;
        }
        for (const e of modelRuleErrors(view, p)) fail(`${name}: ${e}`);
        if (!errors.length && !reachesMerge(p, view)) fail(`${name}: simulating the flow never reaches the merge (check needs, review and models)`);
      }
    } catch (err) {
      fail(`playbooks/${name}.json: ${err.message}`);
    }
  }
  return { errors, files, team };
}

export function pack(dir, out) {
  const { errors, files, team } = validateTeam(dir);
  if (errors.length) throw new Error(`invalid team:\n- ${errors.join("\n- ")}`);
  const target = path.resolve(out ?? path.join(path.dirname(path.resolve(dir)), `${team.name}.yano-team.json`));
  writeJson(target, { format: FORMAT, name: team.name, description: team.description, files: Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")])) });
  return target;
}

export const isPackFile = (file) => {
  if (!file.endsWith(".json")) return false;
  try {
    return readJson(file).format === FORMAT;
  } catch {
    return false;
  }
};

export const isAgentFile = (file) => {
  if (!file.endsWith(".json")) return false;
  try {
    return readJson(file).format === AGENT_FORMAT;
  } catch {
    return false;
  }
};

// Tutto l'agente si controlla prima di scrivere: un errore e non si tocca il team.
export function validateAgent(pkg) {
  const errors = [];
  const fail = (text) => errors.push(text);
  const role = String(pkg?.role ?? "");
  if (pkg?.format !== AGENT_FORMAT) fail(`format not recognized (${FORMAT} or ${AGENT_FORMAT} is required)`);
  if (!NAME.test(role)) fail(`invalid role: ${role}`);
  const files = pkg?.files ?? {};
  for (const [f, content] of Object.entries(files)) {
    if (!safeAgentPath(f)) fail(`file not allowed in the package: ${f}`);
    else if (typeof content !== "string" || Buffer.byteLength(content) > 400_000 || content.includes("\0")) fail(`file troppo grande o binario: ${f}`);
  }
  const agent = pkg?.agent ?? {};
  if (!agent.prompt || !Object.hasOwn(files, `prompts/${agent.prompt}`)) fail(`${role}: prompts/${agent.prompt} is missing`);
  for (const s of agent.skills ?? []) if (!Object.hasOwn(files, `skills/${s}/SKILL.md`)) fail(`${role}: skills/${s}/SKILL.md is missing`);
  // Il livello è la scelta normale (v32); il modello esplicito resta l'eccezione dichiarata.
  if (agent.level !== undefined && !["manager", "worker"].includes(agent.level)) fail(`${role}: level deve essere manager o worker`);
  if (!agent.level && !agent.model) fail(`${role}: an explicit model or a level (manager, worker) is required`);
  else if (agent.model === AUTO_MODEL) fail(`${role}: an explicit model is required (with "${AUTO_MODEL}" there is no knowing who answers)`);
  if (agent.model && agent.model !== AUTO_MODEL && !validModelId(agent.model)) fail(`${role}: invalid model: ${agent.model}`);
  for (const [name, m] of Object.entries(agent.mcp ?? {})) {
    if (!m.command && !m.url) fail(`${role}: MCP ${name} has neither command nor url`);
    for (const [k, v] of Object.entries({ ...m.env, ...m.headers })) if (/KEY|TOKEN|SECRET|PASS|AUTH|CRED/i.test(k) && !/\$\{\w+\}/.test(String(v))) fail(`${role}/${name}: ${k} must reference a variable with \${NAME}`);
  }
  for (const v of pkg?.variables ?? []) {
    try {
      checkName(v.name);
    } catch (err) {
      fail(err.message);
    }
    if (v.value || v.default) fail(`${v.name}: values do not go in the file, only name and description`);
  }
  for (const e of pkg?.extensions ?? []) if (!EXTENSIONS[e]) fail(`unknown extension: ${e} (${Object.keys(EXTENSIONS).join(", ")})`);
  for (const p of pkg?.dependencies?.apt ?? []) if (!APT.test(p)) fail(`invalid apt package: ${p}`);
  for (const p of pkg?.dependencies?.npm ?? []) if (!NPM.test(p)) fail(`invalid npm package: ${p}`);
  if (pkg?.dependencies?.rust !== undefined && !RUST.test(String(pkg.dependencies.rust))) fail(`invalid rust version: ${pkg.dependencies.rust} (x.y.z is required)`);
  return errors;
}

// La sorgente è una cartella con agent.json e i file accanto: si impacchetta come un team.
export function packAgent(dir, out) {
  if (!fs.existsSync(path.join(dir, "agent.json"))) throw new Error("agent.json is missing");
  const meta = readJson(path.join(dir, "agent.json"));
  const files = walk(dir).filter((f) => f !== "agent.json");
  const bundle = { format: AGENT_FORMAT, ...meta, files: Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")])) };
  const errors = validateAgent(bundle);
  if (errors.length) throw new Error(`invalid package:\n- ${errors.join("\n- ")}`);
  const target = path.resolve(out ?? `${path.resolve(dir)}.yano-agent.json`);
  writeJson(target, bundle);
  return target;
}

export function unpack(file, dir) {
  const bundle = readJson(file);
  if (bundle.format !== FORMAT) throw new Error(`format not recognized (${FORMAT} is required)`);
  for (const [name, content] of Object.entries(bundle.files ?? {})) {
    if (!safePath(name) || typeof content !== "string") throw new Error(`file not allowed in the package: ${name}`);
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  const { errors, team } = validateTeam(dir);
  if (errors.length) throw new Error(`invalid package:\n- ${errors.join("\n- ")}`);
  fillShipped(dir, team);
  return dir;
}

// Il Dockerfile lo scrive yano, dalle sole dipendenze dichiarate.
/** Lo stesso Dockerfile con i pacchetti dei comandi aggiunti a mano agli agenti del team. */
export function withPackages(text, { apt = [], npm = [] } = {}) {
  for (const p of apt) if (!APT.test(p)) throw new Error(`invalid apt package: ${p}`);
  for (const p of npm) if (!NPM.test(p)) throw new Error(`invalid npm package: ${p}`);
  const run = `${apt.length ? `RUN apt-get update && apt-get install -y --no-install-recommends ${apt.join(" ")} && rm -rf /var/lib/apt/lists/*\n` : ""}${npm.length ? `RUN npm install -g ${npm.join(" ")} && npm cache clean --force\n` : ""}`;
  return run ? text.replace(/^ARG TEAM.*\n/m, (line) => `${line}${run}`) : text;
}

export function dockerfileFor(dependencies = {}, template = fs.readFileSync(path.join(ROOT, "teams", "base.Dockerfile"), "utf8")) {
  const { apt = [], npm = [], rust } = dependencies;
  if (rust !== undefined && !RUST.test(String(rust))) throw new Error(`invalid rust version: ${rust}`);
  for (const p of apt) if (!APT.test(p)) throw new Error(`invalid apt package: ${p}`);
  for (const p of npm) if (!NPM.test(p)) throw new Error(`invalid npm package: ${p}`);
  let run = "";
  if (rust) {
    // La toolchain sta in /opt/rust: rustup la legge, il cargo dir lo scrive l'utente node.
    // cargo scrive registry e cache in CARGO_HOME, quindi non basta renderlo leggibile (a+rX).
    // apt in un solo passaggio: build-essential serve al linker, curl a rustup.
    const packages = [...new Set([...apt, "curl", "ca-certificates", "build-essential"])];
    run += `ENV RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo PATH=/opt/rust/cargo/bin:$PATH\n`;
    run += `RUN apt-get update && apt-get install -y --no-install-recommends ${packages.join(" ")} && rm -rf /var/lib/apt/lists/* && curl -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain ${rust} -c rustfmt -c clippy && chmod -R a+rX /opt/rust/rustup && chown -R node:node /opt/rust/cargo\n`;
  } else if (apt.length) run += `RUN apt-get update && apt-get install -y --no-install-recommends ${apt.join(" ")} && rm -rf /var/lib/apt/lists/*\n`;
  if (npm.length) run += `RUN npm install -g ${npm.join(" ")} && npm cache clean --force\n`;
  return run ? template.replace("ARG TEAM\n", () => `ARG TEAM\n${run}`) : template;
}
