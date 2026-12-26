# yano — cheat-sheet

Tutti i comandi si lanciano nel terminale del Mac. I nomi, gli indirizzi e gli id negli esempi (`mio-progetto`, `example.com`, `t7`, `q3`, `p3`) sono inventati: metti i tuoi. I valori segreti non si scrivono mai nel comando, li chiede yano di nascosto.

Aggiornato al 30/11/2026 (commit `2cb360c7`). Fa fede l'help: `yano --help`.

## Le dieci cose di tutti i giorni

```bash
yano health                    # è tutto a posto?
yano pending                   # cosa aspetta te, con il comando da lanciare
yano queue list                # cosa è in corso, cosa aspetta e perché
yano status t7                 # un task nel dettaglio
yano log t7                    # cosa è successo in quel task
yano retry t7 "nota"           # riprende i passi bloccati
yano approve t7                # autorizza ciò che è in attesa
yano queue start q3            # rilascia una voce che aspetta te
yano update                    # c'è un aggiornamento in sospeso?
yano logs                      # ultime righe del motore
yano up                        # avvia ciò che è spento
```

## Avvio, arresto, salute

```bash
yano up                        # controlla i servizi, avvia broker, motore e orchestratore
yano down                      # ferma motore, orchestratore e broker 
yano health                    # controlla davvero tutti i servizi
yano doctor                    # sinonimo di health
yano autostart status          # avvio automatico al login: attivo o no
yano autostart on              # lo attiva
yano autostart off             # lo toglie
yano logs                      # ultime righe del motore
yano context                   # soglia di compattazione e sessioni per passo
yano context --probe           # prova la cache dei prompt
yano setup                     # prima configurazione guidata
yano requirements              # cosa manca su questo sistema e il comando esatto (solo lettura)
yano requirements --json       # lo stesso, in JSON
yano install --check           # controlla e basta: non installa niente
yano install                   # installa ciò che manca, una conferma per ognuno
yano build dev                 # costruisce o aggiorna il container di un team
```

## Task

```bash
yano task ~/Development/mio-progetto "Le note non si salvano"
yano task ~/Development/mio-progetto "Export CSV" "Pulsante nella lista" dev feature
yano task ~/Development/sito "Nuova home" "" dev feature --credentials prod-web
yano task - "Crea un team contabilità" "Dettagli…" team-and-agent-builder build
yano status                    # tutti i task
yano status t7                 # uno solo
yano retry t7                  # riprende i passi bloccati
yano retry t7 "usa la porta 3200"   # riprende con un'indicazione
yano close t7                  # chiude gli agenti del task
yano log ~/Development/mio-progetto # indice del diario del progetto
yano log t7                    # diario del task
```

`--credentials` vuole solo i **nomi** delle credenziali. `--design '<json>'` passa la scelta di design.

## Coda

```bash
yano queue                     # come "yano queue list"
yano queue list                # solo le voci non concluse
yano queue list --all          # anche le concluse
yano queue add ~/Development/mio-progetto "Le note non si salvano" "Correggi e aggiungi la spunta" dev feature
yano queue add ~/Development/sito "Restyling" "" dev feature --needs-user   # aspetta il tuo "start"
yano queue add ~/Development/sito "Export CSV" "" dev feature --after q1    # parte dopo che q1 è unito
yano queue add ~/Development/sito "Fix urgente" "" dev feature --parallel   # forza il parallelo sullo stesso progetto
yano queue start q3            # rilascia una voce
yano queue remove q2           # toglie una voce non ancora avviata
yano queue max                 # quanti task alla volta
yano queue max 3               # da 1 a 8, di base 2
```

Stati: `pending` aspetta un posto · `started` in corso · `waiting_user` aspetta te · `waiting_after` aspetta un'altra voce · `stopped` fermata · `done` unita.
`yano queue list` nasconde le `done` e chiude con `N concluse: yano queue list --all`; ogni riga è id, stato, titolo, poi percorso e dettagli.

`fermo: sovrapposizione con t1 (…)` e `progetto occupato da t1` non sono guasti: riparte da sola.

## Autorizzazioni

```bash
yano approve t7                # autorizza (comando che può perdere dati, eccezioni di scansione…)
yano approve t7 --no           # nega
```

