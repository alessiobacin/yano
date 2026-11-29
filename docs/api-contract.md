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

---

# Contratto v3 — contesto delle inferenze (task t12)

Versione: **3** (task t12, fase piano). Tocca solo le parti qui elencate; il resto della v2
(gestore segreti, broker, trasporti) resta **vincolante e invariato**. Nessuna implementazione in
questo passo: questo è il contratto che backend (TDD) e test devono rispettare.

Invariante invariato: **nessun riepilogo, campo di stato o riga di diario contiene un segreto**
(valore di `~/.yano/.env`, `~/.yano/secrets.json`, token del broker, chiave di llmProxy). Il
riepilogo di compattazione passa dal redattore (`diary.redact`) prima di essere scritto.

## A. `submit` — l'incarico porta anche il consumo

Messaggio MQTT `op: "submit"` (già esistente in v2, corpo invariato) con **nuovo campo facoltativo
`result.usage`** prodotto dall'estensione `extension/yano.ts`:

```json
{
  "op": "submit",
  "taskId": "t12",
  "role": "backend",
  "result": {
    "assignmentId": "t12-3",
    "verdict": "done",
    "summary": "…",
    "files": ["src/context.mjs"],
    "models": ["llmproxy/…"],
    "usage": {
      "inferences": 42,
      "input": 310000,
      "output": 21000,
      "cacheRead": 0,
      "cacheWrite": 0,
      "maxContext": 118400,
      "compactions": 1
    }
  }
}
```

| Campo | Tipo | Significato |
|---|---|---|
| `inferences` | intero ≥ 0 | risposte del modello durante **questo incarico** (una per messaggio assistant) |
| `input` | intero ≥ 0 | somma dei token di prompt non letti da cache (`usage.input`) |
| `output` | intero ≥ 0 | somma dei token generati, reasoning incluso (`usage.output`) |
| `cacheRead` | intero ≥ 0 | somma dei token letti da cache (`usage.cacheRead`) |
| `cacheWrite` | intero ≥ 0 | somma dei token scritti in cache (`usage.cacheWrite`) |
| `maxContext` | intero ≥ 0 | massimo `usage.totalTokens` di una singola richiesta dell'incarico |
| `compactions` | intero ≥ 0 | compattazioni avvenute durante l'incarico |

Regole:

- il consumo è **cumulativo per passo**: se il passo torna indietro (giri di correzione) i valori si
  sommano e `maxContext` è il massimo; il passo conserva la somma totale in `task.steps[id].usage`.
- `usage` assente, `null`, non oggetto, o con valori negativi / non finiti: quei valori valgono
  **0**. Non è mai un errore: una consegna non si rifiuta per il conteggio (si perdono solo i numeri).
- campi sconosciuti in `usage` si ignorano.
- il conteggio lo fa il codice dell'estensione sull'oggetto `usage` di pi (vedi `docs/message-types.md`
  di pi): l'agente non lo stima a mano. Se il provider non riporta la cache, `cacheRead` resta `0`
  e il diario lo dice (non si inventa).

Errori: nessuno nuovo. `submit` può fallire solo per i motivi della v2 (incarico non attivo,
verdetto non valido…), mai per `usage`.

## B. `assign` — istantanea deterministica dello stato

Messaggio MQTT `type: "assign"` (motore → agente) con **nuovo campo facoltativo `context`**:

```json
{
  "type": "assign",
  "taskId": "t12",
  "assignmentId": "t12-3",
  "text": "INCARICO …",
  "advise": null,
  "context": {
    "title": "Contesto delle inferenze",
    "step": "backend",
    "round": 1,
    "kind": "work",
    "goal": "Implementa il backend in TDD secondo piano e contratto…",
    "feedback": ["Review: manca il test della soglia"],
    "delivered": ["src/context.mjs"]
  }
}
```

Serve al riepilogo di compattazione: questi campi vengono **dallo stato del motore** (`engine.brief`,
`task.steps[id]`), non dalla memoria del modello. `feedback` sono i difetti aperti (le ultime 3 voci,
le più recenti in fondo); `delivered` i file già consegnati sul passo; `title` è il titolo del task.

Regole: `context` assente → il riepilogo usa solo `text` (compatibile con motori vecchi). Nessun
segreto: sono gli stessi testi già presenti nel brief, e passano comunque dal redattore.

## C. Convenzione degli id di sessione pi

Ogni agente gira con `pi-bolt --session-id <id>`; l'id è **deterministico e per passo**:

```
yano-<taskId>-<role>-<stepId>        esempio: yano-t12-backend-plan
```

- **passo diverso → sessione nuova** (l'agente viene riavviato sulla nuova sessione prima di
  ricevere l'incarico);
- **giri di correzione dello stesso passo → stessa sessione** (il passo non cambia);
- **riavvio dell'agente sullo stesso passo → stessa sessione** (`--session-id` di pi riapre la
  sessione esistente nella stessa cartella di lavoro, che è il worktree e non cambia).
- Caratteri ammessi da pi: lettere, numeri, `.`, `_`, `-`; l'id inizia e finisce con lettera o numero.
  Un ruolo o passo con altri caratteri viene normalizzato sostituendoli con `-`.
- Ruolo senza incarico al momento dell'avvio: quarta parte `idle` (`yano-t12-qa-idle`); alla prima
  consegna l'agente viene riavviato sulla sessione del passo vero.

## D. Impostazioni di compattazione scritte da yano

yano scrive le impostazioni pi degli agenti (`settings.json`) sia nel container (`/home/node/yano-agent`,
via `box.configure`) sia sull'host (`~/.yano/agent`, `~/.yano/agent-orchestrator`, via
`herdr.prepareAgentDirs`). Blocco aggiunto, con gli altri campi esistenti conservati:

```json
"compaction": {
  "enabled": true,
  "keepRecentTokens": 20000,
  "summaryMaxTokens": 8000,
  "modelOverrides": { "llmproxy/<idModello>": { "reserveTokens": 880000 } }
}
```

Regola (una sola, deterministica, con `S` = soglia):

1. `S` = `YANO_CONTEXT_TOKENS` se è un intero > 0, altrimenti **120000** (default).
2. per ogni modello con `contextWindow` noto (`models[].contextWindow` di
   `~/.pi/agent/models.json` → `providers.llmproxy.models`) e `contextWindow - S > 16384`:
   `modelOverrides["llmproxy/<id>"].reserveTokens = contextWindow - S`. Così pi compatta sopra
   `min(contextWindow - reserveTokens, contextWindow * 90%) = S` (vedi `docs/compaction.md` di pi).
3. modelli con finestra più piccola (`contextWindow - S ≤ 16384`, es. 128k) **non** hanno override:
   restano sul default di pi (`contextWindow - 16384`, cioè 111616 per 128k), che è già sotto `S`.
4. `contextWindow` mancante o non numerico → nessun override per quel modello.
5. `summaryMaxTokens` fisso a 8000: rete di sicurezza se l'hook del punto E non è attivo. Senza,
   con `reserveTokens` grande il tetto del riepilogo crescerebbe fino al limite di output del modello.
6. la scrittura è **idempotente** e non tocca gli altri campi del file.

`yano context` (vedi G) stampa i valori effettivi; un valore non valido si vede lì.

## E. Riepilogo di compattazione (hook `session_before_compact`)

L'estensione intercetta la compattazione e restituisce un riepilogo **costruito in codice**, senza
un'altra inferenza:

