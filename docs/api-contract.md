# Contratto — gestore segreti di yano (broker ↔ client ↔ yano)

Versione: **2** (task t11, fase piano). Contratto **vincolante** per estensione yano, CLI,
motore e test. Sostituisce, per le parti toccate, `broker/docs/api-contract.md` (che resta
valido per tutto il resto: `/v1/login`, redazione, registro, trasporti).

Nessuna implementazione in questo passo.

## Cosa cambia rispetto alla v1 del broker

1. Il broker non è più un programma a parte: **yano lo avvia e lo ferma** (`yano up` / `yano down`,
   avvio automatico compreso), su macOS e Linux, fuori dai container.
2. L'identità del client è un **team** (o `host`), non un nome libero: i permessi stanno in un
   **playbook di sicurezza** applicato dal codice del broker (file `policy.json`).
3. Nuova rotta **`POST /v1/exec`**: comando come stringa, eseguito dalla shell di login remota,
   con **classificazione deterministica** e **approvazione dell'utente obbligatoria** per i comandi
   pericolosi o non analizzabili.
4. Il login web (`POST /v1/login`) è concesso **solo** ai team che la policy autorizza (`web: true`).

Invariante invariato e non negoziabile: **nessun endpoint, campo o messaggio d'errore restituisce il
valore di un segreto.** Il broker consegna solo effetti (stdout/stderr redatti, codice di uscita,
`storageState` della sola origine autorizzata).

## Trasporto

| Trasporto | Default | Auth |
|---|---|---|
| HTTP/1.1 TCP | `127.0.0.1:3200` (bind loopback) | `Authorization: Bearer <token>` |
| Socket Unix | `$YSECRET_HOME/broker.sock` (0600) | `Authorization: Bearer <token>` |

`YSECRET_HOME` per yano: `~/.yano/secrets` (cassaforte, host key, registro). I file di controllo (policy,
token, approvazioni) stanno in `~/.yano/broker` e il broker li riceve con `YSECRET_CONTROL`.
Porta configurabile con `YANO_VAULT_PORT` / `YSECRET_PORT` (default 3200; 3210 è la porta dei test).
Body massimo 64 KiB JSON. `Content-Type: application/json` sui POST.
Le CLI amministrative (sotto `yano vault`) **non** sono API: girano solo sul Mac, con la chiave
della cassaforte, e non esiste nessuna rotta `/v1/admin/*` (risposta `404`).

## Identità, team e playbook di sicurezza

Tre file, tutti `0600`, tutti nella home del broker (`~/.yano/broker`):

### `policy.json` — il playbook di sicurezza (solo nomi, mai valori)

```json
{
  "version": 1,
  "default": "deny",
  "teams": {
    "remediation": { "secrets": ["prod-web", "prod-db"], "web": false },
    "devops":      { "secrets": ["*"], "web": true }
  }
}
```

- `secrets`: elenco dei nomi di segreto usabili dal team (o `["*"]` = tutti). Assente o `[]` = nessuno.
- `web`: se `true` il team può chiamare `/v1/login`; se `false` (default) `403 WEB_NOT_ALLOWED`.
- Team non presente nella policy: **negato tutto** (il suo token non vale niente).
- `default` è sempre `deny`: non esiste una modalità "tutti possono".
- Scritto solo da `yano vault allow|deny` (codice, nessun LLM). Il broker lo rilegge a ogni richiesta
  se il file è cambiato (confronto di impronta), senza riavvio.

### `tokens.json` — un token per container, più il token del Mac

```json
{
  "version": 1,
  "teams": {
    "remediation": { "hash": "<sha256 del token del container>", "createdAt": "2026-11-28T15:04:05.000Z" }
  },
  "host": { "hash": "<solo processi yano sul Mac>", "createdAt": "…" }
}
```

- Nel file che legge il broker ci sono **solo gli hash** (`sha256`), confrontati in tempo costante.
  Il valore in chiaro sta in `agent-tokens.json` (0600, accanto), perché yano lo deve consegnare al
  container a ogni avvio: stesso livello di protezione di `~/.yano/.env`, dichiarato nei limiti.
- Identità ricavata: `team:<nome>` oppure `host`. **Mai** da un campo del body.
- Il token del team arriva al container solo come variabile d'ambiente (`YANO_VAULT_TOKEN`),
  quella del Mac non entra mai in un container.

### Autorizzazione effettiva

```
allow(team)   = policy.teams[team].secrets ∩ segreti esistenti     ("*" = tutti)
allow(host)   = tutti i segreti                                    (serve a health e diagnosi)
web(team)     = policy.teams[team].web === true
```