Prima di approvare leggi cosa è in attesa con `yano status t7`. L'ok vale per quella richiesta e basta.

## Aggiornamento di yano

```bash
yano update                    # stato: cosa è in sospeso
yano update status             # idem
yano update retry              # riprova dopo aver corretto il problema
```

Dopo un merge che tocca il codice di yano il motore aspetta che non ci siano incarichi aperti, esegue i test su `main`, ricostruisce le immagini e si riavvia. Fasi: `pending`, `restarting`, `tests_failed`, `broken`.

## Team, agenti, modelli

```bash
yano team                      # team installati
yano team list ~/Downloads/miei-team        # cosa c'è in una cartella o pacchetto
yano team pack ~/yano-work/mio-team          # controlla un team e ne fa un file unico
yano team import mio-team.yano-team.json
yano team import mio-team.yano-team.json --outside     # installa in ~/yano-work/teams
yano team import sorgente --all --no-build
yano team import sorgente nome-team --as altro-nome
yano agent pack ~/yano-work/mio-agente       # file di un singolo agente
yano team import mio-agente.json --into dev --check    # prova ad aggiungerlo a un team
yano team diff mio-team                      # differenze con l'origine
yano team update mio-team team.json          # riprende dall'origine i file indicati
yano team enable mio-team context7           # accende un MCP importato
yano team rm mio-team                        # elimina un team importato

yano model                                   # modelli assegnati e disponibili
yano model set dev backend <modello>
yano model set orchestrator <modello>
yano model set dev advisor <modello>
yano model set dev advisor off
yano model task t59                          # autori, controllori e conflitto di un task già creato
yano model task t59 --control <modello>      # i soli controlli in conflitto di quel task, poi yano retry t59

yano cli list dev                            # CLI assegnate
yano cli add dev backend jq "leggere JSON"
```

## Cassaforte (segreti che gli agenti usano senza leggerli)

```bash
yano vault                     # stato, segreti e permessi (mai i valori)
yano vault init                # solo la prima volta
yano vault list                # nomi, destinazioni, usabilità, team autorizzati

# server SSH
yano vault add prod-web --kind ssh --host deploy.example.com --user deploy --auth password
ssh-keyscan -p 22 deploy.example.com | yano vault hostkey add deploy.example.com

# API
yano vault add STRIPE --kind api --origin https://api.example.com \
  --header Authorization --scheme Bearer --methods GET,POST --paths '/v1/*' --rate 60/60

# database in sola lettura
yano vault add DB_RO --kind db --engine postgres --host db.example.com --database app \
  --user app_ro --read-only

# login a un sito
yano vault add portale --kind web --origin https://app.example.com \
  --login-url https://app.example.com/login --user-selector '#email' \
  --pass-selector '#password' --submit-selector 'button[type=submit]' --username io@example.com

# segreto generico: custodito, usabile solo dopo "use"
yano vault add GH --kind generic
yano vault use GH --program /usr/local/bin/gh-mcp --env GH_TOKEN --mode mcp

yano vault import-env STRIPE_API_KEY   # sposta una variabile da .env alla cassaforte
yano vault edit prod-web --user root
yano vault rm portale
yano vault audit 20                    # chi ha usato cosa, dove, quando
```

Permessi:

```bash
yano vault allow remediation/<agente> prod-web
yano vault deny remediation/<agente> prod-web
yano vault web remediation/<agente> on
yano vault web remediation/<agente> off
yano vault token remediation/<agente> --rotate  # nuovo token dell'agente (poi riavvia il container)
yano vault token --host                # token del Mac: non copiarlo altrove
```

Orchestratore senza shell: sedici strumenti controllati, permessi propri, nessuno per default, niente
valori da `.env`. La protezione è dell'applicazione, non del sistema operativo (limite dichiarato nel
README).

```bash
yano projects                                # cartelle che l'orchestratore può leggere
yano projects add ~/progetti/app             # aggiunge una cartella al perimetro
yano projects rm ~/progetti/app              # la toglie
yano vault allow orchestrator github-token   # concede un segreto (passa dal broker)
yano vault token orchestrator --rotate       # token dell'orchestratore (poi riavvialo)
```

