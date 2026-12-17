# QA t91 — Prove pesanti una alla volta (gate, giro 0)

Commit controllato: `a819ad186` (branch `yano/t91`). Nessun file di codice modificato dal QA.
Il task non ha interfaccia (frontend saltato, nessuna pagina nel diff): criteri provati con script,
comandi e chiamate API, senza browser né screenshot.

## Criteri del piano e verifica

| # | Criterio | Esito | Come l'ho provato |
|---|----------|-------|-------------------|
| 1 | Una sola prova pesante alla volta in tutto il daemon | pass | Sonda QA indipendente su `createHeavyGate`: 5 callback concorrenti, `max concorrenza = 1`; due istanze distinte sullo stesso file (caso vecchio/nuovo motore): `max = 1`. In più `test/heavy.test.mjs` (10/10) e `test/daemon-heavy.test.mjs` (1/1) |
| 2 | Coda FIFO | pass | Sonda: ordine `a,b,c,d,e` con risultati invariati e in ordine |
| 3 | `onWait(owner)` una sola volta | pass | Sonda: 4 attese per 5 prove, primo owner = `b`; sonda "PID vivo": `onWait` chiamata 1 volta in 300 ms |
| 4 | `fn` eseguita solo dopo l'acquisizione, risultato/errore invariati | pass | Sonda: errore `boom` propagato identico; `test/heavy.test.mjs` valore `42` |
| 5 | Rilascio in `finally` anche su eccezione e timeout | pass | Sonda: lock assente dopo eccezione; `test/heavy.test.mjs` "ETIMEDOUT ... non avvelena il turno successivo" |
| 6 | Lock `{version,pid,token,taskId,step,kind,at}`, file 0600 | pass | Sonda: `mode=600`, schema con le 7 chiavi attese |
| 7 | Token casuale: un vecchio proprietario non cancella il lock altrui | pass | `test/heavy.test.mjs` "token vecchio non cancella il lock del nuovo proprietario"; sonda: token del proprietario vivo intatto dopo 300 ms di contesa |
| 8 | PID vivo ⇒ lock mai rubato (finestra riavvio) | pass | Sonda + `test/heavy.test.mjs` + `test/daemon-heavy.test.mjs` (lock esterno vivo ⇒ `suiteCalls === 0`, byte del lock identici) |
| 9 | PID morto o lock stale ⇒ recupero e ripresa coda | pass | Sonda: figlio reale `SIGKILL` ⇒ recupero in ~2 ms, lock rimosso; lock illeggibile `{non-json` recuperato; `test/heavy.test.mjs` processo figlio reale |
| 10 | Nessun busy-wait: MQTT/event loop mai bloccati | pass | Sonda: 23 tick di `setInterval(10ms)` durante 250 ms di attesa; `test/heavy.test.mjs` "attesa con sleep asincrono" |
| 11 | Errori I/O non di contesa NON aprono un percorso non serializzato | pass | Sonda: gate su `/proc/1/denied/heavy.lock` ⇒ `ENOENT` risale, `fn` mai eseguita; `test/heavy.test.mjs` `ENOTDIR` |
| 12 | `testsStep` (suite locale e `testsInBox`) passa dal gate | pass | `src/daemon.mjs:853` (unico call site di `ensureReport`/`testsInBox`); `test/no-local-suite.test.mjs` 6/6 |
| 13 | `updateDeps.suite` (self-update) passa dal gate | pass | `src/daemon.mjs:429` con `rawUpdateSuite` catturata a riga 422 (la guardia vieta la regressione `() => updateDeps.suite(dir)`); `test/daemon-selfupdate.test.mjs` 9/9, `test/daemon-heavy.test.mjs` 1/1 |
| 14 | `visualStep` passa dal gate solo se `visualApplicable` | pass | `src/daemon.mjs:1136-1140`: la `heavy.run` sta dentro il ramo `visualApplicable(task) ? … : {status:"skipped"}`. Lo skip non prende il turno |
| 15 | `stabilityStep` (due `runSide`) e `parityStep` (vecchia+nuova) un solo turno | pass | `src/daemon.mjs:632` e `:673`: le due chiamate stanno nella stessa callback di `heavy.run`. `test/daemon-refactor.test.mjs`, `test/daemon-pyramid.test.mjs` 12/12 |
| 16 | `task.engineBusy` prima dell'attesa, ripulito nei `finally` | pass | `:628/:848/:1031/:1136` impostano, `:634/:678/:879/:1042/:1146` cancellano in `finally` |
| 17 | Cronometro del passo solo nel dispatch successivo, attesa fuori da tempi/timeout | pass | `:351-353`: `await testsStep(...)` prima di `a.since = Date.now()` |
| 18 | `durationMs` solo esecuzione | pass | `runSuite` misura da riga 92 dentro `tests.mjs`; l'attesa avviene prima, in `daemon.mjs`. Nessun rapporto contaminato |
| 19 | Attesa visibile: log + history `heavy_wait` + `save(task)` | pass | `src/daemon.mjs:183-187`; `test/daemon-heavy.test.mjs` verifica `/aggiornamento in attesa del turno: suite/` nel log; `.yano/logs` scritto da `save` |
| 20 | Cache per commit invariata | pass | `test/heavy.test.mjs`+`test/daemon-merge-report.test.mjs` 2/2 (un rosso vecchio non ferma il commit corrente senza rieseguire) |
| 21 | Nessuna dipendenza nuova (solo `node:fs`, `node:path`, `node:crypto`, timer) | pass | `grep '^import' src/heavy.mjs` ⇒ esattamente quei tre; `git diff main...HEAD -- package.json package-lock.json` vuoto |
| 22 | Il semaforo non entra in `tests.mjs`/`visual.mjs` | pass | `grep -c heavy src/tests.mjs src/visual.mjs` ⇒ 0 e 0 |
| 23 | Nessun nuovo metodo/rotta HTTP, comando CLI o argomento MQTT | pass | `docs/api-contract.md:12337-12338` lo dichiara; nessun `createServer`/`listen` nuovo nel diff |
| 24 | Documentazione aggiornata | pass | `docs/api-contract.md` sezione t91 (A/B/C/Test), `README.md:395-397` |

