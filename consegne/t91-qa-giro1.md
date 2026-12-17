# QA t91 giro 1 — Prove pesanti una alla volta (gate)

Commit controllato: `2b2d75f47f54d7bacc1bd70884eb2b1bbc925a3a` (branch `yano/t91`).
Nessun file di codice modificato dal QA. Il task **non ha interfaccia** (nessuna pagina nel diff,
frontend saltato dal piano): niente browser, niente misure desktop/telefono/tablet, niente screenshot.

Questo è il secondo controllo del passo QA sullo stesso task (il primo è `consegne/t91-qa.md`, sul
commit `a819ad186`). Qui verifico **il commit nuovo** `2b2d75f`, che cambia `src/heavy.mjs`,
`src/preflight.mjs`, `src/daemon.mjs` (baseline del preflight nel semaforo) e i test.

## Perché un secondo giro

La review di sicurezza aveva riprodotto tre difetti su `src/heavy.mjs` (`consegne/t91-security-repro/`),
poi il backend li ha corretti in `2b2d75f` (lock pubblicato con `link` atomico, grazia sui corpi
illeggibili, recupero serializzato su `<file>.recover`, heartbeat). Ho riprovato **le loro stesse
riproduzioni** e i test del progetto, non solo letto il diff.

## Criteri del piano e verifica

| # | Criterio | Esito | Come l'ho provato |
|---|----------|-------|-------------------|
| 1 | Una sola prova pesante alla volta in tutto il daemon | pass | Sonda QA mia su `createHeavyGate` (default): 3 callback concorrenti, `max concorrenza = 1`. `consegne/.../load.mjs`: 600 prove, `entrateSenzaLock=0 coppieSovrapposte=0`. `test/daemon-heavy-suite.test.mjs` contatore reale: `max = 1` |
| 2 | Coda FIFO | pass | Sonda: ordine `1,2,3` coi risultati in ordine; `test/heavy.test.mjs` FIFO |
| 3 | `onWait(owner)` una sola volta | pass | Sonda: 1 notifica su 2 prove in contesa; `test/heavy.test.mjs` |
| 4 | `fn` eseguita solo dopo l'acquisizione, risultato/errore invariati | pass | Sonda + `test/heavy.test.mjs` (valore `42`, errore propagato) |
| 5 | Rilascio in `finally` anche su eccezione e timeout | pass | Sonda: lock assente dopo; `test/heavy.test.mjs` |
| 6 | Lock `{version,pid,token,taskId,step,kind,at}`, file 0600 | pass | Sonda: `mode=0600`, 7 chiavi attese |
| 7 | Token casuale: un vecchio proprietario non cancella il lock altrui | pass | Sonda: token del proprietario intatto in contesa; `test/heavy.test.mjs` |
| 8 | PID vivo ⇒ lock mai rubato | pass | Sonda + `test/heavy.test.mjs` + `test/daemon-heavy.test.mjs` (byte del lock identici) |
| 9 | PID morto o stale ⇒ recupero e ripresa coda | pass | Sonda: figlio reale ucciso ⇒ recupero in **2 ms**; `test/heavy.test.mjs` processo figlio reale |
| 9b | **Nuovo**: lock creato vuoto (finestra a 0 byte) non rubato | pass | `repro/det3.mjs`: `entrato? false` (atteso false) — era il difetto 1, ora chiuso |
| 9c | **Nuovo**: recupero stale atomico (due recuperatori) | pass | `repro/stale4.mjs`: 200 round, `maxConcorrenza sempre 1` — era il difetto 2, ora chiuso |
| 9d | **Nuovo**: coda non appesa su PID riusato/fermo | pass | `repro/stall.mjs`: `prova eseguita=true` dopo 3 s (atteso true) — era il difetto 3, ora chiuso. Sonda: PID vivo + lock fermo oltre `staleMs` ⇒ recuperato |
| 9e | **Nuovo**: `.recover` orfano di un recuperatore morto oltre la grazia | pass | Sonda: `.recover` vecchio ⇒ coda riprende, file rimosso; `test/heavy.test.mjs` |
| 9f | **Nuovo**: heartbeat protegge una prova lunga | pass | Sonda + `test/heavy.test.mjs` "heartbeat: una prova lunga non viene scavalcata" |
| 10 | Nessun busy-wait: MQTT/event loop mai bloccati | pass | Solo I/O asincrono in `src/heavy.mjs`; `test/heavy.test.mjs` attesa con sleep |
| 11 | Errori I/O non di contesa NON aprono un percorso non serializzato | pass | Sonda: gate su path non creabile ⇒ l'errore risale, `fn` mai eseguita |
| 12 | `testsStep` (suite locale e `testsInBox`) passa dal gate | pass | `src/daemon.mjs:853`, unico call site di `ensureReport`/`testsInBox` |
| 12b | **Nuovo**: baseline del preflight passa dal gate | pass | `src/daemon.mjs:2556` inietta `heavy`; `src/preflight.mjs` la usa; `test/preflight.test.mjs` "la baseline passa dal semaforo, una sola volta" verde |
| 13 | `updateDeps.suite` (self-update) passa dal gate | pass | `src/daemon.mjs:429`; `test/daemon-heavy.test.mjs` + `test/daemon-selfupdate.test.mjs` |
| 14 | `visualStep` passa dal gate solo se `visualApplicable` | pass | `src/daemon.mjs:1136-1140`: la `heavy.run` sta dentro il ramo `visualApplicable ? … : skipped` |
| 15 | `stabilityStep`/`parityStep` un solo turno | pass | `src/daemon.mjs:632`, `:673`: le due `runSide` nella stessa callback |
| 16 | `task.engineBusy` prima dell'attesa, ripulito nei `finally` | pass | `:628/:848/:1031/:1136` impostano, `:634/:678/:879/:1042/:1146` cancellano in `finally`; `workable()` (`:1527`) tiene il task fermo |
| 17 | Cronometro del passo solo nel dispatch successivo | pass | `:351-353`: `await testsStep(...)` prima di `a.since = Date.now()` |
| 18 | `durationMs` solo esecuzione | pass | `test/daemon-heavy-suite.test.mjs`: con lock tenuto, `durationMs < 5000` e attesa registrata |
| 19 | Attesa visibile: log + history `heavy_wait` + `save(task)` | pass | `src/daemon.mjs:183-187`; `test/daemon-heavy-suite.test.mjs` verifica testo `/^in attesa del turno: (suite\|baseline\|stability\|parità\|QA visuale)$/` e log |
| 20 | Cache per commit invariata | pass | `test/daemon-merge-report.test.mjs` 2/2, `test/heavy.test.mjs` |
| 21 | Nessuna dipendenza nuova | pass | `grep '^import' src/heavy.mjs` ⇒ solo `node:fs`, `node:path`, `node:crypto`; diff `package.json`/`package-lock.json` vuoto |
| 22 | Il semaforo non entra in `tests.mjs`/`visual.mjs` | pass | `git diff a819..HEAD -- src/tests.mjs src/visual.mjs src/Dockerfile` vuoto |
| 23 | Nessuna nuova rotta HTTP, comando CLI o argomento MQTT | pass | diff `src/` senza `createServer`/`listen`/`op:` nuovi |
| 24 | Documentazione aggiornata | pass | `docs/api-contract.md` sezione t91 (A/B/C/Test) + `README.md` menzionano preflight e recupero |

