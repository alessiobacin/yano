# t63 — self-update fermo: suite rossa su main 32e3f9e (passo work)

## Sintesi

- **Il rosso originario del Mac non è riprodotto qui** e non è classificato: in questo container
  `docker` non esiste, quindi il ramo `mode: "container"` di `src/sandbox.mjs` non è eseguibile, e i
  rapporti del Mac (`<ROOT>/.yano/tests/32e3f9e….json`, `~/.yano/update.json`) non sono raggiungibili
  (vietati e non montati; il coordinatore ha confermato di non poterli fornire).
- **Causa dimostrata e riparata**: il self-update **non rieseguiva la suite** quando per lo stesso
  commit c'era già un rapporto rosso in cache. `main` non cambia commit con un retry, quindi
  `yano update retry` rileggeva il vecchio verdetto e tornava `tests_failed` senza eseguire nulla:
  la coda restava ferma per sempre, anche ad ambiente corretto. Questo non spiega il primo rosso, ma
  è ciò che **oggi** tiene motore e coda in `tests_failed`.
- **Correzione**: diff minimo su 3 file di `src` + 1 punto di contratto. Test: 4 regressioni nuove
  (una unit, due sul vero percorso self-update/retry, una guardia sulla cablatura). Suite completa:
  **889 test, 886 pass, 0 fail, 3 skipped, exit 0, 237 s**, due run consecutive.

## 1. Rapporti e log del Mac: non disponibili

| Dato | Percorso sul Mac | Perché manca |
|---|---|---|
| rapporto della suite sul commit | `<ROOT motore>/.yano/tests/<sha>.json` (`reportPath`, `src/tests.mjs`) | non montato nel container; il `~/.yano` reale è vietato |
| stato dell'aggiornamento | `~/.yano/update.json` | idem |
| testo dell'avviso | Telegram / diario del task che ha innescato l'update | fuori dal container |

L'elenco dei test falliti iniziali (nome, asserzione, exit code, durata) **non è quindi elencabile**:
non ho inventato una causa per il primo rosso. Tutto quello che segue è riprodotto in locale.

## 2. Riproduzione della suite (comandi ed esiti)

Comando, lo stesso che lancia il motore (`suiteCommand` → script `test`, con
`test/scrub-env.mjs`), HOME e TMPDIR isolate in `/work/tmp/t63`:

```
HOME=/work/tmp/t63/home TMPDIR=/work/tmp/t63/tempN npm test --silent
```

| # | Quando | Condizione | exit | test | pass | fail | skip | durata | log |
|---|---|---|---|---|---|---|---|---|---|
| A | prima | worktree senza `broker/node_modules` | **1** | 716 | 629 | **84** | 3 | — | `suite-main-32e3f9e.log` |
| B | prima | dopo `npm ci` in `broker/` | 0 | 885 | 882 | 0 | 3 | 238 874 ms | `suite-run2.log` |
| C | prima | ripetizione | 0 | 885 | 882 | 0 | 3 | 235 385 ms | `run1.log` |
| D | prima | `node_modules` in sola lettura (`chmod -R a-w`, poi ripristinato) | 0 | 885 | 882 | 0 | 3 | 239 047 ms | `run-ro.log` |
| E | dopo il fix | suite completa | non catturato (background) | **889** | **886** | **0** | 3 | 237 178 ms | `run-final.log` |
| F | dopo il fix | ripetizione | **0** | **889** | **886** | **0** | 3 | 237 507 ms | `run-final2.log`, `run-final2.exit` |

- **A non è il rosso del Mac.** Gli 84 fallimenti sono tutti lo stesso errore di caricamento del file
  di test: `Cannot find package 'ssh2'` (84 occorrenze, nessun altro errore). È un artefatto di questo
  worktree: le dipendenze del broker si installano con `src/install.mjs:178` (`npm ci --omit=dev` in
  `broker/`) e il passo `deps` dell'update le reinstalla solo se cambiano i manifest del broker, che
  t61 non tocca.
- **D non è il container**: il mount `:ro` è una sola condizione di `runIsolated`; mancano rete
  chiusa, HOME/TMPDIR e immagine del container.