## Suite eseguite (file toccati), HOME/TMPDIR isolati

| File | Esito |
|------|-------|
| `test/heavy.test.mjs` | 10/10 |
| `test/daemon-heavy.test.mjs` | 1/1 |
| `test/daemon-selfupdate.test.mjs` | 9/9 |
| `test/daemon-box.test.mjs` | 2/2 |
| `test/daemon-pyramid.test.mjs` | 12/12 |
| `test/daemon-merge-report.test.mjs` | 2/2 |
| `test/no-local-suite.test.mjs` | 6/6 |
| `test/stall.test.mjs` | 11/11 |
| `test/suite-sandbox.test.mjs` | 7 pass / 2 skipped dichiarati dal file |

## Mutation check (i test mordono davvero?)

Ho rotto `src/heavy.mjs` e verificato che i test cadano, poi ripristinato (`md5` identico all'originale):

| Mutazione | Esito atteso | Esito |
|-----------|--------------|-------|
| rilascio non cancella il lock | test rossi | 5 fail |
| nessun `finally` attorno a `fn` | test rossi | 5 fail |
| `alive()` sempre falso (PID vivo scavalcato) | test rossi | 2 fail |
| `done()` chiamata subito invece che all'acquisizione | FIFO/serializzazione rotte | crash del gate e sonde rosse |

## Difetti

Nessuno bloccante. Una nota non attribuibile a t91:

- **Nota (non difetto di t91)**: `test/ensure-report.test.mjs` "primo fallimento: la ricerca sul
  testo completo sopravvive al troncamento" è instabile (circa 2-3 volte su 12 con `--test` intero,
  0/8 con `--test-name-pattern`). Riprodotto **anche sulla baseline** `/tmp/t91-base` (2/12): il file
  e la sua `md5` sono identici fra baseline e worktree, quindi non è una regressione di questo task.
  Step responsabile: backend, ma di un task sulla suite — non di t91.

## Misure provate e non provate

- Provato: misure indirette sul comportamento del daemon (broker MQTT vero con `aedes`, progetti git
  usa e getta, HOME/TMPDIR temporanei, segreti finti) e una sonda QA scritta da me, indipendente dai
  test del progetto.
- **Non provato**: nessun browser (task senza interfaccia); nessuna misura desktop/telefono/tablet;
  nessuno screenshot; nessuna esecuzione della suite completa (il rapporto del motore vale per questo
  commit, come da brief); `parityStep` e `visualStep` non esercitati end-to-end con app reali
  (mancano app di prova nel task) — verificati per via statica sui call site.
