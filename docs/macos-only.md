# Punti di yano che oggi funzionano solo su macOS — inventario

Solo inventario: qui **non** si corregge niente. Serve a sapere cosa resta da fare per usare yano
su Ubuntu e Windows senza sorprese. Riferimenti `file:riga` al 1/12 (task t56).

## Avvio automatico al login

| Dove | Cosa | Efetto fuori da macOS |
|---|---|---|
| `src/autostart.mjs:10` | `~/Library/LaunchAgents/dev.yano.plist` (percorso solo macOS) | il file finisce in una cartella che su Linux/Windows non esiste (o non viene letta da nessuno) |
| `src/autostart.mjs:35` | `enable()` rifiuta tutto ciò che non è `darwin` | `yano autostart on` non è disponibile: su Linux servirebbe systemd `--user`, su Windows un'attività pianificata |
| `src/autostart.mjs:42` | `plutil -lint` | comando solo macOS |
| `src/autostart.mjs:49-55` | `gui/${process.getuid()}` + `launchctl print/bootout` | `getuid()` non esiste su Windows; `launchctl` nemmeno |
| `src/autostart.mjs:36` | commento `es. /opt/homebrew/bin/node` | scelta del node legata al PATH di Homebrew |
| `src/autostart.mjs:76,82` | `open -ga Docker` / `open -ga Tailscale` | `open` è un comando macOS |

## Presenza dell'utente (Telegram quando sei via)

| Dove | Cosa | Effetto fuori da macOS |
|---|---|---|
| `src/notify.mjs:15` | `ioreg -c IOHIDSystem -d4` e `ioreg -n Root -d1 -a` | `ioreg` non esiste |
| `src/notify.mjs:25` | `presence()` su piattaforma diversa da `darwin` risponde sempre "presente" | nessun avviso Telegram quando sei via: su Linux servirebbe logind/DBus, su Windows l'API di sessione |

## Script e percorsi scritti per una shell POSIX

| Dove | Cosa | Effetto fuori da macOS |
|---|---|---|
| `src/herdr.mjs:13` | quotatura `'…'` con escape `'\''` | sintassi solo POSIX (cmd/PowerShell non la capiscono) |
| `src/herdr.mjs:142` | script di lancio con shebang `#!/bin/bash` | su Windows non eseguibile: serve `.cmd`/PowerShell equivalente |
| `src/install.mjs` (nuovo) | symlink `$BIN/yano` | su Windows non si crea: c'è lo shim `yano.cmd` (`windowsShim`) |

## Percorsi e strumenti tarati sulla macchina di sviluppo

| Dove | Cosa | Effetto fuori da macOS |
|---|---|---|
| `src/memory.mjs:27,510-517` | `~/.supermemory/data/api-key`, `~/.supermemory/bin/supermemory`, `~/.supermemory/start.sh` | il servizio memoria non parte: nessun percorso Windows equivalente |
| `src/gateway.mjs:22` | stessa chiave `~/.supermemory/data/api-key` | idem |
| `src/mcp.mjs:76` | progetto di default `~/Development` | cartella che su Windows non esiste |
| `src/scan/tools.json` | `sha256` di `gitleaks` e `osv-scanner` **solo** `linux-arm64` | `src/scan.mjs:62` risponde "nessuna impronta fissata per <piattaforma>": la scansione di sicurezza fallisce su macOS, Ubuntu x64 e Windows finché non si aggiungono le impronte |
| `src/requirements.mjs:206` | `sw_vers -productVersion` | solo macOS (usato per la versione nel riepilogo; altrove si usano `/etc/os-release` e `os.release()`) |
| `src/requirements.mjs:299` | PATH persistente in `~/.zprofile` (macOS) / `~/.profile` (Linux), riga PowerShell su Windows | su Windows la riga si applica con `SetEnvironmentVariable` solo dopo conferma |

## Note

- L'installazione (`install.sh`, `install.ps1`, `src/requirements.mjs`) conosce già i tre sistemi;
  questo elenco è ciò che **resta** fuori dall'installazione.
- `herdr` non si sostituisce con altro: dove non esiste un asset per quella architettura, il
  controllo lo dice e si ferma (mai `tmux`).