- **Skip (3, tutti motivati dal test)**: 2 × «container vero» di `test/suite-sandbox.test.mjs`
  (`skip: "docker o immagine yano-base assenti"` — restano saltati anche nel container vero, il docker
  CLI non è in `teams/yano-base.Dockerfile`) e «sorgenti: pacchetto zip» (`zip`/`unzip` assenti qui,
  presenti nell'immagine: **nel container del Mac quel test gira e qui no**, unica differenza di
  copertura che conosco).

## 3. Causa dimostrata: il retry non rieseguiva la suite (verdetto rosso in cache)

Prima della correzione, `ensureReport` (`src/tests.mjs:143`) riusava **qualunque** rapporto in cache
per lo stesso commit:

```js
const cached = readReport(projectRoot, commit);
if (cached) return { report: cached, file: reportPath(projectRoot, commit), cached: true };
```

La chiave della cache è `head(suiteDir)`; per il self-update `suiteDir` è la checkout del motore e un
`retry` **non sposta** il commit. Quindi: suite rossa su `32e3f9e` → rapporto rosso in cache →
`yano update retry` (`selfupdate.retry` → `execute` → suite) ritrova lo stesso verdetto, non esegue
niente e riscrive lo stesso `reason`. La coda resta in `tests_failed` e nessuna correzione d'ambiente
può uscirne: solo un commit nuovo cambia la chiave.

Perché le prove non lo vedevano: `test/daemon-selfupdate.test.mjs` **inietta** la suite
(`suiteStatus`), scavalcando la cache. Nessuna prova attraversava il percorso reale.

Prove raccolte (prima ⇒ rosso, dopo ⇒ verde), dal test sul percorso vero:

| Prova | Prima della correzione | Dopo |
|---|---|---|
| `retry sullo stesso commit: la suite riesegue e con esito verde si esce da tests_failed` | ✖ `AssertionError: la suite è stata rieseguita sullo stesso commit` (contatore dei giri `x` invece di `xx`) | ✔ verde |
| `retry sullo stesso commit con nuovo esito rosso: vale il verdetto nuovo, nessun finto successo` | ✖ `AssertionError: la suite è stata rieseguita` | ✔ verde |
| `retry esplicito: un rapporto rosso in cache non si riusa, le altre chiamate sì` | ✖ `il verdetto rosso non si riusa: la suite è rieseguita` | ✔ verde |

## 4. Correzione (diff minimo)

1. `src/tests.mjs` — `ensureReport` accetta `reuseFailed` (default `true`): con `false` un rapporto
   rosso in cache non si riusa, il verde sì. **Le altre chiamate non cambiano** (la suite dei task
   resta come prima, come chiesto).
