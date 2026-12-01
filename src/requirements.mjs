// Elenco unico dei requisiti di yano: dati, rilevamento e testo. Lo usano install.sh/install.ps1
// (generati da bin/gen-bootstrap.mjs), bin/install.mjs, src/install.mjs e `yano health`.
// Importa solo moduli node:*: deve funzionare su un clone senza node_modules.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NODE_VERSION = "22.23.5";
export const PIBOLT_TAG = "bolt-v1.4.0";
export const HERDR_VERSION = "0.9.5";
export const NODE_MIN = "22";

// Sistemi riconosciuti da --os: il verdetto lo dà `supported`, non il parser.
export const OS_ENUM = ["macos", "debian", "ubuntu", "fedora", "windows", "altro"];
const ARCH_ENUM = ["arm64", "x64", "armv7", "arm", "x86_64", "aarch64", "x86"];

const normalizeArch = (arch) => ({ x86_64: "x64", amd64: "x64", aarch64: "arm64", arm: "armv7", x86: "x86" })[arch] ?? arch;

const download = ({ text, url, sha256, archive, binary, home, launcher, links = [] }) =>
  ({ how: "download", text, url, sha256, archive, binary, home, launcher, links, steps: [], privileged: "none", runnable: true });

const command = ({ how, text, steps, privileged = "none", runnable = true, needs, alternative }) =>
  ({ how, text, steps: steps ?? [], privileged, runnable, needs, alternative });

const manual = (text, alternative) =>
  ({ how: "manual", text, steps: [], privileged: "script-manuale", runnable: false, alternative });

const unavailable = { how: "none", text: "sistema non supportato: nessun comando verificato", steps: [], privileged: "none", runnable: false };

const NODE_LINUX = (arch) => download({
  text: `scarica node-v${NODE_VERSION}-linux-${arch}.tar.gz in ~/${NODE_VERSION} (impronta verificata)`,
  url: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.gz`,
  sha256: { x64: "c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1", arm64: "8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3" }[arch],
  archive: "tar.gz", binary: "node", home: `node-v${NODE_VERSION}`, launcher: "node", links: ["npm", "npx"],
});

const HERDR_ASSET = {
  macos: { target: "macos-aarch64", sha256: "fb77c2232a05a8035421382c894392f4174e4e38a18e48af3dd0290157c3a7e2", archive: "bin", binary: "herdr", launcher: "herdr" },
  x64: { target: "linux-x86_64", sha256: "14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d", archive: "bin", binary: "herdr", launcher: "herdr" },
  arm64: { target: "linux-aarch64", sha256: "17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c", archive: "bin", binary: "herdr", launcher: "herdr" },
  win32: { target: "windows-x86_64", sha256: "d2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf", archive: "zip", binary: "herdr.exe", launcher: "herdr.exe" },
};
const herdrDownload = (key) => {
  const a = HERDR_ASSET[key];
  return download({
    text: `scarica ${a.target === "windows-x86_64" ? "herdr-windows-x86_64.zip" : `herdr-${a.target}`} v${HERDR_VERSION} in ~/.herdr (impronta verificata)`,
    url: `https://github.com/herdrdev/herdr/releases/download/v${HERDR_VERSION}/${a.target === "windows-x86_64" ? "herdr-windows-x86_64.zip" : `herdr-${a.target}`}`,
    sha256: a.sha256, archive: a.archive, binary: a.binary, home: ".herdr", launcher: a.launcher,
  });
};

