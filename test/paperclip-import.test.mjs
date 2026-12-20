// Importatore Paperclip: logica pura, sorgente finta in memoria, cassaforte finta. Nessun Postgres,
// nessuna rete, nessun valore in output (sentinelle grep-ate ovunque).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as pc from "../src/paperclip.mjs";
import * as source from "../src/paperclip/source.mjs";

const SENTINELS = ["FAKE-PC-SECRET-1", "FAKE-PC-SECRET-2", "FAKE-PC-SECRET-3", "FAKE-PC-SECRET-4", "FAKE-PC-SECRET-5", "FAKE-PC-SECRET-6", "FAKE-PC-SECRET-7"];
const S1 = SENTINELS[0];

const secret = (over = {}) => ({ id: "x", name: "X", provider: "p", version: 1, updatedAt: "2026-11-01T00:00:00Z", expiresAt: null, internal: false, oauth: false, value: S1, ...over });

function fakeVault(initial = {}) {
  const secrets = new Map(Object.entries(initial).map(([name, v]) => [name, { kind: "generic", value: v }]));
  const writes = [];
  return {
    writes,
    secrets,
    list: () => [...secrets].map(([name, s]) => ({ name, kind: s.kind, agents: !!s.use, use: s.use ?? null, teams: [] })),
    snapshot: () => Object.fromEntries(secrets),
    addSecrets: (entries) => {
      writes.push({ add: entries.map((e) => e.name) });
      for (const e of entries) secrets.set(e.name, { kind: e.def.kind, value: e.def.value, use: e.def.use ?? null });
    },
    useSecret: (name, use) => {
      writes.push({ use: name });
      secrets.set(name, { ...secrets.get(name), use });
    },
    grant: (team, names) => writes.push({ grant: { team, names } }),
  };
}

const fakeTeams = (teams) => {
  const writes = [];
  return {
    writes,
    load: (name) => teams[name] ?? null,
    save: (team) => {
      writes.push({ team: team.name });
      teams[team.name] = team;
    },
  };
};

const fakeBroker = (result = { handshake: "ok", ms: 5 }) => {
  const calls = [];
  return { calls, handshake: async (name) => (calls.push(name), typeof result === "function" ? result(name) : result) };
};

const team = () => ({ name: "dev", agents: { backend: { mcp: {} } }, mcpAvailable: {} });

const fixture = ({ mcps } = {}) => ({
  meta: { paperclipHome: "/home/pc", schema: {}, client: "fake" },
  secrets: [
    secret({ id: "s1", name: "NOTION_TOKEN", provider: "notion", version: 2, value: S1 }),
    secret({ id: "s2", name: "GITHUB_TOKEN", provider: "github", value: SENTINELS[1], expiresAt: "2020-01-01T00:00:00Z" }),
    secret({ id: "s3", name: "GOOGLE_OAUTH_TOKEN", provider: "google_oauth", oauth: true, value: SENTINELS[2] }),
    secret({ id: "s4", name: "paperclip-runtime", internal: true, provider: "paperclip", value: SENTINELS[3] }),
    secret({ id: "s5", name: "STRIPE_KEY", version: 1, updatedAt: "2026-01-01T00:00:00Z", value: "FAKE-OLD" }),
    secret({ id: "s6", name: "STRIPE_KEY", version: 3, updatedAt: "2026-11-01T00:00:00Z", value: SENTINELS[4] }),
    secret({ id: "s7", name: "NOTION_TOKEN_DUPLICATE_LONG", value: S1 }),
    secret({ id: "s8", name: "SENTRY_DSN", value: SENTINELS[5] }),
    secret({ id: "s9", name: "MISSING_PROVIDER_KEY", value: SENTINELS[6] }),
  ],
  mcp: mcps ?? [
    { name: "notion", transport: "stdio", command: process.execPath, args: ["-y", "@x/y"], envKeys: ["NOTION_TOKEN"], argSecretRefs: [], url: null, headerKeys: [], roles: ["backend"], agents: ["backend"] },
    { name: "double", transport: "stdio", command: process.execPath, args: [], envKeys: ["NOTION_TOKEN", "GITHUB_TOKEN"], argSecretRefs: [], url: null, headerKeys: [], roles: [], agents: [] },
    { name: "argsy", transport: "stdio", command: process.execPath, args: ["--token", "${SENTRY_DSN}"], envKeys: ["SENTRY_DSN"], argSecretRefs: ["SENTRY_DSN"], url: null, headerKeys: [], roles: [], agents: [] },
    { name: "remote", transport: "http", command: null, args: [], envKeys: ["SENTRY_DSN"], argSecretRefs: [], url: "https://mcp.test/", headerKeys: ["Authorization"], roles: [], agents: [] },
    { name: "nonlocal", transport: "stdio", command: "definitely-not-local-xyz", args: [], envKeys: ["STRIPE_KEY"], argSecretRefs: [], url: null, headerKeys: [], roles: [], agents: [] },
    { name: "needmissing", transport: "stdio", command: process.execPath, args: [], envKeys: ["NONEXISTENT_KEY"], argSecretRefs: [], url: null, headerKeys: [], roles: [], agents: [] },
    { name: "plainmcp", transport: "stdio", command: process.execPath, args: [], envKeys: [], argSecretRefs: [], url: null, headerKeys: [], roles: [], agents: [] },
  ],
  assignments: [
    { secret: "NOTION_TOKEN", target: "role:backend", targetKind: "role" },
    { secret: "NOTION_TOKEN", target: "role:frontend", targetKind: "role" },
    { secret: "GITHUB_TOKEN", target: "agent:backend", targetKind: "agent" },
  ],
  warns: [],
});