2. `src/selfupdate.mjs` — nuova `updateSuite(dir)` = `ensureReport({ …, reuseFailed: false })`, ed è
   il default di `execute` (prima era un `ensureReport` senza l'opzione).
3. `src/daemon.mjs` — `suite: update.suite ?? selfUpdateApi.updateSuite`, così la cablatura di
   produzione è la stessa funzione: niente più copia locale del default.
4. `docs/api-contract.md` — §v14 D1 (nuovo punto: il retry non riusa il verdetto rosso) e criterio di
   accettazione 8 (rieseguire la suite sullo stesso commit, vale l'esito nuovo).

Nessun timeout toccato, nessun test rimosso o saltato, nessuna asserzione cancellata; conteggio test
885 → 889.

## 5. Test di regressione aggiunti

| File | Test |
|---|---|
| `test/tests.test.mjs` | `retry esplicito: un rapporto rosso in cache non si riusa, le altre chiamate sì` — rosso riusato dalla chiamata normale (comportamento invariato), rieseguito con `reuseFailed: false`; poi verde nuovo ⇒ si esce dal rosso e il verde torna in cache |
| `test/selfupdate.test.mjs` | `retry sullo stesso commit: la suite riesegue e con esito verde si esce da tests_failed` — `execute` **senza** suite iniettata: prima `tests_failed`, poi retry con l'ambiente corretto ⇒ contatore `xx`, nuovo rapporto `passed`, fase `restarting` |
| `test/selfupdate.test.mjs` | `retry sullo stesso commit con nuovo esito rosso: vale il verdetto nuovo, nessun finto successo` — secondo giro rosso con messaggio diverso ⇒ resta `tests_failed`, nessun riavvio, nel rapporto c'è il messaggio nuovo e non il vecchio |
| `test/no-local-suite.test.mjs` | `il retry del self-update non riusa un rapporto rosso: la suite di default è updateSuite` — guardia sulla cablatura in `daemon.mjs` (stesso stile delle altre guardie anti-aggiramento del file) |

## 6. Percorso con il motore vecchio (3206ec7) ancora in esecuzione

Fatto tecnico: dopo il merge il processo del motore è **ancora il codice vecchio**; la correzione è
attiva solo dopo il riavvio che l'update stesso fa a suite verde. Come si comporta il retry nel
frattempo:

- La cache è indicizzata su `head(suiteDir)`. Il merge di questo task crea un **commit nuovo** su
  `main`, quindi il rapporto rosso di `32e3f9e` **non è più la chiave**: il codice vecchio esegue la
  suite comunque. Il caso normale (merge → update → suite verde → riavvio → codice nuovo) **non
  richiede nessuna azione del coordinatore**; il vincolo è già coperto dalla prova esistente «stesso
  commit: stesso rapporto…; commit nuovo = nuovo rapporto» (`test/tests.test.mjs`).
- **Caso residuo da dichiarare**: se la suite del commit nuovo fosse di nuovo rossa, il motore
  resterebbe sul codice vecchio e il retry su *quel* commit sarebbe ancora un no-op. Per uscirne
  servirebbe un'azione esterna, in una delle due forme:
  1. un commit nuovo su `main` (chiave di cache nuova), oppure
  2. cancellare il solo rapporto di quel commit: `rm "<ROOT motore>/.yano/tests/<sha completo>.json"`
     — è un file del progetto del motore, **non** `~/.yano`, e non richiede di leggere o modificare
     nulla della home reale. Nessun agente deve toccare `~/.yano`.
  Questa azione la decide il coordinatore: **non** è necessaria nel caso normale e non l'ho
  automatizzata (sarebbe codice per un caso che non si è verificato).

## 7. Comandi ripetuti con esiti

| Comando | Esito |
|---|---|
| `node --import ./test/scrub-env.mjs --test --test-force-exit --test-timeout=60000 test/tests.test.mjs` | verde, 15/15 |
| `… test/selfupdate.test.mjs` | verde, 31/31 |
| `… test/no-local-suite.test.mjs` | verde, 5/5 |
| `… test/daemon-selfupdate.test.mjs` | verde, 9/9 |
| `… test/suite-sandbox.test.mjs` | verde, 7 pass 2 skip (docker/immagine assenti) |
| `… test/daemon-tests.test.mjs` | verde, 2/2 |
| suite completa E (`run-final.log`) | 889 test, 886 pass, 0 fail, 3 skip, 237 178 ms (exit non catturato: run in background) |
| suite completa F (`run-final2.log`) | exit 0, 889 test, 886 pass, 0 fail, 3 skip, 237 507 ms |

## 8. Limiti dichiarati (cose non provate)

- Il **rosso originario** su `32e3f9e` non è riprodotto né classificato (regresso / instabilità /
  immagine): senza il rapporto del Mac e senza il ramo `container` non ho prove. Resta aperto.
- **Il verde locale non prova che il Mac sia verde**: la prova finale è il retry del coordinatore dopo
  il merge (gestito da lui, come da incarico).
- Il retry che riesegue la suite copre il self-update. Per la **suite dei task** la cache resta
  invariata (scelta del coordinatore): un task che deve rieseguire la suite passa da un commit nuovo,
  com'era prima.
- `docker` assente e `unshare -n` non permesso (`Operation not permitted`): né il container né la rete
  chiusa sono stati riprodotti. `node_modules` in sola lettura è stata l'unica condizione del container
  riprodotta (run D).

## 9. Vincoli rispettati

Nessun commit, push o deploy; nessuna modifica a modelli/livelli, `teams/*/team.json`, team
`remediation`, branch o worktree di t59/t62 (mai aperti). Nessuna lettura o scrittura in `~/.yano` o
`~/.ssh` reali: HOME/TMPDIR solo dentro `/work/tmp/t63`, chiavi finte solo a pezzi. Nessun comando sul
host, nessun riavvio del motore. Porta 3100 e DB `yano_t63` non usati (nessun server avviato).
`node_modules` (radice e `broker/`) è in `.gitignore` e fuori dal diff; permessi ripristinati
(`drwxr-xr-x`).