// Layout verificato scaricando gli archivi veri: tar → pi-bolt-<target>/pi, zip → pi-bolt-win32-x64/pi-bolt.exe.
const PIBOLT_ASSET = {
  macos: { asset: "pi-bolt-darwin-arm64.tar.gz", sha256: "b2853c9f8590c63475fb89628a4808fa0a59545b4fba601257502024e5e3ae0a", archive: "tar.gz", binary: "pi", launcher: "pi-bolt" },
  x64: { asset: "pi-bolt-linux-x64.tar.gz", sha256: "59caff79178f050200ffdce3699756253f5ae96dabf3a007ebe486198c8867cc", archive: "tar.gz", binary: "pi", launcher: "pi-bolt" },
  arm64: { asset: "pi-bolt-linux-arm64.tar.gz", sha256: "e06f39bcc2c79088c860583db7588825b51b379471bdb353fcac7ab35da47b62", archive: "tar.gz", binary: "pi", launcher: "pi-bolt" },
  win32: { asset: "pi-bolt-win32-x64.zip", sha256: "1212d8645f8268de0357894ec78c4bf031890b5538b6eb91537dcf489022d7be", archive: "zip", binary: "pi-bolt.exe", launcher: "pi-bolt.exe" },
};
const piboltDownload = (key) => {
  const a = PIBOLT_ASSET[key];
  return download({
    text: `scarica ${a.asset} in ~/.pi-bolt (impronta verificata)`,
    url: `https://github.com/opensec-git/Pi-Bolt/releases/download/${PIBOLT_TAG}/${a.asset}`,
    sha256: a.sha256, archive: a.archive, binary: a.binary, home: ".pi-bolt", launcher: a.launcher,
  });
};

const GIT_WINGET = command({ how: "winget", text: "winget install --id Git.Git -e", steps: [["winget", "install", "--id", "Git.Git", "-e"]], privileged: "uac", runnable: false });
const NODE_WINGET = command({ how: "winget", text: "winget install --id OpenJS.NodeJS.LTS -e", steps: [["winget", "install", "--id", "OpenJS.NodeJS.LTS", "-e"]], privileged: "uac", runnable: false });
const DOCKER_WINGET = command({ how: "winget", text: "winget install --id Docker.DockerDesktop -e", steps: [["winget", "install", "--id", "Docker.DockerDesktop", "-e"]], privileged: "uac", runnable: false });
const GIT_APT = command({ how: "apt", text: "sudo apt-get install -y git", steps: [["sudo", "apt-get", "install", "-y", "git"]], privileged: "sudo" });
const DOCKER_APT = command({
  how: "apt",
  text: "sudo apt-get install -y docker.io && sudo systemctl enable --now docker",
  steps: [["sudo", "apt-get", "install", "-y", "docker.io"], ["sudo", "systemctl", "enable", "--now", "docker"]],
  privileged: "sudo",
});
const NODE_BREW = command({ how: "brew", text: "brew install node", steps: [["brew", "install", "node"]], needs: "brew" });

// Il rilevamento esegue **solo** questi comandi (più la lettura della versione del sistema).
export const CATALOG = [
  {
    id: "brew", name: "Homebrew", required: true,
    detect: { cmd: "brew", args: ["--version"] },
    install: { macos: manual('/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"', "alternativa: https://brew.sh") },
  },
  {
    id: "git", name: "git", required: true, minVersion: "2.30",
    detect: { cmd: "git", args: ["--version"] },
    install: {
      macos: command({ how: "brew", text: "brew install git", steps: [["brew", "install", "git"]], needs: "brew", alternative: "xcode-select --install" }),
      debian: GIT_APT, ubuntu: GIT_APT, windows: GIT_WINGET,
    },
  },
  {
    id: "node", name: "Node.js", required: true, minVersion: NODE_MIN,
    detect: { cmd: "node", args: ["--version"] },
    install: {
      macos: NODE_BREW,
      debian: NODE_LINUX("x64"), ubuntu: NODE_LINUX("x64"), windows: NODE_WINGET,
    },
  },
  {
    // Serve il demone e l'accesso al socket, non solo la CLI (contratto §8 bis).
    id: "docker", name: "Docker", required: true,
    detect: { how: "docker" },
    install: {
      macos: command({ how: "brew", text: "brew install --cask docker-desktop && open -ga Docker", steps: [["brew", "install", "--cask", "docker-desktop"], ["open", "-ga", "Docker"]], needs: "brew" }),
      debian: DOCKER_APT, ubuntu: DOCKER_APT, windows: DOCKER_WINGET,
    },
  },
  {
    id: "herdr", name: "Herdr", required: true,
    detect: { cmd: "herdr", args: ["--version"] },
    install: { macos: herdrDownload("macos"), debian: herdrDownload("x64"), ubuntu: herdrDownload("x64"), windows: herdrDownload("win32") },
  },
  {
    id: "pi-bolt", name: "pi-bolt", required: true,
    detect: { cmd: "pi-bolt", args: ["--version"] },
    install: { macos: piboltDownload("macos"), debian: piboltDownload("x64"), ubuntu: piboltDownload("x64"), windows: piboltDownload("win32") },
  },
  {
    id: "tailscale", name: "Tailscale", required: false,
    detect: { cmd: "tailscale", args: ["version"] },
    install: {
      macos: command({ how: "brew", text: "brew install --cask tailscale-app", steps: [["brew", "install", "--cask", "tailscale-app"]], needs: "brew" }),
      debian: manual("curl -fsSL https://tailscale.com/install.sh | sh — script ufficiale: esegue sudo al suo interno"),
      ubuntu: manual("curl -fsSL https://tailscale.com/install.sh | sh — script ufficiale: esegue sudo al suo interno"),
      windows: command({ how: "winget", text: "winget install --id Tailscale.Tailscale -e", steps: [["winget", "install", "--id", "Tailscale.Tailscale", "-e"]], privileged: "uac", runnable: false }),
    },
  },
];

