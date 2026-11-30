// Importatore deterministico da Paperclip alla cassaforte di yano. Logica pura: sorgente, cassaforte,
// team e broker arrivano iniettati, così si prova con dati finti. I valori vivono solo in memoria:
// nessun valore esce da qui (rapporto, Markdown e problemi hanno solo nomi, conteggi e motivi).
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME } from "./config.mjs";

const NAME_MAX = 64;

// Un nome che non rispetta le regole del broker fa fallire la scrittura in cassaforte: si normalizza
// qui, dove le regole sono una sola (`NAME_RE` di broker/lib/model.mjs, `ENV_NAME_RE` per l'uso mcp).
export const VAULT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,80}$/;

/** Nome in cassaforte: maiuscole, [A-Z0-9._-], prefisso PC_ se non inizia con una lettera o cifra. */
export function pcName(raw) {
  const up = String(raw ?? "").trim().toUpperCase().replace(/[^A-Z0-9._-]/g, "_").slice(0, NAME_MAX);
  const name = /^[A-Z]/.test(up) ? up : `PC_${up}`;
  return name.slice(0, NAME_MAX) || "PC_SECRET";
}

/** Nome di variabile d'ambiente per un MCP: `^[A-Z][A-Z0-9_]{1,80}$`. */
export function envName(raw) {
  const up = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, NAME_MAX);
  const name = /^[A-Z]/.test(up) && up.length > 1 ? up : `PC_${up}`;
  return name.slice(0, NAME_MAX) || "PC_SECRET";
}

const hash = (value) => createHash("sha256").update(String(value ?? "")).digest();
const sameValue = (a, b) => timingSafeEqual(hash(a), hash(b));

const isOauth = (r) => r.oauth === true || /oauth/i.test(r.provider ?? "") || /oauth/i.test(r.name ?? "") || /refresh_token$/i.test(r.name ?? "");
const isInternal = (r) => r.internal === true || /^paperclip/i.test(r.name ?? "") || /paperclip/i.test(r.provider ?? "");

/**
 * Selezione deterministica: scarta ciò che non va custodito, tiene una sola versione per nome e un
 * solo segreto per valore. Vince la versione massima, poi l'updatedAt più recente, poi il nome più
 * corto (poi alfabetico): stesso input, stesso risultato.
 */
export function select(records = []) {
  const excluded = [];
  const usable = [];
  for (const record of records) {
    if (!record.name || !record.value) excluded.push({ name: record.name ?? "(senza nome)", reason: "unreadable" });
    else if (isOauth(record)) excluded.push({ name: record.name, reason: "oauth_token" });
    else if (isInternal(record)) excluded.push({ name: record.name, reason: "paperclip_internal" });
    else usable.push(record);
  }

  const versions = new Map();
  for (const record of usable) {
    const key = `${record.company ?? ""}|${String(record.name).toLowerCase()}`;
    const best = versions.get(key);
    const newer = !best || record.version > best.version || (record.version === best.version && String(record.updatedAt ?? "") > String(best.updatedAt ?? ""));
    if (newer) {
      if (best) excluded.push({ name: best.name, reason: "old_version" });
      versions.set(key, record);
    } else excluded.push({ name: record.name, reason: "old_version" });
  }

  const byValue = new Map();
  for (const record of [...versions.values()].sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name))) {
    const digest = hash(record.value);
    const twin = byValue.get(digest.toString("hex"));
    if (twin && sameValue(twin.value, record.value)) excluded.push({ name: record.name, reason: "duplicate" });
    else byValue.set(digest.toString("hex"), record);
  }

  const kept = [...byValue.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { kept, excluded: excluded.sort((a, b) => a.name.localeCompare(b.name)) };
}

/** Un comando è eseguibile dal broker solo se è un file locale non scrivibile da gruppo o altri. */
export function localCommand(command, resolve = (c) => c) {
  const full = resolve(String(command ?? ""));
  if (typeof full !== "string" || !path.isAbsolute(full)) return null;
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || (st.mode & 0o022) !== 0) return null;
    return full;
  } catch {
    return null;
  }
}

const secretIndex = (snapshot = {}) => {
  const byName = new Map();
  const byHash = new Map();
  for (const [name, secret] of Object.entries(snapshot)) {
    byName.set(name, secret);
    // solo i generic custodiscono un valore confrontabile
    if (secret.kind !== "generic") continue;
    const digest = hash(secret.value).toString("hex");
    if (!byHash.has(digest) || name.length < byHash.get(digest).name.length) byHash.set(digest, { name, secret });
  }
  return { byName, byHash };
};