Un segreto non in `allow` → `403 FORBIDDEN`. Token assente/ignoto/team sparito dalla policy →
`401 UNAUTHORIZED`. Un segreto in `allow` ma assente dalla cassaforte → `404 NOT_FOUND`.

## Endpoint

### GET /v1/health

Auth obbligatoria (token `host` o di team). Serve a `yano health`: se non risponde, il broker è guasto.

```json
{ "ok": true, "version": "0.1.0", "engine": "obscura", "uptimeSec": 42, "policy": true, "vault": true }
```

Errori: `401 UNAUTHORIZED`.

### GET /v1/secrets

Metadati dei soli segreti consentiti all'identità del token. Mai valori, mai campi di
autenticazione. È la lista che lo strumento `yano_servers` mostra all'agente: **solo server registrati**.

```json
{ "secrets": [
  { "name": "prod-web", "kind": "ssh",
    "target": { "host": "deploy.example.com", "port": 22, "user": "deploy" },
    "lastUsedAt": "2026-11-28T15:04:05.000Z" },
  { "name": "bank", "kind": "web", "target": { "origin": "https://app.example.com:8443" }, "lastUsedAt": null }
] }
```

Errori: `401 UNAUTHORIZED`.

### POST /v1/exec  *(nuova: la usano gli agenti)*

Il broker esegue il comando come **stringa** nella shell di login dell'host registrato nel segreto.
Il client fornisce solo nome del segreto, comando e timeout: host, porta, utente, chiave e
credenziali vengono dal segreto.

Richiesta:

```json
{ "secret": "prod-web", "command": "systemctl status nginx", "timeoutMs": 120000, "taskId": "t11" }
```

| Campo | Tipo | Obbligo | Note |
|---|---|---|---|
| `secret` | string | sì | nome registrato, `kind: "ssh"` |
| `command` | string | sì | 1..8192 byte; eseguito da shell remota (pipe e redirect ammessi) |
| `timeoutMs` | number | no | default 120000, max 900000 |
| `taskId` | string | no | **solo per il registro**: non dà permessi, il broker lo copia nell'audit |

Risposta `200`: stesso stream NDJSON di `/v1/ssh` (`stdout`/`stderr`/`exit`, poi `error` solo se
lo stream è già iniziato). Stessi campi, stessa redazione.

#### Classificazione e approvazione (applicata dal broker, non dall'agente)

Prima di aprire la connessione il broker classifica il comando con regole deterministiche, nello
stesso modulo che usa yano per il bash locale (`src/classify.mjs`):

| Esito | Cosa | Risposta |
|---|---|---|
| `safe` | comando che non rientra in nessuna regola | eseguito subito |
| `dangerous` | può perdere dati **o** chiudere fuori dal server: configurazione ssh (`/etc/ssh`, `sshd_config`, `authorized_keys`, `AuthorizedKeysFile`, `known_hosts`), utenti e chiavi (`useradd`, `usermod`, `passwd`, `chage`, `adduser`, `visudo`, `sudoers`), firewall e rete (`ufw`, `firewall-cmd`, `iptables`, `nft`, `pfctl`, `ip route`, `ip addr`, `ifconfig`, `nmcli`, `netplan`, `resolv.conf`, `tailscale up/down/set`), riavvio o spegnimento (`reboot`, `shutdown`, `poweroff`, `halt`, `init 0|6`, `systemctl reboot`), arresto del servizio ssh o tailscale (`systemctl stop/disable/mask ssh|sshd|tailscale`, `kill … sshd`), più l'elenco dati della v1 (`rm`, volumi Docker, database, `git reset --hard`, dischi, …) | **`428 APPROVAL_REQUIRED`** |
| `unanalyzable` | non si può sapere cosa farà: script remoto (`curl`/`wget` … `\| sh`), pipe verso una shell, `bash -c`/`sh -c`/`zsh -c`, sostituzioni `$(…)` e variabili (`$X`, `${X}`), backtick, heredoc `<<`, `eval`, `base64 -d \|`, interpreti con codice in linea (`python -c`, `node -e`, `perl -e`), `xargs sh`, `find -exec sh`, comando su stdin da file | **`428 APPROVAL_REQUIRED`** |

`428` body:

```json
{ "error": { "code": "APPROVAL_REQUIRED", "message": "comando fermato: può chiudere fuori dal server",
             "digest": "b1946ac92492d2347c6235b4d2611184…", "secret": "prod-web", "reason": "dangerous" } }
```

`digest = sha256(secret + "\0" + command)` calcolato sui byte esatti ricevuti: **un'approvazione vale
solo per quel comando identico su quel segreto**, una volta sola.

