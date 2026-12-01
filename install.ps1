# GENERATO da bin/gen-bootstrap.mjs — non modificare a mano
# Installa yano su Windows: prima il riepilogo dei requisiti, poi il resto.
#   irm https://raw.githubusercontent.com/alessiobacin/yano/main/install.ps1 | iex
#   .\install.ps1 -Check    solo il controllo: non modifica niente
# Su macOS e Linux questo file non si usa: c'è install.sh.
param([switch]$Check)
$ErrorActionPreference = "Stop"

$repo = if ($env:YANO_REPO) { $env:YANO_REPO } else { "https://github.com/alessiobacin/yano.git" }
$dir = if ($env:YANO_DIR) { $env:YANO_DIR } else { Join-Path $env:USERPROFILE ".yano\app" }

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
if ($arch -ne "x64") { Unsupported "herdr pubblica solo windows-x86_64 e pi-bolt solo win32-x64: Windows ARM non ha una build verificata" }

Write-Host ""
Write-Host "Windows $version · x64 · windows-x64"
NotApplicable 'brew'
Show 'git' 'git' 1 'winget install --id Git.Git -e'
Show 'node' 'node' 1 'winget install --id OpenJS.NodeJS.LTS -e'
ShowDocker 1 'winget install --id Docker.DockerDesktop -e'
Show 'herdr' 'herdr' 1 'scarica herdr-windows-x86_64.zip v0.9.5 in ~/.herdr (impronta verificata)'
Show 'pi-bolt' 'pi-bolt' 1 'scarica pi-bolt-win32-x64.zip in ~/.pi-bolt (impronta verificata)'
Show 'tailscale' 'tailscale' 0 'winget install --id Tailscale.Tailscale -e'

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
& node (Join-Path $dir "bin\install.mjs") install
exit $LASTEXITCODE