const run = async ({ data = fixture(), vault = fakeVault(), teams = fakeTeams({ dev: team() }), broker = fakeBroker(), flags = {} } = {}) => {
  const out = await pc.run({ source: { read: async () => data }, vault, teams, broker, flags: { team: "dev", ...flags }, now: () => new Date("2026-11-30T00:00:00Z") });
  return { ...out, vault, teams, broker };
};

const plain = (value) => JSON.stringify(value);

const noSentinels = (text) => {
  for (const s of SENTINELS) assert.ok(!text.includes(s), `sentinella in output: ${s}`);
};

test('pcName: nomi di cassaforte validi, prefisso per le cifre, variabili d\'ambiente per gli MCP', () => {
  assert.equal(pc.pcName("notion token"), "NOTION_TOKEN");
  assert.equal(pc.pcName("9lives"), "PC_9LIVES");
  assert.equal(pc.pcName("a.b-c_d"), "A.B-C_D");
  assert.equal(pc.pcName("x".repeat(80)).length, 64);
  assert.equal(pc.envName("A.B-C"), "A_B_C");
  assert.equal(pc.envName("9LIVES"), "PC_9LIVES");
  // le regole vere del broker: un nome che non le rispetta fa fallire la scrittura in cassaforte
  const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  const ENV_RE = /^[A-Z][A-Z0-9_]{1,80}$/;
  for (const raw of [".hidden", "-dash", "_under", "9x", "A", "ciao mondo", "àè", "x".repeat(90), "a:b/c"]) {
    assert.match(pc.pcName(raw), NAME_RE, `pcName(${raw})`);
    assert.match(pc.envName(raw), ENV_RE, `envName(${raw})`);
  }
});

