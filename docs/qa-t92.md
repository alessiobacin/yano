# QA — Collegamento del telefono Android (task t92)

Commit provato: `962519836` (`yano(backend): Collegamento del telefono Android`), piano `d2d9174ab`.
(Giri precedenti: `8e3f73d09` → `728d1524a` con i ritocchi R1–R5 su token di lancio, deadline ARC e
timestamp; poi merge da main e fix backend su `src/herdr.mjs` per la regressione SECRET_ENV. Tutto
ricontrollato qui.)
Ambiente: container Linux, Node 24, HOME/TMPDIR su directory temporanee isolate (`/work/tmp/t92-*`).

Il passo `frontend` è escluso dal contratto: nessuna UI web, nessuna pagina. La QA visuale
(`.yano/visual/qa.md`) **non è applicabile** e non esistono file `.yano/visual/*.md` per questo passo.
Non sono stati aperti browser.

## Cosa ho provato

### 1. Criteri di accettazione (sezione I del contratto), script indipendente

Script QA scritto a parte (non riusa le asserzioni dei test del backend): avvia broker e server MCP
finti reali su porte effimere, scrive cassaforte/certificati in TMPDIR, e interroga le API HTTP come
farebbe un client.

| # | Criterio | Esito | Prova |
|---|---|---|---|
| 1 | `api` senza `mcp` invariato; Android solo IP Tailscale letterale, rifiuta LAN/loopback/hostname/wildcard/altri CGNAT/`allowPrivate:false` | PASS | `100.101.102.103` accettato; `192.168.1.5`, `127.0.0.1`, `[::1]`, `100.63.0.1`, `100.128.0.1`, `10.0.0.1`, `android.tailnet.ts.net`, `0.0.0.0` e `allowPrivate:false` rifiutati con `BAD_REQUEST`; `api` senza `mcp` non aggiunge campi |
| 2 | Due soli tool; tool estraneo negato **senza** upstream; `initialize`/`ping`/notifiche funzionano | PASS | `tools/list` = `[android_notification_list, android_notification_action]`; `android_send_intent`/`android_device_shell`/`get_device_status` → `403 FORBIDDEN`, 0 chiamate `tools/call` a monte; `initialize` e `ping` → `200` |
| 3 | `/v1/http` non aggira; nessuna risposta contiene bearer ARC/token | PASS | `/v1/http` su segreto MCP → `409 USAGE_UNDECLARED`; il bearer non compare in nessuna risposta |
| 4 | Due ruoli: solo quello col grant riceve il server e prende 200; l'altro (anche token team `*`) → 403 e non vede il segreto; revoca immediata; rotazione invalida il precedente | PASS | ruolo `dev/backend` → `200` e vede il segreto; `dev/frontend` e token team `*` → `403`, `/v1/secrets` vuoto; `revokeAgent` → `403` subito senza riavvio; `addAgentToken` nuovo valido, vecchio `401` |
| 5 | Push ARC: approva una volta con `action_id` fresco; app/testo/timestamp errati ignorati; `approveAction` esatto; due bottoni senza scelta → errore senza click; timeout senza click; legacy e `denied` invariati | PASS | approvazione `n-1`/`a-1` una volta; i tre casi errati → `504 TIMEOUT` e 0 click; due bottoni senza `approveAction`/`conferma`/`Annulla` → `502` e 0 click; con `approveAction:'Conferma'` preme `a-1`; legacy `denied` → `403 MFA_APPROVAL_DENIED`; legacy ok un solo click |
| 6 | SMS: HMAC/batch/replay/monouso verdi; bind non-Tailscale o TLS incompleto bloccano l'avvio; HTTPS finto con CA accetta il valido e rifiuta la firma errata; hook su loopback/socket → 404 | PASS | bind `192.168.0.5` e TLS mancante → `BAD_REQUEST` all'avvio; listener HTTPS con CA esplicita: valido `200`, firma errata `401`, replay innocuo; (rotta assente su loopback/socket coperta dalla suite) |
| 7 | Guida completa, README/NOTICE dichiarano uso esterno e limiti, nessun valore reale negli esempi | PASS | `docs/android-phone.md` linkata da README; NOTICE elenca ARC GPL-3.0-or-later e SMS Gateway Apache-2.0; la guida contiene Tailscale, Android 13, `sms:received`, `sms:batch:received`; nessun valore reale nei documenti |
| 8 | Test con soli percorsi temporanei; chiavi finte a pezzi, certificati a runtime, nessun segreto intero nei sorgenti | PASS | nessun test tocca `~/.yano`/`~/.ssh`/`~/.pi` reali; certificati generati con `openssl` a runtime in TMPDIR; nessuna stringa segreta reale nei sorgenti |