Esiti dell'approvazione:

| Caso | Risposta |
|---|---|
| nessuna approvazione registrata | `428 APPROVAL_REQUIRED` (nessuna connessione aperta, nessun comando eseguito) |
| approvazione `ok: true` per lo stesso digest | il comando parte, l'approvazione viene marcata come **usata** (`usedAt`) |
| approvazione `ok: false` per lo stesso digest | `403 APPROVAL_DENIED`, nessuna esecuzione |
| approvazione già usata | `428 APPROVAL_REQUIRED` |

Le approvazioni si scrivono **solo dal Mac** (motore yano, dopo `yano approve`, chat o Telegram) nel
file `approvals.json`; il container non lo vede e non ha rotte per scriverlo.

#### `approvals.json` — registro delle decisioni

```json
{ "version": 1, "requests": [
  { "digest": "b1946ac9…", "secret": "prod-web", "command": "rm -rf /var/www/app",
    "ok": true, "by": "Maria da terminale", "taskId": "t11",
    "at": "2026-11-28T15:04:05.000Z", "usedAt": null }
] }
```

Percorso: `~/.yano/broker/approvals.json` (`YSECRET_CONTROL`). Il broker: legge, cerca il digest,
marca `usedAt`, riscrive in modo atomico. Oltre 200 voci le più vecchie vengono scartate.
Un `ok: false` resta valido (chi ha negato non viene richiesto a ogni tentativo).

#### Flusso lato agente (estensione yano)

1. `yano_ssh({ server, command })` → `POST /v1/exec`.
2. `428` → l'estensione chiama il motore `op: "guard"` con `{ taskId, role, server, command, why }`.
   Il motore registra la richiesta come "in attesa", avvisa l'utente (chat, Telegram) e ferma il passo.
3. `yano approve <task>` (o `--no`, o la risposta via chat/Telegram) → il motore scrive la decisione in
   `approvals.json` e riprende l'agente con la nota "puoi eseguire esattamente questo comando".
4. L'agente ritenta lo **stesso** comando: ora il broker consuma l'approvazione ed esegue.
   L'agente non può approvarsi da solo: non ha né i file né la rotta.