Strumenti dell'orchestratore: team/task/coda (`yano_teams`, `yano_status`, `yano_queue`, `yano_retry`,
`yano_create_task`, `yano_close`, `yano_recurring`), lettura dei progetti (`yano_projects`),
git in sola lettura (`yano_git`), servizi e log (`yano_service`, `yano_logs`), design (`yano_design`),
import con conferma (`yano_team_import`), ricerca in Omni Memory (`yano_memory_search`), più `yano_health`, `yano_choice`, `yano_approve`. Niente
`read`/`bash`/`edit`/`write`, niente `docker exec`, niente `git` a mano: per il resto si passa il
lavoro a un team in container.

> Oggi i permessi sono **per team**. Il permesso per singolo agente è in coda (q44): fino ad allora conviene non concedere chiavi nuove.

### Server per il deploy

```bash
yano server add COMMON                 # guidato: host, utente, chiave, sudo, impronta
yano server check COMMON               # ricontrolla e ripara, chiede conferma
yano server check OLD --sudo password  # server registrato prima: aggiunge sudo e profilo deploy
```

### Import da Paperclip

```bash
yano import paperclip --source <segreto-ssh>                 # prova a vuoto: non scrive nulla
yano import paperclip --source <segreto-ssh> --team dev
yano import paperclip --source <segreto-ssh> --apply         # scrive nella cassaforte
yano import paperclip --source <segreto-ssh> --apply --apply-permissions   # anche i permessi
```

Altre opzioni: `--paperclip-home`, `--pg-url`, `--remote-node`, `--timeout`, `--json <file>`.

## Variabili (non segrete o dei modelli)

```bash
yano env                       # quali ci sono e chi le usa (mai i valori)
yano env init                  # scrive ~/.yano/.env da compilare
yano env set GITHUB_TOKEN --team dev
yano env rm GITHUB_TOKEN
yano env apply                 # dopo aver modificato il file a mano
```

## Memoria degli agenti

```bash
yano memory                                  # stato, indirizzo, ricordi per namespace
yano memory list --limit 20                  # cosa ha scritto yano (anche offline)
yano memory list --ns progetto_yano
yano memory list --task t7
yano memory search "timeout dei test"        # ricerca vera in omni-memory
yano memory search "merge" --ns progetto_yano --limit 5
yano memory search "quali server ho" --about infra   # tutta Omni Memory, come la vede l'orchestratore
yano memory rm <id> --ns progetto_yano       # cancella un ricordo
yano memory stats                            # token e giri con e senza memoria
yano memory stats --json
```

## Analista giornaliero

```bash
yano analyst                   # prossima analisi, spesa, proposte aperte
yano analyst run               # esegue adesso
yano analyst stats --date 2026-11-29
yano analyst report
yano analyst proposals
yano analyst accept p3         # crea la voce in coda
yano analyst reject p3 "non mi serve"
yano analyst postpone p3
yano analyst at "06:30"
yano analyst off
yano analyst on
yano analyst budget 120000     # tetto di token al giorno
yano analyst web               # server di ricerca configurato
```

## Celeris (decisioni veloci)

```bash
yano env set CELERIS_API_KEY
yano celeris                   # stato e spesa di oggi
yano celeris report --giorni 30
yano celeris on advisor        # solo se il rapporto lo promuove
yano celeris on toolout --force
yano celeris off toolout
yano celeris allow ~/Development/altro-repo
yano celeris eval toolout campioni.jsonl
yano celeris clear
```

Celeris è un servizio esterno: abilita altri progetti solo se i loro dati possono uscire.

## Telegram, MCP, richieste ricorrenti

```bash
yano telegram setup
yano telegram status
yano telegram test
yano telegram after 10         # minuti di inattività per risultare assente
yano telegram off

yano mcp                       # indirizzo e chiavi (solo Tailscale)
yano mcp key add telefono
yano mcp key add monitoraggio --team remediation
yano mcp key rm telefono

# telefono Android per 2FA push e SMS: guida e prova con l'utente
# docs/android-phone.md

yano cron                      # elenco
yano cron add "0 9 * * 1" "Fammi il riepilogo della settimana"
yano cron add "09:00" "Controlla la coda"
yano cron edit r1 --when "18:30" --text "Riepilogo serale"
yano cron edit r1 --off
yano cron run r1
yano cron rm r1
```

## Cosa aspetta te (terminale, Telegram, pagina)

