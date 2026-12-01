// Orchestrazione dell'installazione (contratto §2, §8, §8 bis, §9): niente effetti prima del
// riepilogo, una conferma per ogni cosa che manca, ri-verifica con $BIN anteposto al PATH.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFileSync } from "node:child_process";
import { check, detectSystem, exeShim, instructionsFor, pathInstructions, profileFile, report, windowsShim, withBin } from "./requirements.mjs";

export const defaultBin = (env = process.env) => env.YANO_BIN || path.join(os.homedir(), ".local", "bin");
export const defaultDir = (env = process.env) => env.YANO_DIR || path.join(os.homedir(), ".yano", "app");

export const runProcess = (cmd, args = [], { cwd, env } = {}) => {
  try {
    const out = execFileSync(cmd, args, { cwd, env: env ?? process.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
    return { ok: true, out: String(out), err: "" };
  } catch (err) {
    return { ok: false, out: String(err.stdout ?? ""), err: String(err.stderr || err.message || "") };
  }
};

const defaultAsk = (question) => new Promise((resolve) => {
  // Senza terminale non si risponde: vale come rifiuto, mai sudo di nascosto.
  if (!process.stdin.isTTY) return resolve(false);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(`  ${question} [S/n] `, (answer) => { rl.close(); resolve(!/^n/i.test(answer.trim())); });
});

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// Verifica prima di toccare l'archivio: un'impronta diversa ferma tutto, temporaneo compreso.
export async function fetchVerified({ url, sha256: expected, dest }, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`download fallito: ${url} (HTTP ${res.status})`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  const got = sha256(dest);
  if (got !== expected) throw new Error(`impronta diversa da quella attesa per ${url} (attesa ${expected}, trovata ${got})`);
}

// tar legge anche gli zip su macOS/Linux e su Windows 10+ (bsdtar): un solo estrattore.
export const extractArchive = ({ file, archive, dest, binary }) => {
  if (archive === "bin") {
    fs.mkdirSync(dest, { recursive: true });
    const target = path.join(dest, binary);
    fs.copyFileSync(file, target);
    fs.chmodSync(target, 0o755);
    return;
  }
  fs.mkdirSync(dest, { recursive: true });
  const r = runProcess("tar", ["-xf", file, "-C", dest]);
  if (!r.ok) throw new Error(`estrazione fallita: ${path.basename(file)}: ${r.err.trim()}`);
};

const findBinary = (dir, name) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findBinary(full, name);
      if (found) return found;
    } else if (entry.name === name) return full;
  }
  return null;
};

export const eaccesRemedy = (user = process.env.USER || "<utente>") => [
  "! docker: il demone risponde ma il tuo utente non è nel gruppo docker (EACCES sul socket)",
  `  sudo usermod -aG docker ${user}          # <utente> = utente corrente`,
  "  ! appartenere al gruppo docker equivale ad avere privilegi di root su questa macchina",
  "  ! chiudi la sessione, aprine una nuova (o riavvia), poi rilancia l'installazione",
].join("\n");

// Un pacchetto si scarica solo con l'impronta del catalogo, in una cartella temporanea che sparisce.
export const installDownload = async (instr, { home, bin, platform, download, extract, fsApi = fs, tmpRoot = os.tmpdir() }) => {
  const tmp = fsApi.mkdtempSync(path.join(tmpRoot, "yano-dl-"));
  try {
    const file = path.join(tmp, "artifact");
    await download({ url: instr.url, sha256: instr.sha256, dest: file });
    const target = path.join(home, instr.home);
    fsApi.mkdirSync(target, { recursive: true });
    extract({ file, archive: instr.archive, dest: target, binary: instr.binary });
    // Il nome del comando può differire da quello del file (pi → pi-bolt).
    const links = [{ name: instr.launcher, file: findBinary(target, instr.binary) }, ...(instr.links ?? []).map((n) => ({ name: n, file: findBinary(target, n) }))];
    for (const link of links) {
      if (!link.file) throw new Error(`${link.name} non trovato in ${target} dopo l'estrazione`);
      fsApi.mkdirSync(bin, { recursive: true });
      const dest = path.join(bin, platform === "win32" ? `${link.name.replace(/\.exe$/, "")}.cmd` : link.name);
      fsApi.rmSync(dest, { force: true });
      if (platform === "win32") fsApi.writeFileSync(dest, exeShim(link.file));
      else fsApi.symlinkSync(link.file, dest);
    }
  } finally {
    fsApi.rmSync(tmp, { recursive: true, force: true });
  }
};

const commandLine = (steps) => steps.map((s) => s.join(" ")).join(" && ");