## Suite eseguite su `2b2d75f`, HOME/TMPDIR isolati

| File | Esito |
|------|-------|
| `test/heavy.test.mjs` | 16/16 |
| `test/daemon-heavy.test.mjs` | 1/1 |
| `test/daemon-heavy-suite.test.mjs` | 2/2 |
| `test/preflight.test.mjs` | 4/4 |
| `test/daemon-selfupdate.test.mjs` | 9/9 (20 run, 0 fail) |
| `test/daemon-box.test.mjs` | 2/2 |
| `test/daemon-pyramid.test.mjs` | 12/12 |
| `test/daemon-merge-report.test.mjs` | 2/2 |
| `test/no-local-suite.test.mjs` | 6/6 |

Sonda QA mia, indipendente dai test del progetto (`consegne/t91-qa-probe/probe.mjs`): **7/7 verdi**
(concorrenza, PID vivo, PID riusato, `.recover` orfano, PID morto reale, errore I/O, campi lock).
Riproduzioni della security riprovate su questo commit: `det3` (chiuso), `stale4` (chiuso),
`stall` (chiuso), `load` (0 sovrapposizioni), `trace`, `mech` (0 unlink su file vuoti).

## Note non bloccanti

- `repro/stale3.mjs` dà `maxConcorrenza=2`, ma è un **artefatto dello script**: inietta
  `alive: () => false` **per entrambi** i gate, quindi ogni lock scritto è subito "stale". Lo stesso
  script con la liveness di default dà `1` (documentato in `repro/README.md`, confermato dalla sonda).
- `repro/partial.mjs`: un corpo JSON valido ma **senza `pid`** viene classificato "in creazione"
  dentro la grazia (5 s) e solo dopo recuperato. Non è un difetto: nessun proprietario reale scrive
  un corpo senza `pid` (il gate lo pubblica sempre con `link` atomico), quindi non c'è nessuna prova
  pesante che giri in parallelo — l'acquisizione è solo ritardata.
- **Flake non attribuibile a t91**: in una run su 32 `test/daemon-selfupdate.test.mjs` ha dato
  `stopped` invece di `started` su "incarico aperto". Il file di test è **identico** alla baseline
  `a819ad186`, e su 30 run successive (20 worktree + 10 baseline in `/tmp/t91-base-qa`) non si è più
  ripetuto (0/30). Non è una regressione di questo task.

## Misure provate e non provate

- Provato: misure indirette sul comportamento del daemon (broker MQTT vero con `aedes`, progetti git
  usa e getta, HOME/TMPDIR temporanei) e una sonda QA scritta da me; le riproduzioni della security
  rilanciate sul commit nuovo.
- **Non provato**: nessun browser (task senza interfaccia); nessuna misura desktop/telefono/tablet;
  nessuno screenshot; nessuna esecuzione dell'intera `npm test` (il brief dice che il rapporto del
  motore vale per questo commit — la suite completa è verde su `2b2d75f`); `parityStep`/`visualStep`
  non esercitati end-to-end con app vere (mancano app di prova nel task), verificati staticamente sui
  call site; nessuna esecuzione su iPhone/Safari reale (non pertinente: nessuna interfaccia).

## Difetti

Nessuno bloccante.