```bash
yano pending                   # approvazioni, credenziali, domande, blocchi, verifiche, coda
yano pending --json            # la stessa lista in JSON ({"version":1,"count":N,…})
yano pending --telegram        # la manda su Telegram, un messaggio ogni 4000 caratteri
```

Funziona anche a motore fermo: legge `~/.yano/tasks/*.json` e `~/.yano/queue.json`. Ogni riga finisce con il comando da lanciare. Elenco vuoto: `niente in attesa: tutto va avanti da solo`. In chat: `/pending` risponde con lo stesso elenco.

### Pagina di stato (sola lettura, solo Tailscale)

```bash
yano page key add telefono     # stampa la chiave una volta sola e l'indirizzo
yano page                      # accesa/spenta, indirizzo, chiavi
yano page key rm telefono
yano page serve --host 127.0.0.1 --port 3100   # prova locale, primo piano; senza chiavi: dati finti
```

La pagina si apre solo sull'indirizzo IPv4 Tailscale (porta 3100, `YANO_PAGE_PORT` per cambiarla) e solo se c'è almeno una chiave: senza Tailscale resta chiusa. Con l'elenco chiavi vuoto e `--host 127.0.0.1` esplicito serve invece dati finti, in sola lettura: è la modalità che usa la QA visuale (nessuna scrittura in `~/.yano`). Si entra con l'indirizzo stampato da `yano page key add` (`?k=…`), che diventa un cookie di sessione di 12 h; `Authorization: Bearer <chiave>` vale per `curl`. Mostra task, passi, coda, attese, durata e consumo. Non ha nessun tasto: non si approva, non si scrive niente. I segreti sono redatti e i titoli escapati.

## Design, QA visuale, scansione, prove

```bash
yano design list
yano design brand apple --project ~/Development/sito
yano design ref https://example.com --project ~/Development/sito   # ispirazione, non copia
yano shots http://localhost:3000 ./schermate
yano scan ~/Development/mio-progetto
yano scan ~/Development/mio-progetto --json
yano demo ~/Development/prova-errori
```

## Cosa fare se…

### Un task è fermo o bloccato

```bash
yano queue list                # il motivo è accanto alla voce
yano status t7
yano log t7
yano retry t7 "cosa cambiare"
```

Se dice `sovrapposizione` o `progetto occupato`, aspetta: riparte da solo.

### La scansione chiede un'eccezione

1. `yano status t7`: leggi file e righe segnalate.
2. Apri le righe. Se è un segreto vero: `yano approve t7 --no`, toglilo e **cambia la chiave**.
3. Se è un falso allarme (chiave finta di un test): `yano approve t7`.

Le eccezioni approvate finiscono in `.yano-scan-ignore.json`.

### L'aggiornamento è fallito

```bash
yano update                    # tests_failed oppure broken
cd ~/Development/testCode/yano && npm test     # con tests_failed: quali test falliscono
yano health                    # con broken: quale servizio è giù
yano update retry              # dopo la correzione
```

Finché non è risolto la coda non avvia niente.

### La coda non parte

- `yano update`: un aggiornamento in sospeso blocca le voci nuove.
- `yano queue list`: forse aspetta te (`yano queue start q3`) o un'altra voce.
- `yano queue max`: i posti sono tutti occupati.
- `yano health`: il motore risponde?

### Un servizio è giù

```bash
yano health
yano up
yano logs
```

Se non basta: `yano down`, poi `yano up`.

### Dopo un riavvio del Mac

```bash
yano autostart status          # deve essere "attivo"
yano health
yano queue list
```

Docker Desktop, Tailscale e Herdr partono con l'avvio automatico di yano.

## Dove stanno le cose

| Cosa | Dove |
|---|---|
| Coda | `~/.yano/queue.json` |
| Chiavi della pagina di stato | `~/.yano/page.json` (solo impronte, `0600`) |
| Task | `~/.yano/tasks/` |
| Registro del motore | `~/.yano/engine.log` (`yano logs`) |
| Stato aggiornamento | `~/.yano/update.json` |
| Diario di un progetto | `<progetto>/.yano/logs/` |
| Rapporti dei test | `<progetto>/.yano/tests/` |
| Team fuori dalla repo | `~/yano-work/teams/` |

I file della cassaforte e `~/.yano/.env` non vanno aperti, copiati né incollati in chat.
