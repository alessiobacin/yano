# Yano

Un orchestratore (il tuo assistente personale) e team di agenti [pi-bolt](https://github.com/opensec-git/Pi-Bolt) che lavorano via MQTT dentro [Herdr](https://herdr.dev).
Parli con l'orchestratore, vi mettete d'accordo, e il lavoro va avanti da solo fino al merge. Il processo lo decide un motore in codice (`src/engine.mjs`, nessun LLM): gli agenti non possono saltare passi e nessuno controlla il proprio lavoro.

- [Installazione](#installazione) · [Primo avvio](#primo-avvio) · [Variabili e segreti](#variabili-e-segreti)
- [Come lavora](#come-lavora) · [I team](#i-team) · [Diario dei task](#diario-dei-task)
- [Creare e importare team](#creare-e-importare-team) · [Modelli](#modelli-e-controllo-incrociato) · [Container](#container)
- [Parlare con Yano da fuori](#parlare-con-yano-da-fuori) · [Sicurezza e limiti](#sicurezza-e-limiti) · [Comandi](#tutti-i-comandi)

## Installazione

```bash
curl -fsSL https://raw.githubusercontent.com/alessiobacin/yano/main/install.sh | bash
```

Serve macOS su Apple Silicon. Lo script controlla le dipendenze, chiede prima di installare quelle che mancano, scarica Yano in `~/.yano/app`, mette il comando `yano` in `~/.local/bin` e avvia la configurazione guidata.

| Serve | Perché | Se manca |
|---|---|---|
| Homebrew, git, Node.js ≥ 22 | base | li installa |
| Docker Desktop | broker MQTT e container dei team | lo installa (va aperto una volta) |
| Herdr | le tab in cui lavorano gli agenti | lo installa |
| pi-bolt | l'agente | lo scarica e verifica l'impronta |
| Tailscale | solo per il team remediation e il server MCP | avvisa |
| llmProxy | i modelli | **non lo installa**: ti servono indirizzo e chiave |

Durante la configurazione incolli le variabili di base (Invio per saltare). Per installare senza domande, passale prima:

```bash
export LLMPROXY_BASE_URL=http://100.x.y.z:7045 LLMPROXY_API_KEY=… YANO_OWNER=Maria
curl -fsSL https://raw.githubusercontent.com/alessiobacin/yano/main/install.sh | YANO_YES=1 bash
```

Aggiornare: rilancia lo stesso comando. Rimuovere: `yano autostart off`, `yano down`, poi elimina `~/.yano` e `~/.local/bin/yano`.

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
| `TAVILY_API_KEY`, `BRAVE_API_KEY` | ricerca web del team builder (facoltative) |

A ogni team arrivano solo le variabili che dichiara; l'orchestratore le vede tutte tranne quelle del motore (llmProxy, Telegram). La chiave di llmProxy non entra nei container: parlano con un gateway locale.

## Come lavora

1. **Intesa comune.** L'orchestratore guarda il progetto, chiede solo ciò che non può scoprire, ti ripete cosa ha capito con le assunzioni, e crea il task solo dopo il tuo ok esplicito. È l'unico momento di domande.
2. **Autonomia.** Ogni task ha il suo worktree git (`<progetto>/.yano/worktrees/tN`, branch `yano/tN`) e le sue tab Herdr. Più task procedono insieme.
3. **Prima si pianifica, poi in parallelo.** Nel team dev:

   ```
   piano e contratto API (backend) → controllo del piano (CTO)
     ├─ backend in TDD ─────────→ review
     └─ frontend sul contratto ─→ review
   → test end-to-end (QA) → revisione di sicurezza → merge
   (i difetti tornano al responsabile)
   ```

   La revisione di sicurezza usa un modello diverso da chi ha scritto il codice. Il CTO può approvare di saltarla solo per modifiche piccole che non toccano accessi, dati, input, rete, dipendenze o segreti. È la lettura di un agente con `npm audit`: non sostituisce un'analisi di sicurezza professionale.

4. **Merge automatico** nel branch del progetto. File non committati, conflitti o progetto andato avanti vengono gestiti e ricontrollati. Yano non fa push né deploy se non sono nel brief.
5. **Quando si ferma.** Solo per decisioni importanti (rischio di perdere dati, azioni irreversibili o verso l'esterno, spese, credenziali mancanti, requisiti in contraddizione) o per un blocco che non riesce a risolvere.

Il motore sorveglia broker, modelli, CLI, MCP, skill ed estensioni; riavvia gli agenti spariti, richiama quelli fermi e, se serve, chiama l'advisor.

## I team

| Team | Cosa fa | Dove gira |
|---|---|---|
| `dev` | sviluppo web: piano, backend (TDD), frontend, review, QA nel browser, revisione di sicurezza | container |
| `remediation` | ripara guasti su server, progetti e repository | sul Mac (usa il tuo ssh) |
| `team-builder` | fa ricerca e crea un nuovo agente o team, in un file installabile | container |

`remediation` e `team-builder` si accendono al primo task. Ogni team è una cartella autonoma `teams/<nome>/` (ruoli, prompt, skill, playbook).

### Remediation

Scrivi il problema all'orchestratore (chat o Telegram), oppure fallo mandare da un altro sistema via MCP:

> «Su web1 il sito risponde 502 da stamattina. Rimettilo in piedi.»

Flusso: diagnosi senza modifiche → controllo della diagnosi → riparazione → controllo → verifica che il sintomo sia sparito → rapporto in `~/yano-work/remediation/consegne/`.

- Entra con `ssh` **solo** nei nodi della tua rete Tailscale (nome, IP o alias di `~/.ssh/config`; utente e chiave sono quelli della tua configurazione, oppure l'`utente@server` scritto nella richiesta: non ne prova altri).
- Riavvii, pacchetti, configurazioni e firewall li fa da solo.
- Se un comando può **far perdere dati** (cancellazioni, volumi, database, `git reset --hard`, dischi…) si ferma e chiede a chi ha inviato la richiesta. L'autorizzazione vale solo per quel comando esatto:

  ```bash
  yano approve t7         # autorizza
  yano approve t7 --no    # nega
  ```

  oppure rispondi all'orchestratore; un mittente MCP usa lo strumento `approve`.
- Ogni comando eseguito finisce nel diario.

Il blocco riconosce un elenco di comandi pericolosi: protegge dagli errori, **non è una sandbox**. Un riavvio o una regola firewall sbagliata possono lasciare una macchina irraggiungibile senza che nessuno ti chieda nulla (gli agenti hanno istruzione di non toccare ssh e Tailscale). Tieni i backup.

## Diario dei task

In ogni progetto: **`.yano/logs/`** (resta sul tuo computer, non entra nei commit), con `INDEX.md` e un file per task:

- richiesta e chi l'ha fatta, esito, durata;
- cronologia: chi (ruolo e modello), cosa, quando, in quanto tempo;
- strumenti usati, comandi eseguiti, file toccati, errori incontrati;
- problemi rilevati e **come sono stati corretti**; autorizzazioni; consulenze dell'advisor.

Password, token e chiavi riconoscibili vengono oscurati.

```bash
yano log ~/Development/mio-progetto     # indice
yano log t7                             # un task
```

Per i team che producono documenti il progetto è `~/yano-work/<team>`.

## Creare e importare team

**Chiedilo a Yano:** «Mi serve un agente che controlli la SEO dei miei siti ogni settimana.» L'orchestratore ti intervista e passa il lavoro al `team-builder`, che fa ricerca, progetta, scrive e collauda il team e consegna **un solo file**:

```bash
yano team import ~/yano-work/team-builder/consegne/seo-italia.yano-team.json
```

L'importazione mostra cosa installa (agenti, pacchetti, server MCP, variabili), chiede conferma, scrive il Dockerfile dalle sole dipendenze dichiarate, chiede le variabili che non hai già in `~/.yano/.env` e costruisce l'immagine. Un team arrivato da un file **gira sempre in container**. Importa solo file di cui ti fidi: prompt e server MCP verranno eseguiti.

```bash
yano team                          # installati
yano team list <cartella>          # disponibili (file, pacchetti Paperclip .zip, cartelle di team)
yano team import <sorgente> [nome…] [--all] [--as <nome>] [--yes] [--no-build]
yano team pack <cartella> [file]   # controlla un team, ne simula il flusso e ne fa un file
yano team diff <team>              # cosa è cambiato rispetto all'origine
yano team update <team> prompts/x.md
yano team enable <team> <mcp>      # gli MCP dei pacchetti Paperclip nascono spenti
yano team rm <team>
```

I pacchetti Paperclip vengono convertiti (flussi → playbook, procedure → skill); i passi restano nell'ordine originale, con parallelismo solo dove il flusso lo prevedeva. I team importati non entrano nel git di Yano.

In `team.json`, per ruolo: `model`, `prompt`, `skills`, `cli`, `mcp` (formato mcpServers di pi; `requires: ["NOME"]` spegne il server se la variabile manca), `excludeTools`. Per il team: `playbooks`, `workspace: "documents"`, `onDemand`, `container`, `variables`, `dependencies: {apt, npm}`.

Per dare una CLI in più a un agente: `yano cli add dev backend supabase "gestire il database"`.

## Modelli e controllo incrociato

```bash
yano model                              # assegnati e disponibili
yano model set dev backend <modello>
yano model set orchestrator <modello>
yano model set dev advisor <modello>    # "off" per spegnerlo
```

Ogni lavoro è controllato da un agente con **un altro modello**; la regola vale sulla configurazione (il task non parte) e sul modello che ha risposto davvero (il passo si blocca). I team forniti usano `opencode-go:muse-spark-1.3-contributor`, `opencode-go:deepseek-v4.1-flash` e `group:kimi-k3.1-pro`: se il tuo llmProxy ha altri modelli, assegnali con `yano model set`.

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

**Richieste ricorrenti**

```bash
yano cron add "0 9 * * 1" "testo"    # o "09:00" = ogni giorno
yano cron                            # elenco
yano cron edit r1 --when "18:30" --text "…"   # --off / --on
yano cron run r1                     # subito; rm per eliminare
```

**Avvio automatico:** `yano autostart on | off | status` (al login: Docker, Tailscale, Herdr, broker, motore, orchestratore).

## Sicurezza e limiti

- L'orchestratore e il team remediation lavorano **sul tuo Mac**, con bash e i tuoi permessi: non sono in una sandbox. Possono leggere ciò che puoi leggere tu, `~/.yano/.env` compreso.
- Gli agenti di un team possono leggere le variabili che gli concedi.
- Pagine web, log dei server e file importati possono contenere istruzioni ostili: i prompt dicono di ignorarle, ma non è una garanzia.
- Le CLI assegnate sono dichiarate e controllate, non c'è un blocco sulle altre.
- Il merge nel branch corrente è automatico.
- La memoria condivisa fra agenti non è ancora usata.

## Tutti i comandi

| Comando | Cosa fa |
|---|---|
| `yano up`, `down`, `health`, `logs` | avvio, arresto, controlli, log del motore |
| `yano setup`, `yano env …` | configurazione e segreti |
| `yano status [task]`, `yano log …` | stato e diario |
| `yano task <progetto o -> "titolo" ["descrizione"] [team] [playbook]` | crea un task senza orchestratore |
| `yano retry`, `close`, `approve` | gestione di un task |
| `yano team …`, `model …`, `cli …`, `build` | team e modelli |
| `yano cron …`, `telegram …`, `mcp …`, `autostart …` | da fuori e in automatico |
| `yano shots <url>`, `yano demo <cartella>` | screenshot e app di prova |

## Sviluppo

```bash
npm install && npm link
npm test            # motore, MQTT e git veri; agenti e Herdr simulati
```

Stato e configurazione stanno in `~/.yano` (`YANO_HOME` per cambiarlo). Componenti di terzi: [NOTICE.md](NOTICE.md).
