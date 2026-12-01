#!/usr/bin/env node
// Ingresso dell'installazione senza dipendenze npm: lo usano install.sh, install.ps1 e i test.
// Importa solo node:* e src/requirements.mjs + src/install.mjs (mai bin/yano.mjs, che tira mqtt e ssh2).
import { check, detectSystem, downloadPlan, OS_ENUM, report, systemFor } from "../src/requirements.mjs";
import { defaultBin, defaultDir, runInstall } from "../src/install.mjs";

const fail = (message) => {
  console.error(`yano: ${message}`);
  process.exit(1);
};

const value = (args, flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const systemFromArgs = (args) => {
  const osName = value(args, "--os");
  const arch = value(args, "--arch");
  if (osName !== undefined && !OS_ENUM.includes(osName)) fail(`--os non valido: ${osName} (${OS_ENUM.join("|")})`);
  if (!osName && !arch) return detectSystem();
  if (!osName) return detectSystem({ override: { arch } });
  return systemFor(osName, arch ?? process.arch);
};

const human = (out) => {
  console.log(report(out));
  console.log(out.ok ? "\ntutto a posto: nessun pacchetto da installare" : `\nmanca: ${out.missingRequired.join(", ") || "niente di obbligatorio"}`);
  if (out.missingOptional.length) console.log(`facoltativi assenti: ${out.missingOptional.join(", ")}`);
};

const [cmd = "", ...args] = process.argv.slice(2);
const json = args.includes("--json");

try {
  if (cmd === "requirements") {
    const out = check(systemFromArgs(args));
    if (json) console.log(JSON.stringify(out, null, 2));
    else human(out);
    process.exitCode = out.ok ? 0 : 1;
  } else if (cmd === "install") {
    process.exitCode = await runInstall({
      system: systemFromArgs(args),
      dryRun: args.includes("--check"),
      yes: args.includes("--yes") || process.env.YANO_YES === "1",
      bin: defaultBin(),
      dir: defaultDir(),
    });
  } else if (cmd === "plan") {
    const plan = downloadPlan(systemFromArgs(args));
    if (json) console.log(JSON.stringify(plan, null, 2));
    else for (const p of plan) console.log(`${p.id}: ${p.url}\n  sha256 ${p.sha256}`);
  } else {
    fail(`uso: install.mjs <requirements|install|plan> [--json] [--os ${OS_ENUM.join("|")}] [--arch <arch>]`);
  }
} catch (err) {
  fail(err.message);
}