test('prova a vuoto: elenca cosa importa, zero scritture, uscita 0', async () => {
  const clean = { meta: {}, secrets: [secret({ name: "notion-token", provider: "notion", value: S1 })], mcp: [
    { name: "notion", transport: "stdio", command: process.execPath, args: [], envKeys: ["notion-token"], argSecretRefs: [], url: null, headerKeys: [], roles: ["backend"], agents: ["backend"] },
  ], assignments: [{ secret: "notion-token", target: "role:backend", targetKind: "role" }], warns: [] };
  const r = await run({ data: clean });
  assert.equal(r.exit, 0);
  assert.equal(r.report.dryRun, true);
  assert.deepEqual(r.report.secrets.map((s) => [s.name, s.action]), [["NOTION-TOKEN", "import"]]);
  assert.deepEqual(r.vault.writes, []);
  assert.deepEqual(r.teams.writes, []);
  // il Markdown è ciò che l'utente copia: nessun `null` al posto del team, comando eseguibile
  assert.ok(!r.markdown.includes("allow null"), "nessun 'null' nel comando proposto");
  assert.ok(r.markdown.includes("yano vault allow dev/backend NOTION-TOKEN"), "comando copiabile nel Markdown");
  assert.ok(r.markdown.includes("NOTION-TOKEN ← notion-token: da importare"), "azioni in italiano nel Markdown");
  assert.ok(r.markdown.includes("prova a vuoto: niente è stato scritto"), "la prova a vuoto lo dice");
  noSentinels(plain(r.report) + r.markdown);
});

test('--apply: scrive in cassaforte una volta, MCP instradato e spento, handshake ok', async () => {
  const r = await run({ flags: { apply: true } });
  assert.equal(r.vault.writes.filter((w) => w.add).length, 1, "una sola scrittura per lotto");
  assert.equal(r.vault.writes.find((w) => w.add).add.length, 5);
  const notion = r.vault.secrets.get("NOTION_TOKEN");
  assert.equal(notion.use.mode, "mcp");
  assert.equal(notion.use.command, process.execPath);
  const entry = r.teams.load("dev").mcpAvailable.notion;
  assert.deepEqual(entry.needs, ["NOTION_TOKEN"]);
  assert.deepEqual(entry.roles, ["backend"]);
  assert.equal(entry.config.exposure, "deferred");
  assert.deepEqual(entry.config.env, { NOTION_TOKEN: "${NOTION_TOKEN}" });
  assert.deepEqual(r.teams.load("dev").agents.backend.mcp, {}, "l'MCP resta spento");
  assert.equal(r.report.mcp.find((m) => m.name === "notion").handshake, "ok");
  assert.equal(r.report.dryRun, false);
  noSentinels(plain(r.report) + r.markdown);
});

test('seconda esecuzione: tutto già presente, zero scritture, uscita 0', async () => {
  const vault = fakeVault();
  const teams = fakeTeams({ dev: team() });
  const first = await run({ vault, teams, flags: { apply: true } });
  assert.equal(first.exit, 1, "restano cose da decidere (MCP custoditi, chiavi scadute)");
  vault.writes.length = 0;
  teams.writes.length = 0;
  const second = await run({ vault, teams, flags: { apply: true } });
  assert.equal(second.report.counts.import, 0);
  assert.ok(second.report.secrets.every((s) => s.action === "already_present"));
  assert.deepEqual(vault.writes, []);
  assert.deepEqual(teams.writes, []);
});

test('conflitto: stesso nome e valore diverso → non si sovrascrive, uscita 1', async () => {
  const vault = fakeVault({ NOTION_TOKEN: "altro-valore" });
  const r = await run({ vault, flags: { apply: true } });
  const notion = r.report.secrets.find((s) => s.name === "NOTION_TOKEN");
  assert.equal(notion.action, "conflict");
  assert.ok(r.report.problems.some((p) => p.code === "conflict" && p.name === "NOTION_TOKEN"));
  assert.equal(vault.secrets.get("NOTION_TOKEN").value, "altro-valore", "la cassaforte non si tocca");
  assert.equal(vault.secrets.get("NOTION_TOKEN").use, undefined);
  assert.ok(!vault.writes.some((w) => w.add?.includes("NOTION_TOKEN")));
  assert.ok(!vault.writes.some((w) => w.use === "NOTION_TOKEN"));
  assert.equal(r.exit, 1);
  // un MCP che dipende da un conflitto non è instradabile: resta custodito
  assert.equal(r.report.mcp.find((m) => m.name === "notion").reason, "conflict");
});