const sameUse = (a, b) => !!a && !!b && a.mode === b.mode && a.command === b.command && a.env === b.env && JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []);

/**
 * Orchestrazione: legge la sorgente, decide per ogni segreto, traduce gli MCP, propone i permessi e
 * (solo con `apply`) scrive. Restituisce `{report, markdown, exit}`.
 */
export async function run({ source, vault, teams, broker, flags = {}, now = () => new Date(), resolveCommand = (c) => c }) {
  const data = await source.read();
  const teamName = flags.team ?? null;
  const team = teamName ? teams.load(teamName) : null;
  if (teamName && !team) throw Object.assign(new Error(`team sconosciuto: ${teamName}`), { code: "PC_TEAM_UNKNOWN" });

  const when = now();
  const snapshot = vault.snapshot ? vault.snapshot() : {};
  const index = secretIndex(snapshot);
  const { kept, excluded } = select(data.secrets ?? []);

  const problems = [];
  const decisions = new Map(); // "company|nome" → {record, vaultName, action, use, reason}
  // Stesso nome in due company = stesso nome in cassaforte: vince la company più piccola, l'altra
  // finisce negli esclusi (mai un doppione silenzioso, mai una credenziale sbagliata).
  const wantedCount = new Map();
  for (const record of kept) wantedCount.set(pcName(record.name), (wantedCount.get(pcName(record.name)) ?? 0) + 1);
  const takenNames = new Set();
  const collisions = [];
  const ambiguous = new Set();
  for (const record of [...kept].sort((a, b) => String(a.company ?? "").localeCompare(String(b.company ?? "")) || a.name.localeCompare(b.name))) {
    const wanted = pcName(record.name);
    if (wantedCount.get(wanted) > 1) {
      if (takenNames.has(wanted)) {
        collisions.push({ name: record.name, reason: "name_collision" });
        ambiguous.add(String(record.name).toLowerCase());
        continue;
      }
      takenNames.add(wanted);
    }
    const existing = index.byName.get(wanted);
    let decision;
    if (existing) {
      decision = existing.kind === "generic" && sameValue(existing.value, record.value)
        ? { action: "already_present", vaultName: wanted }
        : { action: "conflict", vaultName: wanted, reason: "già in cassaforte con valore diverso: non toccato" };
    } else {
      const twin = index.byHash.get(hash(record.value).toString("hex"));
      decision = twin && sameValue(twin.secret.value, record.value)
        ? { action: "already_present", vaultName: twin.name, reason: "valore già in cassaforte con un altro nome" }
        : { action: "import", vaultName: wanted };
    }
    decisions.set(`${record.company ?? ""}|${record.name}`, { record, ...decision });
    if (decision.action === "conflict") problems.push({ code: "conflict", name: wanted, message: "già in cassaforte con valore diverso: non toccato" });
  }
  // il lettore scarta le buste ignote e i valori illeggibili: finiscono nel rapporto per nome
  const unreadable = (data.warns ?? [])
    .filter((w) => w.name && (w.code === "format_unknown" || w.code === "unreadable"))
    .map((w) => ({ name: w.name, reason: w.code }));
  const allExcluded = [...excluded, ...collisions, ...unreadable].sort((a, b) => a.name.localeCompare(b.name));

  // --- MCP: instradati, custoditi o senza segreto ---
  const byLower = new Map([...decisions.values()].map((d) => [String(d.record.name).toLowerCase(), d]));
  const lookup = (key) => {
    const lower = String(key ?? "").toLowerCase();
    return ambiguous.has(lower) ? { ambiguous: true } : byLower.get(lower) ?? null;
  };
  const routed = []; // {secretName, env, use}
  const mcpReport = [];
  const missingKeys = [];
  for (const mcp of [...(data.mcp ?? [])].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    // I nomi MCP arrivano dal DB remoto: solo [A-Za-z0-9._-]. Un `__proto__` qui finirebbe in
    // `team.mcpAvailable[nome] = voce` e inquinerebbe Object.prototype dell'intero processo.
    if (typeof mcp?.name !== "string" || !VAULT_NAME_RE.test(mcp.name)) {
      mcpReport.push({ name: String(mcp?.name), transport: mcp?.transport ?? "stdio", yano: "excluded", reason: "bad_name", secrets: [], roles: [], handshake: null });
      continue;
    }
    const keys = (mcp.envKeys ?? []).map(String);
    let yano = "routed";
    let reason = null;
    let envVar = null;
    let command = null;
    if (mcp.url && (mcp.headerKeys ?? []).length) reason = "header_requires_value";
    else if (mcp.url) reason = keys.length ? "transport_not_local" : "no_secret";
    else if ((mcp.argSecretRefs ?? []).length) reason = "secret_in_args";
    else if (!keys.length) reason = "no_secret";
    else if (keys.length > 1) reason = "needs_two_env";
    else if (!lookup(keys[0])) reason = "missing_key";
    else if (lookup(keys[0]).ambiguous) reason = "ambiguous_key";
    else if (lookup(keys[0]).action === "conflict") reason = "conflict";
    else if (!(command = localCommand(mcp.command, resolveCommand))) reason = "command_not_local";

    const secret = lookup(keys[0]) ?? undefined;
    if (reason === "no_secret") yano = "no_secret";
    else if (reason) yano = "custodied";
    if (reason === "missing_key") missingKeys.push({ mcp: mcp.name, key: keys[0] });
    if (yano === "routed") {
      envVar = envName(keys[0]);
      const use = { type: "program", mode: "mcp", command, args: [...(mcp.args ?? [])].map(String), env: envVar };
      const already = routed.find((r) => r.secretName === secret.vaultName);
      if (already && already.env !== envVar) {
        yano = "custodied";
        reason = "use_conflict";
      } else {
        if (!already) routed.push({ secretName: secret.vaultName, env: envVar, use });
        secret.use = use;
      }
    }
    mcpReport.push({
      name: mcp.name,
      transport: mcp.transport ?? "stdio",
      yano,
      reason,
      secrets: yano === "routed" ? [secret.vaultName] : keys.map((k) => (lookup(k)?.vaultName ?? pcName(k))),
      roles: [...new Set(mcp.roles ?? [])],
      handshake: yano === "routed" ? "not_run" : null,
    });
  }
  for (const m of mcpReport) if (m.yano === "custodied") problems.push({ code: m.reason, name: m.name, message: "MCP custodito: lo decide l'utente" });
  for (const m of mcpReport) if (m.yano === "excluded") problems.push({ code: m.reason, name: m.name, message: "MCP scartato: il nome non è ammesso (solo lettere, cifre, . _ -)" });

  // --- Permessi: proposta, mai automatica ---
  const usable = new Set(routed.map((r) => r.secretName));
  const proposals = new Map();
  for (const assignment of data.assignments ?? []) {
    const target = String(assignment.target ?? "");
    const role = target.includes(":") ? target.slice(target.indexOf(":") + 1) : target;
    const decision = lookup(assignment.secret);
    const secretName = decision?.vaultName ?? pcName(assignment.secret);
    const key = `${target}\u0000${secretName}`;
    if (proposals.has(key)) continue;
    let applicable = true;
    let reason = null;
    if (!team) { applicable = false; reason = "team_unknown"; }
    else if (!Object.hasOwn(team.agents ?? {}, role)) { applicable = false; reason = "role_unknown"; }
    else if (!decision || decision.action === "conflict" || !usable.has(secretName)) { applicable = false; reason = "custodied"; }
    // v27: il permesso è della coppia team/agente, quindi serve il ruolo (non solo il team)
    const agent = teamName && team && Object.hasOwn(team.agents ?? {}, role) ? `${teamName}/${role}` : null;
    proposals.set(key, {
      team: teamName,
      agent,
      target,
      yanoRoles: [role],
      secrets: [secretName],
      // senza team o senza ruolo il comando non esiste: niente segnaposto
      grant: agent ? `yano vault allow ${agent} ${secretName}` : null,
      applicable,
      reason,
      applied: false,
    });
  }
  const permissions = [...proposals.values()].sort((a, b) => a.target.localeCompare(b.target) || a.secrets[0].localeCompare(b.secrets[0]));

  // Un segreto che nessun MCP instrada resta custodito (`use:null`) ma **dichiarato**: senza un
  // programma non c'è modo di usarlo senza consegnare il valore a un agente, e decide l'utente.
  const custodiedSecrets = [...decisions.values()]
    .filter((d) => (d.action === "import" || d.action === "already_present") && !d.use)
    .map((d) => d.vaultName)
    .sort();
  for (const name of custodiedSecrets) {
    problems.push({ code: "custodied_secret", name, message: "nessun modo d'uso: dichiara il programma con yano vault use <nome> --program … --env VAR" });
  }

  // --- Scritture (solo con --apply) ---
  const dryRun = !flags.apply;
  if (!dryRun) {
    const fresh = [...decisions.values()].filter((d) => d.action === "import");
    if (fresh.length) {
      vault.addSecrets(fresh.map((d) => ({ name: d.vaultName, def: { kind: "generic", value: d.record.value, use: d.use ?? null } })));
    }
    // un segreto già presente non si modifica nel valore: si dichiara solo come gli agenti lo usano
    for (const d of routed) {
      const existing = index.byName.get(d.secretName);
      if (existing && !sameUse(existing.use, d.use)) vault.useSecret(d.secretName, d.use);
    }
    if (team) {
      const before = JSON.stringify(team.mcpAvailable ?? {});
      for (const m of mcpReport.filter((x) => x.yano === "routed")) {
        // solo chiavi proprie: `mcpAvailable["constructor"]` prenderebbe quella ereditata da Object
        const available = (team.mcpAvailable ??= {});
        const entry = Object.hasOwn(available, m.name) ? available[m.name] : { config: {}, needs: [], roles: [] };
        const use = routed.find((r) => r.secretName === m.secrets[0]).use;
        entry.config = { command: use.command, args: use.args, env: { [use.env]: `\${${use.env}}` }, exposure: "deferred" };
        entry.needs = [use.env];
        entry.roles = [...new Set([...(entry.roles ?? []), ...m.roles.filter((r) => Object.hasOwn(team.agents ?? {}, r))])];
        available[m.name] = entry;
      }
      if (JSON.stringify(team.mcpAvailable ?? {}) !== before) teams.save(team);
    }
    if (flags.applyPermissions) {
      for (const proposal of permissions.filter((p) => p.applicable)) {
        vault.grant(proposal.agent, proposal.secrets);
        proposal.applied = true;
      }
    }
    for (const m of mcpReport.filter((x) => x.yano === "routed")) {
      const result = await broker.handshake(m.secrets[0]).catch((e) => ({ handshake: "fail", error: String(e.code ?? e.message ?? "BROKER_DOWN") }));
      m.handshake = result.handshake;
      if (result.ms !== undefined) m.ms = result.ms;
      if (result.handshake !== "ok") {
        m.error = result.error ?? "HANDSHAKE_FAILED";
        problems.push({ code: "handshake", name: m.name, message: `handshake ${result.handshake}: ${m.error}` });
      }
    }
  }

  // --- Rapporto ---
  const expiredKeys = [...decisions.values()]
    .filter((d) => d.record.expiresAt && new Date(d.record.expiresAt).getTime() < when.getTime())
    .map((d) => d.vaultName)
    .sort();
  for (const name of expiredKeys) problems.push({ code: "expired_key", name, message: "chiave scaduta: va rigenerata su Paperclip" });
  const expiryUnknown = (data.warns ?? []).some((w) => w.code === "expiry_unknown");
  if (expiryUnknown) problems.push({ code: "expiry_unknown", name: null, message: "lo schema non ha la colonna di scadenza" });
  for (const m of missingKeys) problems.push({ code: "missing_key", name: m.mcp, message: `variabile ${m.key} senza segreto` });

  const secrets = [...decisions.values()]
    .map((d) => ({
      name: d.vaultName,
      paperclipName: d.record.name,
      vaultName: d.vaultName,
      action: d.action,
      agents: !!d.use,
      reason: d.reason ?? (custodiedSecrets.includes(d.vaultName) ? "no_program" : null),
      expiresAt: d.record.expiresAt ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const counts = {
    records: (data.secrets ?? []).length + unreadable.length,
    import: secrets.filter((s) => s.action === "import").length,
    alreadyPresent: secrets.filter((s) => s.action === "already_present").length,
    conflict: secrets.filter((s) => s.action === "conflict").length,
    excluded: allExcluded.length,
    mcp: {
      routed: mcpReport.filter((m) => m.yano === "routed").length,
      custodied: mcpReport.filter((m) => m.yano === "custodied").length,
      noSecret: mcpReport.filter((m) => m.yano === "no_secret").length,
      handshakeOk: mcpReport.filter((m) => m.handshake === "ok").length,
      handshakeFail: mcpReport.filter((m) => m.handshake === "fail").length,
      excluded: mcpReport.filter((m) => m.yano === "excluded").length,
    },
    missingKeys: missingKeys.length,
    expiredKeys: expiredKeys.length,
  };
  const blocked = counts.conflict > 0 || counts.mcp.custodied > 0 || counts.mcp.handshakeFail > 0 || counts.missingKeys > 0 || counts.expiredKeys > 0 || custodiedSecrets.length > 0 || counts.mcp.excluded > 0;
  const exit = blocked ? 1 : 0;

  const report = {
    version: 1,
    ok: exit === 0,
    dryRun,
    exit,
    source: {
      host: data.meta?.host ?? null,
      port: data.meta?.port ?? 22,
      paperclipHome: data.meta?.paperclipHome ?? null,
      secret: flags.source ?? null,
    },
    counts,
    secrets,
    mcp: mcpReport,
    permissions,
    excluded: allExcluded,
    expiredKeys,
    missingKeys,
    problems: problems.sort((a, b) => String(a.code).localeCompare(String(b.code)) || String(a.name).localeCompare(String(b.name))),
  };
  return { report, markdown: render(report), exit };
}

const yesNo = (b) => (b ? "sì" : "no");
// i codici restano nel JSON; il Markdown è per chi decide, quindi parla italiano
const ACTION = { import: "da importare", already_present: "già presente", conflict: "conflitto" };
// le proposte arrivano da un ruolo o da un agente: dirlo evita due righe identiche senza perché
const targetLabel = (t) => String(t ?? "").replace(/^role:/, "ruolo ").replace(/^agent:/, "agente ");

export function render(report) {
  const lines = [];
  const c = report.counts;
  lines.push(`# Import Paperclip → cassaforte${report.dryRun ? " (prova a vuoto)" : ""}`);
  lines.push(`sorgente: ${report.source.secret ?? "-"}${report.source.paperclipHome ? ` · ${report.source.paperclipHome}` : ""}`);
  lines.push(`segreti letti: ${c.records} · da importare: ${c.import} · già in cassaforte: ${c.alreadyPresent} · conflitti: ${c.conflict} · esclusi: ${c.excluded}`);
  if (report.excluded.length) lines.push(`esclusi: ${report.excluded.map((e) => `${e.name} (${e.reason})`).join(", ")}`);
  for (const s of report.secrets) {
    lines.push(`- ${s.name}${s.vaultName !== s.paperclipName ? ` ← ${s.paperclipName}` : ""}: ${ACTION[s.action] ?? s.action}${s.reason ? ` (${s.reason})` : ""} · agenti: ${yesNo(s.agents)}`);
  }
  // in prova a vuoto nessun handshake gira: dirlo, invece di mostrare «ok 0, falliti 0»
  const handshakeLine = report.dryRun ? "handshake: non eseguito (prova a vuoto)" : `handshake ok ${c.mcp.handshakeOk}, falliti ${c.mcp.handshakeFail}`;
  lines.push(`MCP: instradati ${c.mcp.routed}, custoditi ${c.mcp.custodied}, senza segreto ${c.mcp.noSecret}, scartati ${c.mcp.excluded} · ${handshakeLine}`);
  for (const m of report.mcp) lines.push(`- ${m.name}: ${m.yano}${m.reason && m.reason !== m.yano ? ` (${m.reason})` : ""}${m.handshake && m.handshake !== "not_run" ? ` · handshake ${m.handshake}` : ""}`);
  if (report.permissions.length) {
    lines.push("permessi proposti (nessuno concesso senza --apply-permissions):");
    for (const p of report.permissions) {
      const what = p.grant ?? `nessun comando senza --team (${p.secrets.join(", ")})`;
      lines.push(`- ${targetLabel(p.target)}: ${what} — ${p.applicable ? "proposto" : `non applicabile (${p.reason})`}${p.applied ? " · concesso" : ""}`);
    }
  }
  if (report.expiredKeys.length) lines.push(`chiavi scadute: ${report.expiredKeys.join(", ")}`);
  if (report.missingKeys.length) lines.push(`chiavi mancanti: ${report.missingKeys.map((m) => `${m.mcp}/${m.key}`).join(", ")}`);
  for (const p of report.problems) lines.push(`problema: ${p.code}${p.name ? ` ${p.name}` : ""} — ${p.message}`);
  lines.push(`esito: ${report.exit === 0 ? "a posto" : "ci sono cose da decidere"}`);
  if (report.dryRun) lines.push(`prova a vuoto: niente è stato scritto. per applicare: --apply${report.permissions[0]?.team ? "" : " --team <team>"} · i permessi solo con --apply-permissions`);
  return `${lines.join("\n")}\n`;
}

const FLAGS = { "--source": "source", "--team": "team", "--paperclip-home": "paperclipHome", "--pg-url": "pgUrl", "--key-file": "keyFile", "--timeout": "timeout", "--json": "json", "--remote-node": "remoteNode" };

export function parseArgs(argv = []) {
  const flags = { apply: false, applyPermissions: false, source: null, team: null, paperclipHome: null, pgUrl: null, timeout: 180, json: null, remoteNode: null, keyFile: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") flags.apply = true;
    else if (arg === "--apply-permissions") flags.applyPermissions = true;
    else if (FLAGS[arg]) flags[FLAGS[arg]] = argv[++i] ?? null;
    else throw Object.assign(new Error(`opzione non valida: ${arg}`), { code: "PC_BAD_ARGS" });
  }
  flags.timeout = Number(flags.timeout) || 180;
  return flags;
}

/**
 * Comando `yano import paperclip`. Solo host: un agente non lo lancia. Prova a vuoto senza `--apply`.
 * Nessuna scrittura se l'esito è bloccante (uscita 2).
 */
export async function command(argv = [], deps = {}) {
  const write = deps.write ?? ((line) => process.stdout.write(`${line}\n`));
  const env = deps.env ?? process.env;
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (e) {
    write(`${e.code}: ${e.message}`);
    return { exit: 2 };
  }
  if (env.YANO_AGENT) {
    write("PC_NOT_ON_HOST: l'import tocca i valori, quindi si lancia solo dal Mac (non da un agente)");
    return { exit: 2 };
  }
  if (!flags.source) {
    write("uso: yano import paperclip --source <segreto-ssh> [--team <team>] [--apply] [--apply-permissions]");
    return { exit: 2 };
  }
  if (flags.apply && !flags.team) {
    write("--apply richiede --team <team>: gli MCP importati vanno a un team (spenti)");
    return { exit: 2 };
  }
  if (flags.applyPermissions && !flags.apply) {
    write("--apply-permissions richiede --apply");
    return { exit: 2 };
  }

  const data = { source: deps.source, vault: deps.vault, teams: deps.teams, broker: deps.broker };
  try {
    if (!data.source) Object.assign(data, await realDeps(flags, env));
    const out = await run({ ...data, flags, resolveCommand: deps.resolveCommand });
    write(out.markdown);
    const file = flags.json ?? path.join(HOME, "paperclip-report.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out.report, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return { exit: out.exit, report: out.report };
  } catch (e) {
    const code = e.code ?? "PC_FAILED";
    write(`${code}: ${String(e.message ?? e).replace(/:[^:@/]*@/, ":***@")}`);
    // l'unico caso in cui l'utente deve cambiare invocazione: lo schema si adatta dopo il primo errore
    if (code === "PC_SCHEMA_UNSUPPORTED") write("nota: se il database Paperclip non è quello di default, passa --pg-url <url>");
    return { exit: 2, error: code };
  }
}

/** Dipendenze vere: SSH dal broker, cassaforte, team, handshake. Solo quando il comando gira davvero. */
async function realDeps(flags, env) {
  const [vaultMod, teamsMod, sourceMod, config] = await Promise.all([
    import("./vault.mjs"),
    import("./teams.mjs"),
    import("./paperclip/source.mjs"),
    import("./config.mjs"),
  ]);
  const teamDirOf = (name) => config.teamDir(name);
  return {
    source: await sourceMod.open({ secret: flags.source, paperclipHome: flags.paperclipHome, pgUrl: flags.pgUrl, keyFile: flags.keyFile, remoteNode: flags.remoteNode, timeoutMs: flags.timeout * 1000 }),
    vault: {
      list: () => vaultMod.list(),
      snapshot: () => vaultMod.snapshot(),
      addSecrets: (entries) => vaultMod.addSecrets(entries),
      useSecret: (name, use) => vaultMod.useSecret(name, use),
      grant: (team, names) => vaultMod.grant(vaultMod.dir, team, names),
    },
    teams: {
      load: (name) => (config.existsTeam(name) ? config.loadTeam(name) : null),
      save: (team) => config.writeJson(path.join(teamDirOf(team.name), "team.json"), team),
    },
    broker: await sourceMod.handshake(flags.timeout ? Math.min(flags.timeout, 30) * 1000 : 20000),
    resolveCommand: vaultMod.resolveCommand,
  };
}
