// Strumento finto per i test: la versione viene da --version, il risultato dal file del caso.
// Con --report-path scrive su file (come gitleaks), altrimenti stampa su stdout.
import fs from "node:fs";
import path from "node:path";
const tool = path.basename(process.argv[1], ".mjs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(`${tool} version ${process.env.YANO_SCAN_FAKE_VERSION ?? "9.9.9"}`);
  process.exit(0);
}
const at = args.indexOf("--report-path");
const report = at >= 0 ? args[at + 1] : null;
const json = fs.readFileSync(path.join(process.env.YANO_SCAN_FAKE, `${tool}.json`), "utf8");
if (report && report !== "-") fs.writeFileSync(report, json);
else console.log(json);