// Un solo flusso per tutti i sistemi: riepilogo → conferme → installazioni → ri-verifica → il resto.
export async function runInstall({
  system = detectSystem(),
  bin = defaultBin(),
  dir = defaultDir(),
  home = os.homedir(),
  dryRun = false,
  yes = false,
  ask = defaultAsk,
  run = runProcess,
  download = (args) => fetchVerified(args),
  extract = extractArchive,
  log = (line) => console.log(line),
  env = process.env,
  platform = process.platform,
  tmpRoot = os.tmpdir(),
  fsApi = fs,
  setup = true,
} = {}) {
  const before = check(system, { run, env });
  log(report(before));
  if (!system.supported) return 1;
  if (dryRun) return before.ok ? 0 : 1;
  // Il socket negato è un problema di permessi, non di pacchetto: si spiega e ci si ferma prima di toccare altro.
  if (before.requirements.some((r) => r.problem === "eacces")) {
    log(eaccesRemedy(env.USER));
    return 1;
  }
  const missing = before.requirements.filter((r) => !r.ok);
  const isRunnable = (r) => {
    const instr = instructionsFor(system, r.id);
    return !!instr?.runnable && !(instr.needs === "brew" && !before.requirements.find((x) => x.id === "brew")?.ok);
  };
  // Prima le istruzioni di tutto ciò che yano non esegue: un solo elenco, poi l'eventuale stop.
  const manualOnes = missing.filter((r) => !isRunnable(r));
  for (const req of manualOnes) {
    const instr = instructionsFor(system, req.id);
    if (!instr) continue;
    log(`! ${req.id}: lo installi tu (${instr.privileged === "script-manuale" ? "script manuale" : "istruzioni qui sotto"})`);
    log(`  ${instr.text}${instr.alternative ? `\n  ${instr.alternative}` : ""}`);
  }
  if (manualOnes.some((r) => r.required)) return 1;
  for (const req of missing.filter((r) => isRunnable(r))) {
    const instr = instructionsFor(system, req.id);
    if (!instr) continue;
    if (!yes && !(await ask(`${req.id} non c'è. Eseguo: ${instr.text}?`))) {
      log(`! ${req.id}: non installato su tua scelta`);
      log(`  ${instr.text}`);
      if (req.required) return 1;
      continue;
    }
    try {
      if (instr.how === "download") await installDownload(instr, { home, bin, platform, download, extract, fsApi, tmpRoot });
      else for (const step of instr.steps) {
        const r = run(step[0], step.slice(1), { env });
        if (!r.ok) throw new Error(`${commandLine([step])}: ${r.err.trim() || `codice ${r.status}`}`);
      }
    } catch (err) {
      log(`! ${req.id}: installazione non riuscita — ${err.message}`);
      if (req.required) return 1;
      continue;
    }
    log(`✓ ${req.id} installato`);
  }

  // La ri-verifica vede ciò che è appena finito in $BIN anche se il PATH ancora non lo contiene.
  const after = check(system, { run: (cmd, args) => run(cmd, args, { env: withBin(bin, env) }) });
  if (after.requirements.some((r) => r.problem === "eacces")) {
    log(eaccesRemedy(env.USER));
    return 1;
  }
  if (!after.ok) {
    for (const r of after.requirements.filter((x) => x.required && !x.ok)) log(`✗ ${r.id}: ${r.detail || "manca"} — ${r.install?.text ?? "istruzioni non disponibili"}`);
    return 1;
  }

  // Solo ora: dipendenze npm, comando yano, PATH, setup.
  const npm = [
    { cwd: dir, args: ["ci", "--legacy-peer-deps", "--no-audit", "--no-fund"] },
    { cwd: path.join(dir, "broker"), args: ["ci", "--omit=dev", "--no-audit", "--no-fund"] },
  ];
  for (const step of npm) {
    const r = run("npm", step.args, { cwd: step.cwd, env });
    if (!r.ok) {
      log(`! dipendenze non installate in ${step.cwd}: ${r.err.trim()}`);
      return 1;
    }
  }
  const command = path.join(bin, platform === "win32" ? "yano.cmd" : "yano");
  fsApi.mkdirSync(bin, { recursive: true });
  if (platform === "win32") fsApi.writeFileSync(command, windowsShim({ node: process.execPath, script: path.join(dir, "bin", "yano.mjs") }));
  else {
    fsApi.rmSync(command, { force: true });
    fsApi.symlinkSync(path.join(dir, "bin", "yano.mjs"), command);
  }
  log(`✓ comando yano in ${bin}`);

  if (!(env.PATH ?? "").split(path.delimiter).includes(bin)) {
    const line = pathInstructions(system, bin);
    if (await ask(`Aggiungo ${bin} al PATH (${system.os === "windows" ? "utente" : `~/${profileFile(system)}`})?`)) {
      if (system.os === "windows") {
        run("powershell", ["-NoProfile", "-Command", line], { env });
      } else {
        fsApi.appendFileSync(path.join(home, profileFile(system)), `\nexport PATH="${bin}:$PATH"\n`);
      }
      log("✓ PATH: vale dal prossimo terminale");
    } else log(`! PATH non modificato. ${line}`);
  }

  if (setup && env.YANO_NO_SETUP !== "1") {
    const r = run(command, ["setup"], { env: withBin(bin, env) });
    if (!r.ok) log(`! configurazione non completata: lancia tu \`yano setup\` (${r.err.trim()})`);
  }
  return 0;
}
