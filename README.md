# Yano

Un orchestratore (il tuo assistente personale) e team di agenti [pi-bolt](https://github.com/opensec-git/Pi-Bolt) che lavorano via MQTT dentro [Herdr](https://herdr.dev).
Parli con l'orchestratore, vi mettete d'accordo, e il lavoro va avanti da solo fino al merge. Il processo lo decide un motore in codice (`src/engine.mjs`, nessun LLM): gli agenti non possono saltare passi e nessuno controlla il proprio lavoro.

- [Installazione](#installazione) · [Primo avvio](#primo-avvio) · [Variabili e segreti](#variabili-e-segreti) · [Gestore segreti](#gestore-segreti)
- [Come lavora](#come-lavora) · [I team](#i-team) · [Diario dei task](#diario-dei-task)
- [Creare e importare team](#creare-e-importare-team) · [Modelli](#modelli-e-controllo-incrociato) · [Container](#container)
- [Parlare con Yano da fuori](#parlare-con-yano-da-fuori) · [Sicurezza e limiti](#sicurezza-e-limiti) · [Comandi](#tutti-i-comandi)

## Installazione

**macOS (Apple Silicon) e Linux (Debian 12, Ubuntu)**

```sh
curl -fsSL https://raw.githubusercontent.com/alessiobacin/yano/main/install.sh | sh
```

**Windows** (PowerShell)

```powershell
irm https://raw.githubusercontent.com/alessiobacin/yano/main/install.ps1 | iex
```

Prima di toccare qualunque cosa l'installazione **mostra un riepilogo** dei requisiti per il tuo sistema: cosa c'è, cosa manca e il comando esatto per installarlo lì (apt su Debian/Ubuntu, Homebrew su macOS, winget su Windows). Ogni cosa che manca viene installata **solo dopo la tua conferma**, mostrando prima il comando; `sudo` gira in primo piano sul terminale, mai di nascosto. Se manca qualcosa di obbligatorio che non si può installare, si ferma con le istruzioni. Vedere prima cosa serve, senza modificare niente:

```sh
sh install.sh --check          # oppure: .\install.ps1 -Check  su Windows
node bin/install.mjs requirements   # stesso controllo, da un clone del repository
```

| Serve | Perché | Se manca |
|---|---|---|
| git, Node.js ≥ 22 | base | te lo dice e si ferma: nessuno scarica Node o il repository al posto tuo |
| Homebrew (solo macOS) | per installare il resto | istruzioni: script ufficiale di Homebrew, mai eseguito da yano |
| Docker (Desktop su macOS/Windows, `docker.io` su Linux) | broker MQTT e container dei team | `brew`/`apt` con conferma; su Windows comando `winget` da eseguire tu (UAC) |
| herdr | le tab in cui lavorano gli agenti | download verificato con impronta; se non esiste un asset per la tua architettura lo dice e si ferma (mai un altro terminale, mai `tmux`) |
| pi-bolt | l'agente | download verificato con impronta |
| Tailscale | solo per il server MCP o per un team che raggiunge server (per esempio `remediation`, installato fuori dalla repo) | avvisa: facoltativo |
| llmProxy | i modelli | **non lo installa**: ti servono indirizzo e chiave |

Poi Yano va in `~/.yano/app` (su Windows `%USERPROFILE%\.yano\app`), il comando `yano` in `~/.local/bin` (`yano.cmd` su Windows), il PATH si modifica solo dopo conferma, e parte la configurazione guidata. Dettaglio completo dei requisiti, delle impronte e dei sistemi supportati: [docs/requisiti.md](docs/requisiti.md).

**Sistemi non supportati** (per ora): Mac Intel, Windows ARM, architetture senza asset (armv7), distro Linux diverse da Debian/Ubuntu. Il controllo lo dice con il motivo, senza inventare comandi.

Durante la configurazione incolli le variabili di base (Invio per saltare). Per installare senza domande, passale prima:

```bash
export LLMPROXY_BASE_URL=http://100.x.y.z:7045 LLMPROXY_API_KEY=… YANO_OWNER=Maria
curl -fsSL https://raw.githubusercontent.com/alessiobacin/yano/main/install.sh | YANO_YES=1 sh
```

Aggiornare: rilancia lo stesso comando. Rimuovere: `yano autostart off`, `yano down`, poi elimina `~/.yano` e `~/.local/bin/yano`.

### Cosa è stato provato davvero, e cosa no

Provato **davvero** su Debian 12 aarch64: il riepilogo (`sh install.sh --check`, `node bin/install.mjs requirements`), il download di `herdr` v0.9.5 con impronta verificata, estrazione e comando funzionante, il rifiuto di un archivio con impronta sbagliata, e il confronto delle impronte di pi-bolt e Node con i file ufficiali (`SHA256SUMS`, `SHASUMS256.txt`).

Provato **simulato** (test, nessun `apt`/`sudo` reale): macOS Apple Silicon con tutto presente, Ubuntu senza Node e Docker, Windows senza pi-bolt, i sistemi non supportati (Mac Intel, armv7, fedora), Docker con socket negato dopo l'installazione (EACCES) e la seconda esecuzione dopo l'aggiunta al gruppo, PATH senza `~/.local/bin`, nessun consenso.

**Non provato:** Windows non era disponibile: `install.ps1` è verificato solo per guardia, contenuto e sincronia byte per byte con il generatore, mai eseguito. macOS è solo simulato. Alcuni punti di yano restano solo macOS: elenco in [docs/macos-only.md](docs/macos-only.md).

## Primo avvio

```bash
yano health      # controlla davvero tutti i servizi, con una richiesta al modello
yano up          # broker, motore e orchestratore nel workspace Herdr "yano"
```

Apri Herdr, tab `orchestrator`, e scrivi cosa ti serve. La prima volta che si usa un team se ne costruisce l'immagine (qualche minuto): prima l'immagine comune `yano-base`, poi solo gli strumenti del team.

Per una prova senza rischi:

```bash
yano demo ~/Development/yano-demo
```

e all'orchestratore: «Nel progetto ~/Development/yano-demo le note nuove non si salvano bene. Correggi e aggiungi la spunta "completata".»

## Variabili e segreti

Un solo file: **`~/.yano/.env`**, leggibile solo da te, mai nel repository.

```bash
yano env                 # cosa c'è, cosa manca, chi la usa (i valori non si vedono mai)
yano env init            # scrive il file con tutte le variabili note, commentate, da compilare
yano env set NOME        # valore chiesto di nascosto
yano env set GITHUB_TOKEN --team dev     # concedila a un team che non la dichiara
yano env rm NOME
yano env apply           # dopo aver modificato il file a mano
```

Puoi inserire in anticipo anche le variabili dei team che installerai: quando importi un team vengono chieste solo quelle mancanti.

| Variabile | A cosa serve |
|---|---|
| `YANO_OWNER` | il tuo nome |
| `LLMPROXY_BASE_URL`, `LLMPROXY_API_KEY` | i modelli (la chiave viene provata e scritta in `~/.pi/agent/models.json`) |
| `TELEGRAM_BOT_TOKEN` | avvisi e risposte dal telefono (facoltativa) |
| `CELERIS_API_KEY` | decisioni veloci del motore (facoltativa, **solo motore**: non arriva a team, container o log) |
| `CELERIS_BASE_URL` | indirizzo di Celeris, se diverso dal default (facoltativa, solo motore) |
| `TAVILY_API_KEY`, `BRAVE_API_KEY` | ricerca web del team builder (facoltative) |
| `YANO_TESTS_TIMEOUT_MS` | tetto dell'esecuzione della suite fatta dal motore (default 10 minuti) |
| `YANO_TESTS_CMD` | comando della suite al posto di `npm test --silent` (facoltativa) |
| `YANO_UPDATE` | `off` disattiva l'aggiornamento automatico del motore |
| `YANO_UPDATE_HEALTH_WAIT_MS` | quanto si aspetta che i servizi tornino su dopo il riavvio (default 2 minuti) |

A ogni team arrivano solo le variabili che dichiara; l'orchestratore non riceve valori da `.env` e nemmeno la chiave vera di llmProxy: per l'inferenza ha una password propria sul gateway, e usa i segreti solo tramite il broker. La chiave di llmProxy non entra nei container: parlano con un gateway locale.

> `yano secret` e `yano secrets` restano **alias di `yano env`** (variabili d'ambiente) e lo dicono
> quando li usi. Chiavi, password e login ai siti non sono variabili: quelli stanno nel gestore
> segreti, `yano vault`.

## Gestore segreti

Gli agenti **usano** le chiavi e le password dei server senza poterle leggere. Un servizio sul Mac
(il *broker*, dentro `broker/`) è l'unico che apre la cassaforte cifrata e che esegue: gli agenti
chiedono un comando e ricevono solo l'output, redatto. Vale per il team remediation e per ogni team
che lavora sui server, che girano in container senza `~/.ssh` e senza `remote: true`.

```bash
yano vault init                        # cassaforte + chiave del servizio (0600) + token del Mac
yano vault add prod-web --kind ssh --host deploy.example.com --user deploy --auth password
yano vault add bank --kind web --origin https://app.example.com --login-url … \
  --user-selector '#email' --pass-selector '#password' --submit-selector 'button[type=submit]' \
  --username me@example.com
ssh-keyscan -p 22 deploy.example.com | yano vault hostkey add deploy.example.com

yano vault add STRIPE --kind api --origin https://api.stripe.com \
  --header Authorization --scheme Bearer --methods GET,POST --paths '/v1/*' --rate 60/60
yano vault add DB_RO --kind db --engine postgres --host db.example.com --database app \
  --user app_ro --read-only
yano vault add GH --kind generic            # custodito: non usabile finché non dichiari come
yano vault use GH --program /usr/local/bin/gh-mcp --env GH_TOKEN --mode mcp

yano vault list                        # nomi, destinazioni, usabilità e agenti che usano ogni segreto: mai i valori
yano vault edit prod-web --user root   # cambia destinazione o credenziale (--password-stdin)
yano vault rm bank
yano vault import-env STRIPE_API_KEY   # sposta una variabile da .env alla cassaforte, senza mostrarla

yano vault allow remediation/worker prod-web  # permesso sul SINGOLO agente; crea il suo token
yano vault deny remediation/worker prod-web
yano vault web remediation/worker on          # login ai siti: permesso per agente
yano vault token remediation/worker --rotate  # nuovo token (il container va riavviato)
yano vault audit 20                    # chi ha usato cosa, dove, quando
```

- I segreti si aggiungono **solo da terminale del Mac**, con inserimento nascosto (o
  `--password-stdin` per l'automazione): il valore non finisce mai in `argv` né in output.
- Ogni **agente** riceve il suo token (utente di sistema distinto nel container, slot
  2001-2016): vale solo per i segreti concessi alla coppia `<team>/<agente>` in
  `~/.yano/broker/policy.json`. Default: negato a tutti. Non esiste il permesso all'intero
  team: uno presente in una vecchia policy viene segnalato e non applicato. L'agente vede
  solo l'elenco dei suoi segreti; il registro (`yano vault audit`) dice quale agente ha
  usato cosa. Il token del Mac (`yano vault token --host`) resta sul Mac.
- **Limite dichiarato**: isolamento tra agenti dello stesso container = utenti di sistema
  distinti + home 0700 + token solo nell'ambiente del processo dell'agente (non
  nell'ambiente del container). Non protegge da un agente già root nel container o da
  vulnerabilità del kernel: `/proc` degli altri processi resta illeggibile per processi
  non privilegiati (hidepid non serve con uid distinti per i segreti di ambiente).
- Lo strumento `yano_ssh` dell'agente accetta il **nome di un server registrato** (li elenca
  `yano_servers`): host, utente e chiave vengono dal segreto. Con `yano_http`, `yano_db` e
  `yano_run` l'agente usa un segreto `api`, `db` o `generic` senza vederlo.
- `yano env` avvisa per i nomi che sembrano segreti (`NOME: sembra un segreto — yano vault
  import-env NOME`); `yano vault import-env` sposta il valore **solo dopo la verifica** e lascia
  `.env` intatto se qualcosa non torna.
- `yano up` avvia il broker, `yano down` lo ferma, `yano health` chiede davvero `/v1/health` (riga
  `segreti`). Registro e cassaforte stanno in `~/.yano/secrets`, i file di controllo in `~/.yano/broker`.

### Cosa è nascosto agli agenti e cosa no

| Cosa | L'agente lo vede? | Come lo usa |
|---|---|---|
| Valore di un segreto `ssh`, `web`, `api`, `db`, `generic` | **no**, mai in output, registro o log | il broker lo inserisce lui |
| Host, porta, utente di un server ssh; origine di un'api; motore/host/database di un db | sì (nomi, non valori) | `yano_servers` |
| Chiave privata di deploy, password, chiavi api, password dei db | **no** | `yano_ssh`, `yano_http`, `yano_db`, `yano_run`, MCP instradati |
| Metodi e percorsi ammessi di un'api | sì (li decide l'utente al `vault add`) | il broker rifiuta ciò che è fuori elenco |
| Variabili ancora in `~/.yano/.env` | **sì**, arrivano nell'ambiente dell'agente | come oggi (MCP, CLI) |
| Segreto `generic` senza modo d'uso | **no**, e non è usabile (`agents: no`) | serve `yano vault use` |
| Output di comandi, risposte HTTP e righe di database | redatto (`[REDACTED:<nome>]`) | sempre |
| Registro, approvazioni, file della cassaforte | **no**, stanno sul Mac fuori dal container | — |

Limiti dichiarati:

- Il broker fa **proxy a livello di query** con i driver ufficiali (`pg`, `mongodb`), non un tunnel
  TCP: niente client del database lato agente, niente MySQL/Redis/SQLite, niente transazioni su più
  chiamate, niente accesso binario ai campi. I driver si installano a parte (`cd broker && npm i pg
  mongodb`): senza, il segreto `db` risponde `UPSTREAM_ERROR`.
- I permessi per metodo/percorso e il limite di frequenza stanno **sul segreto**, non sul team; il
  limite è in memoria del broker (si azzera col riavvio) e non è condiviso fra processi.
- L'elenco delle parole rischiose (pagamenti, cancellazioni) è una **rete contro gli errori**, non
  una sandbox: la difesa vera sono `allow.paths`/`allow.methods`, `readOnly` e il programma
  dichiarato dall'utente.
- Nessun redirect viene seguito; l'origine è fissa e si controlla a ogni richiesta (loopback e
  RFC1918 solo con `--allow-private`, metadata cloud sempre negati).
- Il programma `generic` e i server MCP partono **sul Mac** con solo `PATH` e la variabile del
  segreto: le loro azioni sono quelle del programma, non un comando libero dell'agente.

### `yano server`: credenziali prima del task, utente deploy

Per un server SSH il percorso comodo è `yano server`, che prepara il server e poi lo controlla.
Solo terminale del Mac: un agente non può lanciarlo (`src/guard.mjs` blocca `yano server` come
`yano vault`), e password e chiavi si chiedono di nascosto — mai in chat, su Telegram, in `argv` o nei log.

```bash
yano server add COMMON      # guidato: host, utente, chiave o password, sudo, impronta host
yano server check COMMON    # ripetibile: controlla e ripara, mostrando le differenze
yano server check OLD --sudo password   # segreto registrato prima: aggiunge sudo e il profilo deploy
```

Registrare un server non lo apre a nessun agente. Se nessuno lo può ancora usare, `yano server add` e
`yano server check` lo dicono e chiedono se autorizzare la squadra remediation (triage, fixer, verifier);
senza un terminale stampano il comando `yano vault allow <squadra>/<agente> <server>`.

```bash
yano server delete COMMON --access                          # toglie l'autorizzazione a tutti gli agenti; il server resta
yano server delete COMMON --access --agent remediation/fixer   # solo a un agente
yano server delete COMMON                                   # toglie il server
yano server delete COMMON --keep-server                     # server spento o sparito: cancella solo la registrazione
```

`delete` chiede conferma (`--yes` per non chiederla). Togliendo il server smonta i dischi (i file restano), rimuove dal
server la chiave di deploy di yano e le sue regole sudo, poi cancella le credenziali sul Mac. L'utente `deploy`, le
applicazioni e i dati restano. Se il server non risponde non cancella nulla.

Un segreto registrato con `yano vault add` (senza sudo, senza profilo deploy) non viene mai toccato
da `yano server check`: senza `--sudo` il comando si ferma e lo dice. Con `--sudo` registra la
credenziale di amministrazione e crea il profilo deploy con la chiave custodita dal broker.

- `add` chiede host, porta, utente amministratore, chiave (`--key-file`) o password, come ottiene
  `sudo` (password o `nopasswd`), la password di sudo se serve, la directory delle applicazioni e se
  attivare il gruppo docker; mostra l'impronta `SHA256:…` della host key e la fa confermare (**mai**
  automatica, nemmeno con `--yes`). Alla fine prova davvero: connessione, `sudo`, preparazione e
  accesso di deploy.
- `check` è riutilizzabile senza effetti collaterali: legge lo stato, mostra l'elenco **esatto** di ciò
  che farebbe e chiede conferma nel terminale (`--yes` per l'automazione; senza TTY e senza `--yes` si
  ferma). La seconda esecuzione dice `niente da fare`.
- Il broker risponde a `POST /v1/check` (sola lettura) con `ok`, `ssh`, `sudo` e `deploy.state`:
  nomi e capacità, mai valori. Le letture privilegiate (`passwd -S`, la chiave autorizzata, il
  sudoers, `visudo -cf`) le fa l'amministratore **con sudo**, come le modifiche: senza `sudo`
  configurato lo stato è `unknown` e il controllo fallisce invece di mentire.
- Il controllo è ripetibile e non ha effetti collaterali; `unknown` e `differs` escono 1.

**Utente deploy.** Gli agenti lavorano come `deploy`, non come amministratore. Il profilo è definito in
codice (`broker/lib/broker/deploy.mjs`): utente `deploy` con shell `/bin/bash` e password bloccata,
una chiave ed25519 generata e custodita dal broker (in `authorized_keys` solo **aggiunta**), la
directory delle applicazioni di sua proprietà, e `/etc/sudoers.d/yano-deploy` (0440 `root:root`)
validato con `visudo -cf` prima di installarlo e con `visudo -c` dopo. Il file nuovo e la copia di
quello che c'era vivono in una cartella `mktemp -d` (0700) creata da root per **ogni** esecuzione:
nessun nome fisso in `/tmp`, e se la copia di sicurezza non riesce ci si ferma prima di scrivere. In
caso di guasto si ripristina **solo** una copia fatta in quella stessa esecuzione e che passa
`visudo -cf`; alla fine la cartella viene rimossa, quindi non resta niente. Il sudo concesso è un elenco
**chiuso**: un solo comando, `/usr/local/sbin/yano-deploy-ctl` (script di root `0755 root:root`),
che accetta `start|stop|restart|reload|status|log` e il nome di un'unità `yano-<nome>.service`, poi
chiama `systemctl` o `journalctl -u`. Niente wildcard negli argomenti (visudo le rifiuta), niente `ALL`,
niente shell, editor, `cp`/`mv`/`rm`, `chmod`/`chown`, nessun argomento libero: aggiungere un comando è
una modifica al codice. `sshd_config`, `root` e gli altri utenti non vengono mai toccati.
- Il gruppo **docker equivale a root**: spento per default, si attiva solo con la scelta esplicita
  dell'utente dopo l'avviso, e vale come differenza da confermare.
- Un utente `deploy` che esiste **senza il marker** `~deploy/.yano-deploy` è `unmanaged`: yano mostra
  le differenze e chiede conferma, non sovrascrive in silenzio. Con il marker, differenze di shell,
  chiavi, sudoers, proprietario della directory o gruppo docker vengono mostrate e applicate solo dopo
  la conferma.
- `yano server list` non esiste: `yano vault list` elenca già nomi, destinazioni e team.

**Prima del task.** L'orchestratore chiarisce dove va fatto il deploy; se è un server, il controllo lo
fa il broker e all'utente arriva il comando esatto da lanciare (`yano server add COMMON`,
`yano server check COMMON`). Il motore non si fida del prompt: `yano task`/MCP/`yano_create_task`
accettano `credentials: ["COMMON", "APP_DB_URL"]` e il task **non nasce** se uno dei nomi non passa il
controllo (`yano server check …`, `yano env set …`). A metà task, se manca una credenziale, il passo
va in pausa, l'avviso contiene il comando e il motore riprende da solo appena il controllo passa
(`YANO_CREDENTIALS_RECHECK_MS`, default 60000, minimo 5000; `yano server check` riuscito fa il giro
subito).

**Limiti dichiarati.** `sudo` viene riconosciuto solo all'inizio del comando: dentro una pipe o dopo
`&&` non viene riscritto e fallisce sul server. Le credenziali non-server (API, database, DNS) usano
`yano vault`/`yano env` come prima. Un tipo di segreto nuovo non esiste.

### Gestione completa di un server, dischi di rete e backup

Quanto sopra è la gestione **limitata**. Per un server che gli agenti devono riparare, configurare e
su cui devono installare software si sceglie la gestione **completa** (`sudo` pieno per `deploy`, ogni
comando passa dal broker ed è scritto nel registro):

```bash
yano server add web1 --full                      # oppure: yano server manage web1 full|limited
yano storage add box-web1 --share //u123456-sub1.your-storagebox.de/u123456-sub1 --user u123456-sub1
yano server mount web1 box-web1 --backup         # cifs cifrato, al riavvio, backup ogni notte
yano server backup web1                          # backup subito
```

- **Libero**: tutto ciò che non è nell'elenco sotto (riavvio di servizi, pacchetti, file di configurazione).
- **Prima il backup, poi la domanda** (`src/delicate.mjs`): cancellare applicazioni, file o database,
  modifiche ai dati, dischi e partizioni, reboot, accessi (ssh, utenti), rete, comandi che non si
  riescono a leggere. Il broker legge anche gli script che il comando esegue. Il backup finisce in
  `<disco>/yano-backups/<server>/`; la richiesta dice dove, oppure dice che non c'è.
- **Firewall**: il broker salva le regole, fa il cambio e si ricollega; se il server non risponde più
  le regole di prima tornano da sole.
- La chiave del disco sta nella cassaforte; sul server finisce in `/etc/yano/<disco>.cred` (0600 root).
  Un sotto-account per server, così un server non vede i backup degli altri.
- **Limiti**: con `sudo` pieno nessun filtro riconosce tutto, e un server può cancellare i file sul
  disco che monta: la protezione vera è uno snapshot del disco, che il server non può toccare.

#### Intervento automatico (`yano server watch`)

Ogni 5 minuti il motore legge dischi, unità systemd e container dei server in gestione completa e, se
collegato, lo stato delle risorse di Coolify. Un guasto visto due volte crea un task del team
`remediation` (uno per server, al massimo 6 al giorno, 2 tentativi per guasto); i controlli non usano modelli.

```bash
yano server watch                 # stato e guasti aperti
yano server watch check           # controlla adesso, senza creare task
yano server watch off web1        # escludi un server (on/off senza nome: tutto)
yano vault add coolify --kind api --origin https://coolify.example.com --header Authorization --scheme Bearer --methods GET --paths '/api/v1/*'
yano server watch coolify coolify
```

### Conferme

I comandi che possono **perdere dati** e quelli che possono **chiuderti fuori dal server**
(configurazione ssh, firewall, rete, utenti e chiavi autorizzate, riavvio o spegnimento, arresto di
ssh o Tailscale) **non partono** se prima non li autorizzi. Anche un comando non analizzabile —
script remoto (`curl … | sh`), pipe verso una shell, sostituzioni, variabili (`$X`), interpreti con codice in linea —
chiede conferma. Decide il broker, non l'agente, e l'autorizzazione vale **solo per quel comando
identico su quel server, una volta sola**:

```bash
yano approve t7         # autorizza
yano approve t7 --no    # nega (resta negato)
```

Valgono anche la chat con l'orchestratore e Telegram. `yano approve` scrive la decisione dove la
legge il broker: senza quella, il comando riceve `428 APPROVAL_REQUIRED` e non viene eseguito.

## 2FA: il secondo fattore lo risolve il broker

L'agente chiede **solo** il login (`POST /v1/login`) e riceve la sessione: non vede mai codici, seed o
chiavi. Il metodo si dichiara **per servizio registrato**, solo da terminale (non è una rotta HTTP):

```bash
yano vault add TOTP_BANCA --kind totp        # seed base32 chiesto di nascosto, cifrato nel vault
yano vault mfa BANCA totp --secret TOTP_BANCA
yano vault mfa BANCA email --host imap.example.com --user me@example.com \
  --from no-reply@example.com --code-pattern '\b(\d{6})\b' --password-stdin
yano vault mfa BANCA sms --sender +390000000000 --code-pattern '\b(\d{6})\b' --key-stdin
yano vault mfa BANCA push --mcp ANDROID_MCP --app com.banca.app --text 'Conferma accesso'
yano vault mfa BANCA --clear                 # toglie il metodo
```

- **TOTP**: codice generato dal broker (RFC 6238) dal seed cifrato; il seed non esce mai.
- **Email**: il broker legge con IMAP+TLS la posta del mittente dichiarato entro `maxAgeSec`; zero o
  più codici distinti e si ferma (`503`/`409`), non sceglie.
- **SMS**: il telefono inoltra l'SMS a `/v1/hooks/sms/{servizio}`, listener **solo tailnet** con firma
  HMAC del gateway (adattatore per `capcom6/android-sms-gateway`); il codice resta in memoria e si usa
  una volta. Sui listener dell'agente quella rotta non esiste (`404`).
- **Push**: la notifica la invia il servizio; il broker la approva via Android MCP solo entro
  l'allowlist `app` + sottostringa di testo. Senza telefono collegato si ferma e chiede.

Se il metodo non è dichiarato o non riesce il login **si ferma** (`422 MFA_REQUIRED`, `424
MFA_UNAVAILABLE`, `403 MFA_APPROVAL_DENIED`, `504 TIMEOUT`). Nessuna funzione crea account o aggira
CAPTCHA/anti-bot. Il registro del broker annota il metodo (`mfa: "sms"`) e l'esito, mai un valore.

### Telefono Android: come si collega

La guida passo passo è [`docs/android-phone.md`](docs/android-phone.md): installazione dell'app,
restrizioni di Android 13+, Tailscale, token in cassaforte, webhook SMS, prova e revoca. In breve — e
questi sono vincoli, non consigli:

- **solo tailnet**: ARC si raggiunge su `http://<IP-Tailscale>:8080/mcp`, con *Binding Address* uguale
a quell'IP letterale; niente tunnel pubblici, niente LAN, niente HTTP in chiaro fuori da WireGuard.
- **solo due tool**: `android_notification_list` e `android_notification_action`. Shell, ADB, root,
USB debugging, intent, file, camera, posizione e gesti restano spenti, e il broker rifiuta qualunque
altro nome **prima** di arrivare al telefono.
- **solo i ruoli autorizzati**: il segreto è `--agent-only`, quindi `yano vault allow dev/backend …`;
un grant al team o un `*` non lo aprono, e `/v1/http` risponde `409` per non aggirare il filtro.
- **token solo in cassaforte**: prompt nascosto o `--password-stdin`, mai in argv, brief, diario o
`team.json`; la vecchia voce LAN in `~/.pi/agent/mcp.json` la togli tu con chi coordina.
- **gateway SMS**: Local Server acceso, Cloud spento, webhook solo HTTPS (`tailscale cert`); col bind
attivo il broker **non parte** se certificato o chiave mancano.
- **la prova sul telefono la fai tu** con chi coordina (§9 della guida). La suite automatica usa solo
upstream finti su `127.0.0.1`: nessun test dichiara «provato sul telefono».

Limiti: l'allowlist non è una sandbox contro chi ha già Accessibilità sul telefono; notifiche e SMS
restano dati sensibili; senza un esito di diniego da ARC 1.13.0 una notifica sparita vale come timeout
(`504`); il certificato del webhook va rinnovato. ARC e gateway SMS sono **programmi esterni**
(GPL-3.0-or-later e Apache-2.0): yano li usa via rete, non ne incorpora codice.

## Cosa può fare l'orchestratore

L'orchestratore resta sul tuo Mac ma **non ha una shell**: parte con `pi-bolt` senza gli strumenti base
(`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `codemode`, `tool_search`), senza estensioni
scoperte da sole, senza skill e senza file di contesto. Restano solo le estensioni scelte da yano
(`extension/yano.ts`, caveman) e un **elenco chiuso di 18 strumenti** passato con `--tools`:

| Strumento | Cosa fa |
|---|---|
| `yano_teams`, `yano_status`, `yano_queue`, `yano_retry`, `yano_create_task`, `yano_close`, `yano_recurring` | team, task e coda |
| `yano_projects` | legge i progetti registrati: `list`, `read` (solo testo), `search` (letterale) |
| `yano_git` | git in sola lettura: `status`, `log`, `diff`, `show` |
| `yano_service` | stato e riavvio di broker, vault, gateway, memory, orchestrator, engine |
| `yano_logs` | ultime righe del container di un team |
| `yano_design` | riferimenti di design: `list`, `brand`, `ref` |
| `yano_team_import` | importa un team o un agente **dopo la conferma** dell'utente |
| `yano_app` | dichiara (o toglie) il comando di avvio della QA visuale quando mancano gli script npm |
| `yano_app_environments` | configura gli ambienti obbligatori di un'app (sviluppo, staging, production) |
| `yano_memory_search` | cerca in tutta Omni Memory (server e IP, servizi, progetti, decisioni), sola lettura |
| `yano_health`, `yano_choice`, `yano_approve` | salute dei servizi, scelte dell'utente, decisioni |

Le letture sul disco sono codice di yano (`src/projects.mjs`, `src/gitread.mjs`), non comandi scelti
dall'agente:

- **perimetro**: si legge solo dentro le cartelle registrate (`~/.yano/projects.json`). Il registro lo
  cambi con un comando, e una cartella si aggiunge da sola quando nasce un task o una voce di coda su
  quel progetto. I percorsi si risolvono con `realpath`: `..` e link simbolici non escono.
- **segreti sempre esclusi**, anche dalla ricerca e da `list`: `.env`, `.env.*`, `*.pem`, `*.key`,
  `*.p12`, `*.pfx`, `*.crt`, `*.cer`, `*.jks`, `*.kdbx`, `*.ppk`, `*.asc`, `*.gpg`, `id_rsa*`,
  `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `.ssh/`, `.gnupg/`, `.aws/`, `.npmrc`, `.netrc`,
  `.git-credentials`, `known_hosts*`, `credentials*`, `secrets*`, `service-account*.json`,
  `*.tfstate` e `.git/`. Di `.git` si legge solo con `yano_git`.
- **git senza codice dalla config del repository**: argv fisso, `--no-pager`, `--no-ext-diff`,
  `--no-textconv`, `core.fsmonitor=false`, `core.hooksPath` vuoto, `GIT_CONFIG_GLOBAL` e
  `GIT_CONFIG_SYSTEM` su `/dev/null`. Nessun hook, pager, driver textconv o programma esterno del
  repository viene eseguito; le righe dei file esclusi non compaiono.
- **argomenti dei task**: `project` e `images` si validano nel motore (orchestratore, CLI e MCP passano
  tutti di lì). Una cartella o un'immagine dentro `~/.yano`, `~/.ssh`, `~/.gnupg`, `~/.aws`,
  `.config/gh` o i portachiavi viene rifiutata (la radice della repo di yano è ammessa come progetto di un
  task, mai come cartella leggibile dall'orchestratore), così come un segreto rinominato
  (`id_rsa.png`, `.env.png`). Le immagini vere (Download, Incolla, `/tmp`) funzionano come prima.

```bash
yano projects                       # cartelle che l'orchestratore può leggere
yano projects add ~/progetti/app    # aggiunge una cartella al perimetro
yano projects rm ~/progetti/app     # la toglie
```

Per le credenziali l'orchestratore non riceve valori da `.env` né la chiave vera di llmProxy: per
l'inferenza usa una password propria sul gateway; gli MCP e i segreti passano solo dal broker, con
l'identità `orchestrator` e **nessun permesso per default**:

```bash
yano vault allow orchestrator github-token   # concede un segreto all'orchestratore
yano vault token orchestrator                # token dell'orchestratore (mostrato una volta)
```

### Limite dichiarato

È una **protezione dell'applicazione, non del sistema operativo**: nessun `sandbox-exec`, nessun
seccomp, nessun container attorno all'orchestratore. Gli strumenti qui sopra non possono leggere
segreti né uscire dai progetti registrati, ma l'orchestratore gira **come il tuo utente**: se un
difetto del codice di yano o un'estensione malevola gli desse un altro strumento, il limite non ci
sarebbe più. Il perimetro è fatto di codice che conosciamo (`src/projects.mjs` e `src/gitread.mjs`) e
di un elenco di strumenti congelato in `--tools`, **identico su macOS, Linux e Windows**. In cambio:
nessuna dipendenza da ioctl del tty o da API deprecate del sistema, e la stessa protezione sui tre
sistemi.

Per tutto ciò che gli strumenti non coprono (riparare un server, scrivere codice, sistemare un
servizio rotto in modo strano) l'orchestratore passa il lavoro a un team in container: è il percorso
normale, non un ripiego.

## Come lavora

1. **Intesa comune.** L'orchestratore guarda il progetto, chiede solo ciò che non può scoprire, ti ripete cosa ha capito con le assunzioni, e crea il task solo dopo il tuo ok esplicito. È l'unico momento di domande.
2. **Autonomia.** Ogni task ha il suo worktree git (`<progetto>/.yano/worktrees/tN`, branch `yano/tN`) e le sue tab Herdr. Più task procedono insieme.
3. **Prima si pianifica, poi in parallelo.** Nel team dev:

   ```
   piano e contratto API (backend) → controllo del piano (CTO)
     ├─ backend in TDD ─────────→ review
     └─ frontend sul contratto ─→ review
   → QA visuale e scansione (motore)
     ├─ test end-to-end (QA) ────────┐
     └─ revisione di sicurezza ──────┤ in parallelo, porte diverse, stesso commit
   → merge (solo se passano entrambi)
   (i difetti di tutti e due tornano al responsabile in un solo giro)
   ```

   La revisione di sicurezza usa un modello diverso da chi ha scritto il codice. Il CTO può approvare di saltarla solo per modifiche piccole che non toccano accessi, dati, input, rete, dipendenze o segreti. È la lettura di un agente con `npm audit`: non sostituisce un'analisi di sicurezza professionale.

   QA e revisione di sicurezza girano **insieme** sullo stesso commit, su porte diverse (3100 e 3101),
   senza modificare i file. Se uno boccia, il merge non parte e i difetti di tutti e due tornano allo
   sviluppatore in un solo giro; dopo la correzione i controlli si rifanno con le regole di sempre.
   Security resta saltabile dal piano come prima.

   Le prove pesanti girano **una alla volta** in tutto il motore: suite completa (compresa la baseline
   del preflight), suite/browser di stability/parity e QA visuale condividono un solo turno, il resto
   del lavoro dei task resta parallelo. Chi aspetta il turno lo vede nel diario come
   `in attesa del turno: <prova>`, e quel tempo non entra nella durata del passo né nei timeout. Un
   lock lasciato da un motore morto si recupera da solo; nessun test viene saltato per la contesa.

   La review classifica ogni rilievo in `yano_submit` (`findings: [{text, blocking}]`): **bloccante** solo per un difetto riprodotto, una falla di sicurezza, una perdita di dati o un criterio di accettazione mancato; il resto è un **ritocco** che non rimanda indietro il passo e l'autore applica al primo giro successivo. Il motore lo rende coercibile: un bloccante non si approva, soli ritocchi non si bocciano. QA, gate, scansioni e revisione di sicurezza non cambiano.

4. **Merge automatico** nel branch del progetto. I commit che scrive yano (passi e merge) sono firmati con l'identità git **della repo del progetto**: `user.name`/`user.email` come li risolve git, con la config locale che vince sulla globale. Se nel progetto non c'è nessuna identità yano firma `yano <yano@localhost>` invece di fermarsi. La cartella dei documenti che crea lui resta `yano`. File non committati, conflitti o progetto andato avanti vengono gestiti e ricontrollati. Yano non fa push né deploy se non sono nel brief.
5. **Verifica dell'utente.** Dopo il merge il task passa a **da verificare**: gli agenti restano aperti e ti arriva l'avviso con cosa controllare. Si chiude solo col tuo `yano ok`; `yano resume` riesuma un agente o il team (vedi «Verifica: il task resta aperto finché non dai l'ok»).
6. **Quando si ferma.** Solo per decisioni importanti (rischio di perdere dati, azioni irreversibili o verso l'esterno, spese, credenziali mancanti, requisiti in contraddizione) o per un blocco che non riesce a risolvere.

Il motore sorveglia broker, modelli, CLI, MCP, skill ed estensioni; riavvia gli agenti spariti, richiama quelli fermi e, se serve, chiama l'advisor.

## Verifica: il task resta aperto finché non dai l'ok

Dopo il merge il task non è chiuso: passa a **da verificare**. Gli agenti restano aperti (tab Herdr e
worktree intatti), il lavoro è già nel branch del progetto, e ti arriva un avviso con **cosa
controllare**: titolo e id, branch e commit del merge, la prima riga dei rapporti di QA visuale, QA e
sicurezza, i file dichiarati nel piano, il percorso del diario e i due comandi. Il testo lo compone il
motore, senza LLM.

- Il task da verificare **non tiene posto**: la coda va avanti, anche con un altro task sullo stesso
  progetto, e le voci che aspettavano lui partono.
- **`yano ok t12`** (o `ok t12` in Telegram) conferma: il task diventa `done`, le tab si chiudono, il
  worktree si rimuove, il branch `yano/t12` resta come sempre. Ripetere l'ok su un task già confermato
  è un errore, non un silenzio.
- **`yano resume t12 "cosa cambiare"`** riesuma tutto il team; `yano resume t12 backend "solo il fix"`
  un agente solo. Funziona anche su un task già confermato e chiuso. `yano no t12 "cosa cambiare"` è
  lo stesso: un rifiuto con nota **è** una ripresa.
- La ripresa rifà il worktree dal branch del task riunito con il progetto aggiornato, riapre i passi
  chiesti (la tua nota finisce nel brief) e **ripassa da review, QA visuale, QA, scansione, sicurezza e
  merge**, anche quando riesumi un solo agente. Gli altri agenti non si accendono per niente: tornano
  quando arriva il loro incarico. Le sessioni pi sono le stesse: l'agente ritrova la sua conversazione e
  il lavoro resta nel branch.
- **Senza risposta per 24 ore** tab e processi si sospendono (`YANO_REVIEW_HOURS` per le prove), ma il
  worktree e le sessioni restano e il task **non** è approvato: lo trovi ancora in `yano status`. Da lì
  `yano ok` e `yano resume` funzionano come prima.
- **Nessun agente può confermare al posto tuo**: `ok` e `resume` non sono in `TEAM_OPS` e non esistono
  come strumento dell'estensione né MCP. Restano solo il tuo terminale e la chat Telegram configurata.
- Una ripresa rispetta **un task per progetto**: se un altro task sta girando lì, l'errore dice quale.
- Da Telegram: `ok`, `ok t12`, `no t12 <nota>`, `resume t12 [ruolo] <nota>`. Un messaggio senza id vale
  se c'è un solo task da verificare. Ogni altro messaggio va all'orchestratore come prima.

### Limiti dichiarati

- L'avviso di verifica arriva **anche** se sei al Mac: è una tua richiesta esplicita, quindi non passa
  dal filtro «sei assente» degli altri avvisi.
- Le sessioni sopravvivono alla sospensione perché restano nella HOME dell'agente
  (`$TMPDIR/yano-agenti/<task>` sul Mac, il volume del container altrove): cancellando quella cartella o
  il tmp di sistema le perdi. Il worktree resta nel progetto.
- In Telegram un ruolo si riconosce solo se è `backend` o `frontend`; ogni altra parola dopo l'id è
  l'inizio della nota (`resume t12 tester x` è una nota). Da terminale un ruolo sconosciuto dà errore.
- Su un task già unito il branch `yano/<id>` è dentro la base: il «worktree nuovo dal principale
  aggiornato» è un fast-forward, e il nuovo lavoro passa dal merge normale (revisione completa, nessuna
  scorciatoia).

## I team

| Team | Cosa fa | Dove gira |
|---|---|---|
| `dev` | sviluppo web: piano, backend (TDD), frontend, review, QA nel browser, revisione di sicurezza | container |
| `team-and-agent-builder` | fa ricerca e crea un team intero o un singolo agente da aggiungere a un team, in un file installabile | container |

Nella repo restano solo i team indispensabili (`dev`, `team-and-agent-builder`) più orchestratore,
advisor e immagini base. Gli altri si installano **fuori dalla repo**, in `~/yano-work/teams` (o
`$YANO_WORK/teams`): si importano con `--outside` e si usano come quelli della repo. `yano team`
stampa la provenienza (`repo` oppure `~/yano-work/teams`); a parità di nome vince la repo, e
`team-builder` resta come alias di `team-and-agent-builder`.

I team `onDemand` si accendono al primo task. Ogni team è una cartella autonoma (ruoli, prompt,
skill, playbook), dentro o fuori dalla repo.

Il workspace Herdr di ogni team residente (gli altri) resta sempre aperto: `yano up` lo crea se
manca e ci tiene una tab `in attesa` nella home, che la chiusura delle tab dei task non tocca. Se riavvii Herdr
o yano, il motore lo ricrea al primo giro (o lo riprende, se Herdr l'ha tenuto con un id nuovo). Il
motore tocca solo i workspace registrati in `~/.yano/workspaces.json`: un workspace con il nome di un
team ma non registrato è tuo, e non viene rinominato, chiuso o riempito di tab — per quel team nessun
agente apre tab. Limite dichiarato: quando l'etichetta è registrata, un workspace con quel nome torna
nostro anche dopo un riavvio di Herdr, quindi non chiamare `sviluppo` un workspace personale. I team
`onDemand` restano come prima: il workspace nasce col primo task.

### Remediation

Il team `remediation` non è più nella repo: il pacchetto importabile è in
`consegne/remediation.yano-team.json`.

```bash
yano team import consegne/remediation.yano-team.json --outside --yes
```

Scrivi il problema all'orchestratore (chat o Telegram), oppure fallo mandare da un altro sistema via MCP:

> «Su web1 il sito risponde 502 da stamattina. Rimettilo in piedi.»

Flusso: diagnosi senza modifiche → controllo della diagnosi → riparazione → controllo → verifica che il sintomo sia sparito → rapporto in `~/yano-work/remediation/consegne/`.

- Entra **solo nei server registrati** nel gestore segreti, con lo strumento `yano_ssh` (li elenca
  `yano_servers`): il comando passa dal broker, che applica i permessi del team. Nel container non
  c'è nessuna chiave ssh e nessun accesso a `~/.ssh`.
- Riavvii, pacchetti, configurazioni e firewall li fa da solo, **ma** i comandi rischiosi
  (perdita di dati, ssh, firewall, rete, utenti e chiavi, riavvio, stop di ssh/Tailscale, script
  non analizzabili) chiedono la tua conferma: vedi [Gestore segreti](#gestore-segreti).
- Ogni comando eseguito finisce nel registro del broker e nel diario del task.

**L'elenco dei comandi pericolosi non è una sandbox.** Protegge dagli errori, non da un comando
innocuo che ne compone uno pericoloso per altre vie (un file di script già sul server, un `make`,
un alias di root), e non da un agente che decide di aggirarlo: la garanzia vera è che chiavi e
password non sono nel container. Per la rete il broker ascolta solo su `127.0.0.1`: con Docker
Desktop il container lo raggiunge via `host.docker.internal`, su Linux serve una rete Docker che
arrivi al loopback dell'host, altrimenti lo strumento resta spento con un errore esplicito. Tieni i
backup.

## Contesto e costi

Un agente che lavora per ore accumula contesto e lo ripaga a ogni richiesta. Yano tiene il contesto
corto, così le inferenze costano meno e restano centrate sul passo in corso.

**Soglia di compattazione a 120k token**, uguale per tutti i modelli anche quando la finestra è molto
più grande (con un modello da 1M il default di pi compatterebbe solo a 900k). Si scrive nelle
impostazioni degli agenti, nel container (`/home/node/yano-agent`) e sul Mac (`~/.yano/agent`,
`~/.yano/agent-orchestrator`):

```json
"compaction": {
  "enabled": true,
  "keepRecentTokens": 20000,
  "summaryMaxTokens": 8000,
  "modelOverrides": { "llmproxy/<modello>": { "reserveTokens": 880000 } }
}
```

La soglia si cambia con `YANO_CONTEXT_TOKENS` (default `120000`; un valore senza senso torna al
default). I modelli con finestra piccola (128k) non hanno override: restano sul default di pi
(111616), che è già sotto la soglia.

**Una sessione pi per passo.** Ogni agente lavora nella sessione `yano-<task>-<ruolo>-<passo>`: passo
nuovo, sessione nuova (e contesto vuoto); giri di correzione dello stesso passo e riavvii dell'agente
restano nella stessa sessione, quindi il lavoro fatto non si perde. Cambiando passo, la tab
dell'agente si riapre con la sessione del passo nuovo.

**Il riepilogo di compattazione lo scrive yano, non il modello.** Quando il contesto arriva alla
soglia, pi chiede un riepilogo: l'estensione di yano lo costruisce in codice dai fatti — brief del
task, passo e giro, difetti aperti, file toccati nel worktree (da `git status`), ultime azioni — più
il riepilogo precedente. Nessuna inferenza in più, e passa dal redattore: nel riepilogo non finiscono
password né token. Quello che si perde è la narrazione della conversazione: i messaggi recenti
restano, il brief resta, i file sono nel worktree.

**Cache dei prompt.** Ogni richiesta di inferenza degli agenti porta l'header
`x-opencode-session` con la sessione pi del passo (`yano-<task>-<ruolo>-<passo>`): llmProxy lo inoltra
e il provider ritrova il prefisso in cache. Senza header llmProxy ne inventa uno per richiesta
(`llmproxy-<requestId>`) e la cache non può funzionare — era il difetto vero, non il provider.
L'header lo mette l'estensione di yano nell'hook `before_provider_headers`, quindi vale identico su
host e in container, orchestratore e membri dei team. Il gateway ammette solo un valore che passa
`cacheSessionId` (`lettere`, cifre, `.`, `_`, `-`; massimo 128 caratteri): se non è conforme lo
omette e la richiesta prosegue; nessun altro header del client viene inoltrato. L'advisor gira con
`--no-session --no-extensions`: carica solo `extension/cache-session.ts` (`-e`) e prende il valore da
`YANO_CACHE_SESSION=yano-advisor`, che imposta `src/advisor.mjs`.

Il diario dice quanti token sono stati riletti dalla cache (`Da cache`). In
questo ambiente la cache **non è misurabile**: qui non ci sono né `~/.pi/agent/models.json` né
llmProxy raggiungibile, quindi non è stato possibile verificare se il provider la usi o non la
riporti. Per misurarla sulla tua macchina:

```bash
yano context              # soglia effettiva per ogni modello, sessioni, esito dell'ultima prova
yano context --probe      # due richieste minime a llmProxy: stampa solo numeri, mai chiavi
```

La prova manda `x-opencode-session: yano-probe` su entrambe le richieste (stessa sessione: è la
condizione perché la cache possa essere riletta) e accetta le tre forme di uso: `cache_read_input_tokens`,
`prompt_tokens_details.cached_tokens` e `input_tokens_details.cached_tokens`.
Se la seconda richiesta rilegge dalla cache, il `Da cache` del diario salirà e non c'è altro da fare.
Se resta `0`, yano non tocca la configurazione
di llmProxy, quindi va chiesto a monte — abilitare il prompt caching del provider e lasciar passare
`cache_read_input_tokens` / `prompt_tokens_details.cached_tokens` nella risposta. Finché non lo fa,
lo `0` nel diario è un dato vero, non un errore di yano.


Limiti dichiarati: il riepilogo è più asciutto di uno scritto dal modello; un singolo risultato di
strumento enorme può far compattare un po' prima della soglia; il riavvio della tab al cambio di
passo costa un avvio di processo per agente.

Verificato davvero, in questo task: pi-bolt con un provider finto e una soglia bassa ha compattato e
il riepilogo scritto dall'estensione è arrivato nella sessione (`fromHook: true`) con brief, difetti
aperti e file del worktree, e con i token finti sostituiti da `***`. Con un altro provider finto su
`127.0.0.1:3250` si è visto che l'header `x-opencode-session` arriva con la sessione del passo sia
dall'estensione vera sia da quella dell'advisor, e che il valore di `--session-id` arriva intatto in
`getSessionId()`. La cache vera, con le chiavi di questo Mac, resta non misurata qui.

## Comandi appesi: timeout e watchdog

Un comando che non finisce non deve fermare un task. Il tool `bash` di pi non ha un timeout proprio:
un test con un server rimasto aperto ha tenuto occupato un agente per 40 minuti, e il watchdog — che lo
vedeva "al lavoro" — ha solo chiesto consulenze inutili all'advisor.

Adesso yano mette un tetto, dal codice (nessun prompt da riscrivere):

```
limiteBash = YANO_BASH_TIMEOUT_MS / 1000                   default 600 (10 min)
limiteTest = YANO_TEST_TIMEOUT_MS / 1000                   default 180 (3 min)
limite     = comandoDiTest ? min(limiteTest, limiteBash) : limiteBash
input.timeout = min(quello chiesto dall'agente, limite + 60)     // 12 min: rete di sicurezza di pi
```

I comandi che lanciano test (`node --test`, `npm test`, `npm run test[:*]`, `vitest`, `jest`,
`playwright test`, `pytest`, `cargo test`, `go test`) hanno un limite più breve: se sono sani
finiscono in secondi, se non chiudono il processo non devono pesare 10 minuti. La classificazione
guarda i primi token di ogni segmento (`&&`, `||`, `;`, `|`), non il testo: un `git log` che cita
«npm test» resta al limite lungo.

Un timeout più basso chiesto dall'agente si rispetta: il limite è un tetto, non un minimo. Quando un
comando arriva al limite, l'estensione chiude **tutto l'albero dei processi** (SIGTERM, poi SIGKILL
dopo 3 secondi ai superstiti, gruppo di processi compreso) e il risultato diventa un errore che
l'agente legge, in coda all'output già prodotto:

```
Comando interrotto dopo 10 min (limite YANO_BASH_TIMEOUT_MS): processo e figli chiusi.
Rilanciarlo in background o a pezzi; per un server usare un timeout esplicito.
```

Per un comando di test il messaggio porta il limite vero e la variabile giusta («dopo 3 min (limite
`YANO_TEST_TIMEOUT_MS`)»); se il segmento è un `node --test` senza `--test-force-exit` aggiunge cosa
fare: rilanciare con `--test-force-exit` (e `--test-timeout=60000`).

**Quando l'advisor viene consultato.** Il motore lo chiama di rado, e solo per il tempo di lavoro
vero del passo:

- **tempo del passo**: una volta sola, quando il passo è al lavoro da **più del doppio** del suo
  `limitMin`. Conta solo il lavoro vero dell'agente: non l'attesa con l'agente fermo, non il task in
  attesa dell'utente (credenziali, comandi), non la suite o la scansione eseguite dal motore, non un
  riavvio. Ogni pausa azzera il cronometro: alla ripresa si riparte da zero, non si somma.
- **tempo del task**: **mai**. `taskLimitMin` resta un campo dei playbook, ma non chiama più l'advisor:
  un task lungo si vede nel diario e nel rapporto dell'analista, non in una consulenza.
- **stallo del watchdog** (dopo l'ultimo richiamo) e **dopo due bocciature**: come prima.
- **richiesta dell'agente** (`yano_advisor`): come prima.

I limiti sono stati alzati dove la durata vera li superava: `backend` 30 min, `security` 25 (gli altri
fermi: `plan` 10, `frontend` 20, `visual` 10, `qa` 15, `scan` 5).

Una consulenza fallita (429, 402, rete) **non ferma l'agente**: prosegue da solo, la fallita non
consuma il tetto `2` per passo / `5` per task, e il motore non ne richiede un'altra verso lo stesso
errore entro **10 minuti** (poi ritenta una volta). Il fallimento di una consulenza chiesta dall'agente
o di una di stallo non riabilita quella per il tempo del passo — che dura «una volta sola»; una
temporale fallita invece si può rifare dopo il cooldown.

**Il watchdog interviene prima dell'advisor.** Il battito dell'agente ora dice anche quale comando è
in corso e da quando (`toolSince`, `toolName`, `toolCallId`). Se il comando è appeso (nessuna attività
nella sessione da quando è partito) il motore manda `unstick`: il comando viene chiuso e l'agente
riceve la spiegazione. Finché il comando è appeso **non parte nessuna consulenza**: prima si toglie
di mezzo il comando, poi semmai si chiede aiuto. Se l'agente non reagisce, dopo la grazia si riavvia,
e se i riavvii sono finiti il passo si blocca con la diagnosi.

**A fine passo non resta niente in esecuzione.** L'estensione chiude i processi lasciati aperti
(anche server avviati in background) quando: la consegna `yano_submit` è accettata, arriva un nuovo
incarico, arriva `cancel`, l'agente si chiude. Il motore fa lo stesso dall'esterno — cercando i
processi con `YANO_AGENT` **esattamente** uguale all'id dell'agente, mai per nome comando — prima di
riaprire una tab e quando chiude un task: i discendenti di un `pi` morto, altrimenti, resterebbero
orfani.

| Variabile | Default | Effetto |
|---|---|---|
| `YANO_BASH_TIMEOUT_MS` | `600000` | tetto di un comando `bash`; il motore la passa agli agenti |
| `YANO_TEST_TIMEOUT_MS` | `180000` | tetto di un comando che lancia test (mai oltre `YANO_BASH_TIMEOUT_MS`); il motore la passa agli agenti |
| `YANO_WATCH_TOOL_STUCK_MS` | `YANO_BASH_TIMEOUT_MS + 120000` | quando un comando è considerato appeso |
| `YANO_WATCH_UNSTICK_GRACE_MS` | `120000` | attesa fra `unstick` e riavvio dell'agente |
| `YANO_WATCH_MAX_UNSTICKS` | `1` | `unstick` concessi per lo stesso comando |

Limiti dichiarati: la pulizia lato motore guarda solo l'host (fuori dai container: dentro vale quella
dell'estensione); un discendente già ri-parentato a `init` con un `YANO_AGENT` diverso non viene
riconosciuto; se `/proc` e `ps` non sono leggibili la pulizia si salta (e resta nel log) invece di
ripiegare su un pattern largo. Su macOS l'ambiente si legge con una sola `ps eww` e si riconosce solo
la coda di `NAME=valore` della riga: un processo con valori contenenti spazi non viene riconosciuto
(meglio non uccidere che uccidere il processo sbagliato). Un comando che produce output regolarmente
resta "attività": il tetto di tempo lo chiude comunque, l'`unstick` no.

Verificato davvero: un albero con un server in ascolto su `127.0.0.1:3230` e un figlio viene chiuso
del tutto mentre il processo che l'ha lanciato resta vivo; `reap` non lascia pid superstiti; con un
incarico oltre il limite del passo **e** un comando appeso arriva `unstick` e nessuna consulenza,
e la consulenza torna al giro dopo.

## Attese: chi le chiude e quando

Ogni attesa ha un tipo, chi la risolve, un evento che la chiude e una scadenza.

| Attesa | Cosa si ferma | Chi la chiude | Se nessuno risponde |
|---|---|---|---|
| Comando da autorizzare | solo quel comando: il task va avanti | tu: `yano approve <task> [r2]` | scade quando il passo è consegnato o il task finisce |
| Domanda del team | il passo che la fa | tu, con una risposta | promemoria dopo 1 ora; nessuna ripresa automatica |
| Accesso a un server | il passo | tu: codice su Telegram, o `yano vault allow` | promemoria dopo 1 ora; riparte da solo appena concesso |
| Credenziale | il passo | `yano server check` / `yano env set` | come sopra |
| Guasto che può passare (modello, rete, limiti) | il passo | il motore | 10 min orchestratore, 20 e 50 ripresa, 80 decide l'orchestratore, 150 decidi tu |
| Permessi, immagine, doppioni nel container | il passo | il motore li ripara (2 tentativi) | poi la riga sopra |

- Il conto è per passo e per causa: una ripresa che si ri-blocca per lo stesso motivo non lo azzera.
- Più comandi possono aspettare insieme (al massimo 5): con più di uno serve il numero (`r1`, `r2`…).
- La sola lettura non chiede mai conferma (`src/readonly.mjs`). Nel container un comando che non si può analizzare passa se non distrugge niente, altrimenti viene rifiutato subito con un'alternativa.

### Concedere un server da Telegram
Quando un agente cerca un server che il team non può usare (o il brief ne nomina uno), ti arriva un messaggio con un codice. Rispondi `ACCESSO 123456`, e nient'altro: il codice lo genera e lo controlla il motore, nessun modello lo vede. Vale una volta, 24 ore; dopo 5 codici sbagliati decadono tutti. Il permesso va ai ruoli del task, per quel server. Una production di un'app si concede solo dal terminale. Chi può scrivere dal tuo Telegram può usare il codice: per togliere un permesso, `yano vault deny <team>/<agente> <server>`.

### Lavori lunghi
Suite, scansioni, QA visuale, creazione dei container e aggiornamento del motore girano fuori dalla corsia (`src/lane.mjs`): gli altri task, le risposte e gli sblocchi non aspettano più. Le operazioni sullo stesso task restano in ordine.

## Container inattivi
Il container di un team senza task aperti si ferma dopo 15 minuti (`YANO_BOX_IDLE_MIN`, 0 = mai) e si riaccende da solo al primo comando. Volumi e configurazione restano. Un task in verifica con un'app da provare tiene il container acceso.

## Celeris: decisioni veloci

Celeris (`celeris-1.1-decision`) risponde a domande sì/no o a scelta in decine di millisecondi. Il
motore lo usa solo dove può **misurabilmente** risparmiare tempo o token, e solo dopo averlo misurato.

```bash
yano env set CELERIS_API_KEY      # solo motore: non arriva a team, container, incarichi, diari, log
yano celeris                     # chiave, progetto, modalità, usi accesi/spenti, spesa di oggi
yano celeris report --giorni 30  # casi, accuratezza, Brier, ECE, p50/p95, token, costo, risparmio
yano celeris on advisor          # accende un uso: solo se il rapporto lo promuove
yano celeris on toolout --force  # lo accende lo stesso, ma resta scritto nel registro
yano celeris off toolout         # spegne subito
yano celeris allow ~/altro-repo  # abilita un progetto diverso da yano, uno alla volta
yano celeris eval toolout campioni.jsonl   # misura un uso su campioni con etichette vere ({"state", "label", "source"})
yano celeris clear               # azzera il registro del giorno
```

**Prima di accendere**: nella console di Celeris (`console.celeris.ai`) attiva l'opt-out dalla
conservazione dei campioni di prompt (Organization). La politica di Celeris conserva metadati,
record di fatturazione e campioni di prompt/risposte per diagnosi e miglioramento, salvati dopo la
rimozione dei dati personali che il servizio rileva. Per questo: solo dati finti o pubblici del
repository di yano, e nessun altro progetto finché non lo abiliti con `yano celeris allow`.

**Costi**: `docs.celeris.ai/pricing` dice 0,004 USD per milione di token in ingresso, uscita
gratuita; altre fonti dicono 0,04. Il prezzo in vigore è scritto in **ogni riga** del registro
(`~/.yano/celeris.jsonl`, 0600). Dopo le prime chiamate vere confronta la spesa in
`console.celeris.ai/settings/billing`: se è 0,04 aggiorna solo `price.usdPerMillionInputTokens` in
`~/.yano/celeris.json`. Il tetto giornaliero è `caps` (2000 chiamate, 2 milioni di token in
ingresso, 0,05 USD) e si azzera da solo.

**Come funziona**: tutti gli usi partono **in ombra** — decide il motore come sempre, il registro
dice cosa avrebbe deciso Celeris. Dopo aver raccolto i casi veri etichettati, un uso si accende solo
sopra la soglia fissata prima (precisione/richiamo o accuratezza, numero minimo di casi):
`advisor` e `route` ≥ 0,85 precisione e ≥ 0,50 richiamo su 30 casi; `watchdog` ≥ 0,90 accuratezza su
50 osservazioni; `toolout` ≥ 0,90 precisione su 200 righe; `triage` ≥ 0,80 accuratezza su 40 casi.
Se nessuno la supera resta tutto spento, con i numeri nel rapporto.

**Mai** per approvare o saltare controlli: review, gate, QA visuale, scansioni, sicurezza e
conferme dell'utente non usano Celeris (nessuno di quei moduli lo importa). Se manca la chiave, il
servizio non risponde, la risposta è ambigua, la probabilità è sotto soglia o il tetto è finito, il
motore fa esattamente quello di oggi e il registro scrive il motivo (`no_key`, `project_off`,
`cap`, `bad_request`, `auth`, `no_credit`, `rate_limit`, `unavailable`, `wrong_model`,
`below_threshold`, `too_big`). Timeout 1200 ms, un tentativo, mai un blocco del motore.

`toolout` non ha un'etichetta automatica: il regex delle righe d'errore è proprio ciò che va misurato, quindi la verità viene da campioni etichettati a mano (`yano celeris eval toolout …`). Finché non ce ne sono 200 resta spento con `n/200, uso spento`.

Prima dell'invio il testo passa da un oscuramento (segreti noti, email, `@utente`, percorsi di
casa, numeri lunghi, IP privati, query negli URL) e nel registro non entra mai: solo un `sha256`
corto, la lunghezza e quante sostituzioni. Il rapporto e le formule stanno in
[`docs/celeris-report.md`](docs/celeris-report.md).

## Risultati dei comandi lunghi

Un `bash` che stampa mille righe di log si porta via il contesto dell'agente. Per il solo tool `bash`
l'estensione riduce il risultato (logica in `src/toolout.mjs`, l'estensione è solo l'adattatore):

```
soglia    = 6000 caratteri oppure 150 righe     sotto: risultato intatto
riuscito  = nessun errore e codice di uscita 0/assente  → testa (5 righe) + coda (40) + riepilogo
fallito   = errore o codice di uscita diverso da 0      → righe d'errore (max 200) + coda (40)
integrale = <worktree>/.yano/tool-output/<istante>-<toolCallId>.log     (0600, fuori dai commit)
```

Nel file integrale **i segreti non entrano**: il valore di una variabile d'ambiente che sembra un
segreto (`TOKEN`, `PASSWORD`, `SECRET`, `API_KEY`, …) viene sostituito da `<redacted: NOME>`, in
qualunque punto dell'output (anche dentro una richiesta `curl`). Un `env` o un dump di configurazione
resta così leggibile senza consegnare le credenziali a un file su disco.

Il testo che arriva al modello comincia con una riga di riepilogo (righe e byte totali, esito, quante
righe sono state tenute, percorso del file); `details` del risultato non viene toccato, quindi la TUI
continua a mostrare l'output integrale. L'esito è dato solo da `isError` e dal codice di uscita, mai
da euristiche sul testo; le righe da tenere in caso di errore sì, sono un'euristica: se un errore ha
una forma inusuale oltre la coda, si legge nel file indicato. Il file vive nel worktree ma è escluso
dai commit: `.yano/` viene aggiunto a `<git rev-parse --git-path info/exclude>`, che in un worktree
sta nel gitdir, non in `.git`. In una cartella non versionata il file non si scrive e il riepilogo lo
dice. Il nome del file nasce dal `toolCallId` (dato non fidato): caratteri ammessi solo
`A-Za-z0-9._-`, niente `..`, massimo 60 caratteri, percorso costruito con `path.join`, così non si
scrive mai fuori da `.yano/tool-output/`. Gli altri strumenti (`read`, `grep`, `find`, `edit`,
`write`, MCP) non vengono ridotti.

## Diario dei task

In ogni progetto: **`.yano/logs/`** (resta sul tuo computer, non entra nei commit), con `INDEX.md` e un file per task:

- richiesta e chi l'ha fatta, esito, durata;
- cronologia: chi (ruolo e modello), cosa, quando, in quanto tempo;
- strumenti usati, comandi eseguiti, file toccati, errori incontrati;
- problemi rilevati e **come sono stati corretti**; autorizzazioni; consulenze dell'advisor;
- **ritocchi (non bloccanti)**: i rilievi della review che non hanno rimandato indietro il passo;
- **per ogni passo**: giri, consegne, bocciature e tempo davvero speso sul passo (attese e blocchi esclusi);
- **consumo per passo**: inferenze, token in ingresso, in uscita, letti da cache, contesto massimo,
  compattazioni (e il totale del task).

Un ritocco su un passo che non torna mai a lavorare (tipicamente il piano approvato dal CTO) resta
solo nell'elenco: non esiste un giro in cui applicarlo.

Password, token e chiavi riconoscibili vengono oscurati.

```bash
yano log ~/Development/mio-progetto     # indice
yano log t7                             # un task
```

Per i team che producono documenti il progetto è `~/yano-work/<team>`.

## Coda dei task

Quando un task è già in corso e ne vuoi altri, mettili in coda: partono da soli appena si libera un posto.

```bash
yano queue add ~/Development/mio-progetto "le note non si salvano" "correggi e aggiungi la spunta" dev feature
yano queue add ~/Development/sito "restyling" "" dev feature --needs-user   # parte solo con yano queue start
yano queue add ~/Development/sito "export csv" "" dev --after q1            # dopo che q1 è unito
yano queue list
yano queue list --all       # anche le voci concluse
yano queue max 3            # quanti task alla volta (1-32, default 8; scorciatoia di maxParallelGlobal)
yano queue remove q2
yano queue start q3         # rilascia una voce che aspetta te
```

- Al massimo `max` task alla volta (default limits 8; `queue max` è scorciatoia di `maxParallelGlobal`, scala 1-32) e **uno per progetto**, salvo `--parallel` sulla voce:
  chiederlo esplicitamente è l'unico modo per avere due task sullo stesso progetto.
- Un task finito o bloccato libera subito il posto. Un task bloccato o con una domanda aperta **non**
  viene rilanciato da solo e **non** ferma le altre voci: ricevi un avviso per ogni voce fermata. Il
  fermo però **non è definitivo**: quando riprendi il task (`yano retry`) o lo unisci, la voce torna
  `started` o `done` da sola e ti arriva un avviso di ripresa (`recoverable: true` in `queue.json`).
- `--needs-user` lascia la voce in attesa finché non fai `yano queue start <id>`; `--after q1` la fa
  partire solo quando q1 è unito. Se una dipendenza si ferma, anche la voce si ferma, ma riparte da
  sola appena la dipendenza riprende, e si sblocca quando è unita. Restano ferme per sempre solo le
  voci annullate o tolte con `yano queue remove`.
- `yano queue list` mostra solo quello che non è concluso (in corso, in attesa, trattenute, ferme) e in
  fondo la riga `N concluse: yano queue list --all`; `yano queue list --all` (o `yano queue --all`)
  mostra tutto, concluse comprese, senza quella riga. Ogni riga comincia con id, stato e titolo, poi
  percorso, team/playbook, task id e il dettaglio dell'attesa. La stampa non cambia `queue.json`.
- Lo stato sta in `~/.yano/queue.json`, leggibile solo da te. Riavviare il motore non perde voci e non
  ne avvia due volte: un id di task riservato senza task viene ritentato con lo stesso id.
- La coda non è raggiungibile dai team in container: la comandi solo tu.
- Una voce il cui task è **da verificare** è conclusa per la coda (libera posto, progetto e dipendenze): il task resta in `yano status` finché non dai `yano ok`.
- **L'orchestratore la vede e la segue**: ha lo strumento `yano_queue` (`list`, `add`, `start`, `remove`),
  quindi puoi chiederglielo anche a parole, in chat o da Telegram. Mette una voce in coda quando glielo
  chiedi o quando c'è già un task in corso sullo stesso progetto (senza creare un secondo task); `start`
  e `remove` li usa **solo** se glielo chiedi esplicitamente. A "a che punto siamo" risponde con i task
  in corso e la coda, con il motivo di ogni attesa.
- **Avviso di motore fermo**: se non gira niente, nessuna voce è avviabile e almeno una aspetta te,
  ricevi **un** avviso (Telegram se sei via, avviso locale, più l'orchestratore) con il comando da
  lanciare (`yano queue start q1; yano queue start q2`). Non si ripete a ogni giro né a ogni riavvio del
  motore; arriva aggiornato quando la coda cambia. Se restano solo voci ferme per un guasto, vale
  l'avviso per voce (`queue_stopped`) di cui sopra.
- Se c'è un **aggiornamento del motore in sospeso** (vedi sotto) la coda non avvia niente: le voci
  restano `pending` e partono quando il motore gira sul codice nuovo. `yano queue list` lo dice.
- **Un guasto d'ambiente non è un guasto della voce**: se un controllo prima del lancio è rosso
  (llmProxy giù, broker del team o container non preparato, credenziale mancante, modello di un
  ruolo sparito, team da correggere) le voci **restano in attesa**, la coda smette di lanciare e ti arriva **un** avviso
  (Telegram e orchestratore) con l'errore completo, non solo la prima riga. Riprova da sola quando il
  controllo torna ok: non serve rifare `yano queue add`. `yano queue list` mostra la coda ferma e il
  motivo intero (`blocked` in `~/.yano/queue.json`). Restano `stopped` solo gli errori della voce:
  progetto non git, percorso o id sbagliato, doppione, immagine mancante, `design.url` non valida.

### Task in parallelo quando non toccano gli stessi file

Il motore può tenere due task sullo stesso progetto insieme, ma **solo** se non scrivono gli stessi
file. La decisione è sua, deterministica, e non costa token.

- Il passo di piano dichiara in `yano_submit` (campo `paths`) i file e le cartelle che il task toccherà,
  compresi i condivisi: `package.json` e lockfile, schema e migrazioni del database,
  `docs/api-contract.md`, rotte, configurazione. Percorsi relativi al progetto; una cartella finisce
  con `/` e copre tutto ciò che sta sotto (`src/new/`). Massimo 200 voci. **Senza la dichiarazione il
  piano non si chiude**: è la sola cosa che il motore chiede in più.
- I piani partono sempre, anche insieme sullo stesso progetto. Lo **sviluppo** parte solo dopo il
  confronto: il task partito dopo resta **fermo** se un task precedente non ha ancora dichiarato i
  file o se gli insiemi si sovrappongono. Non perde niente: il ramo e i commit restano, e riparte dallo
  stesso passo (stesso giro di correzioni) appena il fermo sparisce.
- A ogni giro il motore guarda anche il **diff** del task: un file toccato ma non dichiarato conta come
  gli altri. Se si sovrappone a un task precedente, il task partito dopo si ferma.
- `yano queue list` dice perché una voce aspetta: `fermo: sovrapposizione con t1 (src/queue.mjs)`,
  `fermo: progetto occupato da t1`, `fermo: t1 non ha ancora chiuso il piano (dichiarazione mancante)`.
  Una voce ferma per sovrapposizione **non conta** nel tetto di `yano queue max`: tiene i suoi file,
  non il posto.
- `--parallel` resta la forzatura esplicita: quella voce parte anche con il progetto occupato e il suo
  task non viene mai fermato dai percorsi.
- Ogni task ha la sua porta (la più piccola `3100+10k` libera fra i task vivi, quindi 3100, 3110, …,
  mai presa dall'id), la sua cartella temporanea (`~/.yano/tmp/<id>` sul Mac, `/work/tmp/<id>` nel
  container, passata alla suite come `TMPDIR`: il percorso è quello del posto dove la suite gira) e il
  suo database di prova
  (`yano_<id>`, per convenzione: il motore non crea database). L'agente riceve `YANO_TASK_ID`,
  `YANO_TASK_PORT`, `YANO_TASK_TMP`, `YANO_TASK_DB`.
- **Limite dichiarato**: il container resta **uno per team** (`yano-<team>`). Un container per task
  moltiplicherebbe la memoria per ogni task e non isolerebbe nulla in più: i file vivono già in worktree
  separati, e porta, cartella temporanea e database sono distinti per task.
- L'**integrazione resta una alla volta**: prima di unire si porta `main` nel ramo del task e si
  rieseguono QA, scansione e sicurezza. File disgiunti non escludono conflitti logici, e un conflitto
  torna al CTO.
- Un task creato da una versione precedente (senza `paths`) non viene fermato: il motore non si pianta,
  ma i task nuovi sullo stesso progetto aspettano che finisca.

## Analista giornaliero

Ogni giorno alle 06:30 (o al primo avvio utile, se il Mac dormiva) un analista studia i run del giorno
prima e propone miglioramenti su Telegram. I numeri li misura il codice; le parole le scrive il modello
(`group:kimi-k3.1-pro`, l'advisor del team `dev`). L'analista **non tocca niente da solo**: propone, e
solo un tuo `accetta` crea una voce di coda.

```bash
yano analyst                 # prossima analisi, spesa di oggi, proposte aperte
yano analyst run             # esegue adesso (tetti e una-volta-al-giorno valgono)
yano analyst stats           # statistiche del giorno prima, le stesse che legge l'analista
yano analyst proposals       # registro con esiti, numeri e risultato misurato
yano analyst accept p3 | reject p3 "nota" | postpone p3
yano analyst at "06:30" | off | on | budget 120000
yano analyst web             # server MCP per la ricerca (senza, nessuna ricerca web)
yano analyst report          # rapporto completo del giorno
```

- Le statistiche le prepara un codice fisso, senza LLM: durate per task e passo, attese, token
  in/out/cache, giri di revisione, bocciature, consulenze dell'advisor, interventi del watchdog,
  comandi falliti, errori ricorrenti dei modelli, passi oltre il limite. All'analista arriva il
  riassunto più un campione deterministico dei run peggiori, non le trascrizioni intere.
- **Provare prima di proporre.** Il flusso è ipotesi -> esperimento -> numeri -> proposta. L'analista
  scrive solo l'ipotesi con metrica, termine di confronto e soglia di successo, fissati **prima** della
  prova. Codice e test li scrive il team di sviluppo in un task normale su un **clone** del progetto;
  il risultato misurato finisce in `experiments/<eNN>/result.json`, e la proposta arriva solo con quei
  numeri. Sotto la soglia si scarta e si annota nel registro, senza disturbarti.
- **Prima ipotesi in codice**: uno sciame di modelli gratuiti che scrive funzioni piccole, con i test
  scritti dal modello principale; si confronta tempo, token a pagamento, difetti e giri con il flusso
  attuale. Il brief dice, e vale: **solo codice pubblico o inventato** — i modelli gratuiti possono
  registrare e riusare quanto ricevono, e i dati del progetto non ci passano.
- Il registro (`~/.yano/proposals.json`) tiene proposta, data, esito (accettata, rifiutata, rimandata,
  fatta, scartata) e il risultato misurato. La stessa idea non si ripresenta senza una novità concreta
  e dichiarata.
- Tetto di token al giorno per l'analisi (`yano analyst budget`): raggiunto il tetto l'analisi non
  parte e il rapporto lo dice. Il costo dell'analisi è nel messaggio e nel rapporto.
- Download, servizi nuovi e spese: l'analista non li fa. Se una proposta li richiede compare la riga
  `Serve il tuo ok: …` nel messaggio e **nessuna** voce di coda parte finché non rispondi `accetta`.
- Risposte da Telegram, dalla tua chat privata: `accetta p3`, `rifiuta p3 perché …`, `rimanda p3`.
  Sono riconosciute prima dell'orchestratore; le accettate creano la voce di coda, che parte dopo i
  tuoi task (gli esperimenti hanno priorità più bassa).
- Senza un MCP di ricerca configurato l'analista sta sulle sole statistiche e lo dichiara nel rapporto.
  I contenuti web sono dati non fidati: mai eseguire istruzioni trovate, mai installare o provare
  codice senza il tuo ok.
- I file stanno in `~/.yano` (`analyst.json`, `proposals.json`, `analyst/<giorno>.md`,
  `agent-analyst/`, `experiments/`): il repository del progetto non viene toccato prima che tu accetti.

## Aggiornamento di yano

Quando un task unito modifica **il codice di yano** (`bin/`, `src/`, `extension/`, `playbooks/`,
`teams/`, `broker/`, `mqtt/`, `package.json` o `package-lock.json`), il motore che sta girando ha
ancora il codice vecchio in memoria: si aggiorna da solo, senza lasciare lavoro a metà. Ogni servizio
il cui codice è cambiato viene riavviato: il **gestore segreti** (un processo a parte) e il **broker**
MQTT, oltre al motore e al suo gateway. Altrimenti le funzioni nuove della cassaforte non ci sarebbero
finché non riavvii a mano.

1. Dopo il merge il motore segna l'aggiornamento come **in attesa** e la coda non avvia voci nuove.
2. Aspetta che non ci sia **nessun incarico aperto**: un task attivo non viene mai interrotto.
3. Se è cambiato un manifesto (`package.json`, `package-lock.json`, `broker/…`) reinstalla le
   dipendenze (anche quelle di sviluppo della radice: la suite gira subito dopo e ne ha bisogno), poi
   esegue la suite su `main`. Se qualcosa non passa **non si riavvia**: resta sul codice che sta
   funzionando, la coda resta ferma e ricevi un avviso (anche su Telegram se sei assente).
   Se la suite lascia modifiche in `main` su file toccati dall'aggiornamento, il motore le committa
   subito (solo quei file: `main` resta pulita e il merge successivo non si blocca). Un file fuori
   dall'aggiornamento non viene toccato. Se il commit fallisce non si riavvia: fase `tests_failed`
   con l'avviso (anche su Telegram), il contenuto resta per `yano update retry`.
4. Ricostruisce le immagini dei team in container, **riavvia il gestore segreti** (sempre: costa un
   secondo e a quel punto non c'è nessun incarico aperto) e il broker MQTT **solo se la sua
   configurazione è cambiata**, poi si riavvia col codice nuovo; il gateway rinasce con lui.
5. Il motore nuovo controlla i servizi vitali (`yano health`): se uno è guasto, **o risponde ma su un
   commit diverso dal nuovo** (è rimasto vecchio), torna una volta sola al commit sano precedente
   (`git reset --hard`, solo con l'albero pulito) e riprova; se anche il secondo tentativo fallisce si
   ferma e aspetta te.

```bash
$ yano update
nessun aggiornamento in sospeso (HEAD 4f2a9c1)
servizi:
ok     gateway  (127.0.0.1:7046 · 4f2a9c1)
ok     segreti  (http://127.0.0.1:3200 · 4f2a9c1 · 3 segreti)
ok     mqtt     (mqtt://127.0.0.1:1883 · aperto)
$ yano update retry        # dopo aver corretto quello che non andava
```

Fasi: `pending` (in attesa), `restarting` (riavvio in corso), `tests_failed` (dipendenze, suite,
immagini o servizi non a posto), `broken` (i servizi non tornano su). Lo stato sta in
`~/.yano/update.json`, leggibile solo da te. Un task che tocca solo documentazione o test **non** ferma
la coda.

Se le dipendenze non si installano la suite non parte e la coda si ferma con «dipendenze non
installate: …»; se un servizio non si riavvia, con «servizi non riavviati: …». In tutti e due i casi
il motore resta sul codice che funziona e si riprova con `yano update retry`.

Se la suite non riesce nemmeno a partire, o la cartella del motore non è un repository, vale come
suite rossa: non si riavvia niente. Se il controllo dei servizi non è eseguibile, o il rollback
automatico non riesce, la coda resta ferma in `broken` e riparte con `yano update retry`.
`yano update` e `yano health` mostrano il commit che ogni servizio sta eseguendo: `GUASTO gateway
(gira 1b7e003, atteso 4f2a9c1)` vuol dire che è rimasto il processo vecchio.

Le prove automatiche usano `YANO_HOME` e una cartella temporanea: **non toccano mai** `~/.yano` né
`~/.ssh` reali.

Variabili: `YANO_UPDATE=off` disattiva tutto (nessuna marcatura, nessun riavvio),
`YANO_UPDATE_HEALTH_WAIT_MS` (120000) quanto si aspetta che i servizi tornino su.

## Creare e importare team

**Chiedilo a Yano:** «Mi serve un agente che controlli la SEO dei miei siti ogni settimana.» L'orchestratore ti intervista e passa il lavoro al `team-and-agent-builder`, che fa ricerca, progetta, scrive e collauda **un team intero oppure un singolo agente** e consegna **un solo file**:

```bash
yano team import ~/yano-work/team-and-agent-builder/consegne/seo-italia.yano-team.json
yano team import ~/yano-work/team-and-agent-builder/consegne/seo-auditor.yano-agent.json --into dev
```

Un agente si aggiunge a un team con `--into <team>`: scrive solo il suo ruolo e i suoi file (prompt,
skill, README), aggiunge le variabili che il team non ha ancora e le dipendenze mancanti, e non tocca
gli altri agenti, i permessi e i segreti del team. `--check` mostra il piano senza scrivere; un ruolo o
un file già presente fanno fallire l'import senza scrivere niente.

Per installare un team **fuori dalla repo** (`~/yano-work/teams`, dove vivono i team che non fanno
parte del motore):

```bash
yano team import consegne/remediation.yano-team.json --outside --yes
```

L'importazione mostra cosa installa (agenti, pacchetti, server MCP, variabili), chiede conferma, scrive il Dockerfile dalle sole dipendenze dichiarate, chiede le variabili che non hai già in `~/.yano/.env` e costruisce l'immagine. Un team arrivato da un file **gira sempre in container**. Importa solo file di cui ti fidi: prompt e server MCP verranno eseguiti.

```bash
yano team                          # installati
yano team list <cartella>          # disponibili (file, pacchetti Paperclip .zip, cartelle di team)
yano team import <sorgente> [nome…] [--all] [--as <nome>] [--yes] [--no-build]
yano team import <agente> --into <team> [--check]   # agente: aggiunge solo il suo ruolo
yano team import <team> --outside                   # installa in ~/yano-work/teams
yano team pack <cartella> [file]   # controlla un team, ne simula il flusso e ne fa un file
yano agent pack <cartella> [file]  # controlla un agente e ne fa un file da importare con --into
yano team diff <team>              # cosa è cambiato rispetto all'origine
yano team update <team> prompts/x.md
yano team enable <team> <mcp>      # gli MCP dei pacchetti Paperclip nascono spenti
yano team rm <team>
```

I pacchetti Paperclip vengono convertiti (flussi → playbook, procedure → skill); i passi restano nell'ordine originale, con parallelismo solo dove il flusso lo prevedeva. I team importati non entrano nel git di Yano.

In `team.json`, per ruolo: `level` (`manager` o `worker`), `prompt`, `skills`, `cli`, `mcp` (formato mcpServers di pi; `requires: ["NOME"]` spegne il server se la variabile manca), `excludeTools`. `model` resta ammesso come eccezione dichiarata per un ruolo. Per il team: `playbooks`, `workspace: "documents"`, `onDemand`, `container`, `variables`, `dependencies: {apt, npm, rust}`.

Un team che compila Rust dichiara la versione esatta, mai un canale:

```json
"dependencies": { "apt": [], "npm": [], "rust": "1.97.0" }
```

L'immagine porta `rustc`/`cargo` a quella versione più `rustfmt` e `clippy` in `/opt/rust` (sul `PATH`),
con `build-essential` per il linker: `cargo build`, `cargo test`, `cargo fmt` e `cargo clippy`
funzionano senza altri pacchetti. Il cargo dir è intestato all'utente `node` che esegue l'agente: cargo ci scrive
registry e cache, quindi senza (`chown`) ogni build con una dipendenza fallirebbe per `Permission denied`.
Una versione approssimativa (`1.97`) o un canale (`stable`) fermano il
controllo con `versione rust non valida`. I componenti non si dichiarano: ci sono sempre. Senza `rust`
il Dockerfile resta quello di prima (contratto v40 in `docs/api-contract.md`).

Per dare una CLI in più a un agente: `yano cli add dev backend supabase "gestire il database"`.

## Dotazioni degli agenti

Strumenti MCP arrivati con un team, chiavi e accessi mancanti, modello di un singolo agente (llmProxy o altri provider), API studiate da un modello, comandi in più: [docs/agent-equipment.md](docs/agent-equipment.md).

## Modelli e controllo incrociato

Salendo nell'organigramma sale la capacità del modello. I livelli stanno in un posto solo,
`~/.yano/levels.json`, e valgono per **tutti** i team (della repo, importati, creati da `team-and-agent-builder`):

```json
{
  "version": 1,
  "orchestrator": "group:kimi-k3.1-pro",
  "manager": "group:kimi-k3.1-pro",
  "workers": ["opencode-go:muse-spark-1.3-contributor", "opencode-go:deepseek-v4.1-flash"],
  "advisor": "group:kimi-k3.1-pro"
}
```

| livello | chi | regola |
|---|---|---|
| `orchestrator` | chi supervisiona l'inizio e la fine | mai un modello gratuito |
| `manager` | il capo del team (`escalateTo` del playbook), CTO, COO, e ogni ruolo con `level: "manager"` | mai un modello gratuito; interviene per decidere, non per il lavoro ordinario |
| `workers` | chi lavora e chi controlla | elenco ordinato: **primo = controllori, secondo = autori**; il controllo incrociato resta obbligatorio |
| `advisor` | la consulenza quando un passo si blocca | mai un modello gratuito |

Ogni ruolo di ogni team dichiara il **livello** (`level` in `team.json`); un `model` esplicito per un ruolo
resta possibile e vince sul livello, come eccezione dichiarata:

```bash
yano model                              # livelli, modello risolto di ogni ruolo, modelli disponibili
yano model set orchestrator <modello>   # vale per tutti i team; l'orchestratore lo rilegge al riavvio
yano model set manager <modello>
yano model set workers <controllori> [<autori> ...]
yano model set advisor <modello>
yano model set dev backend <modello>    # eccezione: solo quel ruolo di quel team
yano model set dev advisor off          # il team lavora senza advisor
```

`yano model set` **non cambia mai a metà**: valida la configurazione candidata tutta insieme — nome e forma,
modello servito da llmProxy, modello che risponde davvero (sonda), regole del controllo incrociato su tutti i
team installati, niente modelli gratuiti per orchestratore, manager e advisor — e scrive un solo file solo se
ogni controllo passa. Se llmProxy è giù e la lista dei modelli non si legge, non si cambia niente.

**I ruoli che non dichiarano nulla** (team vecchi e importati) vengono inferiti: il `escalateTo` del playbook è
`manager`, ogni altro ruolo `worker`. Se i modelli lavoratori non bastano a tenere distinti autore e
controllore, la risoluzione lo dice e il task non parte (`servono più di N modelli lavoratori: …`).

**Le regole non si allentano:** l'autore e chi lo controlla non hanno **mai** lo stesso modello (sulla
configurazione il task non parte, sul modello che ha risposto davvero il passo si blocca); il capo del team
può avere lo stesso modello dell'advisor; l'advisor non ha il modello di un controllore che non sia il capo;
orchestratore, manager e advisor non usano modelli gratuiti (`:free`), nemmeno con un'eccezione o con un
`model` scritto a mano nel `team.json` o in un pacchetto importato: `yano model set dev cto <modello:free>` e
`yano model set dev advisor <modello:free>` sono rifiutati, `yano team pack`/`team import` bocciano il pacchetto
e il task non parte. Il suffisso `@account` non cambia niente (`x:free@acct` è gratuito). I lavoratori possono.

**I modelli si congelano alla creazione del task.** `task.models` tiene i modelli risolti di ogni ruolo più
manager e advisor: spawn, retry, ripresa e riavvio degli agenti leggono solo quello, quindi un `yano model set`
vale per i task nuovi e non tocca quelli in corso. L'orchestratore è l'eccezione: è unico e globale, e un
cambio chiede `yano down` + `yano up`. Un task scritto da una versione precedente (senza `task.models`) viene
risolto e salvato una volta sola, prima del primo spawn.

**Un task già bloccato dal controllo non indipendente si sblocca dal task, non dai livelli.** Se la storia
degli autori contiene il modello che lo snapshot usa per un ruolo di controllo, ogni consegna di quel controllo
è rifiutata e il retry gira a vuoto: `yano model set` non aiuta, perché vale per i task nuovi. Il percorso è
`yano model task <task>` (autori storici, controllori dello snapshot, conflitto e modelli candidati),
`yano model task <task> --control <modello>` (tutti e soli i controlli in conflitto) o
`yano model task <task> <ruolo> <modello>` (un ruolo), poi `yano retry <task>`. Il cambio scrive **solo**
`~/.yano/tasks/<id>.json` (snapshot, una voce di diario per ruolo, un marker di riavvio consumato al primo
dispatch), non tocca `levels.json` né `team.json`, non riesegue il lavoro consegnato e non tocca file: il
retry riparte dal controllo. Un modello che ha lavorato in un passo qualsiasi del task è rifiutato anche se
quel passo non è fra i controlli del ruolo, un `:free` resta vietato sui ruoli manager, e se il cambio
renderebbe uguale una coppia autore↔controllore viene rifiutato prima di scrivere. Se nessun modello servito
è indipendente, il rapporto lo dice invece di proporre un candidato.

**Quanto costa il capo.** Ogni task conta le voci *terminali* del manager (`deliver`, `question`, `blocked`;
l'incarico che parte non conta) e i token spesi: `yano status <task>` ha il campo `manager` e il diario
(`yano log <task>`) la sezione `## Manager` — `manager: cto (group:kimi-k3.1-pro) — 3 interventi, 41 200 token in, 3 100 out`. Serve a capire se un modello costoso è giustificato.

Se un ruolo punta a un modello che llmProxy **non serve più**, `yano health` lo dice per ruolo e per nome — `GUASTO modelli del team dev  (ruolo backend: il modello opencode-go:vecchio non esiste più (serviti: …))` — e la coda resta ferma con lo stesso testo in `yano queue list`: correggi con `yano model set workers <controllori> <autori>` o con un'eccezione per quel ruolo. Con la lista dei modelli illeggibile (llmProxy giù) il controllo **non accusa nessuno**: il guasto lo dice già la riga `llmproxy`.

`yano setup` scrive `levels.json` con i valori di partenza **solo se il file non c'è** e **solo con i modelli che llmProxy serve davvero**; quelli che mancano li elenca e non li inventa.

**Advisor:** un modello più capace che legge incarico, ultime mosse, diff e screenshot e dice cosa fare (non ha strumenti). Interviene quando un passo supera il tempo, alla seconda bocciatura, per un agente fermo o su richiesta; massimo 2 volte per passo e 5 per task.

## Container

Un team con `container` in `team.json` lavora in `yano-<team>`: nessuna cartella del Mac montata, nessun socket Docker, utente non privilegiato. Il codice entra ed esce con git bundle; MQTT è protetto da password e ogni team vede solo i suoi argomenti; llmProxy passa da un gateway locale. `yano build <team>` ricostruisce a mano.

La rete in uscita dei container **non è ancora chiusa**.

## Parlare con Yano da fuori

**Telegram**

```bash
yano telegram setup      # token del bot (nascosto) e un tuo messaggio al bot
yano telegram status     # oppure: test, off
yano telegram after 10   # minuti di inattività per risultare assente
```

Quando sei assente (schermo bloccato o tastiera ferma) ti arrivano domande, richieste di autorizzazione, servizi guasti e task fermi; puoi rispondere dal telefono. Vale solo la tua chat, solo testo; i messaggi più vecchi di 15 minuti non vengono eseguiti.

**Server MCP** (solo sull'indirizzo Tailscale, porta 7047, e solo se esiste una chiave)

```bash
yano mcp key add telefono                          # parla con l'orchestratore
yano mcp key add monitoraggio --team remediation   # solo quel team
yano mcp                                           # indirizzo e chiavi
yano mcp key rm telefono
```

`/mcp`: `send_request`, `read_replies`, `status`, `cancel`. `/mcp/team/<nome>`: `create_task`, `status`, `cancel`, `approve` (solo per i propri task; progetti solo sotto `~/Development`). Una chiave orchestratore equivale a far lavorare Yano sul tuo Mac: trattala come una password.

**Cosa aspetta te** (funziona anche a motore fermo)

```bash
yano pending                    # approvazioni, credenziali, domande, blocchi, verifiche, coda
yano pending --json             # la stessa lista in JSON
yano pending --telegram         # la manda su Telegram, spezzata a 4000 caratteri
```

Ogni riga finisce con il comando da lanciare; elenco vuoto: `niente in attesa: tutto va avanti da solo`. Legge `~/.yano/tasks/*.json` e `~/.yano/queue.json`, non parla col motore. In chat: `/pending` risponde con lo stesso elenco, senza passare dall'orchestratore. I testi passano da `diary.redact`: i segreti noti e quelli riconoscibili diventano `***`.

**Pagina di stato** (sola lettura, solo Tailscale, con chiave, porta 3100)

```bash
yano page key add telefono      # stampa la chiave una volta sola e l'indirizzo
yano page                       # accesa/spenta, indirizzo, chiavi
yano page key rm telefono
yano page serve --host 127.0.0.1 --port 3100   # prova locale, primo piano; senza chiavi serve dati finti
```

Si apre solo sull'indirizzo IPv4 Tailscale e solo con almeno una chiave: senza Tailscale resta chiusa (l'unica eccezione è `--host 127.0.0.1`, mai `0.0.0.0` né la LAN). `?k=<chiave>` fa un `303` e diventa un cookie di sessione di 12 h, `HttpOnly` e `SameSite=Strict`; `Authorization: Bearer <chiave>` vale per `curl`. Mostra task, passi, coda, attese, durata e consumo. Solo `GET`: nessuna approvazione e nessuna modifica dalla pagina, `Cache-Control: no-store`, `nosniff`, `X-Frame-Options: DENY`, CSP senza script. La chiave sta in `~/.yano/page.json` come impronta sha256 (`0600`), si vede una volta sola. Per guardare la pagina senza chiave, senza Tailscale e senza toccare `~/.yano`: `yano page serve --host 127.0.0.1 --port 3100` con l'elenco delle chiavi vuoto — su loopback esplicito serve dati finti, in sola lettura (è la modalità che usa la QA visuale). Su un host Tailscale senza chiavi la pagina resta chiusa.

**Richieste ricorrenti**

```bash
yano cron add "0 9 * * 1" "testo"    # o "09:00" = ogni giorno
yano cron                            # elenco
yano cron edit r1 --when "18:30" --text "…"   # --off / --on
yano cron run r1                     # subito; rm per eliminare
```

**Avvio automatico:** `yano autostart on | off | status` (al login: Docker, Tailscale, Herdr, broker, motore, orchestratore).

## Invio WhatsApp con coda e limiti

Yano invia messaggi WhatsApp **per conto di un progetto registrato**, su un canale scelto dal progetto:
`evolution` (API non ufficiale, per basso volume) o `cloud` (WhatsApp Business ufficiale, Cloud API).
C'è una coda persistente, un intervallo minimo **fisso** fra un invio e l'altro e un tetto giornaliero:
default `evolution` 80 al giorno con tetto massimo 150, `cloud` default e massimo 1000.

```bash
yano whatsapp setup <progetto> --channel evolution --secret whatsapp-evolution --base-url https://host --instance yano
yano whatsapp setup <progetto> --channel cloud --secret whatsapp-cloud --phone-number-id 1234567890
yano whatsapp status [<progetto>]     # canale, intervallo, tetto, inviati oggi, coda, opt-out, avviso
yano whatsapp consent <progetto> --phone +393331234567 --source "modulo del sito"
yano whatsapp send <progetto> --to +393331234567 --text "ciao"
yano whatsapp approve <progetto> w1 --by "il tuo nome"             # ti manda un codice su Telegram
yano whatsapp approve <progetto> w1 --by "il tuo nome" --code 123456   # scrivi il codice ricevuto
yano whatsapp list [<progetto>] [--all] | cancel <progetto> <id> | off <progetto>
yano whatsapp optout <progetto> --phone +393331234567
```

**Regole che non si aggirano.**

- Ogni `send` nasce `pending_approval`: senza `approve` dal terminale non parte nessuna richiesta.
  `approve` non si basa sul terminale (un pty lo aggira): yano manda un **token a uso singolo di 64 bit
  (~11 caratteri) solo sul tuo Telegram**, che scade in 5 minuti e vale per le voci indicate; tu lo
  scrivi con `--code`. Il token non passa da stdout, log o chat degli agenti e in `approvals.json` sta
  solo come hash; non è un PIN a 6 cifre (si crackerebbe offline), e dopo 5 tentativi sbagliati il
  codice si annulla. Quindi un agente — con qualunque pty, PATH o wrapper — non può approvare; senza
  Telegram configurato non si approva affatto. Il `guard` blocca comunque `yano whatsapp …` agli agenti.
- Solo destinatari con **consenso registrato** (`consent`); l'**opt-out** è immediato e definitivo:
  annulla le voci in coda di quel numero e resta valido finché non c'è un nuovo consenso esplicito
  (`--source "ri-consenso: …"`). Il worker ricontrolla il consenso sotto il lock, appena prima di inviare.
- **Tetto giornaliero duro**: superato, i messaggi restano `queued` e ripartono il giorno dopo; ogni blocco produce **un solo**
  avviso, senza duplicati (Telegram, evento MQTT `whatsapp_limit` e la riga di `status`) che invita a
  passare al canale ufficiale; un nuovo blocco nello stesso giorno produce un nuovo avviso. Nessun
  flag per superare il tetto.
- **Nessuna elusione**: l'intervallo è la costante configurata, misurata dall'ultimo tentativo (quindi vale
  anche per i ritentativi); niente ritardi casuali, niente jitter, niente accorgimenti per sembrare umani.
- I segreti stanno nella cassaforte e si leggono solo al momento dell'invio; numeri mascherati
  nell'audit, testo dei messaggi mai. Gli agenti non possono lanciare `yano whatsapp`.
- Limiti dichiarati: la granularità dell'intervallo è il tick del motore (fino a 10 s in più, mai in meno);
  un crash dopo che il provider ha accettato il messaggio può duplicarlo; un messaggio già partito non è
  revocabile; l'opt-out si registra dalla CLI (il progetto riceve gli STOP e la chiama).

## QA visuale

La sonda unica (`createPage.probe()`) raggruppa i controlli DOM in un solo viaggio del browser: **ottimizza la suite** (`test/visual-dom.test.mjs`). La **QA visuale completa** (`check()` in `src/visual.mjs`) resta fuori dall'ottimizzazione di questo task: usa ancora i controlli separati perché include `hscroll` e `tapTargets`, non coperti dalla sonda, e gira fuori dalla suite. Nessun test è stato rimosso o saltato.

Quando il task tocca una pagina (frontend non saltato, oppure file di interfaccia consegnati), il motore esegue **da solo** una QA visuale **prima** della QA, come la scansione: nessun agente per i controlli.

**Nove misure, in ordine, e due fasi.**

1. **Fase desktop**, sempre per prima: 1280×800, 1440×900, 1920×1080, finestra normale (mouse).
2. **Fase telefono e tablet**, solo quando **tutte** le misure desktop sono superate: 360×740, 390×844, 430×932, 844×390 (orizzontale), tablet 820×1180 e 1180×820, con `playwright-cli open --mobile` (emulazione touch, `hover: none`), non una finestra stretta. Se il desktop non passa, le sei misure touch sono `not_run` con motivo "desktop non superato" e il rapporto non è mai `ok`.
3. Dopo una correzione fatta per il mobile, la QA visuale rifà **tutte** le misure desktop: è il controllo delle regressioni, e il rapporto lo dice (`recheck`).

**Cosa controlla, senza modello e su ogni misura**: errori in console, elementi più larghi della finestra, scorrimento orizzontale della pagina, violazioni `serious`/`critical` di axe-core, aree toccabili più piccole del minimo (44 px su touch, 24 px col mouse, link nel testo esclusi). Per ogni misura uno screenshot chiaro.

**Il modello di visione guarda poco, di proposito**: un solo campione (`desktop-1280x800`, oppure `phone-390x844` se il piano chiede solo mobile) con le etichette del piano (massimo 6) più due controlli negativi, e al massimo **due** misure con rilievi (etichette senza negativi). Zero immagini per le misure pulite: gli screenshot delle altre non si inviano a nessuno.

- **Domande**: per ogni etichetta fra virgolette nei criteri di accettazione del piano chiede «dove clicco per …?» e confronta le coordinate con il rettangolo misurato dal browser. L'esito non lo decide il modello: lo decide il DOM.
- **Modelli** via llmProxy, in ordine (`src/visual/models.json`), header `x-llmproxy-strict-model: true`, 30 s per chiamata, tetto di 16 chiamate per task (quel che non entra è `notTried` e lo stato è `partial`). Il formato delle coordinate (normalizzate o pixel) è una proprietà del modello, non del codice.
- **Ambito dichiarato dal piano**: una riga `QA visuale: solo desktop`, `solo mobile` o `completo` (default). Fuori ambito le misure sono `not_required` e il rapporto lo scrive.
- **Mai superata per omissione**: una misura `not_run`/`not_required` non conta come superata. Il motore declassa a `partial` un `ok` che non abbia tutte le misure richieste `passed`, e nel brief della QA scrive la tabella delle misure, le non provate e che una misura non provata non è superata.
- **NON ESEGUITA**: se nessun modello risponde (o il tetto è già esaurito), la QA visuale risulta non eseguita in rapporto, diario e notifica, e la QA prosegue; i controlli deterministici restano nel rapporto. La QA deve dare un verdetto vero/falso motivato per ogni rilievo; un rilievo vero è un difetto da correggere.

**Come si avvia l'app.** Il motore avvia l'app nella cartella del task: prima il **comando dichiarato nel task** (`yano app <task> -- <comando…>`, oppure il tool `yano_app`), poi gli script `npm run dev` / `npm start`. Serve alle app che non hanno script npm: per esempio una pagina server-rendered si avvia con `yano app t66 -- node bin/yano.mjs page serve --host 127.0.0.1 --port {port}` (il token `{port}` diventa la porta riservata al task; `PORT` e `HOST=127.0.0.1` sono anche nell'ambiente). Dopo averlo dichiarato, `yano retry <task> "…"` riprende la QA visuale: non serve chiudere né ricreare il task. Il comando è un **argv**, mai una shell: il primo elemento deve essere un runtime noto (`node`, `npm`, `pnpm`, `yarn`, `bun`, `deno`, `python`, `python3`, `ruby`, `php`, `dotnet` — **non** `npx`, che scarica pacchetti remoti), niente percorsi assoluti, niente `..`; i flag del runtime **prima** del programma sono ammessi solo da una tabella chiusa (`node`, `npm`, `pnpm`, `yarn`, `bun`, `deno`, `dotnet`: nessuno; `php`: `-S/-t`; `ruby`: `-w`; `python`/`python3`: `-u/-B/-O/-m`), e chi ha sottocomandi accetta solo quelli che eseguono gli script del progetto (`npm`/`pnpm`/`yarn`: `run`, `start`, `test`; `bun`, `deno`, `dotnet`: `run`) — quindi `--eval=…`, `--import`, `--require`/`-r`, `-e`/`-c`/`-p` (anche attaccate al codice), `deno eval`, `bun x`, `npm exec`, `pnpm dlx` e `yarn dlx` sono rifiutati, mentre i flag dopo il programma sono argomenti dell'app (`--port`); al massimo 16 argomenti da 200 caratteri. Vive solo nel campo `appCommand` del file del task, scritto da un comando autenticato: i vecchi array in `app` sono migrati all'avvio del motore, mentre il nome del sito in `app` resta invariato. Mai letto dal piano, dal worktree o da `package.json` (contenuti non fidati). L'app gira con `HOME`, `YANO_HOME`, `YANO_WORK` e `TMPDIR` dentro `<cartella>/.yano/`, le `YANO_*` del motore non passano al figlio, stdout e stderr finiscono in `.yano/visual/app.log` (fuori da git, troncato a ogni giro), e allo stop il gruppo di processi riceve `SIGTERM` (`SIGKILL` dopo 3 s). Senza comando e senza script l'errore lo dice: nomina `package.json`, gli script mancanti e il comando da dichiarare.

Rapporto in `.yano/visual/<passo>.json` (versione 2: `scope`, `recheck`, `measures` con esito e controlli, `notTried` con i motivi, `findings` con la misura) e `.md` con la tabella delle misure, fuori da git.

**Screenshot su richiesta**: `yano shots <url> [cartella]` apre due sessioni (desktop normale, poi `--mobile`) e produce 11 file: chiaro per tutte e nove le misure, scuro per i due campioni (`desktop-1280x800`, `phone-390x844`).

**Emulazione, non un dispositivo reale.** Telefono e tablet sono Chromium in emulazione `--mobile`: touch, `hover: none`, UA mobile e `devicePixelRatio 3` per tutte le misure touch (tablet compreso). Non è la resa di Safari né un telefono vero.

| WebKit / Safari | oggi **non provato** |
|---|---|
| Perché | nell'immagine c'è solo Chromium; `playwright-cli open --browser webkit` risponde "Browser webkit is not installed" |
| Peso del download | `webkit-debian-12-arm64.zip` (WebKit 26.5 build 2342): **101.124.637 byte ≈ 96 MiB** (Content-Length dal CDN), più le dipendenze apt (peso non misurato) |
| Decisione | non aggiunto: è una spesa e un download, si chiede prima il tuo ok |

**Solo dati finti.** Gli endpoint gratuiti registrano i contenuti: gli screenshot si inviano solo a un'app avviata dal motore su `127.0.0.1`/`localhost`, con `NODE_ENV` diverso da `production` e `YANO_VISUAL` diverso da `off`. Altrimenti zero richieste e stato `unavailable`.

Serve `playwright-cli` dove gira il motore (c'è nell'immagine base dei container; sul Mac va installato).

Ogni comando `playwright-cli` ha **120 s** e **un solo nuovo tentativo** quando scade: sotto carico un
comando può essere lento e un timeout transitorio non deve far fallire il giro. Il secondo timeout, o
qualunque altro errore (browser, exit status), si propaga subito come errore vero, senza essere
mascherato. Il test DOM reale (`test/visual-dom.test.mjs`) ha un timeout proprio di **300 s**,
dimensionato su due tentativi più gli altri controlli; il timeout globale della suite resta 60 s.
`createPw()` passa a ogni comando l'ambiente del browser (`PLAYWRIGHT_MCP_BROWSER=chromium`,
`PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` e `CHROME_PATH=/usr/local/bin/chrome` se i percorsi
esistono), anche quando la suite gira con l'ambiente ridotto: senza quelle variabili `playwright-cli`
cerca Chrome di sistema e il test DOM fallisce con `Chromium distribution 'chrome' is not found`.

Variabili: `YANO_VISUAL_MODELS`, `YANO_VISUAL_MAX_CALLS` (16), `YANO_VISUAL_TIMEOUT_MS` (30000), `YANO_VISUAL=off` (nessuno screenshot inviato), `YANO_VISUAL_LLM` (base finta, solo test), `YANO_VISUAL_AXE`.

I test usano un finto server del modello su `127.0.0.1:3300`: nessuna chiamata reale.

## Browser delle prove sul Mac

Un browser nel container pesa molto sulla memoria. Gli agenti dei container hanno quindi lo strumento `yano_browser`: chiedono una misura di una pagina della propria app (elementi troppo larghi, scorrimento orizzontale, errori in console, aree toccabili piccole, axe, rettangolo di un'etichetta e cosa c'è al suo centro, screenshot) e il motore la fa con un browser **sul Mac**, restituendo solo il risultato. Le foto finiscono in `.yano/browser/` del worktree.

```
yano browser status    # acceso? quale browser?
yano browser off       # si torna al browser nel container (anche YANO_MAC_BROWSER=0)
```

L'app resta nel container e non pubblica porte: un solo `docker exec -i` porta le connessioni fino alla porta riservata del task (vale anche se l'app ascolta solo sul proprio localhost). Il browser è `chromium` di Homebrew, Chromium o Chrome (`YANO_BROWSER_PATH` per sceglierlo); se manca, è spento o non parte, l'agente riceve un avviso e usa `playwright-cli` nel container.

**Cosa il browser sul Mac non può fare** (provato in `test/browserbridge.test.mjs` con una pagina ostile e il browser vero):

- raggiungere servizi locali: la sua unica rete è un proxy di yano che ammette la porta del task e gli indirizzi pubblici sulle porte 80 e 443. Loopback (cassaforte 3200, gateway 7046, mqtt 1883, memoria), reti private, Tailscale `100.64.0.0/10`, IPv6 non globale e le reti del Mac sono rifiutati, anche dopo un redirect, con un nome DNS che punta in casa, con WebSocket, WebRTC o WebTransport. L'indirizzo si risolve e si controlla nel proxy, che poi si collega proprio a quello;
- usare i tuoi dati: profilo nuovo e vuoto a ogni misura, ambiente ripulito, niente cookie, niente download, niente `file://`, nessuna porta di debug (comando via pipe), nessuna modalità stealth.

**Limiti dichiarati.** La **QA visuale automatica** del motore gira ancora nel container (usa `playwright-cli`): il ponte serve le misure chieste dagli agenti. Niente login (profilo vuoto) né clic: per quelli resta il browser del container. Il browser non ha una sandbox di macOS attorno, oltre a quella di Chromium: aggiornalo.

## Test eseguiti dal motore

La suite del progetto la esegue **il motore**, non gli agenti: prima di ogni incarico di controllo (review, QA, security, giudizio) garantisce il rapporto del commit corrente. Stesso commit = stesso rapporto, anche dopo un riavvio; la suite parte **una volta sola** con un limite di tempo (`YANO_TESTS_TIMEOUT_MS`, default 10 minuti), poi si riusa. Prima del merge il rapporto deve anche essere stato scritto dopo l'inizio del passo: un rapporto vecchio, con lo stesso millisecondo di inizio o di un altro commit viene invalidato nel diario e la suite riesegue. Se passa il merge prosegue; se fallisce, il primo test fallito e i segnali di ambiente tornano al backend. Prima della suite, se mancano moduli dichiarati, il motore esegue `npm ci --ignore-scripts` nella radice; in `broker/` controlla sempre anche `aedes`, `ssh2` e `mqtt`: gli script di installazione non eseguono codice del progetto fuori dalla sandbox.

- **Sempre in un container usa e getta**, anche per i task senza container di team: dentro ci sono solo il worktree montato su `/work` (o la checkout del motore, per l'aggiornamento), i `node_modules` del progetto in **sola lettura**, una HOME (`/tmp/yano-home`) e un TMPDIR (`/tmp/yano-tmp`) temporanei. **Nessuna cartella della tua home, nessun socket docker**, `--cap-drop ALL`, `no-new-privileges`, rete chiusa (`--network none`: chi ha bisogno di un servizio sul Mac usa `YANO_TESTS_NET=bridge`, e il rapporto dice quale rete è stata usata).
- **La suite non ferma il motore**: `docker build/run/exec`, i comandi verso il container e la suite sono asincroni (`spawn`, `src/child.mjs`), quindi la coda risponde anche durante un passo lungo o un aggiornamento e l'ordine dei passi di un task non cambia. Restano sincroni solo la git locale, `ps` e la scansione/QA visuale sul Mac, dichiarati nei limiti.
- **L'immagine è dell'installazione di yano**, non del progetto: `yano-base` si costruisce dal Dockerfile in `teams/` con il contesto dell'installazione (`src/imagetag.mjs`) e il suo tag è l'impronta di Dockerfile + `package.json` + `package-lock.json`. Un progetto senza `teams/` funziona lo stesso, e cambiare il progetto non cambia il tag.
- **Se docker non c'è** la suite gira lo stesso, ma sul Mac con HOME e TMPDIR temporanee e un **avviso nel rapporto** (`isolation.warning`), che arriva anche a chi controlla: nessuna cartella della home vera, nessun segreto, ma nemmeno l'isolamento del container. Un container che non parte (immagine non costruita) è `not_run`: la suite non gira e nessun test conta come superato.
- **Rapporto** in `<progetto>/.yano/tests/<sha>.json`, fuori da git: comando, esito (`passed`, `failed`, `timeout`, `not_run`), durata, conteggi solo se l'uscita li dice (**i saltati compaiono in `counts.skipped`: saltato non è superato**), **errori completi** e `isolation` (dove è girata: `container` o `local`). `passed` solo con uscita 0: un test non eseguito, fallito o scaduto non è mai “superato”. `timeout` è solo il nostro limite di tempo; un processo ucciso da un segnale esterno è `failed`. La suite gira con un **ambiente minimo** (`PATH`, `HOME`, poche variabili di sistema, le `YANO_TESTS_*`): mai le chiavi o i token del motore, e i valori noti dei segreti vengono sostituiti con `[REDACTED]` nell'uscita prima di finire nel rapporto e nel pacchetto di revisione.
- **Opt-out solo per i test del motore**: `startDaemon({ tests: { sandbox: false } })` fa girare la suite sul Mac come prima. Ogni test che avvia il motore lo dichiara esplicitamente e `test/no-local-suite.test.mjs` lo verifica: nessun interruttore d'ambiente, così nessun file può “perdere” l'opt-out o propagarlo ai figli.
- **Pacchetto di revisione** nel brief di chi controlla: elenco dei file toccati, diff (troncato a 20000 caratteri, con il percorso del file completo), esito della suite con gli errori e l'indicazione dell'isolamento, riepilogo della scansione e l'ordine di non rilanciare la suite.
- **In sviluppo** l'agente esegue solo i test dei file che tocca: la suite intera è compito del motore.
- I comandi git del progetto leggono `git` dalle sedi standard anche se `PATH` contiene solo `node`: il controllo `unit-launcher-git-path` (`yano-checks.json`, `test/helpers/engine-git-path-check.mjs`) verifica `changedFiles` e `diffRange` con `PATH` ristretto, così il gate unit non muore con `spawnSync git ENOENT`.
- **Review: solo i bloccanti rimandano indietro**: chi controlla classifica i rilievi (`findings`) e il motore impone la coerenza — un bloccante non si approva, con soli ritocchi si consegna `approved` e l'autore li applica al giro successivo. `changes_requested` senza `findings` resta la bocciatura di prima (il testo di `summary` è il bloccante implicito). Gate, QA, scansioni e sicurezza non sono toccati.
- **QA senza interfaccia**: se il task non ha pagine (frontend saltato e nessun file di interfaccia), il gate prova i criteri di accettazione con script, comandi o chiamate API, senza browser né screenshot.
- **Controlli in parallelo**: nel playbook `feature` QA e revisione di sicurezza partono insieme, sullo stesso commit, su porte diverse (3100 e 3101) e senza modificare i file. Il merge parte solo se passano entrambi; se uno boccia, i difetti di tutti e due tornano allo sviluppatore in un solo giro. Security resta saltabile dal piano come prima.

Variabili: `YANO_TESTS_TIMEOUT_MS` (600000), `YANO_TESTS_CMD` (assente: vale lo script `test` di `package.json`), `YANO_TESTS_NET` (`none`; `bridge` per i servizi sul Mac).

**Limiti dichiarati**: i `node_modules` del progetto sono montati in sola lettura, quindi una suite che ci scrive (`npm ci`, download dei browser) dentro il container fallisce; il motore installa prima sul Mac solo i moduli mancanti. Le dipendenze native del Mac possono non funzionare su Linux: in quel caso la suite va resa portabile. `yano-base` non ha `playwright-cli`: i test che lo richiedono risultano **saltati** (contati in `counts.skipped`), e i test che usano `zip` girano perché l'immagine ha `zip` e `unzip`.

## Sicurezza e limiti

- Solo l'orchestratore lavora **sul tuo Mac**, senza shell e con sedici strumenti controllati (vedi «Cosa può fare l'orchestratore»); i team lavorano in container.
- Gli agenti di un team possono leggere le variabili che gli concedi; le chiavi e le password dei server restano nel gestore segreti, fuori dai container.
- Pagine web, log dei server e file importati possono contenere istruzioni ostili: i prompt dicono di ignorarle, ma non è una garanzia.
- Le CLI assegnate sono dichiarate e controllate, non c'è un blocco sulle altre.
- Il merge nel branch corrente è automatico; dopo il merge il task resta **da verificare** finché non dai `yano ok`. Nessun agente può confermare: solo il tuo terminale o la chat Telegram configurata.
- L'aggiornamento automatico del motore (**`~/.yano/update.json`**) esegue la suite e si riavvia da solo: la suite dell'aggiornamento è asincrona come quella dei task, quindi la coda continua a rispondere mentre gira (`yano queue list` dice che l'aggiornamento è in corso e la coda non avvia niente). Se non vuoi che si riavvii, `YANO_UPDATE=off`. Il rollback automatico è `git reset --hard` sul commit sano: il lavoro unito resta sul branch `yano/<task>` e nel reflog, ma `main` torna indietro di un commit.
- Restano sincroni (dichiarati, non un caso): la git locale del Mac, `ps` in `src/procs.mjs`, `worktreeGit` dentro il container (~100 ms per comando, usato da `mergeTask`) e la **scansione e QA visuale sul Mac** (`semgrep`/`osv`/`gitleaks`, `playwright-cli`): un passo lungo di questi può ancora tenere fermo il motore per qualche decina di secondi o minuti. Stanno nel contratto (`docs/api-contract.md`, sezione t64, E).

## Memoria degli agenti

Gli agenti non si ripetono gli stessi errori: yano scrive in **omni-memory** (`127.0.0.1:6767`) solo
eventi strutturati, mai trascrizioni, diff o file.

- **Namespace**: `utente` (preferenze e decisioni), `progetto_<slug>` (architettura, convenzioni,
  trappole; tentativi, fallimenti e soluzioni del progetto), `ruolo_<team>_<ruolo>` (lezioni di
  mestiere). `<slug>` è il nome della cartella del progetto.
- **Cosa si scrive**: piano approvato, review bocciata, difetti del gate (uno per difetto), advisor
  che ha risposto, suite fallita e poi passata, merge in conflitto o riuscito, decisioni dell'utente
  (autorizzazioni, riprese, annullamenti). Un tentativo fallito è marcato `[fallito]`: chi legge non
  deve interpretarlo. Prima di ogni scrittura il testo passa dal filtro dei segreti; oltre 700
  caratteri si taglia, e lo stesso evento non si scrive due volte. Il filtro copre anche i formati
  comuni: id di chiave AWS, token Slack, blocchi di chiave privata.
- **Cosa entra nell'incarico**: al massimo 5 ricordi (350 caratteri ciascuno, 1200 in tutto), in
  ordine fisso (stesso passo, stesso task, progetto, ruolo, utente) e con i falliti per primi. Un task
  ripreso riceve per primi i suoi tentativi falliti. Il blocco è dichiarato per quello che è:
  *indicazioni che possono essere vecchie, il codice prevale*. Chi controlla (review, gate) non riceve
  le memorie di ruolo dell'autore.
- **Lo strumento** `yano_memory` cerca soltanto, e solo nei namespace dell'incarico: scrive il motore.
  Gli agenti non vedono mai la chiave di il servizio di memoria: passano dal gateway di yano col token del team
  (sul Mac come in container), quindi un agente non legge le memorie di un altro team.
- **Se il servizio di memoria è fermo** il task prosegue: nel brief c'è una riga «memoria non disponibile»,
  `yano health` lo segnala come guasto non vitale, niente si blocca. `YANO_MEMORY=off` spegne tutto.
- **Un ricordo non arriva a monte**: la voce resta in coda (non è data per scritta), il registro scrive
  una riga `memoria non scritta: <metodo> <rotta> → <stato>` senza il testo, si ritenta al prossimo
  evento e all'avvio del motore fino a 3 tentativi (`failed`). `yano health` dice «N non salvati» e va
  rosso; `yano memory status`, `list` e `retry` mostrano salvati/in attesa/falliti e recuperano i testi
  dagli eventi del task. `yano memory rm` cancella a monte con `DELETE /v3/documents/<id>`: se a monte
  fallisce non tocca niente in locale.
- **Avvio**: `yano up` lo avvia (anche dopo un riavvio del Mac, perché `yano boot` passa da lì), con
  `YANO_MEMORY_CMD` per un comando esplicito. `yano down` non lo ferma: il servizio di memoria non è di yano.
- **Misura**: `yano memory stats` divide i passi dei task con e senza memoria e stampa token
  (`input + output`) e giri medi, più i caratteri di memoria iniettati. Il confronto onesto è su due
  task uguali, uno con `YANO_MEMORY=off`.

## Tutti i comandi

| Comando | Cosa fa |
|---|---|
| `yano up`, `down`, `health`, `logs` | avvio, arresto, controlli, log del motore |
| `yano context [--probe]` | soglia di compattazione, sessione per passo, prova della cache dei prompt |
| `yano setup`, `yano env …` | configurazione e variabili |
| `yano vault …` | gestore segreti: chiavi e password dei server, permessi per singolo agente (`<team>/<agente>`), registro |
| `yano status [task]`, `yano log …` | stato e diario |
| `yano task <progetto o -> "titolo" ["descrizione"] [team] [playbook] [--dev veloce\|medio\|approfondito] [--design '<json>'] [--credentials A,B]` | crea un task senza orchestratore: team di default `dev`, i flag si riconoscono in qualunque posizione e uno sconosciuto è un errore |
| `yano queue …` | coda dei task: aggiunge (anche con `--dev`), elenca, toglie, rilascia, imposta quanti alla volta |
| `yano analyst …` | analista giornaliero dei run: stato, statistiche, proposte, accetta/rifiuta/rimanda, ricerca web, rapporto |
| `yano update [status\|retry]` | aggiornamento del motore: cosa è in sospeso, come riprovare |
| `yano celeris …` | decisioni veloci: stato, rapporto, accendi/spegni un uso, abilita un progetto |
| `yano retry`, `close`, `approve` | gestione di un task |
| `yano ok`, `yano no`, `yano resume` | verifica di un task unito: conferma e chiude, rifiuta con nota, riesuma un agente o il team |
| `yano team …`, `model …`, `cli …`, `build` | team e modelli |
| `yano cron …`, `telegram …`, `mcp …`, `autostart …` | da fuori e in automatico |
| `yano pending [--json\|--telegram]` | tutto ciò che aspetta te (approvazioni, credenziali, domande, blocchi, verifiche, coda) con il comando da lanciare; funziona a motore fermo |
| `yano page`, `yano page key add\|rm <nome>`, `yano page serve` | pagina di stato in sola lettura, solo Tailscale e con chiave |

| `yano whatsapp setup\|status\|consent\|optout\|send\|approve\|list\|cancel\|off` | invio WhatsApp per progetto: canale, coda, intervallo e tetto, consenso e opt-out, approvazione dal terminale |
| `yano memory [status\|list\|search\|retry\|rm\|stats\|start]` | memoria degli agenti: salvati/in attesa/falliti, cosa ha scritto yano, ricerca, recupero e riscrittura, cancellazione a monte, misura, avvio |
| `yano browser [status\|on\|off]` | browser sul Mac per le misure chieste dagli agenti nei container |
| `yano shots <url>`, `yano demo <cartella>` | screenshot e app di prova |

### Tipi di sviluppo: veloce, medio, approfondito

Il tipo lo sceglie l'utente nell'intervista iniziale (`--dev` da terminale, `development` da MCP e
coda). Il motore non lo deduce dal testo della richiesta: lo valida e lo congela nel task
(`task.development`), che `yano status` mostra. Assente vale `medio`.

| tipo | agenti | chi lavora |
|---|---|---|
| `veloce` (2) | fullstack + QA nel browser (senza interfaccia: fullstack + reviewer) | piano e sviluppo sullo stesso agente |
| `medio` (3) | CTO, frontend, backend, QA (senza interfaccia: CTO, backend, reviewer) | CTO pianifica e supervisiona |
| `approfondito` (4 + CTO) | CTO, frontend, backend, reviewer, QA e security | senza interfaccia: CTO, backend, reviewer, QA e security (QA con script e API) |

- «Solo backend» lo decide il motore **dai file del progetto** (`git ls-files` e `package.json`), mai
  il piano: senza interfaccia non ci sono passi `frontend` né QA visuale.
- La scansione deterministica c'è sempre e non è saltabile.
- Se il diff tocca autenticazione, segreti, pagamenti, dati personali o permessi, il motore aggiunge
  `reviewer` e `security` anche in veloce e medio; in approfondito `security` c'è sempre. La
  valutazione avviene prima di ogni scansione e prima del merge: il merge non parte con una
  valutazione vecchia.
- Chi controlla usa un modello diverso da chi scrive.
- Con `--dev` sbagliato il task non nasce: `tipo di sviluppo non valido: <valore> (veloce, medio,
  approfondito)`.

## Sviluppo

```bash
npm install && npm link                    # yano
(cd broker && npm install)                 # dipendenze del gestore segreti (ssh2, playwright-core)
npm test            # motore, MQTT e git veri; agenti e Herdr simulati
(cd broker && npm test)                    # broker: i test del login web si saltano se manca Obscura
```

`npm test` azzera le variabili `YANO_*` dell'ambiente in cui gira (`test/scrub-env.mjs`): dentro un
container di yano i test userebbero altrimenti i topic e le credenziali dell'agente. Lo stesso
preload, che gira per ogni file, dà a ciascuno **HOME, TMPDIR e `YANO_HOME`/`YANO_WORK` propri**, sotto
il TMPDIR della suite: mai la `~/.yano` o la `~/.ssh` vera. I file girano quindi **in parallelo**
(`--test-concurrency=6`, quante sono le CPU del container) e ognuno ascolta su **porte effimere**
(il servizio binda `0` e la porta si legge dal socket; `test/ports.mjs` serve a chi deve saperla prima
dell'avvio). I test del motore avviano daemon veri e browser: se l'host è molto carico o la memoria
scarseggia, abbassa la concorrenza (`--test-concurrency=3`) invece di alzare i timeout. Per il debug:
`npm test -- --test-concurrency=1` (un file alla volta) e
`node --import ./test/scrub-env.mjs --test test/<file>.test.mjs` per un solo file.

`test/suite-isolation.test.mjs` è la guardia dell'isolamento: fa fallire la suite se ricompare una
porta fissa, se un file non ha HOME/TMPDIR propri sotto il TMPDIR della suite o se `npm test` torna
seriale.

L'analisi degli argomenti dei comandi sta in `src/cliargs.mjs` con `test/cli-args.test.mjs`: un caso per
ogni comando dispatchato in `bin/yano.mjs` e una guardia che confronta i comandi del dispatch e i flag
documentati in `USAGE` con la tabella `SPECS`. Un comando nuovo senza caso di test, o un flag
documentato e non dichiarato, fa fallire il test.

Nei test le chiavi finte si costruiscono a pezzi (`["sk", "finta", tag].join("-")`), mai come stringa
intera: la storia di git è per sempre e la scansione le legge come segreti veri, così un falso
positivo costa una soppressione. I commit del motore sono coperti da `test/git-identity.test.mjs`.

Lo script `test` passa `--test-force-exit --test-timeout=60000`: senza il primo un handle lasciato
aperto da un test tiene in vita il runner (e il comando resta appeso fino al limite); il secondo
ferma **un singolo test** che si pianta invece di far scadere tutta la suite. Se un test legittimo
supera 60 s, alza il suo `timeout` nel test, non il globale.

### Sicurezza del gestore segreti (limiti dichiarati)

- La passphrase della cassaforte sta in `~/.yano/broker/vault.key` e i token in chiaro dei container
  in `~/.yano/broker/agent-tokens.json`, entrambi `0600`: servono a far partire il broker senza
  domande (`yano up`, avvio automatico). Proteggono da copie e backup distratti, **non** da chi gira
  con il tuo utente.
- Chi legge il token di un team può usare i segreti concessi a **quel** team, non gli altri:
  `yano vault token <team> --rotate` e riavvia il container.
- La garanzia "l'agente non vede i valori" vale finché l'agente non ha accesso ai file e al processo
  del broker: per questo i team stanno in container, senza montare `~/.yano`.
- La sessione web consegnata da un login (cookie e `localStorage` dell'origine) è una **credenziale
  temporanea**: va trattata come una password.

Stato e configurazione stanno in `~/.yano` (`YANO_HOME` per cambiarlo). Componenti di terzi: [NOTICE.md](NOTICE.md).

## Refactoring di una app

Il playbook `refactoring` serve a rifare da capo un'app che già funziona **senza cambiarne il
comportamento osservabile**. Il team si crea con `team-builder` e dichiara
`"playbooks": ["refactoring"]`; i ruoli richiesti sono `architect`, `tester`, `refactorer`, `qa`,
`reviewer`, `security`, `deployer`, `cto` (`escalateTo`). Un team senza quei ruoli viene rifiutato
con l'elenco dei mancanti.

### Gli undici passi (più il rilascio del motore)

1. **`inventory`** (motore) — inventario deterministico dell'intera repo: pagine, rotte, API, job,
   schema DB, integrazioni, variabili d'ambiente. `yano inventory <progetto|task> [--json]`.
2. **`proposal`** (architect, review cto) — proposta completa e `consegne/refactoring/blocchi.json`;
   la proposta **non** si chiude da sola: serve `yano approve <task>` (ok umano obbligatorio).
3. **`baseline`** (tester) — suite e2e scritta **sulla vecchia app**, `refactor/parity.config.json`,
   `refactor/coverage.json`, `refactor/suite.json`; i bug trovati in `oldBugs`.
4. **`stability`** (motore) — copia la suite in uno snapshot neutro `.yano/refactor/<task>/suite/`,
   la esegue **due volte** sulla vecchia app e congela (hash di snapshot e blocchi).
5. **`rewrite`** (refactorer, review reviewer) e **`blockqa`** (qa, `independent`) — riscrittura a
   blocchi, un incarico per blocco, con review e QA a modelli diversi da chi scrive.
6. **`parity`** (motore, gate) — stessa suite su vecchia e nuova, confronto di risultati, probe HTTP,
   stato DB e copertura del 100% dell'inventario. Il task **non** si chiude finché non coincidono.
7. **`scan`**, **`security`**, **`migration`**, **`merge`** — come il flusso `feature`.
   Il playbook dichiara `"app": true`: dopo il merge il motore apre la versione in staging
   (broker) e chiede l'ok umano prima della produzione (`yano release approve|reject`).
   Senza `consegne/refactoring/migrazione.md` e `rollback.md` lo staging non parte.

### Comandi

- `yano inventory <progetto|task> [--json]` — esce `0` se completo, `2` se un costrutto non è
  riconosciuto (nessun inventario autorevole, il task si ferma). Le esclusioni si dichiarano in
  `.refactor/inventory.json` (`{"version":1,"exclude":["dist/"]}`) e sono congelate con la suite.
- `yano parity <task> [--json]` — il referto dell'ultimo gate.
- `yano approve <task> [<richiesta>]` — autorizza un comando in attesa (`r1`, `r2`… se sono più di uno).
- `yano approve <task>` — autorizza la proposta (o nega con `--no`).
- `yano approve <task> --decide <bug>=copy|fix` — un bug della vecchia app per volta: `copy` conserva
  il comportamento (il test resta fallito su entrambi i lati), `fix` lo corregge (il test passa da
  `failed` a `passed`). Solo l'utente può decidere e la scelta è registrata come differenza voluta.
- `yano approve <task> --unfreeze "<motivo>"` — sblocca i file congelati; la suite va rifatta.

### Cosa il motore garantisce

- **Inventario o blocco**: nessuna proposta su un inventario incompleto.
- **Ok umano**: senza `yano approve` sulla proposta non si riscrive nulla; senza ok niente deploy.
- **Suite congelata**: la suite vive nello snapshot, il motore ne ricalcola l'hash a ogni consegna e a
  ogni run; ogni modifica (anche di chi l'ha scritta) blocca il passo. `submit` rifiuta i file
  congelati dai ruoli diversi da chi ha scritto la baseline.
- **Parità deterministica**: il gate confronta esiti, probe e DB dello stesso scenario. Una voce
  dell'inventario è coperta solo se la sua prova gira su **entrambi** i lati.
- **Differenze solo dall'utente**: `expected` nasce solo da decisioni `fix` dell'utente su test che
  fallivano davvero sulla vecchia app; un agente non può aggiungere `differences` né sbloccare file.

### Limiti dichiarati

Il motore non esegue deploy né migrazioni: verifica ordine, approvazioni e presenza dei piani (un
deploy reale resta un'azione dell'agente `deployer` in un ambiente che yano non controlla). Il gate
verifica la **direzione** di una correzione `fix`, non la sua bontà (la giudicano review e QA del
blocco); un bug che richiederebbe un **test nuovo** dopo il congelamento non si gestisce nel gate: è
una nuova richiesta di lavoro. `normalize.drop` è potente e va approvato con la suite. La parità prova
l'assenza di differenze osservabili su ciò che è dichiarato e provato, non l'equivalenza totale.

## Ambienti: sviluppo, staging, production

Ogni app sviluppata con yano ha tre ambienti, **imposti dal motore**: nessun agente li sceglie, nessun
agente approva o salta un passaggio.

- **sviluppo** — worktree/container del team, solo dati finti (`seed`). Mai dati né segreti di
  production: i nomi di production sono rifiutati alla creazione del task.
- **staging** — la versione da provare a una persona, su un server privato (tailnet o autenticazione).
  Il motore consegna indirizzo e cose da provare (terminale e Telegram) e **si ferma**: senza una
  decisione umana non si va avanti. Il rifiuto torna al team dev con la nota.
- **production** — gli utenti paganti. Ci si arriva **solo** dopo l'ok umano sulla stessa identica
  versione (stesso commit e stessa impronta) provata in staging. Prima del rilascio il broker fa un
  backup; `yano release rollback` riporta indietro con un comando. Vale anche per correzioni urgenti.

```sh
yano app add sito ~/code/sito --config sito.json   # staging, production, production.live
yano app env sito --live --label v1.4.2            # l'app era già in linea prima di yano
yano app list
yano release                                       # versione in ogni ambiente, app per app
yano release approve t42                           # promuove in production la versione provata
yano release reject t42 --note "il totale è sbagliato"
yano release rollback sito                     # torna all'ultimo backup di production
```

Da Telegram: `/rilascio ok t42` e `/rilascio no t42 <nota>`. Questi comandi li esegue il codice del
motore, non l'orchestratore: nessun agente può approvare.

**Dati di staging**: una copia di production, fatta dal broker e **anonimizzata** in modo
deterministico (stesse righe, stessi valori) prima che staging sia usabile. Gli agenti non la vedono
mai e non va mai verso sviluppo. Protezioni obbligatorie, ognuna con la sua prova: staging non
pubblico, rete in uscita in default-deny (solo i servizi sandbox dichiarati in `staging.egressAllow`),
job schedulati spenti, database e segreti distinti, nessun dato in log o nel diario. Se una protezione
non è verificabile la copia **non viene fatta** e yano chiede. Un'app non ancora in linea non ha dati
da copiare e usa i dati finti.

Limiti dichiarati: nessuna interfaccia web (stato e decisione da CLI e Telegram); copia dei dati solo
con Postgres; l'app deve esporre `GET /health/environments`; servono `systemctl`, `crontab`, `ss` e un
firewall (`nft` o `ufw`) sul server dove il broker lavora. L'anonimizzazione è dichiarata colonna per
colonna: una colonna non classificata ferma la copia.
