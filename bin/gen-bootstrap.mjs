#!/usr/bin/env node
// Genera install.sh e install.ps1 dal catalogo dei requisiti: una sola fonte, nessuna deriva.
// `npm run bootstrap` riscrive i due file; il test di sincronia li confronta byte per byte.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG, instructionsFor, support, systemFor } from "../src/requirements.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MARKER = "# GENERATO da bin/gen-bootstrap.mjs — non modificare a mano";
const SITE = "https://raw.githubusercontent.com/alessiobacin/yano/main";

const shq = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
const psq = (s) => `'${String(s).replaceAll("'", "''")}'`;
const fn = (id) => id.replaceAll("-", "_");

const SUPPORTED = [["macos", "arm64"], ["debian", "x64"], ["debian", "arm64"], ["ubuntu", "x64"], ["ubuntu", "arm64"]];
const KNOWN = [
  ["macos", "x64"], ["windows", "x64"], ["windows", "arm64"],
  ["debian", "x64"], ["debian", "arm64"], ["debian", "armv7"],
  ["ubuntu", "x64"], ["ubuntu", "arm64"], ["ubuntu", "armv7"],
  ["fedora", "x64"], ["fedora", "arm64"], ["altro", "x64"], ["altro", "arm64"],
];

// Riepilogo leggibile per un sistema: le stesse righe del report di src/requirements.mjs,
// con i comandi presi dal catalogo (mai scritti a mano).
const shSummary = (system) => {
  const lines = [`summary_${fn(system.id)}() {`, `  header "$SYSNAME" "$SYSVERSION" "${system.arch}" "${system.id}"`];
  for (const entry of CATALOG) {
    const instr = instructionsFor(system, entry.id);
    if (!instr) lines.push(`  not_applicable "${entry.id}"`);
    else if (entry.id === "docker") lines.push(`  show_docker ${entry.required ? 1 : 0} ${shq(instr.text)}`);
    else lines.push(`  show "${entry.id}" "${entry.detect.cmd}" ${entry.required ? 1 : 0} ${shq(instr.text)}`);
  }
  return [...lines, "}"].join("\n");
};

const psSummary = (system) => CATALOG.map((entry) => {
  const instr = instructionsFor(system, entry.id);
  if (!instr) return `NotApplicable '${entry.id}'`;
  if (entry.id === "docker") return `ShowDocker ${entry.required ? 1 : 0} ${psq(instr.text)}`;
  return `Show '${entry.id}' '${entry.detect.cmd}' ${entry.required ? 1 : 0} ${psq(instr.text)}`;
}).join("\n");

export function installSh() {
  const summaries = SUPPORTED.map(([osName, arch]) => shSummary(systemFor(osName, arch)));
  const supported = SUPPORTED.map(([osName, arch]) => `  ${systemFor(osName, arch).id}) summary_${fn(systemFor(osName, arch).id)} ;;`);
  // Un braccio per id riconosciuto: debian/ubuntu armv7 finiscono tutti in linux-armv7.
  const unsupported = [...new Map(KNOWN.filter(([osName, arch]) => !support(osName, arch).supported)
    .map(([osName, arch]) => { const id = systemFor(osName, arch).id; return [id, `  ${id}) unsupported ${shq(support(osName, arch).reason)} ;;`]; })).values()];
  return `#!/bin/sh
${MARKER}
# Installa yano: prima il riepilogo dei requisiti per questo sistema operativo, poi il resto.
#   curl -fsSL ${SITE}/install.sh | sh
#   sh install.sh --check    solo il controllo: non modifica niente
# Su Windows questo file non si usa: c'è install.ps1.
set -eu
REPO="\${YANO_REPO:-https://github.com/alessiobacin/yano.git}"
DIR="\${YANO_DIR:-$HOME/.yano/app}"
CHECK=0
[ "\${1:-}" = "--check" ] && CHECK=1

fail() { printf '\\n%s\\n' "$*" >&2; exit 1; }
header() { printf '\\n%s %s · %s · %s\\n' "$1" "$2" "$3" "$4"; }
not_applicable() { printf '  ✓ %s  non applicabile\\n' "$1"; }
show() { # show <id> <comando> <obbligatorio> <testo>
  if command -v "$2" >/dev/null 2>&1; then printf '  ✓ %s\\n' "$1"
  elif [ "$3" = 1 ]; then printf '  ✗ %s: manca, obbligatorio — %s\\n' "$1" "$4"
  else printf '  ! %s: manca, facoltativo — %s\\n' "$1" "$4"; fi
}
show_docker() { # show_docker <obbligatorio> <testo>
  if docker info >/dev/null 2>&1; then printf '  ✓ docker\\n'
  elif [ "$1" = 1 ]; then printf '  ✗ docker: manca o il demone non risponde, obbligatorio — %s\\n' "$2"
  else printf '  ! docker: manca o il demone non risponde, facoltativo — %s\\n' "$2"; fi
}
unsupported() { printf '\\nsistema non supportato: %s\\n' "$1"; exit 1; }

# --- riepilogo per sistema: generato dal catalogo dei requisiti ---
${summaries.join("\n\n")}

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) ARCH=$(uname -m) ;;
esac

case "$(uname -s)" in
  Darwin)
    SYSNAME=macOS
    SYSVERSION=$(sw_vers -productVersion 2>/dev/null || true)
    ID="darwin-$ARCH"
    ;;
  Linux)
    # YANO_OS_RELEASE: solo per le prove, che fingono una distribuzione diversa da quella della macchina.
    OSREL="\${YANO_OS_RELEASE:-/etc/os-release}"
    SYSNAME=$(sed -n 's/^NAME=//p' "$OSREL" 2>/dev/null | tr -d '"')
    SYSVERSION=$(sed -n 's/^VERSION_ID=//p' "$OSREL" 2>/dev/null | tr -d '"')
    DISTRO=$(sed -n 's/^ID=//p' "$OSREL" 2>/dev/null | tr -d '"')
    [ -n "$SYSNAME" ] || SYSNAME=Linux
    case "$ARCH" in
      x64|arm64) ID="\${DISTRO:-linux}-$ARCH" ;;
      *) ID="linux-$ARCH" ;;
    esac
    ;;
  MINGW*|MSYS*|CYGWIN*)
    fail "su Windows usa install.ps1 in PowerShell: ${SITE}/install.ps1"
    ;;
  *)
    fail "sistema non riconosciuto: $(uname -s)"
    ;;
esac

case "$ID" in
${[...supported, ...unsupported].join("\n")}
  *) unsupported "nessun comando di pacchetto verificato per $ID" ;;
esac

# Da qui in poi servono git e Node.js 22 o più recente: nessuno li scarica al posto tuo.
command -v git >/dev/null 2>&1 || fail "serve git: installalo con il comando qui sopra e rilancia"
node_major() { node --version 2>/dev/null | sed 's/^v//' | cut -d. -f1; }
command -v node >/dev/null 2>&1 || fail "serve Node.js 22 o più recente: usa il comando qui sopra e rilancia"
[ "$(node_major)" -ge 22 ] || fail "serve Node.js 22 o più recente (trovato $(node --version))"

if [ "$CHECK" = 1 ]; then
  printf '\\ncontrollo finito: niente è stato modificato.\\n'
  exit 0
fi

if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull --ff-only || printf '  ! non aggiornato: in %s ci sono modifiche tue\\n' "$DIR"
else
  mkdir -p "$(dirname "$DIR")"
  git clone --depth 1 "$REPO" "$DIR"
fi
exec node "$DIR/bin/install.mjs" install
`;
}