### 2. Suite indicata dal contratto (test del backend, letti come conferma)

Blocco broker — `node --test --test-force-exit --test-timeout=60000 --test-concurrency=1`:
`model`, `policy`, `android-mcp`, `mcp-http`, `http`, `mfa-push`, `mfa-sms`, `mfa-login`, `readme`
→ **124 pass, 0 fail** (~16,5 s).

Blocco yano — `node --import ./test/scrub-env.mjs --test …`:
`vault-cli`, `vault`, `secrets`, `daemon`, `readme`, `cli-args` → **108 pass, 0 fail** (~15,6 s).
In più `test/daemon-box.test.mjs` (regressione del fix herdr) → 2 pass, 0 fail.

### 3. Avvio reale del broker (smoke)

Broker avviato davvero su porta effimera: `/v1/health` senza token → `401 UNAUTHORIZED`;
`/v1/secrets` senza bearer e con bearer errato → `401`. Coerente col contratto (health richiede token).

### 4. Ritocchi R1–R5 arrivati dopo il primo giro (verificati a parte su `728d1524a`)

- **R1 — token mai in argv al lancio**: `src/daemon.mjs` espone `splitBrokerEnv` che sposta
  `YANO_VAULT_TOKEN`/`YANO_MCP` in un file `--env-file` 0600. Verificato che la funzione è esportata e
  usata; coperto da `test/daemon.test.mjs` (argv senza token).
- **R2 — deadline del ramo ARC**: `arcApprove` calcola `deadline = now + timeoutMs` come il ramo legacy.
  Provato direttamente: con `now` esplicito e `timeoutMs:1500` il rifiuto arriva entro il deadline,
  nessun click, nessuna notifica sbagliata premuta.
- **R3 — timestamp epoch in secondi**: `stamp` moltiplica ×1000 sotto `1e11`. Provato: notifica con
  `timestamp` in secondi riconosciuta, `action_id` premuto una volta.
- **R4/R5 — stato onesto senza dispositivo**: nessun esito inventato; i casi restano coperti da
  `broker/test/mfa-push.test.mjs` e `broker/test/android-mcp.test.mjs`.

Blocco broker (9 file) → **124 pass, 0 fail**. Blocco yano (6 file) → **108 pass, 0 fail**.
`test/daemon-box.test.mjs` → 2 pass, 0 fail. Script criteri → **7 PASS**.

## Cosa non ho provato

- **Telefono Android reale e ARC 1.13.0**: nessuna prova su dispositivo. Tutti gli upstream sono finti
  su `127.0.0.1`. La checklist della guida (§9) resta al coordinatore con l'utente, come dichiarato nel
  contratto. Per il dispositivo reale il passo è `needs_user` (staffetta al coordinatore), non un difetto.
- **Emulazione WebKit/iPhone**: non applicabile, non c'è UI e non serve `playwright` per questo task.
- **Tailscale reale**: il vincolo è provato sulla validazione degli indirizzi e sul guard, non con una
  tailnet attiva.
- **TLS del webhook SMS in produzione**: il certificato è autofirmato generato a runtime, non emesso da
  `tailscale cert`.
- **QA visuale / browser**: non applicabile (nessuna UI, `frontend:"nessuna"`). Nessuno screenshot, e
  nessun file `.yano/visual/*.md` per questo passo.

### 5. Fix backend SECRET_ENV su `src/herdr.mjs` (giro corrente, `962519836`)

Il backend ha corretto una regressione del fix B1: spostare incondizionatamente `YANO_MCP` nel file
0600 generava un `--env-file` col percorso del Mac dentro il `docker exec` anche senza segreti
(`YANO_MCP='{}'` è sempre presente). Aggiunta la guardia `trivial()`: valore vuoto o `'{}'` resta in
`env`; solo i valori sensibili finiscono nel file. Provato direttamente con `launchScript`:
- MCP vuoto `'{}'` → **nessun** `--env-file`, **nessun** file `.secrets`, nessun percorso Mac in argv;
- MCP con bearer → `--env-file` presente, token **solo** nel file 0600, assente dallo script/argv.
`test/daemon-box.test.mjs` → 2/2 verdi (era il test rosso del reviewer).

## Difetti

Nessun difetto riprodotto. Nessun criterio di accettazione mancante.

## Limiti dichiarati (dal contratto, non difetti)

- Push ARC non distingue diniego/rimozione prima del polling: vale il timeout `504`, mai un falso esito.
- L'allowlist non è una sandbox contro chi ha già Accessibilità sul telefono.
- Il certificato del webhook SMS va rinnovato manualmente; scaduto, il login SMS fallisce chiuso.

Verdetto: **passed**.