Errori (prima dell'inizio dello stream, JSON):

| Status | `error.code` | Quando |
|---|---|---|
| 400 | `BAD_REQUEST` | body non valido, `command` vuoto o troppo lungo, segreto senza `kind: ssh` |
| 401 | `UNAUTHORIZED` | token assente, ignoto, team non in policy |
| 403 | `FORBIDDEN` | segreto non concesso al team |
| 403 | `APPROVAL_DENIED` | l'utente ha negato quel comando su quel server |
| 404 | `NOT_FOUND` | segreto concesso ma non registrato |
| 424 | `UNKNOWN_HOST_KEY` / `HOST_KEY_MISMATCH` | host key non nota / diversa: nessuna accettazione automatica |
| 428 | `APPROVAL_REQUIRED` | comando pericoloso o non analizzabile senza approvazione valida |
| 502 | `SSH_AUTH_FAILED` / `SSH_FAILED` | credenziali rifiutate / connessione o comando falliti |
| 504 | `TIMEOUT` | `timeoutMs` scaduto prima dell'inizio dello stream |

### POST /v1/ssh *(invariata nella forma, ora con approvazione)*

Come in v1: `{ "secret", "argv": ["…"], "timeoutMs" }`, esecuzione **exec** quotata argomento per
argomento (niente pipe né redirect). Resta la rotta a basso livello della CLI `ysecret`.

Cambio v2: vale la stessa classificazione, applicata a `argv` unito con quotatura POSIX; un `argv`
pericoloso risponde `428`/`403 APPROVAL_DENIED` con lo stesso significato.

### POST /v1/login *(invariata nella forma, con permesso di team)*

`{ "secret", "timeoutMs" }` → `storageState` della sola origine autorizzata. In più:

| Status | `error.code` | Quando |
|---|---|---|
| 403 | `WEB_NOT_ALLOWED` | il team non ha `web: true` nella policy |

Tutti gli altri errori restano quelli della v1 (`ORIGIN_MISMATCH`, `FORM_ORIGIN_MISMATCH`,
`CAPTCHA_DETECTED`, `MFA_REQUIRED`, `ENGINE_UNAVAILABLE`, `LOGIN_FAILED`, `TIMEOUT`).

## Registro (audit)

Non è un endpoint: `$YSECRET_HOME/audit.log`, JSONL `0600`, una riga per uso **anche rifiutato**:

```json
{"ts":"2026-11-28T15:04:05.000Z","client":"team:remediation","team":"remediation","task":"t11",
 "secret":"prod-web","action":"exec","target":"deploy@deploy.example.com:22",
 "result":"ok","exitCode":0,"digest":"b1946ac9…"}
```

Campi ammessi: `ts`, `client`, `team`, `task`, `secret`, `action` (`exec`|`ssh`|`login`), `target`,
`result` (`ok`|`error`|`approval_required`|`denied`), `errorCode`, `exitCode`, `digest`. **Mai valori.**
Ogni riga passa dal redattore.

Lo stesso uso arriva nel **diario del task** (`.yano/logs/…`): il comando e il server come azione
dell'agente, l'eventuale attesa/approvazione come evento del motore; i valori non ci sono per
costruzione (il client non li riceve mai).

## Comandi `yano` (contratto della CLI)

Amministrazione: **solo da terminale del Mac**, con la chiave della cassaforte; mai dagli agenti
(nessun container ha la chiave, e `guard.localBlock` blocca `yano vault` nel bash degli agenti).

```
yano vault init                              crea cassaforte + chiave del servizio + policy vuota
yano vault status                            attivo? cassaforte? policy? team?
yano vault add <nome> [--kind ssh|web …]     aggiunge (valori chiesti di nascosto o --password-stdin)
yano vault list                              nomi, tipo, destinazione, team autorizzati (mai valori)
yano vault edit <nome> [opzioni]             modifica destinazione o credenziale
yano vault rm <nome>                         elimina
yano vault allow <team> <segreto…|*>         concede (crea il token del team se manca)
yano vault deny <team> <segreto…|*>          revoca
yano vault web <team> on|off                 concede o nega il login web
yano vault token <team> [--rotate]           mostra una volta / ruota il token del container
yano vault hostkey add <host[:porta]>        host key da stdin (formato known_hosts)
yano vault audit [n]                         ultime righe del registro del broker
```

Migrazione dei nomi: `yano secret` e `yano secrets` restano **alias di `yano env`** (variabili
d'ambiente), con un avviso che rimanda a `yano vault`. Il gestore segreti non usa `secret` per non
rompere le installazioni e gli script esistenti.

## Cosa il client NON può fare (per contratto)

- leggere un valore, in nessuna forma (nessuna rotta, nessun campo);
- aggiungere, modificare, eliminare segreti, token o permessi (nessuna rotta: `404`);
- approvare un proprio comando (`approvals.json` non è raggiungibile dal container);
- scegliere host, utente, porta o origine: derivano dal segreto registrato;
- usare un segreto di un altro team (`403`), anche conoscendone il nome esatto;
- passare opzioni ssh o cambiare la destinazione (`HOST_MISMATCH` non esiste: i campi extra sono ignorati).

## Limiti dichiarati (vanno anche nel README)

1. **L'elenco dei comandi pericolosi non è una sandbox.** Un comando innocuo che ne compone uno
   pericoloso per vie traverse (variabili d'ambiente, file di script già presenti sul server,
   `make`, un `alias` di root) può passare senza conferma: è una rete contro gli errori, non contro
   un attaccante che controlla il server.
2. **La passphrase della cassaforte sta in un file `0600`** (`~/.yano/broker/vault.key`) perché il
   broker deve partire senza prompt (`yano up`, avvio automatico). Protegge da copie e backup
   distratti, non da chi gira con il tuo utente. Lo stesso vale per `agent-tokens.json`.
3. **Il token del team è una credenziale del container**: chi lo legge può usare i segreti concessi a
   quel team, non gli altri. Ruotalo con `yano vault token <team> --rotate` (i container vanno riavviati).
4. **Il container raggiunge il broker su `127.0.0.1` bindando il loopback**: su macOS con Docker
   Desktop funziona via `host.docker.internal`; su Linux serve una rete Docker che raggiunga il
   loopback dell'host, altrimenti il tool resta spento (errore esplicito, nessun fallback).
5. **La sessione web consegnata è una credenziale temporanea**, come in v1.
6. **Host key obbligatoria**: nessuna accettazione automatica (`UNKNOWN_HOST_KEY`).

## Note per i test

- Tutte le credenziali sono finte e generate al volo (password random, host key ssh2, `127.0.0.1`).
- Nessun test tocca `~/.yano` reale né `~/.ssh`: `YANO_HOME` e `YSECRET_HOME` finiscono in una
  cartella temporanea.
- Porta riservata al task: **3210**. Il resto usa porte effimere (`listen(0)`).
- I test del login web si saltano se Obscura non è installata (macOS compreso): vanno dichiarati.