export function installPs1() {
  const system = systemFor("windows", "x64");
  const armReason = systemFor("windows", "arm64").reason;
  return `${MARKER}
# Installa yano su Windows: prima il riepilogo dei requisiti, poi il resto.
#   irm ${SITE}/install.ps1 | iex
#   .\\install.ps1 -Check    solo il controllo: non modifica niente
# Su macOS e Linux questo file non si usa: c'è install.sh.
param([switch]$Check)
$ErrorActionPreference = "Stop"

$repo = if ($env:YANO_REPO) { $env:YANO_REPO } else { "https://github.com/alessiobacin/yano.git" }
$dir = if ($env:YANO_DIR) { $env:YANO_DIR } else { Join-Path $env:USERPROFILE ".yano\\app" }

function Show($id, $command, $required, $text) {
    if (Get-Command $command -ErrorAction SilentlyContinue) { Write-Host "  ✓ $id" }
    elseif ($required -eq 1) { Write-Host "  ✗ $id : manca, obbligatorio — $text" }
    else { Write-Host "  ! $id : manca, facoltativo — $text" }
}
function ShowDocker($required, $text) {
    $ok = $false
    if (Get-Command docker -ErrorAction SilentlyContinue) { docker info *> $null; $ok = ($LASTEXITCODE -eq 0) }
    if ($ok) { Write-Host "  ✓ docker" }
    elseif ($required -eq 1) { Write-Host "  ✗ docker : manca o il demone non risponde, obbligatorio — $text" }
    else { Write-Host "  ! docker : manca o il demone non risponde, facoltativo — $text" }
}
function NotApplicable($id) { Write-Host "  ✓ $id  non applicabile" }
function Unsupported($why) { Write-Host ""; Write-Host "sistema non supportato: $why"; exit 1 }

$build = [Environment]::OSVersion.Version.Build
$version = if ($build -ge 22000) { "11" } else { "10" }
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq "AMD64") { "x64" } else { $env:PROCESSOR_ARCHITECTURE }
if ($arch -ne "x64") { Unsupported "${armReason}" }

Write-Host ""
Write-Host "Windows $version · x64 · windows-x64"
${psSummary(system)}

# Da qui in poi servono git e Node.js 22 o più recente: nessuno li scarica al posto tuo.
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Write-Host ""; Write-Host "serve git: usa il comando qui sopra e rilancia"; exit 1 }
$nodeMajor = 0
if (Get-Command node -ErrorAction SilentlyContinue) { $nodeMajor = [int]((& node --version).TrimStart("v").Split(".")[0]) }
if ($nodeMajor -lt 22) { Write-Host ""; Write-Host "serve Node.js 22 o più recente: usa il comando qui sopra e rilancia"; exit 1 }

if ($Check) { Write-Host ""; Write-Host "controllo finito: niente è stato modificato."; exit 0 }

if (Test-Path (Join-Path $dir ".git")) {
    & git -C $dir pull --ff-only
    if ($LASTEXITCODE -ne 0) { Write-Host "  ! non aggiornato: in $dir ci sono modifiche tue" }
} else {
    New-Item -ItemType Directory -Force (Split-Path $dir) | Out-Null
    & git clone --depth 1 $repo $dir
}
& node (Join-Path $dir "bin\\install.mjs") install
exit $LASTEXITCODE
`;
}

const main = () => {
  for (const [file, content] of [["install.sh", installSh()], ["install.ps1", installPs1()]]) {
    fs.writeFileSync(path.join(ROOT, file), content);
    console.log(`scritto ${file}`);
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
