# Contratto API — ysecret broker ↔ client

Versione: 1 (fase piano). Contratto **vincolante** per CLI, client agenti e test.
Per le estensioni successive vale il contratto in `docs/api-contract.md` (radice del repository):
la v13 aggiunge `sudo`/`deploy` al segreto ssh, `POST /v1/check` e `yano server add|check`.
Nessuna implementazione in questo passo.

## Invariante assoluto

Non esiste alcun endpoint, parametro o errore che restituisca il **valore** di un
segreto (password SSH, chiave privata SSH, password web, username). Il broker
detiene i valori in memoria e li usa; al client consegna solo **effetti**
(stdout/stderr di un comando, esito, `storageState` della sola origine
autorizzata).

Le operazioni di amministrazione (aggiungere, modificare, leggere metadati
interni, eliminare segreti, creare/revocare token) **non sono esposte** come API:
vivono solo nella CLI locale con sblocco della cassaforte. Nessuna rotta
`/v1/admin/*` esiste: la risposta è `404`.

## Trasporto

Due listener dello stesso processo broker, stesso handler, stesso contratto:

| Trasporto | Default | Auth |
|---|---|---|
| Socket Unix | `$YSECRET_HOME/broker.sock` (mode `0600`) | `Authorization: Bearer <token>` |
| HTTP/1.1 TCP | `127.0.0.1:3200` (porta riservata al task), bind solo loopback | `Authorization: Bearer <token>` |

`YSECRET_HOME` default: `~/.ysecret`.
Il token è obbligatorio su entrambi i trasporti: il socket `0600` è difesa in
profondità, non sostituisce l'identità del client.
Tutte le richieste e risposte sono UTF-8. Body massimo: **64 KiB** JSON.
Content-Type richiesto: `application/json` per i POST.

Header comuni:

```
Authorization: Bearer <token>        # obbligatorio
Content-Type: application/json       # POST
```

## Identità e autorizzazione

Il token è legato a `client` (nome leggibile, es. `agent-ci`) e a una lista
`allow` di nomi di segreto (o `["*"]`; `allow` **assente** = tutti i segreti,
`allow: []` = **nessun** segreto). Il broker:

- ricava `client` dal token (mai da un campo del body: un campo `client` nel body
  viene ignorato);
- nega con `403 FORBIDDEN` un segreto non in `allow`;
- nega con `403 FORBIDDEN` un segreto che non esiste (nessuna enumerazione:
  stessa risposta di "non autorizzato"? → si usa `404 NOT_FOUND` **solo** se il
  segreto è in `allow`; altrimenti `403`, così un token non mappa la cassaforte).

> **Aggiornamento v2 (integrazione in yano).** Il contratto completo delle parti nuove è in
> [`docs/api-contract.md`](../../docs/api-contract.md) alla radice del repo: identità per team con
> `policy.json`/`tokens.json` (in `YSECRET_CONTROL`, default `YSECRET_HOME`), rotta `POST /v1/exec`
> (comando come stringa, shell remota), classificazione e approvazione dei comandi pericolosi
> (`428 APPROVAL_REQUIRED`, `403 APPROVAL_DENIED`, regole in `src/classify.mjs`, decisioni in
> `approvals.json`) e `403 WEB_NOT_ALLOWED` sul login web. La classificazione vale anche per
> `/v1/ssh`. Le regole qui sotto restano valide.

## Endpoint

### GET /v1/health

Auth richiesta. Serve a verificare che il broker sia vivo e quale motore browser
userà.

Risposta `200`:

```json
{ "ok": true, "version": "0.1.0", "engine": "obscura", "uptimeSec": 42 }
```

Errori: `401 UNAUTHORIZED`.

### GET /v1/secrets

Metadati dei **soli** segreti consentiti al token. Mai valori, mai campi di
autenticazione.

Risposta `200`:

```json
{
  "secrets": [
    { "name": "prod-web", "kind": "ssh",
      "target": { "host": "deploy.example.com", "port": 22, "user": "deploy" },
      "lastUsedAt": "2026-11-28T15:04:05.000Z" },
    { "name": "bank", "kind": "web",
      "target": { "origin": "https://app.example.com:8443" },
      "lastUsedAt": null }
  ]
}
```

`lastUsedAt` è `null` se mai usato. Nessun altro campo è garantito: il client
deve ignorare campi sconosciuti (forward compatible).

Errori: `401 UNAUTHORIZED`.

### POST /v1/ssh