test('dedupe per valore: riconosce l\'import manuale e non crea doppioni', async () => {
  const vault = fakeVault({ VECCHIO_NOME_NOTION: S1 });
  const r = await run({ vault, flags: { apply: true } });
  const notion = r.report.secrets.find((s) => s.paperclipName === "NOTION_TOKEN");
  assert.equal(notion.action, "already_present");
  assert.equal(notion.vaultName, "VECCHIO_NOME_NOTION");
  assert.equal(vault.secrets.has("NOTION_TOKEN"), false, "nessun doppione");
  // l'MCP instradato punta al segreto esistente, con la variabile che il programma si aspetta
  assert.equal(vault.secrets.get("VECCHIO_NOME_NOTION").use.mode, "mcp");
  assert.equal(vault.secrets.get("VECCHIO_NOME_NOTION").use.env, "NOTION_TOKEN");
  assert.deepEqual(r.teams.load("dev").mcpAvailable.notion.config.env, { NOTION_TOKEN: "${NOTION_TOKEN}" });
});

test('esclusioni deterministiche: oauth, identità interne, versioni vecchie, doppioni', async () => {
  const r = await run();
  const excluded = r.report.excluded;
  assert.deepEqual(excluded.map((e) => [e.name, e.reason]).sort(), [
    ["GOOGLE_OAUTH_TOKEN", "oauth_token"],
    ["NOTION_TOKEN_DUPLICATE_LONG", "duplicate"],
    ["STRIPE_KEY", "old_version"],
    ["paperclip-runtime", "paperclip_internal"],
  ]);
  assert.equal(r.report.counts.records, 9);
  assert.equal(r.report.counts.excluded, 4);
  assert.equal(r.report.counts.import, 5); // NOTION_TOKEN, GITHUB_TOKEN, STRIPE_KEY(v3), SENTRY_DSN, MISSING_PROVIDER_KEY
});

test('MCP: uno instradato, gli altri custoditi coi quattro motivi, nessuno acceso', async () => {
  const r = await run({ flags: { apply: true } });
  const byName = Object.fromEntries(r.report.mcp.map((m) => [m.name, m]));
  assert.equal(byName.notion.yano, "routed");
  assert.equal(byName.double.reason, "needs_two_env");
  assert.equal(byName.argsy.reason, "secret_in_args");
  assert.equal(byName.remote.reason, "header_requires_value");
  assert.equal(byName.nonlocal.reason, "command_not_local");
  assert.equal(byName.needmissing.reason, "missing_key");
  assert.equal(byName.plainmcp.yano, "no_secret");
  assert.deepEqual(Object.keys(r.teams.load("dev").mcpAvailable), ["notion"]);
  for (const name of ["double", "argsy", "remote", "nonlocal", "needmissing"]) {
    assert.equal(r.report.mcp.find((m) => m.name === name).yano, "custodied");
  }
  noSentinels(plain(r.report) + r.markdown);
});

test('permessi: solo proposti, applicati solo con --apply-permissions e solo se applicable', async () => {
  const dry = await run();
  assert.equal(dry.vault.writes.some((w) => w.grant), false);
  assert.ok(dry.report.permissions.every((p) => p.applied === false));
  const unknown = dry.report.permissions.find((p) => p.target === "role:frontend");
  assert.equal(unknown.applicable, false);
  assert.equal(unknown.reason, "role_unknown");
  // GITHUB_TOKEN non è instradato: concesso non servirebbe a nessun agente
  const unusable = dry.report.permissions.find((p) => p.target === "agent:backend");
  assert.equal(unusable.applicable, false);
  assert.equal(unusable.reason, "custodied");

  const vault = fakeVault();
  const applied = await run({ vault, flags: { apply: true, applyPermissions: true } });
  const grants = vault.writes.filter((w) => w.grant);
  assert.deepEqual(grants.map((g) => [g.grant.team, g.grant.names]), [["dev/backend", ["NOTION_TOKEN"]]]);
  assert.equal(applied.report.permissions.find((p) => p.target === "role:backend").applied, true);
  assert.ok(!applied.report.permissions.find((p) => p.target === "role:frontend").applied);
  assert.ok(!applied.report.permissions.find((p) => p.target === "agent:backend").applied);
});

