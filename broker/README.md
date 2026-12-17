# ysecret

Gli agenti **usano** i segreti senza poterli **leggere**: SSH e login ai siti web.

Un demone (*broker*) è l'unico che apre la cassaforte cifrata e che esegue le
operazioni. Il client usato dagli agenti parla col broker e riceve solo gli
**effetti** (l'output di un comando, la sessione di un sito), mai i valori.
Non esiste nessun comando né endpoint che restituisca una password o una chiave.

Solo CLI e demone: nessuna interfaccia grafica. Funziona su macOS e su server
Linux headless.

---

## Come funziona

```
agente AI ──(socket Unix 0600 | HTTP 127.0.0.1:3200 + token)──> broker
                                                                │
                                               cassaforte cifrata (0600)
                                               ssh2 ──> host registrato
                                               browser headless ──> sito registrato
```

- La cassaforte è un file cifrato (`AES-256-GCM`, chiave da `scrypt`) in
  `~/.ysecret/vault.enc`, mode `0600`, scrittura atomica.
- Ogni segreto dichiara **dove** può essere usato: host SSH + utente, oppure
  origine web esatta (`schema://host[:porta]`) con URL di login e selettori CSS.
- Il broker rifiuta qualunque destinazione diversa da quella registrata.
- I segreti si aggiungono **solo dal terminale**, con inserimento nascosto.
- Ogni uso finisce nel registro (`audit.log`): chi, quale segreto, dove, quando,
  esito. Mai i valori.
- Ogni output (stdout, stderr, messaggi di errore, registro) passa dal redattore:
  i valori noti e le loro varianti (`base64`, `hex`, percent-encoded, JSON, corpo
  PEM) diventano `[REDACTED:<nome>]`.

## Requisiti

- Node.js ≥ 22 (ESM). Dipendenze runtime: `ssh2`, `playwright-core`.
- macOS o Linux headless.
- Motore browser: **Obscura** (predefinito, versione e sha256 fissati) oppure
  **Chromium** come alternativa configurabile.

## Installazione

```bash
git clone <questo repo> ysecret && cd ysecret
npm install                 # ssh2 + playwright-core

# motore browser predefinito: Obscura 0.2.7, scaricato dalla release ufficiale
# e verificato con sha256 per piattaforma (nessun fallback se l'hash non torna)
node scripts/install-obscura.mjs

# in alternativa: Chromium già presente sul sistema
export YSECRET_CHROMIUM_PATH=/usr/bin/chromium   # oppure lascia che trovi Playwright
export YSECRET_BROWSER=chromium

# comando installabile
npm link        # rende disponibile `ysecret`
```

Prima di tutto, crea la cassaforte:

```bash
ysecret init            # chiede la passphrase (inserimento nascosto)
```

### Host key SSH (obbligatoria, nessuna accettazione automatica)

Il broker accetta solo host la cui chiave è già nota. Aggiungila incollando una
riga in formato `known_hosts` (prodotta da `ssh-keyscan` o da una macchina già
fidata):

```bash
ssh-keyscan -p 22 deploy.example.com | ysecret hostkey add deploy.example.com
```

Se l'host key manca o è diversa, il comando **non parte**:
`UNKNOWN_HOST_KEY` / `HOST_KEY_MISMATCH`.

## Esempi

### Amministrazione (solo in locale, con passphrase)

```bash
# SSH con password (la password non compare mai in argv: prompt nascosto)
ysecret add prod-web --kind ssh --host deploy.example.com --user deploy --auth password

# SSH con chiave privata (letta da file, non da argv)
ysecret add prod-key --kind ssh --host deploy.example.com --user deploy --auth key \
  --key-file ~/.ssh/id_deploy

# login web: origine esatta + URL di login + selettori del form
ysecret add bank --kind web \
  --origin https://app.example.com:8443 \
  --login-url https://app.example.com:8443/login \
  --user-selector '#email' --pass-selector '#password' --submit-selector 'button[type=submit]' \
  --username agente@example.com

# in modo interattivo, senza flag: ysecret add bank
# per automazione: --password-stdin (il valore arriva da stdin, mai da argv)

ysecret list                    # nomi e destinazioni, mai valori
ysecret rm bank                 # elimina
ysecret token add agent-ci --allow prod-web,bank   # token per un client (stampato una volta)
ysecret token rm agent-ci       # revoca
ysecret hostkey add host[:porta]                   # riga known_hosts da stdin
ysecret audit 20                # ultime righe del registro
```

### Demone

```bash
ysecret broker                      # socket Unix + HTTP su 127.0.0.1:3200
ysecret broker --port 3200 --no-tcp  # solo socket Unix (consigliato)
```

Il socket è `~/.ysecret/broker.sock` con mode `0600`. Il trasporto HTTP serve ai
container: bind **solo** su `127.0.0.1`, autenticazione con token.

### Uso da parte dell'agente

```bash
export YSECRET_TOKEN=...            # token del client, non la passphrase

ysecret list                        # segreti disponibili per questo token
ysecret ssh prod-web -- systemctl status nginx
ysecret ssh prod-web -- journalctl -u nginx -n 50
ysecret login bank --out sessione.json
```

`ysecret ssh` inoltra il codice di uscita remoto. `ysecret login` scrive un file
`0600` con lo storage state in formato Playwright, utilizzabile così:

```js
import { chromium } from 'playwright-core';
const context = await chromium.launchPersistentContext('', { storageState: 'sessione.json' });
```

Il broker non consegna mai l'accesso al browser in cui viene digitata la
password: il browser è un processo figlio del broker, su porta loopback effimera,
chiuso a fine richiesta. Il client riceve solo `storageState` dell'origine
autorizzata (cookie dell'origine + `localStorage` dell'origine).

## Sicurezza: cosa impedisce cosa

| Minaccia | Difesa |
|---|---|
| L'agente legge un valore | nessun comando/endpoint lo restituisce; il valore non è in argv/env del client |
| L'agente scrive su un host arbitrario | host, porta e utente derivano dal segreto registrato; nessuna opzione ssh è passabile |
| L'agente raggiunge un'altra origine | origine esatta (schema+host+porta); redirect o `action` cross-origin → stop **prima** di digitare |
| L'agente cambia i segreti | nessuna rotta amministrativa: `add/rm/token` richiedono la cassaforte locale e la passphrase |
| L'agente legge i valori dai log | redattore su stdout, stderr, errori e registro |
| Host sconosciuto / chiave cambiata | host key già nota obbligatoria, confronto byte per byte |

## LIMITI (onesto)

Questa è una cassaforte per agenti, non una sandbox. La garanzia vale **solo** se
l'agente non ha accesso ai file e al processo del broker.

1. **La garanzia regge se l'agente gira altrove.** Servono un container separato o
   un utente Unix separato: l'agente deve poter raggiungere il socket (o
   `127.0.0.1:3200` con token) ma non leggere `~/.ysecret`. Chi gira con lo
   **stesso utente del broker** può aggirare tutto: leggere il processo, la
   memoria, aspettare un momento in cui il broker è sbloccato, avviare un proprio
   broker, o leggere il file della sessione web. In quel caso la protezione è solo
   contro la lettura *accidentale* dei valori, non contro un attaccante.