Il broker esegue SSH verso l'host/utente/porta **registrati** nel segreto. Il
client fornisce solo nome segreto e comando. Nessuna opzione ssh è accettabile
dal client (niente `-o`, niente `ProxyCommand`, niente jump host, niente
`knownHosts` alternativo).

Richiesta:

```json
{ "secret": "prod-web", "argv": ["systemctl", "status", "nginx"], "timeoutMs": 30000 }
```

| Campo | Tipo | Obbligo | Note |
|---|---|---|---|
| `secret` | string | sì | nome registrato, deve essere `kind: "ssh"` |
| `argv` | string[] | sì | 1..64 elementi, ogni elemento ≤ 4096 byte; **niente metrocaratteri shell** |
| `timeoutMs` | number | no | default 30000, max 300000 |

`argv` viene eseguito come **exec** remoto del comando quotato in stile POSIX
ogni argomento separato: pipe, redirect e `;` **non** sono interpretati.
Limite dichiarato: per pipeline usare un wrapper già presente sull'host.
`timeoutMs` scaduto → `504 TIMEOUT` (e il canale viene chiuso).

Risposta `200` con `Content-Type: application/x-ndjson`, un oggetto JSON per
riga, in streaming:

```json
{"type":"stdout","data":"● nginx.service - A high performance web server\n"}
{"type":"stderr","data":""}
{"type":"exit","code":0}
```

Frame possibili:

| `type` | Campi | Significato |
|---|---|---|
| `stdout` | `data` (string, redatta) | chunk di stdout, già passato dal redattore |
| `stderr` | `data` (string, redatta) | chunk di stderr, già redatto |
| `exit` | `code` (number) | codice di uscita remoto; ultimo frame in caso di successo |
| `error` | `code`, `message` | errore sopraggiunto **dopo** l'inizio dello stream |

Il frame `exit` è sempre l'ultimo su `200`. Se lo stream è già iniziato, gli
errori viaggiano come frame `error` e la connessione si chiude comunque con
`200` (non è possibile cambiare status a metà body).

> Correzione v1 (implementazione): l'errore `409 HOST_MISMATCH` è stato rimosso.
> Il client non può indicare host, utente o porta (i campi extra nel body sono
> ignorati, non rifiutati), quindi il caso "host diverso da quello registrato"
> non esiste come errore: il broker usa sempre la destinazione del segreto. Se
> in futuro il contratto ammettesse un override, l'errore andrebbe reintrodotto.