test('esclusi dal lettore (busta ignota, illeggibile) finiscono nel rapporto', async () => {
  const data = { ...fixture(), warns: [{ code: "format_unknown", name: "BUSTA_STRANA", message: "BUSTA_STRANA: busta kms non riconosciuta" }, { code: "mcp_table_missing", message: "nessuna tabella MCP" }] };
  const r = await run({ data });
  assert.deepEqual(r.report.excluded.filter((e) => ["format_unknown", "unreadable"].includes(e.reason)), [{ name: "BUSTA_STRANA", reason: "format_unknown" }]);
  assert.equal(r.report.counts.records, 10, "il conteggio include i record che il lettore ha scartato");
});

test('segreto nuovo senza MCP: custodito con motivo, mai use:null silenzioso', async () => {
  const data = {
    meta: {},
    secrets: [secret({ id: "s1", name: "SENTRY_DSN", value: SENTINELS[5] })],
    mcp: [],
    assignments: [{ secret: "SENTRY_DSN", target: "role:backend", targetKind: "role" }],
    warns: [],
  };
  const r = await run({ data, flags: { apply: true } });
  const sentry = r.report.secrets.find((s) => s.name === "SENTRY_DSN");
  assert.equal(sentry.action, "import");
  assert.equal(sentry.agents, false);
  assert.equal(sentry.reason, "no_program", "il motivo si dice, non si lascia null");
  assert.ok(r.report.problems.some((p) => p.code === "custodied_secret" && p.name === "SENTRY_DSN"));
  // nessun programma inventato: il valore resta custodito finché non decide l'utente
  assert.equal(r.vault.secrets.get("SENTRY_DSN").use, null);
  const proposal = r.report.permissions.find((p) => p.secrets.includes("SENTRY_DSN"));
  assert.equal(proposal.applicable, false);
  assert.equal(proposal.reason, "custodied");
  assert.equal(r.exit, 1, "un segreto custodito è una cosa da decidere");
  assert.ok(!r.markdown.includes("allow null"));
});

test('team non indicato: proposta non applicabile senza comando col segnaposto', async () => {
  const r = await run({ flags: { team: null } });
  assert.ok(r.report.permissions.length > 0);
  for (const p of r.report.permissions) {
    assert.equal(p.applicable, false);
    assert.equal(p.reason, "team_unknown");
    assert.equal(p.grant, null, "senza team non esiste un comando copiabile");
  }
  // le righe delle proposte non devono contenere un comando finto: il `<team>` del suggerimento
  // finale ("per applicare: --apply --team <team>") è un altro discorso, e va bene
  const proposalLines = r.markdown.split("\n").filter((l) => /^- (ruolo|agente) /.test(l));
  assert.equal(proposalLines.length, r.report.permissions.length);
  for (const line of proposalLines) assert.ok(!/vault allow|<team>|null/.test(line), line);
  assert.ok(r.markdown.includes("nessun comando senza --team"), "il motivo si legge");
});

test('rapporto: chiavi scadute e mancanti per nome, uscita 1', async () => {
  const r = await run();
  assert.deepEqual(r.report.expiredKeys, ["GITHUB_TOKEN"]);
  assert.deepEqual(r.report.missingKeys.map((m) => [m.mcp, m.key]), [["needmissing", "NONEXISTENT_KEY"]]);
  assert.equal(r.exit, 1);
  assert.equal(r.report.exit, 1);
});