2. **La sessione web consegnata è essa stessa una credenziale temporanea.** Il
   file `--out` contiene cookie di sessione e `localStorage`: chi lo legge può
   agire come l'utente sul sito, fino alla scadenza della sessione. Va trattato
   come una password (0600, cancellato dopo l'uso, mai in un repository).
3. **La cassaforte è protetta dalla passphrase, non da un HSM.** Chi ottiene il
   file `vault.enc` può tentare un attacco offline alla passphrase.
4. **Nessun aggiramento di CAPTCHA o secondo fattore:** se compaiono, il broker si
   ferma con `CAPTCHA_DETECTED` o `MFA_REQUIRED`. Non c'è modo di proseguire a
   parte completare il login a mano e usare un altro strumento.
5. **Stealth/antidetect è spento** per scelta: nessun flag `--stealth`, nessuna
   evasione di fingerprinting. Il prezzo è che alcuni siti possono bloccare il
   browser headless; non è un difetto da aggirare, è un limite dichiarato.
6. **SSH senza pipe né redirect:** `argv` viene quotato un argomento per uno, così
   il client non può iniettare opzioni o comandi. Per pipeline serve un wrapper
   già presente sull'host.
7. **known_hosts con host hashed (`|1|...`) non è supportato**: usa la forma in
   chiaro. Le chiavi degli host sono confrontate byte per byte.
8. **Form dentro iframe o shadow DOM non sono previsti** in questa versione: i
   selettori sono CSS sul documento principale.
9. **Il registro è in chiaro e locale**: contiene i nomi dei segreti e le
   destinazioni, non i valori. Protegge da letture altrui solo tramite i permessi
   del file (`0600`).
10. **Valori molto corti (1-3 caratteri)**: vengono oscurati nella forma esatta
    ma, essendo corti, possono comparire per caso nell'output e rendere il testo
    poco leggibile dopo la redazione. Le varianti (`base64`, `hex`, ...) sono
    oscurate solo da 4 caratteri in su, per non sostituire mezze stringhe.
11. **Sessione web con la password riflessa**: se il sito salva la password in un
    cookie o in `localStorage`, il valore viene sostituito da `[REDACTED:...]`
    prima della consegna: la sessione consegnata in quel caso non è utilizzabile.
    Meglio una sessione inutilizzabile che un valore in chiaro.

## Ambiente

| Variabile | Uso |
|---|---|
| `YSECRET_HOME` | directory di lavoro (default `~/.ysecret`) |
| `YSECRET_TOKEN` | token del client (solo client) |
| `YSECRET_PORT` | porta HTTP del broker (default `3200`) |
| `YSECRET_PASSPHRASE` | passphrase (solo avvio demone/amministrazione, evita il prompt) |
| `YSECRET_BROWSER` | `obscura` (default) o `chromium` |
| `YSECRET_OBSCURA_PATH` | binario Obscura alternativo |
| `YSECRET_CHROMIUM_PATH` | binario Chromium |
| `YSECRET_ALLOW_PRIVATE` | `1` per permettere origini interne non loopback |
| `YSECRET_HOOKS_BIND` | IP della **tailnet** su cui ascoltare i webhook SMS (assente = disabilitati; fuori da `100.64.0.0/10` e `fd7a:115c:a1e0::/48` = l'avvio fallisce) |
| `YSECRET_HOOKS_PORT` | porta dei webhook SMS (default `3201`) |

## API del broker

Il contratto completo (metodi, input, output, errori) è in
[`docs/api-contract.md`](docs/api-contract.md). In sintesi: `GET /v1/health`,
`GET /v1/secrets` (solo metadati), `POST /v1/ssh` (stream NDJSON redatto),
`POST /v1/login` (storage state). Nessuna rotta amministrativa esiste.

### Dentro yano (v2)

Questo broker è il **gestore segreti di yano**: `yano up` lo avvia fuori dai container,
`yano down` lo ferma, `yano health` chiede `/v1/health` col token del Mac. In più rispetto alla v1:

- `POST /v1/exec`: comando come stringa, eseguito dalla shell di login dell'host registrato.
- **Permessi per team**: `policy.json` (chi può usare quale segreto, solo nomi) e `tokens.json`
  (hash del token di ogni container), in `YSECRET_CONTROL`. Un team senza regole non ha niente.
- **Conferme applicate qui**: i comandi che possono perdere dati o chiudere fuori dal server (ssh,
  firewall, rete, utenti e chiavi, riavvio, stop di ssh/Tailscale) e quelli non analizzabili
  (script remoto, pipe verso una shell, sostituzioni, interpreti con codice in linea) non partono
  senza una decisione dell'utente, letta da `approvals.json` e valida una volta sola per quel
  comando su quel server. Le regole stanno in `src/classify.mjs`, condivise con il bash locale di yano.
- `403 WEB_NOT_ALLOWED` sul login web se il team non ha il permesso.

Il contratto completo è in [`docs/api-contract.md`](../../docs/api-contract.md).

## 2FA: il secondo fattore lo risolve il broker

L'agente chiama **solo** `POST /v1/login` e riceve `storageState`: non vede mai codici, seed o
chiavi. Il secondo fattore si dichiara **per servizio registrato**, con la CLI (mai come rotta HTTP):

```bash
yano vault add TOTP_BANCA --kind totp          # seed base32 chiesto di nascosto, cifrato nel vault
yano vault mfa BANCA totp --secret TOTP_BANCA
yano vault mfa BANCA email --host imap.example.com --user me@example.com --from no-reply@example.com --code-pattern '\b(\d{6})\b' --password-stdin
yano vault mfa BANCA sms --sender +390000000000 --code-pattern '\b(\d{6})\b' --key-stdin
yano vault mfa BANCA push --mcp ANDROID_MCP --app com.banca.app --text 'Conferma accesso'
yano vault mfa BANCA --clear                   # toglie il metodo
```

Metodi:

| Metodo | Cosa fa il broker | Senza disponibilità |
|---|---|---|
| `totp` | genera il codice dal seed cifrato (RFC 6238) e lo digita | `424 MFA_UNAVAILABLE` se il seed manca |
| `email` | legge via **IMAP+TLS** la posta del mittente dichiarato entro `maxAgeSec` | `503 MFA_CODE_NOT_FOUND`, `409 MFA_CODE_AMBIGUOUS` |
| `sms` | riceve il webhook di un gateway sul telefono (`/v1/hooks/sms/{servizio}`), estrae il codice e lo usa **una volta** | `503 MFA_CODE_NOT_FOUND` |
| `push` | approva la notifica che il **servizio** ha già inviato, via Android MCP, solo per `app` + sottostringa di testo in allowlist | `424 MFA_UNAVAILABLE` senza telefono, `403 MFA_APPROVAL_DENIED` se rifiuti (solo ramo legacy), `502 MFA_RESOLVER_FAILED` se l'azione è ambigua, `504 TIMEOUT` |

Regole che non cambiano:

- Vale **solo** per i servizi registrati e presenti in `allow` per il token dell'agente.
- `mfa.push.mcp` è il nome di un segreto **`api`** del vault: il broker lo usa per sé, non va concesso a
  nessun team.
- Con **ARC 1.13.0** il ramo push si riconosce da `tools/list`: se ci sono
  `android_notification_list` e `android_notification_action` si usa l'adattatore nuovo
  (`androidmcp.mjs`), altrimenti resta il ramo legacy (`get_device_status`/`wait_notification`/
  `approve_notification`). `mfa.push.approveAction` è il titolo **esatto** del bottone: senza, è
  ammesso un solo bottone non testuale, mai il primo di molti. Una notifica sparita vale come timeout:
  ARC non espone un esito di diniego.
- Un segreto `api` con il blocco `mcp` è usabile **solo** da `/v1/mcp-http/<nome>`: `tools/list`
  mostra i soli tool dichiarati, un `tools/call` fuori elenco risponde `403` **senza** arrivare
  all'upstream, e `/v1/http` risponde `409 USAGE_UNDECLARED` per non aggirare il filtro. Con
  `tailnetOnly` l'origine deve essere un IP letterale della tailnet, controllato anche a ogni
  richiesta.
- `agentOnly`: il segreto si apre solo col grant del **ruolo** (`yano vault allow dev/backend …`),
  non col token del team né con un `*`. La guida completa è
  [`docs/android-phone.md`](../docs/android-phone.md).
- Il listener dei webhook SMS sta **solo sulla tailnet** (`YSECRET_HOOKS_BIND` dentro
  `100.64.0.0/10` o `fd7a:115c:a1e0::/48`): su loopback e sul socket unix la rotta risponde `404`,
  e un bind fuori range fa fallire l'avvio. La firma HMAC del gateway resta obbligatoria.
- Il gateway SMS richiede webhook **HTTPS**: col bind attivo servono `YSECRET_HOOKS_TLS_CERT` e
  `YSECRET_HOOKS_TLS_KEY` (certificato `tailscale cert` del nome MagicDNS del Mac, chiave 0600). Se
  mancano o non si leggono il broker **non parte**; certificato o chiave senza bind sono un errore di
  configurazione. Nessuna verifica TLS viene mai disattivata.
- Nessun codice viene salvato su disco: solo in memoria del processo, monouso.
- Il registro (`audit.log`) annota `mfa:"<metodo>"` e l'esito, **mai** il codice, il seed o la chiave.
- Nessuna funzione crea account o aggira CAPTCHA/anti-bot: se il metodo non c'è o non riesce, il login
  si ferma.
- `codePattern` è una regex che gira su testo che scrive l'attaccante: un gruppo quantificato che
  dentro ha una ripetizione **variabile** (`(a+)+b`, `(a?)+b`, `(a+)?b`, `(a{1,3})*b`) o
  un'alternanza viene **rifiutato** in validazione (ReDoS); restano ammessi i pattern normali come
  `\b(\d{6})\b` e `(\d{6})?`. Il testo si legge a blocchi sovrapposti, così nessun codice resta fuori.
- **TOTP**: se il servizio rifiuta il codice (orologio sfasato) il broker riprova coi due passi
  vicini (±1 passo da 30 s), poi si ferma con `MFA_CODE_NOT_FOUND`.
- Anche `POST /v1/login` (e `ssh`, `exec`, `check`) ha il limite di frequenza, default **60 richieste
  ogni 60 s** per segreto e client: oltre la soglia risponde `429 RATE_LIMITED` con `retry-after`.
  Ogni login avvia un browser e legge la posta, quindi il limite vale come per le altre rotte.

## Test

```bash
npm test                      # tutto (i test del browser si saltano se Obscura manca)
npm run test:unit             # solo unità: vault, modello, redattore, broker
```

I test usano solo credenziali finte generate al volo: server SSH finto con host
key generata, siti di prova locali, password casuali.