```
# Stato del task (deterministico, da yano)
Task: <titolo> · passo <step> (<kind>) · giro <round>
Brief corrente (integrale, tagliato a 4000 caratteri)

## Difetti aperti
- <feedback, dal più recente>

## File toccati nel worktree
<git status --short, massimo 40 righe>

## Ultime azioni dell'agente
<comandi e modifiche dell'incarico, massimo 20 righe>

## Riepilogo precedente
<preparation.previousSummary, tagliato a 2000 caratteri>
```

- fonti: `context` del punto B (stato del motore), `git status --short` e `git diff --name-only HEAD`
  nel worktree, il registro azioni dell'estensione, il riepilogo precedente di pi. **Nessun** testo
  inventato dal modello.
- ritorno dell'hook: `{ compaction: { summary, firstKeptEntryId, tokensBefore, details: { step, round, files } } }`;
  `usage` assente (non c'è inferenza).
- il testo passa dal redattore; se un file o un comando contiene un segreto, nel riepilogo c'è `***`.
- con `reason: "overflow"` si usa lo stesso testo (nessun ramo speciale).

## F. `status` e diario

`op: "status"` con `taskId` aggiunge in fondo alla risposta (v2 invariata):

```json
{ "usage": { "backend": { "inferences": 42, "input": 310000, "output": 21000, "cacheRead": 0,
                          "cacheWrite": 0, "maxContext": 118400, "compactions": 1 } } }
```

Il diario (`.yano/logs/<data>-<task>-<slug>.md`) aggiunge, dopo `## Problemi e correzioni`, la
sezione **`## Consumo per passo`**:

```markdown
| Passo | Inferenze | Token in | Token out | Da cache | Contesto max | Compattazioni |
|---|---|---|---|---|---|---|
| plan | 31 | 180 400 | 12 100 | 0 | 96 300 | 0 |
| backend | 42 | 310 000 | 21 000 | 0 | 118 400 | 1 |
| **totale** | 73 | 490 400 | 33 100 | 0 | 118 400 | 1 |
```

- una riga per passo che ha consegnato almeno una volta, in ordine di flusso; totali in fondo.
- numeri con separatore delle migliaia leggibile, `-` se il passo non ha consumo registrato.
- `Da cache = 0` per tutti i passi è il caso normale quando il provider non riporta la cache: il
  diario non nasconde il dato e il README spiega perché.

## G. `yano context [--probe]` (CLI, non API)

```
$ yano context
soglia di compattazione: 120000 token (YANO_CONTEXT_TOKENS)
modelli: <id> finestra 1000000 → compatta sopra 120000 (reserveTokens 880000)
         <id> finestra 128000 → compatta sopra 111616 (default di pi)
sessioni: yano-<task>-<role>-<step>
cache dei prompt: <esito dell'ultima prova, o "mai provata">
```

`--probe` fa **due** richieste minime (una manciata di token) a llmProxy, la seconda con lo stesso
prefisso della prima, e riporta solo numeri:

```
prova cache (2 richieste): input 12/12, output 2/2, cacheRead 0/0 →
  il provider non riporta la cache (o non la usa)
```

regole: **non** stampa chiavi API, **non** stampa l'output grezzo di `llmproxy provider:list`, **non**
modifica la configurazione di llmProxy; se la chiave o l'indirizzo mancano dice cosa manca e esce 1.
L'esito resta in `~/.yano/context.json` (`{ at, probe: { ... } }`) e viene ripetuto da `yano context`.

## H. Criteri di accettazione (verificabili)

1. `YANO_CONTEXT_TOKENS` assente → soglia 120000; `=90000` → 90000; `=0`, `=-1`, `=abc` → 120000.
2. Per un modello con finestra 1000000 l'override vale `reserveTokens = 880000` (compatta a 120000);
   per 128000 non c'è override (resta 111616); per 200000 l'override è 80000.
3. `settings.json` scritto da `box.configure` e da `herdr.prepareAgentDirs` contiene il blocco
   `compaction` del punto D, conserva `defaultProvider`, `defaultModel`, `quietStartup`, e riscriverlo
   due volte dà lo stesso file.
4. Il riepilogo di compattazione contiene brief, passo corrente, difetti aperti e file del worktree;
   con un token finto nel testo il riepilogo contiene `***` e non il token.
5. `yano-t12-backend-plan` ≠ `yano-t12-backend-backend`; due incarichi dello stesso passo (round 0 e
   round 1) usano **lo stesso** id; un riavvio sullo stesso passo riapre lo stesso id.
6. Cambio di passo a parità di ruolo = un riavvio della tab con il nuovo `--session-id`, e l'incarico
   parte sulla sessione nuova.
7. `usage` inoltrato alla consegna finisce in `task.steps[id].usage` e nel diario con i sette numeri;
   `usage` mancante non rompe niente (restano a 0).
8. Nessun test scrive in `~/.yano` né `~/.ssh`: `YANO_HOME` in cartella temporanea, segreti finti.

## I. Cosa NON cambia

- Nessuna nuova rotta HTTP del broker dei segreti, nessun nuovo file di configurazione.
- llmProxy non si configura da qui: se la cache va accesa a monte, il README dice cosa deve fare
  l'utente (campo `provider`, header o impostazioni del proxy), e yano non lo tocca.
- Nessuna modifica ai prompt dei team oltre al necessario.

---

# Contratto v4 — comandi appesi: timeout e watchdog (task t13)

Versione: **4** (task t13, fase piano). Tocca solo le parti qui elencate. La v2 (broker, segreti,
rotte HTTP) e la v3 (`submit` con `usage`, `assign` con `context`, sessioni, compattazione) restano
**vincolanti e invariate**. Nessuna implementazione in questo passo.

Perimetro: **nessuna nuova rotta HTTP**, nessuna modifica al broker dei segreti, nessun campo nuovo in
`task.json`, **niente frontend**. Cambiano il protocollo interno motore ↔ estensione (messaggi MQTT
nella stessa inbox), lo stato del battito e le impostazioni di ambiente.

## A. Limite di tempo dei comandi `bash` degli agenti

Il tool `bash` di pi ha `input.timeout` **in secondi e senza default** (verificato: descrizione del
tool «Timeout in seconds (optional, no default timeout)»): è esattamente la causa del caso t12 (attesa
di 40 minuti). yano lo limita dal codice, non dal prompt.

Regola, applicata nel gestore `tool_call` dell'estensione per `toolName === "bash"`:

```
limite      = YANO_BASH_TIMEOUT_MS / 1000           default 600 (10 min)
input.timeout = min(input.timeout ?? ∞, limite + 60)   // 12 min: rete di sicurezza di pi
```

- `input` è mutabile e la mutazione vale per l'esecuzione (docs pi `tool_call`).
- Il valore chiesto dall'agente più basso del limite **si rispetta**: il limite è un tetto, non un minimo.
- Un timer dell'estensione scatta a `limite`, quindi **prima** di quello di pi: chiude con il nostro
  messaggio (sotto) e non con l'errore generico del tool.
- Chiusura di **tutto l'albero**: i discendenti del processo `pi` vengono terminati con SIGTERM e, se
  superstiti dopo 3 s, con SIGKILL; per ogni discendente si termina anche il suo gruppo di processi
  (`kill(-pgid)`), così se ne vanno anche i figli che si erano messi in un gruppo proprio. Il processo
  `pi` non viene toccato.
- Messaggio all'agente: il risultato del comando diventa un **errore** con, in coda al testo già
  prodotto, una riga del tipo
  `Comando interrotto dopo 10 min (limite YANO_BASH_TIMEOUT_MS): processo e figli chiusi. Rilanciarlo in background o a pezzi; per un server usare un timeout esplicito.`
- `YANO_BASH_TIMEOUT_MS` assente, `0`, negativo o non numerico → 600000.

## B. Battito (`activity`): nuovi campi

`yano/agents/<id>/activity`, JSON, retained, invariato nella forma. Si aggiungono:

```json
{ "at": 1764500000000, "busy": true, "tool": "bash npm test", "error": "",
  "toolSince": 1764499400000, "toolName": "bash", "toolCallId": "call_01H…" }
```

| Campo | Tipo | Significato |
|---|---|---|
| `toolSince` | intero (epoch ms) | inizio del comando **più vecchio** ancora in corso; `0` se nessuno |
| `toolName` | string | nome del tool di quel comando (`bash`, `edit`, …); `""` se nessuno |
| `toolCallId` | string | id della chiamata di quel comando; `""` se nessuno |

Regole: `toolSince`/`toolName`/`toolCallId` **assenti** (motore o estensione vecchi) → il motore non
decide mai `unstick` (compatibilità: si comporta come la v3); `toolSince` non numerico o negativo → 0.
`tool` resta il campo descrittivo già esistente (comando + argomenti, troncato).

## C. Nuovi messaggi motore → agente (stessa inbox, QoS 1)

### `unstick` — interrompi il comando appeso

```json
{ "type": "unstick", "taskId": "t13", "assignmentId": "t13-3", "toolCallId": "call_01H…",
  "reason": "strumento in corso da 12 min senza attività nella sessione",
  "text": "Il comando è appeso da 12 min: è stato interrotto. Rilancialo a pezzi, con un timeout esplicito, o in background." }
```

Effetto nell'estensione: se c'è un comando in corso **con lo stesso `toolCallId`**, lo chiude come al
punto A (albero di processi, messaggio d'errore nel risultato, poi `text` come messaggio `steer`).
`toolCallId` assente o diverso dal comando in corso → nessun processo toccato (un messaggio in ritardo
non ammazza un comando nuovo). Il campo `text` è facoltativo: senza, si usa una frase standard.

### `reap` — chiudi ciò che è rimasto aperto

```json
{ "type": "reap", "taskId": "t13", "reason": "fine passo plan" }
```

Effetto: chiude **tutti** i discendenti del processo `pi` (comando in corso compreso: a fine passo non
deve girare niente), come al punto A ma senza messaggio all'agente. Lo manda il motore quando il passo
finisce per una sua decisione (`cancel`, riavvio dell'agente, chiusura del task). Nessun `ok` di
risposta: se l'agente non è collegato il messaggio non ha effetto e vale la pulizia lato motore (punto D).

### Quando l'estensione fa la pulizia da sola (senza messaggi)

Fine passo normale, senza aspettare il motore:

1. `yano_submit` accettato → reap;
2. nuovo incarico che arriva su un agente già vivo → reap (avanzi del passo precedente);
3. `session_shutdown` (agente che si chiude) → reap;
4. messaggio `cancel` per l'incarico corrente → reap.

## D. Pulizia lato motore (processi orfani)

I discendenti di un `pi` morto non si vedono più dall'estensione. Prima di aprire una tab e dopo averla
chiusa (`relaunch`, `release`, chiusura del task) il motore cerca i processi dell'host con
`YANO_AGENT=<id>` nell'ambiente (Linux: `/proc/<pid>/environ`; macOS: `ps eww -A`) e li termina
(SIGTERM, poi SIGKILL dopo 3 s). Regole di sicurezza:

- si uccide **solo** un pid il cui `YANO_AGENT` è esattamente l'id dell'agente e il cui pid ≠ `process.pid`;
- mai per nome comando, mai per pattern largo;
- se `ps`/`/proc` non sono leggibili, la pulizia si salta e resta scritto nel log (nessun fallback
  distruttivo);
- su macOS l'ambiente si legge con **una sola** `ps eww -A` per tutta la pulizia (non una per pid).
  `ps` stampa comando e ambiente sulla stessa riga: vale solo la coda di `NAME=valore` (almeno due
  voci, perché ogni processo ha `PATH`), così un argomento che somiglia a una variabile non conta;
  una riga ambigua (valore con spazi) viene scartata e il processo non si tocca;
- nei container (`task.box`) la ricerca vale dentro il container e **non** è coperta in questa versione:
  resta la pulizia dell'estensione (dichiarato nei limiti del README).

## E. Watchdog: `unstick` prima dell'advisor

`src/watchdog.mjs` riceve dal motore, oltre a `status` e `activityAt`, `toolName`/`toolSince`. Nuova
decisione, valutata **prima** di `restart` per congelamento, di `block` e di qualunque consulenza:

```
appeso = toolName === "bash" && toolSince > 0
         && now - toolSince >= toolStuckMs
         && activityAt <= toolSince + 1000        // nessun evento nella sessione da quando è partito
```

Il secondo di tolleranza è deliberato: il battito che annuncia il comando è lo **stesso evento** che
lo fa partire, quindi il suo `at` cade qualche millisecondo dopo `toolSince`. Senza tolleranza il
comando non risulterebbe mai appeso.

| Situazione | Azione |
|---|---|
| `appeso` e nessun `unstick` già dato per questo `toolSince` | `action: "unstick"`, `kind: "stuck_tool"` |
| di nuovo appeso, stesso `toolSince`, dopo `unstickGraceMs` | `restart` (l'agente non ha reagito) |
| di nuovo appeso, stesso `toolSince`, e riavvii finiti | `block` con la diagnosi |
| `activityAt > toolSince` (l'agente ha prodotto qualcosa dopo l'avvio del comando) | nessuna decisione |

Il motore, su `unstick`: scrive la nota nel diario/log, manda il messaggio `unstick` (punto C) e
**salta la consulenza dell'advisor per quel giro** (`deadlines()` non viene chiamata per quell'agente):
prima si toglie il comando di mezzo, poi semmai si chiede aiuto. Ordine invariato per tutto il resto.
Se nessun comando è in corso, il comportamento è quello della v3, identico.

## F. Impostazioni (ambiente, nessun file nuovo)

| Variabile | Default | Chi la legge | Effetto |
|---|---|---|---|
| `YANO_BASH_TIMEOUT_MS` | `600000` | estensione | tetto di un comando `bash` (punto A) |
| `YANO_WATCH_TOOL_STUCK_MS` | `YANO_BASH_TIMEOUT_MS + 120000` | watchdog | quando un comando è «appeso» (punto E) |
| `YANO_WATCH_UNSTICK_GRACE_MS` | `120000` | watchdog | attesa fra `unstick` e riavvio |
| `YANO_WATCH_MAX_UNSTICKS` | `1` | watchdog | `unstick` concessi per lo stesso comando |

`YANO_BASH_TIMEOUT_MS` viene passata dal motore all'agente fra le variabili del suo script di lancio
(come `YANO_AGENT`), quindi vale anche per i container; i test la impostano bassa.

## G. Criteri di accettazione (verificabili)

1. `YANO_BASH_TIMEOUT_MS` assente o non valida → 600000; `=30000` → 30000; il comando con
   `input.timeout` assente riceve `input.timeout = limite + 60`; con `input.timeout = 30` resta `30`;
   con `input.timeout = 9999` diventa `limite + 60`.
2. Un comando oltre il limite: il suo albero di processi è **tutto morto** (verifica su un server
   reale in ascolto sulla porta **3230** più un figlio), il risultato del tool è un errore che contiene
   «interrotto dopo» e i minuti, e il processo `pi` è ancora vivo.
3. `reap` chiude un comando in corso e i processi lasciati in background; dopo `reap` nessun pid
   dell'albero è più vivo. `reap` a passo finito (submit, `cancel`, nuovo incarico, shutdown) è la
   strada normale: il test la copre sul gestore.
4. Watchdog: battito `busy` con `toolSince` vecchio e nessuna attività → `unstick` (non `nudge`, non
   `restart`); con `activityAt` successivo a `toolSince` → `none`; stesso `toolSince` dopo la grazia →
   `restart`; senza `toolSince` → comportamento v3.
5. Motore: con incarico oltre `limitMin` **e** comando appeso, `guard()` manda `unstick` e **nessun**
   `advise`; al giro dopo, senza comando appeso, la consulenza torna come in v3.
6. Motore: `relaunch`/`release` chiamano la pulizia per quell'id agente (verificabile con un doppio
   iniettato); un pid senza `YANO_AGENT` corrispondente non viene toccato.
7. `unstick` con `toolCallId` diverso da quello in corso non chiude niente; con lo stesso lo chiude.
8. Nessun test scrive in `~/.yano` né `~/.ssh` (`YANO_HOME` in cartella temporanea), nessun test parla
   con host esterni: solo `127.0.0.1` e la porta riservata **3230**.

## H. Cosa NON cambia

- Nessuna nuova rotta HTTP, nessun nuovo endpoint del broker, nessun nuovo file di configurazione.
- Nessun prompt di team riscritto: il limite è imposto dal codice.
- Nessun nuovo comando `yano`: si configura con le variabili del punto F.
- `pi` non si modifica: `input.timeout` è il campo pubblico del suo tool `bash`.

---

# Contratto v5 — cache dei prompt e output compatti (task t15)

Versione: **5** (task t15, fase piano). Tocca solo le parti qui elencate. La v2 (broker, segreti,
rotte HTTP), la v3 (`submit`/`assign`, sessioni, compattazione) e la v4 (timeout, battito, watchdog)
restano **vincolanti e invariate**. Nessuna implementazione in questo passo.

Perimetro: **llmProxy non si modifica**, nessuna nuova rotta, nessun campo nuovo in `task.json`,
**niente frontend**. Cambiano: un header di richiesta verso llmProxy, la sua ammissione nel gateway,
la prova di `yano context --probe` e il testo dei risultati degli strumenti.

## A. Header di sessione verso llmProxy (`x-opencode-session`)

**Causa.** llmProxy inoltra a OpenCode l'header `x-opencode-session` del client; se manca ne crea uno
nuovo per richiesta (`llmproxy-<requestId>`). Con una sessione diversa a ogni giro la cache dei prompt
non ritrova il prefisso.

**Regola.** Ogni richiesta di inferenza degli agenti yano porta

```
x-opencode-session: <id di sessione pi>
```

- Valore: l'id di sessione pi del punto C della v3 (`yano-<task>-<role>-<step>`), letto dall'estensione
  con `ctx.sessionManager.getSessionId()` nell'hook `before_provider_headers` (pi: «runs once per
  provider request; retries reuse the same headers»). Vale identico su host e in container, per
  orchestratore e membri dei team: è la stessa estensione per tutti.
- L'**advisor** gira con `--no-session --no-extensions`: carica una sola estensione esplicita
  (`extension/cache-session.ts`, `-e` funziona anche con `-ne`) e prende il valore da
  `YANO_CACHE_SESSION`, impostata da `src/advisor.mjs` a `yano-advisor` (una consulenza è un colpo
  singolo: valore stabile, non per passo). Nessun altro effetto: l'advisor resta senza strumenti,
  sessione su disco e memoria.
- Validazione unica, condivisa da gateway, estensione e prova: `src/context.mjs`

  ```
  cacheSessionId(id) -> string | null      /^[A-Za-z0-9._-]{1,128}$/
  ```

  Valore assente o non conforme → header non inviato (mai un header con caratteri di controllo).

## B. Gateway: `POST|GET /llm/*` (invariato salvo un header)

Il gateway (`src/gateway.mjs`, `127.0.0.1:7046`, `YANO_GATEWAY_PORT`) resta com'è per rotte, password
del team, allowlist di rotte, streaming, errori (`401` password, `403` rotta, `404` indirizzo, `502` a
monte). Unica aggiunta nella lista degli header inoltrati verso llmProxy:

| Header | Inoltro | Regola |
|---|---|---|
| `x-opencode-session` | sì, se valido | `cacheSessionId(req.headers["x-opencode-session"])`; non valido → **omesso**, la richiesta prosegue |

Nient'altro del client passa: `x-api-key`/`authorization` restano sostituiti da quelli veri,
`x-project-path` (e qualunque altro header) **non** viene inoltrato.

## C. `yano context --probe` (CLI, non API)

Le due richieste minime di `src/health.mjs` (`checkCache`) portano lo stesso header:

```
x-opencode-session: yano-probe
```

- valore costante: le due richieste condividono la sessione e la cache può essere riletta;
- la lettura dell'uso accetta anche la forma OpenAI annidata: `cacheRead = cache_read_input_tokens ??
  prompt_tokens_details.cached_tokens ?? input_tokens_details.cached_tokens ?? 0` (numeri, mai
  chiavi; l'output resta quello del punto G della v3);
- con `input_tokens_details.cached_tokens` la seconda richiesta riporta `cacheRead > 0` → riga
  «la seconda richiesta ha riletto N token dalla cache».

## D. Risultati degli strumenti più corti (`src/toolout.mjs`)

Vale per il risultato del tool `bash` (test, build, comandi lunghi); gli altri tool restano com'è.
Nuovo modulo puro + un adattatore nell'estensione (`pi.on("tool_result")`, che può restituire
`content`).

```
soglia       = 6000 caratteri oppure 150 righe      sotto: nessuna modifica
riuscito     = isError falso e exitCode 0/assente     → testa (5 righe) + coda (40 righe) + riepilogo
fallito      = isError vero oppure exitCode != 0      → tutte le righe d'errore (max 200) + coda (40)
output pieno = <cwd>/.yano/tool-output/<stamp>-<call>.log
```

- **Sanitize del nome file.** `toolCallId` arriva dal client/agente (dato non fidato) e non è mai usato
  così com'è: `call = toolCallId.replace(/[^A-Za-z0-9._-]/g, "").replace(/\.{2,}/g, ".").slice(0, 60)` e,
  se il risultato è vuoto, `"call"`. La seconda sostituzione serve al criterio E4 (nome senza `..`):
  `"../../etc/passwd"` diventa `.etcpasswd`. `stamp` è un istante ISO con `:."`→`-`. Il percorso si
  ottiene solo unendo con `path.join(dir, nome)`, senza fidarsi del nome: niente `..`, niente
  separatori, nessuna scrittura fuori da `<cwd>/.yano/tool-output/` (verificato con un `toolCallId`
  tipo `../../etc/passwd`).
- Il file sta nel worktree ma **fuori dai commit**: prima di scrivere, `.yano/` viene aggiunto a
  `<git rev-parse --git-path info/exclude>` se manca (idempotente). Se `git` non risponde (cartella
  non versionata) il file **non** viene scritto e il testo ridotto lo dice; nessuna eccezione all'agente.
  Il file si crea con `mode 0o600` (l'output di un comando può contenere dati del progetto).
- Il testo che arriva al modello è: prima riga di riepilogo (righe e byte totali, esito, quante righe
  d'errore/coda tenute, percorso relativo del file), poi il contenuto ridotto.
- `details` del risultato non viene toccato (la TUI continua a mostrare l'output integrale).
- `failed` si deduce da `event.isError` e da `details.exitCode`; nessun'altra euristica.

## E. Criteri di accettazione (verificabili)

1. `cacheSessionId("yano-t15-backend-plan")` → valore; `""`, `"a b"`, `"../x"`, 129 caratteri → `null`.
2. Gateway: richiesta con `x-opencode-session` valido → il server a monte lo riceve identico; valore
   non valido → il server a monte **non** lo riceve e la richiesta riesce lo stesso; `x-project-path`
   non arriva mai.
3. `yano context --probe` (con `HOME` temporanea e un finto llmProxy su `127.0.0.1:3250`): entrambe le
   richieste portano `x-opencode-session: yano-probe`; con `input_tokens_details.cached_tokens = 8` la
   riga dice «riletto 8 token dalla cache»; nessuna chiave stampata.
4. Tool output: testo sotto soglia → invariato; 1000 righe di successo → testo ridotto (< 4000
   caratteri) con coda presente e file che contiene l'integrale; uscita con errori → le righe d'errore
   restano nel testo; `git status --short` **non** mostra il file (escluso via `info/exclude`);
   `toolCallId = "../../etc/passwd"` → il file finisce dentro `<cwd>/.yano/tool-output/` (nessun
   percorso fuori), nome senza `/` né `..`; il file è `0o600`.
5. Estensione (prova vera, non unit): `pi-bolt -ne -e extension/cache-session.ts` con un provider
   `llmproxy` finto su `127.0.0.1:3250` → il finto server riceve `x-opencode-session` uguale a
   `YANO_CACHE_SESSION`; con un'estensione usa-e-getta in `/tmp` che stampa `getSessionId()` si verifica
   che il valore di `--session-id` arriva intatto nell'header (stessa espressione di `yano.ts`).
6. Nessun test scrive in `~/.yano` né `~/.ssh` e nessuno parla con host esterni: solo `127.0.0.1` e la
   porta riservata **3250** (o `0`).

## F. Cosa NON cambia

Confini di fiducia toccati (per la revisione di sicurezza): il valore dell'header in ingresso al gateway
(dato del client/container, validato prima dell'inoltro, mai loggato), il `toolCallId` usato come nome di
file (sanitize, punto D), e la scrittura nel worktree (dentro `.yano/`, escluso dai commit, `0o600`).
Nessuna chiave o password nuova, nessun dato letto da `~/.yano` o `~/.ssh`.

- **llmProxy non si tocca**: nessuna configurazione, nessuna rotta nuova, nessuna chiave stampata.
- Nessuna nuova rotta HTTP, nessun nuovo messaggio MQTT, nessun campo nuovo in `task.json`.
- `yano context` senza `--probe` continua a leggere l'esito salvato in `~/.yano/context.json`.
- Gli strumenti `read`, `grep`, `find`, `edit`, `write` e i tool MCP non vengono ridotti.

## G. Test che saranno scritti

| File | Copre |
|---|---|
| `test/context.test.mjs` | `cacheSessionId`: valori ammessi, lunghezza, caratteri, assente |
| `test/gateway.test.mjs` | header valido inoltrato, non valido scartato, altri header non inoltrati |
| `test/health.test.mjs` | `checkCache` manda `yano-probe`, legge `input_tokens_details.cached_tokens`, nessuna chiave |
| `test/toolout.test.mjs` | soglia, successo, errore, file integrale, `info/exclude`, cartella non git, sanitize del nome (`../../etc/passwd`), permessi `0o600` |

---

# Contratto v6 — scansione deterministica prima dell'agente di sicurezza (task t16)

Versione: **6** (task t16, fase piano). Le v2 (broker/segreti), v3 (`submit`/`assign`), v4
(timeout/watchdog) e v5 (cache/tool output) restano vincolanti e invariate. Nessuna implementazione
in questo passo.

Perimetro: **nessuna rotta HTTP, nessuna interfaccia** (passo frontend saltato). La scansione è uno
strumento interno che gira sul Mac, dentro il container del team e da riga di comando. Nuovi
artefatti: `src/scan.mjs`, un file di regole semgrep locale, il comando `yano scan`, il rapporto
JSON, il file degli strumenti con impronte, il file delle eccezioni, un tipo di passo `scan` nel
playbook e il suo effetto nel motore/daemon.

## A. `yano scan <cartella>` — CLI (non API)

```
yano scan <cartella> [--json] [--tools <file>]
```

- **Input**: una cartella (progetto o worktree). Nessuna altra sorgente: stesso input → stesso
  rapporto, byte per byte.
- **Controlli**: segreti nel codice e nella storia git (gitleaks), dipendenze vulnerabili
  (`npm audit --json` e `osv-scanner` se c'è un lockfile), analisi statica con regole semgrep
  **locali** (nessuna rete), più controlli propri in codice (permessi di file sensibili, ascolto su
  `0.0.0.0`, CORS aperto).
- **Output**: riassunto breve su stdout; rapporto scritto in `<cartella>/.yano/scan/report.json` e
  riassunto in `<cartella>/.yano/scan/summary.md`. Con `--json` scrive il rapporto su stdout.
- **Codici di uscita** (vince il più alto): `0` pulito, `1` esiti gravi (punto D), `2` almeno uno
  strumento assente, non verificato o fallito (mai "pulito").
- **Errori**: cartella inesistente → messaggio su stderr, uscita `2`.
- Il flag `--tools` (o `YANO_SCAN_TOOLS`) sostituisce il file degli strumenti: **solo per i test**.

## B. Strumenti fissati e impronta verificata

File `src/scan/tools.json`, uno per strumento:

```json
{
  "gitleaks": { "bin": "gitleaks", "version": "8.28.0",
                "sha256": { "linux-arm64": "3770c7eb…" },
                "args": ["detect", "--no-banner", "--redact", "--report-format", "json", "--report-path", "{report}"] },
  "osv-scanner": { "bin": "osv-scanner", "version": "2.2.2", "sha256": { "linux-arm64": "62004a8b…" } },
  "semgrep":  { "bin": "semgrep", "version": "1.100.0", "verify": "version" },
  "npm":      { "bin": "npm", "version": "10.9.0", "verify": "version" }
}
```

- `version` obbligatoria: `bin --version` deve contenerla, altrimenti lo strumento è `failed`.
- `sha256` è per piattaforma (`<platform>-<arch>`, es. `linux-arm64`): impronta del binario installato
  nell'immagine. Piattaforma non elencata o impronta diversa → `failed` (mai "pulito").
- `"verify": "version"` per gli strumenti che non sono un singolo binario scaricato (npm, semgrep):
  vale la versione fissata, e l'impronta si verifica **sul pacchetto** nell'immagine (vedi punto
  dopo). Non è una scorciatoia per i test.
- Installazione: `teams/yano-base.Dockerfile` scarica le release con `sha256sum -c` (ARG con
  impronta dell'archivio **e** del binario) e installa semgrep dalla wheel fissata, verificata con
  `sha256sum -c`; npm è bloccato alla versione di `tools.json`. Le impronte vere sono là. Nessuno
  strumento viene scaricato a runtime. La scansione gira nell'immagine del team: per i team senza
  container gli stessi strumenti vanno installati sul Mac.
- Nei test `tools.json` può avere `"verify": false` (solo fixture): salta l'impronta, non la
  versione. È l'unico modo per provare lo scanner senza la rete.
- `args` può contenere `{rules}` (regole semgrep locali), `{dir}`, `{lockfile}` e `{report}` (file
  temporaneo dentro `.yano/scan`, cancellato subito dopo la lettura).
- Determinismo: l'esito degli strumenti dipende dal loro database (OSV, advisory npm). Due giri
  vicini danno lo stesso rapporto; un advisory pubblicato nel frattempo può cambiarlo.

## C. `report.json` — schema (deterministico)

```json
{
  "version": 1,
  "dir": "",                    // relativo alla cartella scansionata, mai assoluto
  "clean": false,               // true solo se nessuno strumento è fallito e nessun finding grave
  "grave": true,
  "tools": [                    // ordine: nome
    { "name": "gitleaks", "status": "ok", "version": "8.28.0", "applicable": true, "found": 1 },
    { "name": "osv-scanner", "status": "skipped", "applicable": false, "found": 0 },
    { "name": "semgrep", "status": "missing", "applicable": true, "found": 0 }
  ],
  "findings": [                 // ordine: file, riga, strumento, regola
    { "tool": "gitleaks", "rule": "generic-api-key", "severity": "high",
      "file": "src/config.js", "line": 3, "commit": null,
      "message": "segreto rilevato", "grave": true, "fixAvailable": false }
  ],
  "suppressed": [ … ],          // stessi campi + "reason" (punto E)
  "errors": [ "gitleaks: strumento non trovato" ]   // problemi della scansione stessa
}
```

- `status`: `ok` | `missing` | `failed` | `skipped` (non applicabile: manca il lockfile **o non contiene
  pacchetti**, niente da controllare).
- `severity`: `critical` | `high` | `medium` | `low` | `info` | `unknown`.
- `errors`: strumenti assenti/falliti/non verificati ed eccezioni rifiutate; ognuna di queste
  voci rende `clean: false`. Il messaggio dice **cosa** non torna (es. `versione diversa da quella
  fissata (10.9.0)`), mai **l'output** dello strumento: potrebbe contenere un valore.
- `clean` è `true` solo con `errors` vuoto, nessun finding grave e nessuno strumento `missing` o
  `failed`.
- **Nessun valore di segreto**, nessun timestamp, nessun percorso assoluto, nessuna durata: due
  esecuzioni sullo stesso input producono lo stesso identico file. Vale anche per `summary.md`
  (niente percorsi assoluti: cambierebbero da una macchina all'altra).
- `summary.md`: poche righe — strumenti (ok/assente/fallito), conteggio per severità, primi finding
  con `file:riga` e regola. Mai valori.

## D. Quando l'esito è grave (torna subito a chi sviluppa)

`grave = true` per un finding non soppresso se:

- proviene da **gitleaks** ed è un segreto vero (severità `high`/`critical`), oppure
- è una **dipendenza vulnerabile** `critical` con correzione disponibile (`fixAvailable`).

Le **iniezioni** trovate da semgrep (e le dipendenze non critiche o senza correzione) **non** sono
mai gravi da sole: richiedono la decisione dell'agente (falso positivo o difetto reale).

## E. Eccezioni ai falsi positivi — `.yano-scan-ignore.json`

Nella radice del progetto (vale per tutti i task) **e** nel worktree del task (quelle appena
aggiunte dall'agente security, che girano nel worktree): si leggono entrambi.

```json
{
  "version": 1,
  "ignore": [
    { "tool": "gitleaks", "rule": "generic-api-key", "file": "test/fixtures/fake.env",
      "line": 2, "commit": null, "reason": "chiave finta di un fixture", "by": "security", "at": "2026-11-29T00:00:00.000Z" }
  ]
}
```

- `reason` obbligatoria: senza motivo la riga è rifiutata all'avvio della scansione (compare in
  `errors`, non ignorata in silenzio).
- La corrispondenza è su `tool`+`rule`+`file`, più `line`/`commit` se presenti.
- `by`/`at` sono facoltativi e non entrano nel rapporto (determinismo).
- **Solo l'agente security** aggiunge eccezioni (skills/prompt di sicurezza); chi scrive il codice no.
  Lo scanner le legge e le riporta in `suppressed`, mai le crea o le modifica.

## F. Passo di playbook `type: "scan"`

```json
{ "id": "scan", "type": "scan", "needs": ["qa"], "fixes": ["backend", "frontend"], "limitMin": 5 }
```

- Nessun `role`, nessun `review`: non lo esegue un agente. `modelRuleErrors` (src/config.mjs) lo
  esclude dalla regola dei modelli indipendenti, come `type: "merge"`.
- `in playbooks/feature.json` entra prima di `security`, che diventa `needs: ["scan"]` (il sicurezza
  resta `optional`; la scansione no, costa poco).
- Il passo si blocca (`fixes` sbagliati) se `scan` è in `fixes` di un gate: un gate non può
  controllare un passo che non produce lavoro. `fixes` è obbligatorio: è a chi torna un esito grave.

### Motore (`src/engine.mjs`)

- `schedule()` riconosce `d.type === "scan"`, porta il passo in stato `scanning` ed emette
  `{ type: "scan", step }` invece di assegnare un ruolo. Nessun `assignment`, nessun token.
- Nuova funzione `scanResult(task, stepId, { status, findings, summary, clean, grave })`:
  - `status: "failed"` (strumento assente/fallito/non verificato) → passo `blocked`, effetto
    `notify` con evento `blocked` e motivo (strumenti mancanti). Nessun agente, mai "pulito".
  - `grave: true` → come un gate fallito: per ogni `fixes` `sendBack(...)` con feedback `Scan:`
    (file:riga + regola, senza valori), passo `scan` di nuovo `pending` e `resetDownstream` di
    security. Poi si riparte da chi sviluppa; a QA rifatto la scansione si ripete.
  - altrimenti → `step.summary = summary`, `step.status = "done"`, effetto `commit` vuoto; lo
    scheduling assegna `security` (il brief lo riceve dal meccanismo `needs` già esistente).
- `contextOf`/`summarize` prendono lo stato `scan` senza modifiche di forma.
- `retry()` riporta un passo `scan` bloccato in `pending` (si rifà), non in `queued`: non ha un
  ruolo a cui assegnarlo. `recheck()` dopo un merge ripete anche la scansione e il QA che la precede.
- Il registro (`record`) riceve un `deliver` con `verdict: "passed"/"failed"` e la summary redatta:
  il diario mostra l'esito senza valori dei segreti.

### Daemon (`src/daemon.mjs`)

- `run()` gestisce `{ type: "scan" }`: esegue `src/scan.mjs` sulla cartella di lavoro
  (`task.worktree`, o `task.root` nei project senza worktree), poi `engine.scanResult(...)` e
  `run()` sugli effetti. Deterministico: nessun LLM, nessuna approvazione.
- Nei team con container il worktree sta **dentro** il container: la scansione gira là (`boxes.exec`
  su `node <APP>/src/scan.mjs <worktree> [eccezioni…]`, che stampa il JSON) e il motore salva il
  risultato sul Mac. L'eccezione del progetto viene copiata in `<worktree>/.yano/ignore-project.json`
  (dentro `.yano/`, fuori da git). Per i team senza container gli strumenti servono sul Mac, con le
  stesse versioni: se mancano il passo va `blocked`, mai "pulito".
- Il rapporto va in `<task.root>/.yano/scan/<step>.json` e il riassunto in `<step>.md` (fuori da
  git, `.yano/logs/.gitignore` esiste già; la cartella si crea con lo stesso `.gitignore`). Il brief
  indica il percorso relativo `.yano/scan/<step>.json`.

## G. Brief dell'agente security

Quando il passo security ha `needs` con un passo `scan`, `engine.brief` aggiunge:

```
Risultato di "scan":
<summary.md, poche righe: strumenti, conteggi, primi finding file:riga>

La scansione "scan" è deterministica e non conosce falsi positivi: decidi tu, con un motivo, cosa è
vero e cosa no. Aggiungi le eccezioni in .yano-scan-ignore.json solo per i falsi positivi dimostrati
(è compito tuo, non di chi ha scritto il codice). Cerca ciò che gli scanner non vedono:
autorizzazioni, logica, dati di altri utenti. Per ogni difetto indica la correzione e il test che la
dimostra: la correzione la fa il team dev in TDD.
Rapporto completo della scansione: .yano/scan/scan.json
```

I conteggi e l'esito (`grave`, strumenti falliti) sono già nel `summary.md`: non si ripetono
nel brief.

Il resto del brief (skill security-review, gate, difetti, `files`) resta come nella v3.

## H. Criteri di accettazione (verificabili)

1. Progetto di prova (fixture con segreto finto, dipendenza vulnerabile `critical` con fix, e
   un'iniezione in una pagina) → `report.json` contiene tutti e tre i finding, con `tool`, `rule`,
   `file`, `line`; `grave: true`; `yano scan` esce `1`.
2. Esito grave: in un task con lo step `scan`, dopo QA il motore emette `{type:"scan"}`; a fronte di
   `grave: true` i passi `fixes` tornano in lavorazione, `scan` torna `pending`, `security` non ha
   nessun incarico e nessun agente è stato assegnato (nessun token speso).
3. Scanner assente: con `gitleaks` non in PATH (o impronta sbagliata) `report.clean === false`,
   `tools[name].status === "missing"|"failed"`, il passo va `blocked` con `notify`, `yano scan`
   esce `2`, e nulla risulta pulito.
4. Segreti: il valore trovato **non** compare in `report.json`, in `summary.md`, né nel diario del
   task (il feedback del motore porta solo `file:riga` + regola).
5. Determinismo: due esecuzioni sulla stessa cartella danno `report.json` identico (nessun
   timestamp/percorso assoluto) e lo stesso riassunto. Dipende dal database degli advisory: due giri
   consecutivi, sì.
6. Eccezioni: un finding soppresso da `.yano-scan-ignore.json` (progetto o worktree) va in
   `suppressed` con `reason` e non è grave; un'eccezione senza motivo finisce in `errors`, non
   sopprime nulla e rende `clean: false`.
7. Controlli propri: file sensibile leggibile da tutti, ascolto su `0.0.0.0`, CORS `*` con credenziali
   → finding.

## I. Cosa NON cambia

- Nessuna rotta HTTP, nessun messaggio MQTT nuovo, nessun campo nuovo in `task.json` (i dati della
  scansione stanno in `.yano/scan` e in `steps.scan.summary`).
- Broker, cassaforte, `/v1/*`, approvazioni e redazione restano quelli della v2.
- Nessuno strumento scaricato a runtime. Regole semgrep locali; i controlli sulle dipendenze usano
  il database degli advisory (rete dal Mac/container, come `npm audit`).
- Il merge e la revisione del codice restano quelli della v3.

## J. Test che saranno scritti

| File | Copre |
|---|---|
| `test/scan.test.mjs` | finding (segreto, dipendenza critica, iniezione); niente valori nel rapporto/riassunto/**errori**; determinismo (anche riassunto senza percorsi assoluti); `verify:"version"` e forma del file vero degli strumenti; strumento assente/fallito/non verificato; lockfile senza pacchetti = `skipped`; eccezioni con e senza motivo (progetto e worktree); controlli propri (permessi, `0.0.0.0`, CORS); regola del grave |
| `test/scan-cli.test.mjs` | `yano scan` codici `0/1/2`, `--json`, nessun valore su stdout, cartella inesistente |
| `test/engine-scan.test.mjs` | effetto `scan` senza assegnazione; `scanResult` grave → `sendBack` ai `fixes` e `scan` di nuovo `pending`; pulito → security assegnato e brief con il riassunto; strumento assente → `blocked` + `notify`; playbook con `scan` passa `modelRuleErrors` |
| `test/daemon-scan.test.mjs` | `run()` esegue la scansione, scrive il rapporto in `.yano/scan`, il diario non contiene valori, percorso grave senza incarico a security |
| `test/flow.test.mjs`, `test/engine.test.mjs` | aggiornati al nuovo passo `scan` (fixture `YANO_SCAN_TOOLS` pulita) |

# Contratto v7 — limite breve ai comandi di test (task t19)

Versione: **7** (task t19, fase piano). Le v2 (broker/segreti), v3 (`submit`/`assign`), v4 (limite
`bash`, battito, `unstick`), v5 (cache prompt, output compatti) e v6 (`yano scan`) restano
**vincolanti e invariate**, salvo i due punti qui sotto (A e B): cambiano solo il **limite di tempo**
dei comandi che lanciano test e lo **script `test`** dei `package.json` di yano e broker.

Perimetro: **nessuna rotta HTTP**, nessun messaggio MQTT nuovo, nessun campo nuovo in `task.json`,
nessun file di configurazione nuovo, **niente frontend**. Tutto passa dalle variabili d'ambiente già
consegnate all'agente (v4, punto F).

## A. Limite breve per i comandi di test

Motivo: nel passato 13 comandi hanno preso ~3 ore, fino a 42 minuti ciascuno, quasi tutti `test` che
non chiudevano il processo (runner che resta in ascolto di una porta o di un figlio). Il limite unico
di 10 minuti è troppo lungo per un comando che, se è sano, finisce in pochi secondi.

Regola, applicata nello stesso punto della v4 (gestore `tool_call` / `tool_execution_start`
dell'estensione, `toolName === "bash"`):

```
limiteBash = YANO_BASH_TIMEOUT_MS / 1000                   default 600 (10 min)   [v4, invariato]
limiteTest = YANO_TEST_TIMEOUT_MS / 1000                   default 180 (3 min)
limite     = comandoDiTest ? min(limiteTest, limiteBash) : limiteBash
input.timeout = min(input.timeout ?? ∞, limite + 60)
```

- `YANO_TEST_TIMEOUT_MS` assente, `0`, negativo o non numerico → 180000. Più alto di
  `YANO_BASH_TIMEOUT_MS` → vale il limite `bash` (il limite breve non può allungare la vita di un
  comando).
- **Come si riconosce un comando di test** (`isTestCommand(command)`, funzione pura in
  `src/toolguard.mjs`): il comando si spezza sui separatori di shell `&&`, `||`, `;`, `|`, newline; per
  ogni segmento si prendono i primi token saltando le assegnazioni `NAME=valore`; è un test se il
  primo token (o il suo `basename`, per i percorsi `./node_modules/.bin/...`) è uno di:

  | Forma | Esempio |
  |---|---|
  | `node` … con un argomento che è esattamente `--test` | `node --test test/*.test.mjs` |
  | `npm test` | `npm test` |
  | `npm run test` / `npm run test:<qualcosa>` / `npm run tests` | `npm run test:unit` |
  | `vitest`, `jest`, `pytest` | `vitest run`, `jest src` |
  | `npx <uno dei precedenti o playwright>` | `npx vitest run` |
  | `playwright test` | `npx playwright test e2e` |
  | `cargo test`, `go test` | `go test ./...` |
  | `python`/`python3` con `-m pytest` | `python3 -m pytest -q` |

  Un testo che **parla** di un test non lo è: `echo "npm test"`, `git log --grep="npm test"`,
  `cat package.json`, `npm install`, `npm run build`, `node script.mjs` restano al limite di 10
  minuti. È la ragione per cui si guardano i primi token del segmento e non una regex su tutta la
  stringa: un `git log` lento non deve morire a 3 minuti.
- Il resto della v4 è invariato: timer dell'estensione che scatta prima di quello di pi, chiusura di
  tutto l'albero (SIGTERM, poi SIGKILL), `pi` mai toccato, `reap` a fine passo, `unstick` del watchdog.
- Il watchdog **non cambia** (v4, punto E): il suo `toolStuckMs` resta `YANO_BASH_TIMEOUT_MS + 120000`.
  Un comando di test viene chiuso dal nostro timer a 3 minuti, molto prima che il watchdog lo veda
  appeso: `unstick` non entra in gioco.

### Messaggio all'agente

Forma della v4, con il limite vero del comando, più un suggerimento **solo** quando serve:

```
Comando interrotto dopo 3 min (limite YANO_TEST_TIMEOUT_MS): processo e figli chiusi.
Rilanciarlo in background o a pezzi; per un server usare un timeout esplicito.
```

Con un comando di test il nome della variabile nel messaggio è quello che l'ha limitato. Se il
segmento di test è un `node --test` **senza** `--test-force-exit`, si aggiunge:

```
Il runner non chiude da solo: rilanciare con --test-force-exit (e --test-timeout=60000).
```

Con `--test-force-exit` già presente il suggerimento non compare. Il messaggio continua a essere un
**errore** del tool, in coda al testo già prodotto.

## B. Script `test` che chiude davvero

`package.json` di yano: lo script `test` passa `--test-force-exit` e `--test-timeout=60000`. Idem i
due script (`test`, `test:unit`) di `broker/package.json`. Motivo: un test che lascia aperto un
handle tiene in vita il runner; senza `--test-force-exit` il comando resta appeso e il limite di 3
minuti morde. `--test-timeout=60000` ferma **un singolo test** che si pianta, invece di far scadere
tutta la suite: se un test legittimo supera 60 s, alza il suo `timeout` nel test, non il globale.

## C. Impostazioni (aggiunta alla tabella v4, punto F)

| Variabile | Default | Chi la legge | Effetto |
|---|---|---|---|
| `YANO_TEST_TIMEOUT_MS` | `180000` | estensione | tetto di un comando `bash` che lancia test (punto A) |

`YANO_TEST_TIMEOUT_MS` viaggia con `YANO_BASH_TIMEOUT_MS` nello script di lancio dell'agente
(`src/herdr.mjs`): vale per agenti sull'host, nei container e per ogni team, e per l'orchestratore.

## D. Criteri di accettazione (verificabili)

1. `YANO_TEST_TIMEOUT_MS` assente/`0`/negativo/non numerico → 180000; `=20000` → 20000; `=900000`
   con `YANO_BASH_TIMEOUT_MS=600000` → 600000 (min).
2. `isTestCommand`: vero per `node --test …`, `npm test`, `npm run test`, `npm run test:unit`,
   `vitest`, `npx vitest run`, `jest`, `npx playwright test`, `pytest`, `python3 -m pytest -q`,
   `cargo test`, `go test ./...`, `sleep 1 && npm test`; falso per `echo "npm test"`,
   `git log --grep="npm test"`, `cat package.json`, `npm install`, `npm run build`,
   `node script.mjs`, `npm run lint`.
3. `guard.start(id, "bash", "npm test")` arma un timer da 180000 ms; `guard.start(id, "bash", "sleep 5")`
   uno da 600000 ms; `cap(undefined, "npm test")` → 240 e `cap(undefined, "sleep 5")` → 660 (il timeout
   più basso chiesto dall'agente resta rispettato: `cap(300, "sleep 5")` → 300, come v4).
4. Comando di test oltre il limite: albero morto, `pi` vivo, risultato d'errore con «interrotto dopo
   3 min» e `YANO_TEST_TIMEOUT_MS`; il suggerimento `--test-force-exit` compare per `node --test`
   senza il flag e **non** compare con il flag.
5. `herdr.agentCommand` restituisce `env.YANO_TEST_TIMEOUT_MS` (default `"180000"`, e il valore
   impostato nell'ambiente di yano), quindi lo script di lancio lo esporta e `docker exec -e` lo
   passa al container.
6. `package.json` di yano e `broker/package.json`: gli script `test` (e `test:unit`) contengono
   `--test-force-exit` e `--test-timeout=60000`; `npm test` in entrambe le cartelle finisce da solo.
7. `src/scan/tools.json` passa `--no-git` a gitleaks: sulla cartella di lavoro l'esito è pulito
   (nessun valore finto dei test), e un segreto vero scritto in un file resta `stripe-access-token`
   (la scansione non è diventata cieca).

## E. Cosa NON cambia

- Nessuna rotta HTTP, nessun messaggio MQTT, nessun campo di `task.json`, nessun frontend.
- `YANO_BASH_TIMEOUT_MS`, `cap()` con `+60`, `toolguard.reap`, `unstick` e watchdog: identici alla v4.
- Nessun «nessun output da N secondi»: il limite è sul tempo del comando, non sul silenzio. Gli agenti
  filtrano l'output con `tail`/`grep` e un comando sano può restare muto a lungo.
- Le regole della v6 (gravità, `.yano-scan-ignore.json` comprese) restano: cambia solo **quali file**
  legge gitleaks (punto G).

## F. Test che saranno scritti (prima rossi)

| File | Copre |
|---|---|
| `test/toolguard.test.mjs` | tabella `isTestCommand` (positivi e negativi); timer breve/lungo per chiamata; `cap` con e senza comando di test; messaggio con il limite vero, nome variabile giusto, suggerimento `--test-force-exit` solo quando manca; `--test-force-exit` già presente → nessun suggerimento; flag negli script `test` dei due `package.json` |
| `test/procs.test.mjs` | `testTimeoutMs()`: default 180000, override, valori assurdi ignorati, min con `toolTimeoutMs()` |
| `test/session.test.mjs` | `herdr.agentCommand` porta `YANO_TEST_TIMEOUT_MS` nello script di lancio (host e container), come `YANO_BASH_TIMEOUT_MS` |
| `test/stall.test.mjs` | invariato: il watchdog non cambia (nessun test nuovo, si verifica che resti verde) |
| `test/scan.test.mjs` | sorgenti di yano senza valori con la forma che gitleaks segnala (stripe, `curl -H authorization`); `src/scan/tools.json` passa `--no-git` (punto G) |

## G. gitleaks scansiona il worktree, non la storia (aggiunta al punto A della v6)

`gitleaks detect` di default legge i **commit**: un valore con la forma di un segreto rimasto in un
vecchio commit non si può correggere nel codice, e terrebbe `grave` la scansione di ogni task
successivo. Un esito grave torna a chi sviluppa (`sendBack` ai `fixes`, v6 punto E) **prima** che
l'agente security possa decidere se è un falso positivo: senza questa correzione il ciclo non si
chiude mai, perché la correzione richiesta è modificare un commit già scritto.

L'argomento di gitleaks diventa `--no-git`: la scansione guarda i **file della cartella di lavoro**
(`task.worktree`, o `task.root` nei project senza worktree), cioè ciò che sta per essere unito.

- Un segreto vero **ancora nel codice** resta un finding `high` e resta grave: nessuna perdita.
- Un segreto tolto dal codice non ricompare dalla storia. Se è stato committato davvero va **ruotato**:
  la scansione per task non è un audit della storia (quello resta un'operazione una tantum del progetto).
- Vale per host e container: gli argomenti stanno in `src/scan/tools.json`, unici per tutti i team.
- I valori finti dei test non si scrivono interi nei sorgenti (si compongono a runtime) o gitleaks li
  segnala come segreti veri; `test/scan.test.mjs` controlla che non ne restino.