test('comando: rifiuta un agente, scrive il rapporto 0600, esce 2 senza scrivere su errore di schema', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pc-cmd-"));
  const file = path.join(dir, "report.json");
  const data = fixture();
  const vault = fakeVault();
  const out = [];
  const agent = await pc.command(["--source", "otomatik", "--json", file], {
    source: { read: async () => data }, vault, teams: fakeTeams({ dev: team() }), broker: fakeBroker(),
    env: { YANO_AGENT: "backend-1" }, write: (l) => out.push(l),
  });
  assert.equal(agent.exit, 2);
  assert.match(out.join("\n"), /PC_NOT_ON_HOST/);
  assert.deepEqual(vault.writes, []);

  const ok = await pc.command(["--source", "otomatik", "--json", file], {
    source: { read: async () => data }, vault, teams: fakeTeams({ dev: team() }), broker: fakeBroker(), env: {}, write: (l) => out.push(l),
  });
  assert.equal(ok.exit, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  noSentinels(fs.readFileSync(file, "utf8") + out.join("\n"));

  const broken = await pc.command(["--source", "otomatik", "--json", path.join(dir, "r2.json")], {
    source: { read: async () => { throw Object.assign(new Error("schema non riconosciuto"), { code: "PC_SCHEMA_UNSUPPORTED" }); } },
    vault: fakeVault(), teams: fakeTeams({ dev: team() }), broker: fakeBroker(), env: {}, write: (l) => out.push(l),
  });
  assert.equal(broken.exit, 2);
  assert.match(out.join("\n"), /passa --pg-url/, "errore di schema: dice come riprovare");
  assert.equal(fs.existsSync(path.join(dir, "r2.json")), false, "niente scritto quando è bloccante");
});

test('--apply richiede --team: senza, uscita 2 e nessuna scrittura', async () => {
  const vault = fakeVault();
  const out = [];
  const r = await pc.command(["--source", "otomatik", "--apply", "--json", path.join(os.tmpdir(), `pc-${process.pid}.json`)], {
    source: { read: async () => fixture() }, vault, teams: fakeTeams({ dev: team() }), broker: fakeBroker(), env: {}, write: (l) => out.push(l),
  });
  assert.equal(r.exit, 2);
  assert.match(out.join("\n"), /--team/);
  assert.deepEqual(vault.writes, []);
});

test('trasporto: il timeout richiesto arriva alla sessione SSH e il canale si chiude', async () => {
  const seen = [];
  const session = {
    run: async (cmd, opts) => {
      seen.push({ cmd, opts });
      return { code: 0, stdout: '{"type":"meta","schema":{}}\n{"type":"end","counts":{}}\n', stderr: "" };
    },
    close: () => seen.push("closed"),
  };
  const opened = await source.open({
    secret: "otomatik", paperclipHome: "/h", timeoutMs: 5000, env: {},
    openSession: async (opts) => (seen.push({ opened: opts }), session),
    loadSecret: () => ({ kind: "ssh", host: "h.test", port: 22 }),
    vaultHome: "/tmp/nessuna",
  });
  const data = await opened.read();
  const opening = seen.find((s) => s.opened).opened;
  assert.equal(opening.timeoutMs, 5000, "il timeout del comando deve valere anche per la sessione");
  assert.equal(opening.as, "admin");
  assert.match(seen.find((s) => s.cmd).cmd, /^node - --home=/);
  assert.ok(seen.includes("closed"));
  assert.equal(data.meta.schema && typeof data.meta.schema, "object");
});

