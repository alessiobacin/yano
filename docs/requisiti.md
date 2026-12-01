# Requisiti di yano, per sistema operativo

Un solo elenco: **`src/requirements.mjs`**. Lo usano `install.sh` e `install.ps1` (generati da
`bin/gen-bootstrap.mjs`), `bin/install.mjs`, `yano requirements` / `yano install` e `yano health`.
Nessun requisito è scritto a mano altrove: se serve un pacchetto nuovo si aggiunge al catalogo e si
rigenera con `npm run bootstrap`.

## Comandi

```
node bin/install.mjs requirements [--json] [--os macos|debian|ubuntu|fedora|windows|altro] [--arch arm64|x64|…]
node bin/install.mjs install [--check] [--yes]
node bin/install.mjs plan --json
yano requirements [--json]
yano install [--check]
sh install.sh --check      # bootstrap: solo gli stati 1-3, mai un effetto
```

`requirements` **non scrive niente**: esegue solo i comandi di rilevamento (sotto). Uscita `0` se tutti
gli obbligatori ci sono, `1` se ne manca uno, se il sistema non è supportato o se `docker info` nega
l'accesso al socket. Un facoltativo mancante non è rosso.

## Sistemi supportati

| id | supportato | motivo quando no |
|---|---|---|
| `darwin-arm64` | sì | — |
| `darwin-x64` | no | pi-bolt non pubblica un asset `darwin-x64` (`SHA256SUMS` di `bolt-v1.4.0`: solo `darwin-arm64`) |
| `debian-x64`, `debian-arm64` | sì | — |
| `ubuntu-x64`, `ubuntu-arm64` | sì | — |
| altre distro Linux (`fedora`, …) | no | nessun comando di pacchetto verificato: riepilogo e stop, mai comandi inventati |
| `windows-x64` | sì | — |
| `windows-arm64` | no | herdr pubblica solo `windows-x86_64`, pi-bolt solo `win32-x64` |
| architetture senza asset (`linux-armv7`, …) | no | pi-bolt e herdr non hanno quell'asset |

## Requisiti e comandi

| id | obbligatorio | rilevamento | macOS | Debian/Ubuntu | Windows |
|---|---|---|---|---|---|
| `brew` | sì (solo macOS) | `brew --version` | istruzioni: script ufficiale di Homebrew (`script-manuale`, mai eseguito da yano) | non applicabile | non applicabile |
| `git` | sì (≥ 2.30) | `git --version` | `brew install git` (alternativa `xcode-select --install`) | `sudo apt-get install -y git` | `winget install --id Git.Git -e` |
| `node` | sì (≥ 22) | `node --version` | `brew install node` | download `node-v22.23.5-linux-{x64,arm64}.tar.gz` con impronta | `winget install --id OpenJS.NodeJS.LTS -e` |
| `docker` | sì | `docker info` (demone **e** accesso al socket) | `brew install --cask docker-desktop` + `open -ga Docker` | `sudo apt-get install -y docker.io` + `sudo systemctl enable --now docker`, poi accesso non-root a mano | `winget install --id Docker.DockerDesktop -e` |
| `herdr` | sì | `herdr --version` | asset `herdr-macos-aarch64` v0.9.5 | `herdr-linux-{x86_64,aarch64}` v0.9.5 | `herdr-windows-x86_64.zip` (sha256) |
| `pi-bolt` | sì | `pi-bolt --version` | `pi-bolt-darwin-arm64.tar.gz` | `pi-bolt-linux-{x64,arm64}.tar.gz` | `pi-bolt-win32-x64.zip` |
| `tailscale` | no | `tailscale version` | `brew install --cask tailscale-app` | solo istruzioni: script ufficiale, avviso che usa `sudo` al suo interno | `winget install --id Tailscale.Tailscale -e` |

I comandi con `winget` chiedono il consenso UAC: yano li **mostra**, non li esegue. Su Windows yano
installa solo `herdr` e `pi-bolt` (download verificati) e crea `yano.cmd`.

## Download e impronte (verificate il 1/12 sulle fonti ufficiali)

