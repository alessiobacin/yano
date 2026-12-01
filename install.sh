#!/bin/sh
# GENERATO da bin/gen-bootstrap.mjs — non modificare a mano
# Installa yano: prima il riepilogo dei requisiti per questo sistema operativo, poi il resto.
#   curl -fsSL https://raw.githubusercontent.com/alessiobacin/yano/main/install.sh | sh
#   sh install.sh --check    solo il controllo: non modifica niente
# Su Windows questo file non si usa: c'è install.ps1.
set -eu
REPO="${YANO_REPO:-https://github.com/alessiobacin/yano.git}"
DIR="${YANO_DIR:-$HOME/.yano/app}"
CHECK=0
[ "${1:-}" = "--check" ] && CHECK=1

fail() { printf '\n%s\n' "$*" >&2; exit 1; }
header() { printf '\n%s %s · %s · %s\n' "$1" "$2" "$3" "$4"; }
not_applicable() { printf '  ✓ %s  non applicabile\n' "$1"; }
show() { # show <id> <comando> <obbligatorio> <testo>
  if command -v "$2" >/dev/null 2>&1; then printf '  ✓ %s\n' "$1"
  elif [ "$3" = 1 ]; then printf '  ✗ %s: manca, obbligatorio — %s\n' "$1" "$4"
  else printf '  ! %s: manca, facoltativo — %s\n' "$1" "$4"; fi
}
show_docker() { # show_docker <obbligatorio> <testo>
  if docker info >/dev/null 2>&1; then printf '  ✓ docker\n'
  elif [ "$1" = 1 ]; then printf '  ✗ docker: manca o il demone non risponde, obbligatorio — %s\n' "$2"
  else printf '  ! docker: manca o il demone non risponde, facoltativo — %s\n' "$2"; fi
}
unsupported() { printf '\nsistema non supportato: %s\n' "$1"; exit 1; }

# --- riepilogo per sistema: generato dal catalogo dei requisiti ---
summary_darwin_arm64() {
  header "$SYSNAME" "$SYSVERSION" "arm64" "darwin-arm64"
  show "brew" "brew" 1 '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
  show "git" "git" 1 'brew install git'
  show "node" "node" 1 'brew install node'
  show_docker 1 'brew install --cask docker-desktop && open -ga Docker'
  show "herdr" "herdr" 1 'scarica herdr-macos-aarch64 v0.9.5 in ~/.herdr (impronta verificata)'
  show "pi-bolt" "pi-bolt" 1 'scarica pi-bolt-darwin-arm64.tar.gz in ~/.pi-bolt (impronta verificata)'
  show "tailscale" "tailscale" 0 'brew install --cask tailscale-app'
}

summary_debian_x64() {
  header "$SYSNAME" "$SYSVERSION" "x64" "debian-x64"
  not_applicable "brew"
  show "git" "git" 1 'sudo apt-get install -y git'
  show "node" "node" 1 'scarica node-v22.23.5-linux-x64.tar.gz in ~/22.23.5 (impronta verificata)'
  show_docker 1 'sudo apt-get install -y docker.io && sudo systemctl enable --now docker'
  show "herdr" "herdr" 1 'scarica herdr-linux-x86_64 v0.9.5 in ~/.herdr (impronta verificata)'
  show "pi-bolt" "pi-bolt" 1 'scarica pi-bolt-linux-x64.tar.gz in ~/.pi-bolt (impronta verificata)'
  show "tailscale" "tailscale" 0 'curl -fsSL https://tailscale.com/install.sh | sh — script ufficiale: esegue sudo al suo interno'
}

summary_debian_arm64() {
  header "$SYSNAME" "$SYSVERSION" "arm64" "debian-arm64"
  not_applicable "brew"
  show "git" "git" 1 'sudo apt-get install -y git'
  show "node" "node" 1 'scarica node-v22.23.5-linux-arm64.tar.gz in ~/22.23.5 (impronta verificata)'
  show_docker 1 'sudo apt-get install -y docker.io && sudo systemctl enable --now docker'
  show "herdr" "herdr" 1 'scarica herdr-linux-aarch64 v0.9.5 in ~/.herdr (impronta verificata)'
  show "pi-bolt" "pi-bolt" 1 'scarica pi-bolt-linux-arm64.tar.gz in ~/.pi-bolt (impronta verificata)'
  show "tailscale" "tailscale" 0 'curl -fsSL https://tailscale.com/install.sh | sh — script ufficiale: esegue sudo al suo interno'
}