test('trasporto reale: la password di --pg-url viaggia su stdin e ambiente, mai nell argv remoto', async () => {
  const PW = "Segreta-Trasporto-1";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-pc-transport-"));
  const psql = path.join(dir, "psql");
  // il client finto fallisce se vede la password in argv o se non la riceve per ambiente
  fs.writeFileSync(psql, `#!/usr/bin/env node
const sql = process.argv.slice(2).join(" ");
if (sql.includes(${JSON.stringify(PW)})) { process.stderr.write("password in argv"); process.exit(9); }
if (process.env.PGPASSWORD !== ${JSON.stringify(PW)}) { process.stderr.write("PGPASSWORD assente"); process.exit(8); }
if (/information_schema/.test(sql)) console.log(JSON.stringify([{ table_name: "company_secrets", column_name: "name" }, { table_name: "company_secrets", column_name: "encrypted_value" }]));
else console.log(JSON.stringify([{ id: "1", name: "notion", provider: "notion", version: 1, updatedAt: null, expiresAt: null, internal: false, oauth: false, value: "plain:${S1}", company: null }]));
`);
  fs.chmodSync(psql, 0o755);

  const seen = [];
  const openSession = async (opts) => {
    seen.push({ opened: opts });
    return {
      run: async (cmd, runOpts) => {
        seen.push({ cmd, stdin: runOpts.stdin });
        // il "server" è un processo locale senza PGPASSWORD: come una sessione ssh
        const r = spawnSync(process.execPath, ["-", ...cmd.split(" ").slice(2)], {
          input: runOpts.stdin,
          encoding: "utf8",
          env: { ...process.env, PAPERCLIP_PG_BIN: psql, PGPASSWORD: "", PAPERCLIP_SECRETS_MASTER_KEY_FILE: "" },
        });
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      },
      close: () => seen.push("closed"),
    };
  };
  const src = await source.open({
    secret: "otomatik", paperclipHome: "/h", pgUrl: `postgres://pc:${PW}@db.test:5432/pc`, timeoutMs: 5000,
    openSession, loadSecret: () => ({ kind: "ssh", host: "h.test", port: 22 }), vaultHome: "/x",
  });
  const command = seen.find((s) => s.cmd).cmd;
  assert.equal(command.includes(PW), false, "la password non deve stare nel comando ssh");
  assert.ok(command.includes("postgres://pc@db.test:5432/pc"), command);
  assert.equal(seen.find((s) => s.stdin).stdin.includes(PW), true, "la password passa sullo stdin del canale");

  const data = await src.read();
  assert.deepEqual(data.secrets.map((x) => [x.name, x.value]), [["notion", S1]]);
  const r = await pc.run({ source: src, vault: fakeVault(), teams: fakeTeams({ dev: team() }), broker: fakeBroker(), flags: { team: "dev" } });
  assert.equal(r.report.counts.import, 1);
  assert.ok(!JSON.stringify(r.report).includes(PW));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('gli avvisi del trasporto conservano il nome e diventano esclusi nel rapporto', async () => {
  const stdout = [
    '{"type":"meta","schema":{}}',
    '{"type":"warn","code":"format_unknown","name":"STRANA","message":"STRANA: busta kms non riconosciuta"}',
    '{"type":"end","counts":{}}',
  ].join("\n");
  const data = source.collect(source.parseFrames(stdout));
  assert.equal(data.warns[0].name, "STRANA");
  assert.equal(data.warns[0].record, undefined, "dal frame si copia solo ciò che serve");
  const r = await run({ data });
  assert.deepEqual(r.report.excluded, [{ name: "STRANA", reason: "format_unknown" }]);
  assert.equal(r.report.counts.records, 1);
});

test('nome MCP ostile (__proto__): niente prototype pollution, escluso nel rapporto', async () => {
  const data = {
    meta: {},
    secrets: [secret({ id: "t", name: "TOK", value: SENTINELS[0] })],
    mcp: [
      { name: "__proto__", transport: "stdio", command: process.execPath, args: [], envKeys: ["TOK"], argSecretRefs: [], url: null, headerKeys: [], roles: [], agents: [] },
      // anche i ruoli arrivano dal remoto: `agents["__proto__"]` è truthy, ma non è un ruolo del team
      { name: "okmcp", transport: "stdio", command: process.execPath, args: [], envKeys: ["TOK"], argSecretRefs: [], url: null, headerKeys: [], roles: ["__proto__"], agents: ["__proto__"] },
      // `constructor` e una chiave ammessa: non deve leggere quella ereditata
      { name: "constructor", transport: "stdio", command: process.execPath, args: [], envKeys: ["TOK"], argSecretRefs: [], url: null, headerKeys: [], roles: [], agents: [] },
    ],
    assignments: [{ secret: "TOK", target: "role:__proto__", targetKind: "role" }],
    warns: [],
  };
  const r = await run({ data, flags: { apply: true } });
  assert.equal({}.config, undefined, "il prototipo non deve essere inquinato");
  assert.ok(!("config" in teamSaved()), "nessuna voce fantasma nel team");
  const bad = r.report.mcp.find((m) => m.name === "__proto__");
  assert.equal(bad.yano, "excluded");
  assert.equal(bad.reason, "bad_name");
  assert.equal(r.report.counts.mcp.excluded, 1);
  assert.ok(r.report.problems.some((p) => p.code === "bad_name" && p.name === "__proto__"));
  // un ruolo che non appartiene al team (o che è il prototipo) non entra nei permessi né negli MCP
  const permission = r.report.permissions.find((p) => p.target === "role:__proto__");
  assert.equal(permission.applicable, false);
  assert.equal(permission.reason, "role_unknown");
  assert.deepEqual(teamSaved().okmcp?.roles ?? [], []);
  const saved = teamSaved();
  assert.equal(Object.hasOwn(saved, "constructor"), true);
  assert.deepEqual(saved.constructor, { config: { command: process.execPath, args: [], env: { TOK: "${TOK}" }, exposure: "deferred" }, needs: ["TOK"], roles: [] });
  assert.equal(r.exit, 1);
  noSentinels(plain(r.report) + r.markdown);

  function teamSaved() {
    return (r.teams ?? { load: () => ({}) }).load("dev").mcpAvailable ?? {};
  }
});

test('stesso nome in due company: nessuna collisione silenziosa', async () => {
  const data = {
    meta: {},
    secrets: [
      secret({ id: "a", name: "API_KEY", company: "A", value: SENTINELS[0] }),
      secret({ id: "b", name: "API_KEY", company: "B", value: SENTINELS[1] }),
    ],
    mcp: [{ name: "m", transport: "stdio", command: process.execPath, args: [], envKeys: ["API_KEY"], argSecretRefs: [], url: null, headerKeys: [], roles: [], agents: [] }],
    assignments: [],
    warns: [],
  };
  const r = await run({ data });
  assert.deepEqual(r.report.secrets.map((s) => [s.paperclipName, s.action]), [["API_KEY", "import"]]);
  assert.deepEqual(r.report.excluded.map((e) => [e.name, e.reason]), [["API_KEY", "name_collision"]]);
  assert.equal(r.report.mcp[0].yano, "custodied");
  assert.equal(r.report.mcp[0].reason, "ambiguous_key");
  assert.equal(r.report.counts.records, 2);
});

test('trasporto: lo script va su stdin, nessun valore in argv', () => {
  const script = fs.readFileSync(new URL("../src/paperclip/reader.mjs", import.meta.url), "utf8");
  const cmd = source.remoteCommand({ paperclipHome: "/home/pc" });
  assert.match(cmd, /^node - --home=/);
  assert.equal(cmd.includes(S1), false);
  // la master key del server non è nell'ambiente di una sessione ssh: si passa il percorso
  assert.match(source.remoteCommand({ paperclipHome: "/h", keyFile: "/srv/pc/master.key" }), /--key-file=\/srv\/pc\/master\.key/);
  assert.equal(pc.parseArgs(["--source", "x", "--key-file", "/k"]).keyFile, "/k");
  const frames = source.parseFrames(`{"type":"meta"}\n{"type":"secret","record":{"value":"${S1}"}}\n`);
  assert.equal(frames.length, 2);
  assert.throws(() => source.parseFrames("non json\n"), (e) => e.code === "PC_BAD_FRAME");
  assert.ok(script.length > 1000);
});

test('vault: resolveCommand e addSecrets esportate (il modulo importa ssh2: qui si controlla il fonte)', () => {
  const text = fs.readFileSync(new URL("../src/vault.mjs", import.meta.url), "utf8");
  assert.match(text, /export function resolveCommand\(/);
  assert.match(text, /export function addSecrets\(/);
  assert.match(text, /export function snapshot\(/);
  // addSecrets scrive la cassaforte una volta per lotto
  const body = text.slice(text.indexOf("export function addSecrets("));
  assert.equal(body.slice(0, body.indexOf("\n}")).match(/writeVault\(/g).length, 1);
});