// Le sezioni sono per sistema operativo; l'architettura decide quale asset (già dentro il catalogo).
const perArch = (system, instr) => {
  if (typeof instr === "function") return instr(system);
  if (!instr || instr.how !== "download") return instr;
  return instr;
};

// Alcune voci cambiano con l'architettura (node linux x64/arm64, herdr tutte).
const installFor = (entry, system) => {
  if (system.os === "macos" && system.arch !== "arm64") return null;
  if (system.os === "windows" && system.arch !== "x64") return null;
  if (["debian", "ubuntu"].includes(system.os)) {
    if (!["x64", "arm64"].includes(system.arch)) return null;
    if (entry.id === "node") return NODE_LINUX(system.arch);
    if (["herdr", "pi-bolt"].includes(entry.id)) return entry.install[system.os] && (entry.id === "herdr" ? herdrDownload(system.arch) : piboltDownload(system.arch));
  }
  const instr = entry.install[system.os];
  return instr ? perArch(system, instr) : null;
};

// Matrice dei sistemi supportati: una regola sola, il motivo è la frase mostrata all'utente.
export function support(osName, arch) {
  if (osName === "macos") {
    return arch === "arm64"
      ? { supported: true, reason: "" }
      : { supported: false, reason: "pi-bolt non pubblica un asset darwin-x64 (SHA256SUMS di bolt-v1.4.0 ha solo darwin-arm64)" };
  }
  if (osName === "windows") {
    return arch === "x64"
      ? { supported: true, reason: "" }
      : { supported: false, reason: "herdr pubblica solo windows-x86_64 e pi-bolt solo win32-x64: Windows ARM non ha una build verificata" };
  }
  if (osName === "debian" || osName === "ubuntu") {
    return ["x64", "arm64"].includes(arch)
      ? { supported: true, reason: "" }
      : { supported: false, reason: `pi-bolt e herdr non hanno un asset linux-${arch}` };
  }
  return { supported: false, reason: `nessun comando di pacchetto verificato per ${osName}: si mostra il riepilogo e ci si ferma (niente comandi inventati)` };
}