summary_ubuntu_x64() {
  header "$SYSNAME" "$SYSVERSION" "x64" "ubuntu-x64"
  not_applicable "brew"
  show "git" "git" 1 'sudo apt-get install -y git'
  show "node" "node" 1 'scarica node-v22.23.5-linux-x64.tar.gz in ~/22.23.5 (impronta verificata)'
  show_docker 1 'sudo apt-get install -y docker.io && sudo systemctl enable --now docker'
  show "herdr" "herdr" 1 'scarica herdr-linux-x86_64 v0.9.5 in ~/.herdr (impronta verificata)'
  show "pi-bolt" "pi-bolt" 1 'scarica pi-bolt-linux-x64.tar.gz in ~/.pi-bolt (impronta verificata)'
  show "tailscale" "tailscale" 0 'curl -fsSL https://tailscale.com/install.sh | sh — script ufficiale: esegue sudo al suo interno'
}

summary_ubuntu_arm64() {
  header "$SYSNAME" "$SYSVERSION" "arm64" "ubuntu-arm64"
  not_applicable "brew"
  show "git" "git" 1 'sudo apt-get install -y git'
  show "node" "node" 1 'scarica node-v22.23.5-linux-arm64.tar.gz in ~/22.23.5 (impronta verificata)'
  show_docker 1 'sudo apt-get install -y docker.io && sudo systemctl enable --now docker'
  show "herdr" "herdr" 1 'scarica herdr-linux-aarch64 v0.9.5 in ~/.herdr (impronta verificata)'
  show "pi-bolt" "pi-bolt" 1 'scarica pi-bolt-linux-arm64.tar.gz in ~/.pi-bolt (impronta verificata)'
  show "tailscale" "tailscale" 0 'curl -fsSL https://tailscale.com/install.sh | sh — script ufficiale: esegue sudo al suo interno'
}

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
    OSREL="${YANO_OS_RELEASE:-/etc/os-release}"
    SYSNAME=$(sed -n 's/^NAME=//p' "$OSREL" 2>/dev/null | tr -d '"')
    SYSVERSION=$(sed -n 's/^VERSION_ID=//p' "$OSREL" 2>/dev/null | tr -d '"')
    DISTRO=$(sed -n 's/^ID=//p' "$OSREL" 2>/dev/null | tr -d '"')
    [ -n "$SYSNAME" ] || SYSNAME=Linux
    case "$ARCH" in
      x64|arm64) ID="${DISTRO:-linux}-$ARCH" ;;
      *) ID="linux-$ARCH" ;;
    esac
    ;;
  MINGW*|MSYS*|CYGWIN*)
    fail "su Windows usa install.ps1 in PowerShell: https://raw.githubusercontent.com/alessiobacin/yano/main/install.ps1"
    ;;
  *)
    fail "sistema non riconosciuto: $(uname -s)"
    ;;
esac

case "$ID" in
  darwin-arm64) summary_darwin_arm64 ;;
  debian-x64) summary_debian_x64 ;;
  debian-arm64) summary_debian_arm64 ;;
  ubuntu-x64) summary_ubuntu_x64 ;;
  ubuntu-arm64) summary_ubuntu_arm64 ;;
  darwin-x64) unsupported 'pi-bolt non pubblica un asset darwin-x64 (SHA256SUMS di bolt-v1.4.0 ha solo darwin-arm64)' ;;
  windows-arm64) unsupported 'herdr pubblica solo windows-x86_64 e pi-bolt solo win32-x64: Windows ARM non ha una build verificata' ;;
  linux-armv7) unsupported 'pi-bolt e herdr non hanno un asset linux-armv7' ;;
  fedora-x64) unsupported 'nessun comando di pacchetto verificato per fedora: si mostra il riepilogo e ci si ferma (niente comandi inventati)' ;;
  fedora-arm64) unsupported 'nessun comando di pacchetto verificato per fedora: si mostra il riepilogo e ci si ferma (niente comandi inventati)' ;;
  altro-x64) unsupported 'nessun comando di pacchetto verificato per altro: si mostra il riepilogo e ci si ferma (niente comandi inventati)' ;;
  altro-arm64) unsupported 'nessun comando di pacchetto verificato per altro: si mostra il riepilogo e ci si ferma (niente comandi inventati)' ;;
  *) unsupported "nessun comando di pacchetto verificato per $ID" ;;
esac

# Da qui in poi servono git e Node.js 22 o più recente: nessuno li scarica al posto tuo.
command -v git >/dev/null 2>&1 || fail "serve git: installalo con il comando qui sopra e rilancia"
node_major() { node --version 2>/dev/null | sed 's/^v//' | cut -d. -f1; }
command -v node >/dev/null 2>&1 || fail "serve Node.js 22 o più recente: usa il comando qui sopra e rilancia"
[ "$(node_major)" -ge 22 ] || fail "serve Node.js 22 o più recente (trovato $(node --version))"

if [ "$CHECK" = 1 ]; then
  printf '\ncontrollo finito: niente è stato modificato.\n'
  exit 0
fi

if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull --ff-only || printf '  ! non aggiornato: in %s ci sono modifiche tue\n' "$DIR"
else
  mkdir -p "$(dirname "$DIR")"
  git clone --depth 1 "$REPO" "$DIR"
fi
exec node "$DIR/bin/install.mjs" install