| cosa | versione | indirizzo | sha256 |
|---|---|---|---|
| pi-bolt darwin-arm64 | `bolt-v1.4.0` | `github.com/opensec-git/Pi-Bolt/releases/download/bolt-v1.4.0/pi-bolt-darwin-arm64.tar.gz` | `b2853c9f…e3ae0a` |
| pi-bolt linux-x64 | `bolt-v1.4.0` | `…/pi-bolt-linux-x64.tar.gz` | `59caff79…c8867cc` |
| pi-bolt linux-arm64 | `bolt-v1.4.0` | `…/pi-bolt-linux-arm64.tar.gz` | `e06f39bc…a47b62` |
| pi-bolt win32-x64 | `bolt-v1.4.0` | `…/pi-bolt-win32-x64.zip` | `1212d864…d022d7be` |
| herdr macos-aarch64 | `v0.9.5` | `github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-macos-aarch64` | `fb77c223…0157c3a7e2` |
| herdr linux-x86_64 / aarch64 | `v0.9.5` | `…/herdr-linux-x86_64`, `…/herdr-linux-aarch64` | `14d9e8bc…f59929d`, `17d7536f…44141897c` |
| herdr windows-x86_64 | `v0.9.5` | `…/herdr-windows-x86_64.zip` | `d2c6c9c9…4fac1cbf` |
| node linux-x64 / arm64 | `v22.23.5` | `nodejs.org/dist/v22.23.5/node-v22.23.5-linux-{x64,arm64}.tar.gz` | da `SHASUMS256.txt` ufficiale |
| node win-x64 | `v22.23.5` | `nodejs.org/dist/v22.23.5/node-v22.23.5-win-x64.zip` | da `SHASUMS256.txt` ufficiale |

Le impronte stanno nel catalogo (`src/requirements.mjs`), non solo qui: il file scaricato viene
confrontato **prima** dell'estrazione; se non combacia si cancella il temporaneo, non si estrae niente
e non si lascia niente in `$BIN`.

Contenuto degli archivi verificato scaricandoli: pi-bolt mette il binario `pi` in
`pi-bolt-<target>/` (zip Windows: `pi-bolt.exe`), herdr è un eseguibile singolo (zip Windows:
`herdr.exe` con `conpty/` accanto, quindi si estrae la cartella intera), node ha `bin/node`,
`bin/npm`, `bin/npx`.

**Limite dichiarato:** la verifica è di integrità (artefatto contro impronta pubblicata), non di
provenienza: la firma GPG di `SHA256SUMS` non viene usata. Le impronte sono fissate a mano: quando
esce una versione nuova vanno aggiornate qui e rigenerate le impronte dal file ufficiale.

## Docker senza root (Debian/Ubuntu)

`apt-get install docker.io` crea il gruppo `docker` ma non ci aggiunge l'utente: un utente normale
ottiene `permission denied` sul socket. Il rilevamento distingue EACCES (`permission denied`) dal
demone spento, e in caso di EACCES l'installazione **non** esegue `usermod` e **non** ritenta
`docker info`: stampa il rimedio e si ferma prima di `npm ci` e `yano setup`.

```
sudo usermod -aG docker <utente>
! appartenere al gruppo docker equivale ad avere privilegi di root su questa macchina
! chiudi la sessione, aprine una nuova (o riavvia), poi rilancia l'installazione
```

## Cosa è stato provato davvero (1/12)

- **Debian 12 aarch64, vera:** `sh install.sh --check` con `HOME` temporanea → riepilogo con i comandi
  apt, uscita `0`, nessun file scritto. `node bin/install.mjs requirements` vera sulla stessa macchina.
- **Download veri:** `herdr-linux-aarch64` v0.9.5 scaricato, impronta verificata, estratto, collegato in
  un `$BIN` temporaneo; `herdr --version` risponde `herdr 0.9.5`. `node-v22.23.5-linux-arm64.tar.gz` e
  `pi-bolt-{linux-arm64,darwin-arm64}.tar.gz`, `pi-bolt-win32-x64.zip`, `node-…-win-x64.zip`:
  scaricati e confrontati con `SHASUMS256.txt`/`SHA256SUMS` (layout degli archivi ispezionato).
- **Impronta sbagliata, vera:** rifiuto prima dell'estrazione, nessun file in `$BIN`, temporaneo
  rimosso.
- **Simulati (test):** macOS arm64 completo, Ubuntu x64 senza node e docker, Windows x64 senza
  pi-bolt, `fedora` / `darwin-x64` / `linux-armv7` non supportati, Docker EACCES e seconda esecuzione,
  PATH senza `$BIN`, sistema senza consenso, Windows con shim `.cmd`.
- **Non provato:** Windows (qui non c'è una macchina Windows): `install.ps1` è verificato solo per
  guardia, contenuto e sincronia byte per byte con il generatore, **mai eseguito**. macOS è solo
  simulato. Nessun `apt-get`/`systemctl`/`sudo`/`usermod` reale è stato eseguito in questo task.
