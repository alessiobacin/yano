// `yano mcp …`: elenco, prova, aggiunta, rimozione, modalità, chiavi e statistiche degli MCP degli agenti.
import { splitArgs, SPECS } from "./cliargs.mjs";
import * as m from "./mcpmanage.mjs";
import * as server from "./mcp.mjs";
import * as oauth from "./mcpoauth.mjs";

const print = (json, data, text) => console.log(json ? JSON.stringify(data, null, 2) : text());
const usage = (line) => new Error(`usage: ${line}`);

function serverStatus() {
  const { keys } = server.readConfig();
  const host = server.tailscaleAddress();
  console.log(!keys.length ? "yano MCP server: off, no keys (yano mcp key add <name>)" : host ? `yano MCP server: http://${host}:${server.PORT}/mcp` : "yano MCP server: waiting, Tailscale is not active");
  for (const k of keys) console.log(`  ${k.name.padEnd(20)} ${k.scope}  (${k.createdAt.slice(0, 10)})`);
}

function list(values) {
  const filter = { team: values["--team"], role: values["--role"] };
  const rows = m.servers(filter);
  if (values["--json"]) return console.log(JSON.stringify({ defaultMode: m.defaultMode(), servers: rows.map(({ config, ...s }) => s) }, null, 2));
  console.log(`MCP servers used by the agents (default mode: ${m.defaultMode()})`);
  for (const s of rows) {
    const state = s.last ? (s.last.skipped ? "not testable here (works inside yano)" : s.last.ok ? `OK, ${s.last.tools.length} tools, ~${s.last.schemaTokens} tokens of schemas` : `FAILED: ${s.last.error}`) : "not tested yet (yano mcp test)";
    console.log(`\n  ${s.name}  [${s.type}]  ${state}`);
    console.log(`    ${s.target}`);
    if (s.keys.length) console.log(`    keys: ${s.keys.map((k) => `${k.name} ${k.engine ? "(set by the engine)" : k.set ? "(set)" : "(MISSING)"}`).join(", ")}`);
    if (s.auth === "oauth") console.log(`    sign-in: ${s.connected ? "connected" : `MISSING (yano mcp login ${s.name})`}`);
    console.log(`    agents: ${s.agents.map((a) => `${a.agent} [${a.mode}]`).join(", ")}`);
  }
  if (!rows.length) console.log("  none");
}

