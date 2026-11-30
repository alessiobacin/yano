// Dipendenze da reinstallare quando cambia un manifesto: gli stessi comandi di install.sh.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { ROOT } from "./config.mjs";

// Gli stessi comandi di install.sh, con una differenza voluta: la radice installa **anche** le
// devDependencies perché subito dopo gira la suite, che ne ha bisogno (aedes). Con `--omit=dev`
// ogni aggiornamento che tocca un manifesto finirebbe in tests_failed.
const ROOT_ARGS = ["npm", "ci", "--legacy-peer-deps", "--no-audit", "--no-fund"];
// Il broker non ha devDependencies: resta il comando di install.sh.
const BROKER_ARGS = ["npm", "ci", "--omit=dev", "--no-audit", "--no-fund"];
const MANIFESTS = [
  { dir: "", args: ROOT_ARGS, files: ["package.json", "package-lock.json"] },
  { dir: "broker", args: BROKER_ARGS, files: ["broker/package.json", "broker/package-lock.json"] },
];

export const installCommands = (files = [], { root = ROOT } = {}) =>
  MANIFESTS.filter((m) => files.some((f) => m.files.includes(f))).map((m) => ({ cwd: path.join(root, m.dir), args: m.args }));

const exec = ({ cwd, args }) => execFileSync(args[0], args.slice(1), { cwd, stdio: "inherit" });

// In ordine, si ferma al primo errore: un node_modules mezzo aggiornato non deve passare inosservato.
export function install(files = [], { root = ROOT, run = exec } = {}) {
  for (const cmd of installCommands(files, { root })) {
    try {
      run(cmd);
    } catch (err) {
      throw new Error(`dipendenze non installate: ${cmd.args.join(" ")} in ${cmd.cwd}: ${err.message}`);
    }
  }
}
