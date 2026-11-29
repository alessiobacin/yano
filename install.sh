#!/usr/bin/env bash
# Installa Yano (macOS Apple Silicon): controlla le dipendenze, installa quelle mancanti,
# scarica yano e chiede le variabili di base.
#   curl -fsSL https://raw.githubusercontent.com/alessiobacin/yano/main/install.sh | bash
# Opzioni (variabili d'ambiente): YANO_YES=1 non chiede conferme, YANO_NO_SETUP=1 salta la configurazione,
# YANO_DIR, YANO_REPO, YANO_BIN per cambiare destinazione, sorgente e cartella del comando.
set -euo pipefail

REPO="${YANO_REPO:-https://github.com/alessiobacin/yano.git}"
DIR="${YANO_DIR:-$HOME/.yano/app}"
BIN="${YANO_BIN:-$HOME/.local/bin}"
PIBOLT_VERSION="bolt-v1.3.1"
PIBOLT_SHA256="d9d111c4c1a48479e72b2519fd41d3970540c8d276a3e06decb3b7fbd84655ee"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*"; }
die() { printf '\nInstallazione interrotta: %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }
# Con "curl | bash" l'ingresso è lo script: le risposte si leggono dal terminale.
tty_ok() { (: </dev/tty) 2>/dev/null; }
confirm() {
  [ "${YANO_YES:-}" = "1" ] && return 0
  tty_ok || return 1
  local answer
  read -r -p "  $1 [S/n] " answer </dev/tty
  [[ ! "$answer" =~ ^[nN] ]]
}
need() { # need <comando> <nome> <comando di installazione…>
  local cmd="$1" name="$2"
  shift 2
  if has "$cmd"; then ok "$name"; return; fi
  confirm "$name non c'è. Lo installo ($*)?" || die "serve $name"
  "$@"
  has "$cmd" || die "$name non risulta installato"
  ok "$name installato"
}

main() {
  [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] || die "per ora Yano gira solo su macOS con Apple Silicon"

  say "1/4 Dipendenze"
  export PATH="$BIN:/opt/homebrew/bin:$PATH"
  if ! has brew; then
    confirm "Homebrew non c'è. Lo installo?" || die "serve Homebrew (https://brew.sh)"
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" </dev/tty
    eval "$(/opt/homebrew/bin/brew shellenv)"
  fi
  ok "Homebrew"
  need git "git" brew install git
  need node "Node.js" brew install node
  [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || die "serve Node.js 22 o più recente (brew upgrade node)"
  need docker "Docker Desktop" brew install --cask docker
  if ! docker info >/dev/null 2>&1; then
    warn "avvio Docker (al primo avvio può chiederti di accettare le condizioni)"
    open -ga Docker || true
    for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 3; done
    docker info >/dev/null 2>&1 && ok "Docker attivo" || warn "Docker non risponde ancora: aprilo prima di usare yano"
  fi
  need herdr "Herdr" brew install herdr

  if has pi-bolt; then
    ok "pi-bolt"
  else
    confirm "pi-bolt non c'è. Lo scarico in ~/.pi-bolt?" || die "serve pi-bolt"
    local tmp
    tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/pibolt.tgz" "https://github.com/opensec-git/Pi-Bolt/releases/download/$PIBOLT_VERSION/pi-bolt-darwin-arm64.tar.gz"
    echo "$PIBOLT_SHA256  $tmp/pibolt.tgz" | shasum -a 256 -c - >/dev/null || die "il file di pi-bolt non corrisponde all'impronta attesa"
    mkdir -p "$HOME/.pi-bolt" "$BIN"
    tar -xzf "$tmp/pibolt.tgz" -C "$HOME/.pi-bolt"
    local exe
    exe="$(find "$HOME/.pi-bolt" -maxdepth 2 -type f -name pi | head -n 1)"
    [ -n "$exe" ] || die "pi-bolt: eseguibile non trovato"
    ln -sf "$exe" "$BIN/pi-bolt"
    ok "pi-bolt installato"
  fi

  if has tailscale || [ -d /Applications/Tailscale.app ]; then
    ok "Tailscale"
  else
    warn "Tailscale non c'è: serve solo per il server MCP e per i team che raggiungono server (https://tailscale.com/download)"
  fi

  say "2/4 Yano"
  if [ -d "$DIR/.git" ]; then
    git -C "$DIR" pull --ff-only || warn "non aggiornato: in $DIR ci sono modifiche tue (git -C $DIR status)"
  else
    mkdir -p "$(dirname "$DIR")"
    git clone --depth 1 "$REPO" "$DIR"
  fi
  (cd "$DIR" && npm ci --omit=dev --legacy-peer-deps --no-audit --no-fund)
  # il gestore segreti ha dipendenze sue (ssh2, playwright-core)
  (cd "$DIR/broker" && npm ci --omit=dev --no-audit --no-fund)
  mkdir -p "$BIN"
  chmod +x "$DIR/bin/yano.mjs"
  ln -sf "$DIR/bin/yano.mjs" "$BIN/yano"
  ok "comando yano in $BIN"

  say "3/4 PATH"
  case ":${ORIGINAL_PATH}:" in
    *":$BIN:"*) ok "già a posto" ;;
    *)
      if confirm "Aggiungo $BIN al PATH in ~/.zprofile?"; then
        printf '\nexport PATH="%s:$PATH"\n' "$BIN" >>"$HOME/.zprofile"
        ok "fatto: vale dal prossimo terminale"
      else
        warn "aggiungi tu $BIN al PATH, oppure usa $BIN/yano"
      fi
      ;;
  esac

  say "4/4 Configurazione"
  if [ "${YANO_NO_SETUP:-}" = "1" ]; then
    warn "saltata: quando vuoi, yano setup"
  elif tty_ok; then
    "$BIN/yano" setup </dev/tty
  else
    "$BIN/yano" setup --yes
  fi

  say "Fatto. Comandi utili: yano up · yano health · yano env · yano team"
}

ORIGINAL_PATH="$PATH"
main "$@"