export async function mcpCommand(args, { setSecret, readSecret }) {
  const at = args.indexOf("--");
  const command = at < 0 ? [] : args.slice(at + 1);
  const { values, positional } = splitArgs(at < 0 ? args : args.slice(0, at), SPECS.mcp);
  const [sub, a, b] = positional;
  const team = values["--team"];
  const role = values["--role"];
  const json = values["--json"] === true;
  if (!sub) {
    list(values);
    if (json) return;
    console.log("");
    return serverStatus();
  }
  if (sub === "list") return list(values);
  if (sub === "server") return serverStatus();
  if (sub === "test") {
    const results = await m.test({ name: a, team, role });
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return print(json, results, () => results.map((r) => `${r.skipped ? "SKIP  " : r.ok ? "OK    " : "FAILED"} ${r.name.padEnd(14)} ${r.skipped ? r.skipped : r.ok ? `${r.tools.length} tools, ~${r.schemaTokens} tokens of schemas, ${r.ms} ms` : r.error}`).join("\n") || "no MCP servers");
  }
  if (sub === "add") {
    if (!a || !team || !role) throw usage("yano mcp add <name> --team <team> --role <role> [--env VARIABLE] (--url <url> | --from <team>/<role> | -- <command> [args…])");
    m.addServer({ team, role, name: a, url: values["--url"], command: command[0], args: command.slice(1), keys: values["--env"] ? values["--env"].split(",") : [], from: values["--from"] });
    return console.log(`added "${a}" to ${team}/${role}; it applies to the next agent started. Check it: yano mcp test ${a}`);
  }
  if (sub === "enable") {
    // Tutto ciò che è già completo, per ogni agente del team: nessuna chiave o accesso da fornire.
    if (a === "all" && team && !role) {
      const on = m.enableReady(team);
      return console.log(on.length ? `enabled: ${on.join(", ")}` : "nothing is ready: give the missing keys first (yano team show)");
    }
    if (!a || !team || !role) throw usage("yano mcp enable <name[,name…]> --team <team> --role <role> [--url https://…]");
    // Anche più d'uno, separati da virgole.
    for (const name of a.split(",")) {
      const r = m.enableServer({ team, role, name, url: values["--url"] });
      console.log([`enabled "${name}" for ${team}/${role}; it applies to the next agent started`, ...r.missing.map((k) => `  still missing: yano env set ${k}`), ...(r.connect ? [`  still missing: yano mcp login ${name}`] : [])].join("\n"));
    }
    return;
  }
  if (sub === "login") {
    if (!a) throw usage("yano mcp login <name> [--client-id <id>] (the client secret is read from stdin or asked for, hidden)");
    const clientId = values["--client-id"];
    const url = await oauth.begin(a, m.oauthConfig(a), { clientId, clientSecret: clientId ? await readSecret(`client secret of ${a}`) : undefined });
    return print(json, { url }, () => `Open this address in your browser and sign in:\n\n${url}\n`);
  }
  if (sub === "logout") {
    if (!a) throw usage("yano mcp logout <name>");
    return console.log(oauth.forget(a) ? `${a}: signed out` : `${a} was not connected`);
  }
  if (sub === "rm") {
    if (!a || !team || !role) throw usage("yano mcp rm <name> --team <team> --role <role>");
    m.removeServer({ team, role, name: a });
    return console.log(`removed "${a}" from ${team}/${role}`);
  }
  if (sub === "mode") {
    if (!a) return print(json, { default: m.defaultMode(), agents: m.agents({ team, role }).map(({ servers, ...x }) => x) }, () => `default: ${m.defaultMode()}\n${m.agents({ team, role }).map((x) => `  ${`${x.team}/${x.role}`.padEnd(40)} ${x.mode}`).join("\n")}`);
    m.setMode({ mode: a, team, role });
    return console.log(`MCP mode "${a}" set for ${team ? `${team}${role ? `/${role}` : " (all roles)"}` : "every agent"}`);
  }
  if (sub === "secret") {
    if (!a) throw usage("yano mcp secret <VARIABLE> (the value is asked for, hidden)");
    return setSecret(a);
  }
  if (sub === "stats") {
    const s = m.stats({ days: Number(values["--days"] ?? 30) || 30 });
    return print(json, s, () => [
      `Tool catalogue usage, last ${s.days} days (token figures are estimates: characters / 4)`,
      `  agent sessions with an on-demand catalogue : ${s.sessions}`,
      `  tool calls                                 : ${s.calls} (${s.errors} errors, ${s.denied} denied)`,
      `  tokens returned by the tools               : ~${s.resultTokens}`,
      `  schema tokens kept out of the prompt       : ~${s.catalogTokensNotLoaded}`,
      `  schema tokens loaded on demand             : ~${s.catalogTokensLoadedOnDemand}`,
      `  ESTIMATED SAVING                           : ~${s.savedTokensEstimate} tokens`,
      ...(s.topTools.length ? ["  most used tools:", ...s.topTools.map(([k, n]) => `    ${k.padEnd(40)} ${n}`)] : []),
      ...(s.byAgent.length ? ["  calls by agent:", ...s.byAgent.map(([k, n]) => `    ${k.padEnd(40)} ${n}`)] : []),
      ...(s.unmeasuredServers.length ? [`  not counted, never measured: ${s.unmeasuredServers.join(", ")} (run: yano mcp test)`] : []),
      ...(!s.sessions && !s.calls ? ["  nothing recorded yet: counting starts with the agents launched from now on"] : []),
    ].join("\n"));
  }
  if (sub === "key" && a === "add" && b) {
    const key = server.addKey(b, team);
    console.log(`Key "${b}" (${team ? `team ${team}` : "orchestrator"}). Shown only now:\n\n  ${key}\n`);
    return console.log(`Address: http://${server.tailscaleAddress() ?? "<tailscale-ip>"}:${server.PORT}/mcp${team ? `/team/${team}` : ""}\nHeader: Authorization: Bearer <key>`);
  }
  if (sub === "key" && a === "rm" && b) {
    server.removeKey(b);
    return console.log(`key "${b}" revoked`);
  }
  throw usage("yano mcp [list|test|enable|login|logout|add|rm|mode|secret|stats|server|key] …  (yano help mcp)");
}