Errori (prima dell'inizio dello stream, JSON):

| Status | `error.code` | Quando |
|---|---|---|
| 400 | `BAD_REQUEST` | body/enum non valido (`argv` vuoto, segreto senza `kind: ssh`) |
| 401 | `UNAUTHORIZED` | token assente, ignoto o revocato |
| 403 | `FORBIDDEN` | segreto non in `allow` del token |
| 404 | `NOT_FOUND` | segreto in `allow` ma non registrato |
| 424 | `UNKNOWN_HOST_KEY` | host key non presente in `known_hosts`: nessuna accettazione automatica, il broker si ferma |
| 424 | `HOST_KEY_MISMATCH` | host key presente ma diversa da quella nota |
| 502 | `SSH_AUTH_FAILED` | credenziali rifiutate dall'host |
| 502 | `SSH_FAILED` | connessione/handshake/comando falliti |
| 504 | `TIMEOUT` | `timeoutMs` scaduto prima dell'avvio dello stream |

### POST /v1/login

Il broker avvia un **proprio** browser headless (Obscura di default, Chromium
configurabile), verifica l'origine, compila il form, invia, e restituisce al
client **solo** lo storage state dell'origine autorizzata. Il client non riceve
handle, endpoint CDP, cookie di altre origini, né la password.

Richiesta:

```json
{ "secret": "bank", "timeoutMs": 60000 }
```

| Campo | Tipo | Obbligo | Note |
|---|---|---|---|
| `secret` | string | sì | nome registrato, deve essere `kind: "web"` |
| `timeoutMs` | number | no | default 60000, max 180000 |

Risposta `200`:

```json
{
  "secret": "bank",
  "origin": "https://app.example.com:8443",
  "finalUrl": "https://app.example.com:8443/home",
  "engine": "obscura",
  "storageState": {
    "cookies": [
      { "name": "sid", "value": "…sessione…", "domain": "app.example.com", "path": "/",
        "expires": 1765000000, "httpOnly": true, "secure": true, "sameSite": "Lax" }
    ],
    "origins": [
      { "origin": "https://app.example.com:8443",
        "localStorage": [ { "name": "token", "value": "…" } ] }
    ]
  }
}
```

Regole di composizione di `storageState`:

- forma **Playwright** (`cookies[]`, `origins[].origin`, `origins[].localStorage[]`);
- si includono **solo** cookie il cui dominio corrisponde all'origine autorizzata
  e **solo** la voce `origins[]` dell'origine autorizzata;
- l'oggetto è una **credenziale temporanea**: il README lo dichiara esplicitamente;
- il broker non scrive file: è la CLI a materializzare `--out` con mode `0600`.

Errori:

| Status | `error.code` | Quando |
|---|---|---|
| 400 | `BAD_REQUEST` | body non valido, segreto senza `kind: web` |
| 401 | `UNAUTHORIZED` | come sopra |
| 403 | `FORBIDDEN` | segreto non in `allow` |
| 404 | `NOT_FOUND` | segreto in `allow` ma non registrato |
| 409 | `ORIGIN_MISMATCH` | l'URL di login o la navigazione finisce su origine ≠ autorizzata: **la password non viene digitata** e non si prosegue |
| 409 | `FORM_ORIGIN_MISMATCH` | l'`action` del form risolve su origine ≠ autorizzata: password non digitata |
| 422 | `CAPTCHA_DETECTED` | CAPTCHA/Cloudflare challenge rilevata: stop, nessun aggiramento |
| 422 | `MFA_REQUIRED` | secondo fattore richiesto (nuovo campo OTP, pagina MFA): stop, nessun aggiramento |
| 424 | `ENGINE_UNAVAILABLE` | binario del motore assente/non eseguibile (con dettaglio e comando di install) |
| 502 | `LOGIN_FAILED` | submit eseguito ma nessuna sessione ottenuta (nessun cookie/nessuna navigazione) |
| 504 | `TIMEOUT` | `timeoutMs` scaduto |

## Formato errore (comune, JSON)

```json
{ "error": { "code": "ORIGIN_MISMATCH", "message": "origine http://evil.test ≠ https://app.example.com" } }
```

`message` è pensato per l'umano e per l'agente: è **sempre** passato dal
redattore (nessun valore noto può comparire). `code` è stabile e testabile.

## Redazione

Ogni byte che esce dal broker (frame `stdout`/`stderr`, `message` di errore, riga
di registro) attraversa il redattore, che sostituisce ogni valore noto e le sue
varianti (`base64`, `hex`, `percent-encoded`, JSON-escaped, corpo PEM) con
`[REDACTED:<nome>]`.

## Registro (audit)

Non è un endpoint: file `$YSECRET_HOME/audit.log`, JSONL, mode `0600`, una riga
per uso:

```json
{"ts":"2026-11-28T15:04:05.000Z","client":"agent-ci","secret":"prod-web","action":"ssh",
 "target":"deploy@deploy.example.com:22","result":"ok","exitCode":0}
```

Campi ammessi: `ts`, `client`, `secret`, `action` (`ssh`|`login`), `target`,
`result` (`ok`|`error`), `errorCode`, `exitCode`. **Mai valori.** Anche le
richieste rifiutate (403/409/422) sono registrate.

## Cosa il client NON può fare (per contratto)

- leggere un valore (nessuna rotta, nessun campo);
- aggiungere/modificare/eliminare segreti (nessuna rotta; `404`);
- creare o revocare token (nessuna rotta; `404`);
- passare opzioni ssh (nessun campo `options`; gli extra nel body sono ignorati);
- scegliere host, utente, porta o origine (derivano dal segreto registrato);
- accedere al browser (nessun endpoint CDP esposto; il processo del motore è
  figlio del broker, su porta loopback effimera, chiuso a fine richiesta).

## Note per i test

- Porta `3200`: broker HTTP (porta riservata al task). I siti/servizi finti di
  test usano porte effimere (`listen(0)`), per non collidere.
- Tutte le credenziali nei test sono finte e generate al volo (host key ssh2
  generata, password random, host `127.0.0.1`).

## v34 — risolutore 2FA (task t69)

Il secondo fattore (TOTP, email, SMS, push) lo risolve **il broker**: l'agente riceve solo
`storageState` e non vede mai codici, seed o chiavi. Il contratto completo — metodi, campi `mfa`,
errori `422/424/403/409/503/502/504`, webhook `/v1/hooks/sms/{service}` solo tailnet con firma HMAC,
audit con il solo campo `mfa` — è in [`../../docs/api-contract.md`](../../docs/api-contract.md),
sezione «Contratto v34» (vincolante).