export function systemFor(osName, arch, { version, name, distro } = {}) {
  if (!OS_ENUM.includes(osName)) throw new Error(`--os non valido: ${osName} (${OS_ENUM.join("|")})`);
  const a = normalizeArch(arch);
  const platform = { macos: "darwin", windows: "win32" }[osName] ?? "linux";
  const defaults = { macos: { version: "14.5", name: "macOS" }, debian: { version: "12", name: "Debian GNU/Linux" }, ubuntu: { version: "24.04", name: "Ubuntu" }, fedora: { version: "40", name: "Fedora Linux" }, windows: { version: "11", name: "Windows" }, altro: { version: "1", name: "Linux" } }[osName];
  const { supported, reason } = support(osName, a);
  return {
    platform, os: osName, name: name ?? defaults.name, version: version ?? defaults.version,
    distro: distro ?? defaults.name, distroVersion: version ?? defaults.version,
    arch: a,
    // id del contratto: darwin-*, windows-*, <distro>-* per x64/arm64, linux-* per le arch esotiche
    // (il case di install.sh calcola esattamente questo, quindi fedora-x64 resta fedora-x64).
    id: osName === "macos" ? `darwin-${a}` : osName === "windows" ? `windows-${a}` : ["x64", "arm64"].includes(a) ? `${osName}-${a}` : `linux-${a}`,
    supported, reason,
  };
}

// Le opzioni sono { cwd, env }: chi chiama passa un oggetto, non un env nudo.
const runCommand = (cmd, args, { cwd, env } = {}) => {
  try {
    const out = execFileSync(cmd, args, { cwd, env: env ?? process.env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: String(out), err: "" };
  } catch (err) {
    // ENOENT non dice niente a chi legge: un comando che non c'è è semplicemente non installato.
    const missing = err.code === "ENOENT";
    return { ok: false, out: String(err.stdout ?? ""), err: missing ? `${cmd}: not found` : String(err.stderr || err.message || "") };
  }
};

const releaseField = (text, key) => new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1]?.replace(/^"|"$/g, "") ?? "";

export function detectSystem({ platform = process.platform, arch = process.arch, release = os.release(), run = runCommand, readFile = fs.readFileSync, override = {} } = {}) {
  if (override.os) return systemFor(override.os, override.arch ?? arch, override);
  if (platform === "darwin") {
    const v = run("sw_vers", ["-productVersion"]);
    return systemFor("macos", arch, { version: v.ok ? v.out.trim() : release });
  }
  if (platform === "win32") {
    // 10.0.22631: build 22000 e oltre è Windows 11.
    const build = Number(release.split(".")[2] ?? 0);
    return systemFor("windows", arch, { version: build >= 22000 ? "11" : "10" });
  }
  const osRelease = readFile("/etc/os-release", "utf8");
  const id = releaseField(osRelease, "ID").toLowerCase();
  const osName = ["debian", "ubuntu", "fedora"].includes(id) ? id : "altro";
  return systemFor(osName, arch, {
    version: releaseField(osRelease, "VERSION_ID") || release,
    // NAME, non PRETTY_NAME: il riepilogo aggiunge già la versione da solo.
    name: releaseField(osRelease, "NAME") || "Linux",
    distro: releaseField(osRelease, "ID") || "linux",
  });
}

const firstVersion = (text) => (/\d+(?:\.\d+)+/.exec(String(text)) ?? [null])[0];
const atLeast = (version, min) => {
  if (!version) return false;
  const a = version.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d > 0;
  }
  return true;
};

const detectOne = (entry, { run, env }) => {
  if (entry.detect.how === "docker") {
    const r = run("docker", ["info"], { env });
    if (r.ok) return { ok: true };
    const text = `${r.out}\n${r.err}`;
    if (/permission denied|access denied/i.test(text)) return { ok: false, problem: "eacces", detail: "il demone risponde ma il socket nega l'accesso (EACCES)" };
    if (/ENOENT|not found|non trovato/i.test(text)) return { ok: false, problem: "missing", detail: "non installato" };
    return { ok: false, problem: "down", detail: `il demone non risponde: ${(r.err || r.out).split("\n")[0]}` };
  }
  const r = run(entry.detect.cmd, entry.detect.args ?? ["--version"], { env });
  if (!r.ok) {
    const notInstalled = /ENOENT|not found|non trovato/i.test(`${r.err}${r.out}`);
    return { ok: false, problem: notInstalled ? "missing" : "down", detail: notInstalled ? "non installato" : (r.err || r.out).split("\n").filter(Boolean)[0] ?? "assente" };
  }
  const version = firstVersion(r.out || r.err);
  if (entry.minVersion && version && !atLeast(version, entry.minVersion)) {
    return { ok: false, problem: "old", version, detail: `serve ${entry.minVersion} o più recente (trovata ${version})` };
  }
  return { ok: true, version };
};

// Rilevamento di sola lettura: verifica tutti i requisiti e restituisce un unico riepilogo.
export function check(system, { run = runCommand, env } = {}) {
  const requirements = CATALOG.map((entry) => {
    const instr = installFor(entry, system);
    const base = {
      id: entry.id, name: entry.name, required: entry.required, minVersion: entry.minVersion ?? "",
      runnable: !!instr?.runnable, privileged: instr?.privileged ?? "none",
      install: instr ? { how: instr.how, text: instr.text, ...(instr.download ? {} : {}) } : null,
    };
    if (!instr) return { ...base, ok: true, version: "", detail: "non applicabile" };
    const found = detectOne(entry, { run, env });
    return { ...base, ok: found.ok, version: found.version ?? "", detail: found.detail ?? "", problem: found.problem };
  });
  const missingRequired = requirements.filter((r) => r.required && !r.ok).map((r) => r.id);
  const missingOptional = requirements.filter((r) => !r.required && !r.ok).map((r) => r.id);
  return { system, requirements, ok: system.supported && !missingRequired.length, missingRequired, missingOptional };
}

// Testo per l'utente: una riga per requisito, poi il sistema e, se serve, il motivo.
export function report(out) {
  const { system } = out;
  const lines = [`${system.name} ${system.version} · ${system.arch} · ${system.id}`];
  for (const r of out.requirements) {
    if (r.detail === "non applicabile") lines.push(`✓ ${r.id}  non applicabile`);
    else if (r.ok) lines.push(`✓ ${r.id}${r.version ? ` ${r.version}` : ""}`);
    else if (r.required) lines.push(`✗ ${r.id}: ${r.detail || "manca"}, obbligatorio — ${r.install?.text ?? "istruzioni non disponibili"}`);
    else lines.push(`! ${r.id}: ${r.detail || "manca"}, facoltativo — ${r.install?.text ?? "istruzioni non disponibili"}`);
  }
  if (!system.supported) lines.push(`sistema non supportato: ${system.reason}`);
  return lines.join("\n");
}

export const withBin = (bin, env = process.env) => ({
  ...env,
  PATH: [bin, ...(env.PATH ?? "").split(path.delimiter)].filter(Boolean).join(path.delimiter),
});

export const windowsShim = ({ node, script }) => `@echo off\r\n"${node}" "${script}" %*\r\n`;
export const exeShim = (exe) => `@echo off\r\n"${exe}" %*\r\n`;

// File di profilo da modificare solo dopo conferma.
export const profileFile = (system) => (system.os === "macos" ? ".zprofile" : ".profile");
export const pathInstructions = (system, bin) => (system.os === "windows"
  ? `[Environment]::SetEnvironmentVariable('Path', "${bin};" + [Environment]::GetEnvironmentVariable('Path','User'), 'User')`
  : `aggiungi questa riga a ~/${profileFile(system)}:\nexport PATH="${bin}:$PATH"`);

// Dati di download verificati, per gli esecutori di piattaforma: nessun dato duplicato.
export const downloadPlan = (system) => CATALOG.flatMap((entry) => {
  const instr = installFor(entry, system);
  return instr?.how === "download" ? [{ id: entry.id, url: instr.url, sha256: instr.sha256, archive: instr.archive, binary: instr.binary }] : [];
});

// Come si installa quel requisito su quel sistema; null quando il sistema non lo prevede.
export const instructionsFor = (system, id) => {
  const entry = CATALOG.find((e) => e.id === id);
  return entry ? installFor(entry, system) : null;
};
