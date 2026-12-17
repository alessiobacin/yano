# t90-101 — security (gate), giro 2

Task: **Contratto di prova nel piano** (v39). Commit osservato: `f5a8532d9`. Suite non rilanciata, come richiesto; verifiche mirate con script in `/work/tmp/t90`. Nessun codice del progetto modificato.

## Esito dei difetti precedenti

- **D1 corretto nel percorso normale**: `src/tests.mjs:86-93` e `src/sandbox.mjs:50-53` non eseguono più `node`, `npm` o `curl` senza container. I vecchi PoC `nodebypass.mjs` e `npmbypass.mjs` ora danno `proof ok: false | hit canary: []`; la prova è `not_run`.
- **D2 parzialmente corretto**: `src/tests.mjs:67` ora controlla ogni argomento URL. I vecchi PoC con secondo URL `http://169.254.169.254/...` o `http://10.0.0.5/...` sono rifiutati. Resta però il bypass HTTPS descritto sotto.

## Nuovi difetti bloccanti

### D3 — symlink di `declared.json`: il motore sovrascrive un file arbitrario fuori dal worktree

**Dove**: `src/tests.mjs:97-100` (`declaredReportPath`, `mkdirSync`, `writeFileSync`). `.yano/` è ignorato da git (`.gitignore:5`) ed è modificabile dall'agente nel worktree.

Il motore scrive il rapporto sul filesystem dell'host seguendo un symlink preesistente. Un agente può creare `.yano/tests/declared.json -> <file fuori dal progetto>`; al termine di una prova valida, yano sovrascrive la destinazione con i privilegi del motore. Questo viola il confine dichiarato in `docs/api-contract.md:12081-12082` e permette perdita/corruzione di dati di altri task o dell'utente.

Riprodotto due volte in una cartella temporanea, anche attraverso il ramo normale con `isolated` che simula un container (quindi senza usare il runner finto `run`):

```text
prima:   victim.json = "ORIGINALE"
         project/.yano/tests/declared.json = symlink a victim.json
risultato: {"ok":true,"victimOverwritten":true,"stillSymlink":true}
```

La destinazione fuori dal progetto contiene il JSON `{"version":1,"reports":[...]}`; il symlink resta tale. Non è necessario che il comando della prova scelga la destinazione: la crea l'agente prima di consegnare il piano.

**Correzione attesa**: non seguire symlink né nel percorso `.yano/tests` né nel file del rapporto. Verificare il percorso canonico dentro la radice reale del progetto e aprire il file con `O_NOFOLLOW` (oppure scrivere in una directory di rapporti non controllabile dall'agente), con errore sicuro invece di seguire la destinazione.

**Test TDD**: creare un file-canary fuori dal progetto e un symlink `declared.json` verso di esso; `runDeclared` deve rifiutare/riportare errore e il canary deve restare invariato. Ripetere con `.yano/tests` stesso symlink. Coprire anche il caso di file regolare legittimo, che deve continuare a essere aggiornato.

### D4 — il controllo SSRF accetta qualsiasi destinazione privata/metadata se usa `https://`

**Dove**: `src/tests.mjs:58-67`. `PROOF_CURL_URL = /^https:\/\/|^http:\/\/(?:127\.0\.0\.1|localhost).../` ha un ramo `https://` senza alcun controllo su host o indirizzo, in contraddizione con il commento «mai IP privati/metadata» della riga 58.

`validProof` restituisce `true` per tutti questi comandi:

```text
curl -sf https://169.254.169.254/latest/meta-data/iam/security-credentials/
curl -sf https://10.0.0.5/admin
curl -sf https://192.168.1.10/admin
curl -sf https://127.0.0.1:3102/admin
curl -sf https://localhost:3102/admin
curl -sf https://[::1]/admin
curl -sf https://[fd00::1]/admin
curl -sf http://127.0.0.1:3102/health https://169.254.169.254/latest/meta-data/
curl -sf http://127.0.0.1:3102/health https://10.0.0.5/admin
```

Quindi la correzione D2 ferma solo il secondo URL **HTTP**; lo stesso URL HTTPS passa sia come primo sia come URL successivo. Con `YANO_TESTS_NET` aperto (configurazione supportata in `src/sandbox.mjs:18`) il comando raggiunge la rete interna dal container. In questo ambiente Docker è assente e il fallback blocca l'esecuzione: è dimostrato il bypass di validazione, non una richiesta metadata realmente ricevuta.

**Correzione attesa**: validare ogni URL con `new URL` e applicare il controllo di destinazione a prescindere dallo schema. Per HTTPS rifiutare loopback, RFC1918, link-local, ULA, multicast e nomi locali; riusare la classificazione già presente in `src/design.mjs:39-81`. Se sono ammessi hostname esterni, risolvere e controllare tutti gli indirizzi prima dell'esecuzione, mantenendo redirect disabilitati.

**Test TDD**: tutti gli URL sopra devono rendere `validProof` falso, inclusi quando seguono un loopback HTTP legittimo; aggiungere un hostname finto risolto in `127.0.0.1`/`10.0.0.5` e verificare che `runDeclared` non invochi il runner. Mantenere validi un loopback HTTP e un HTTPS pubblico.

## Scanner deterministico

Tutti e tre i rilievi sono **falsi positivi dimostrati**; eccezioni proposte in `suppressions`:

1. `broker/test/mfa-login.test.mjs:67`: elenco negativo di `isTailnetAddress`; nessun socket o `listen`, e `0.0.0.0` è esplicitamente rifiutato.
2. `broker/test/release.test.mjs:51`: fixture testuale dell'output di `ss`; nessun bind reale.
3. `src/scan.mjs:184`: regex del rilevatore CORS, non una risposta HTTP; il file non crea server né imposta header.

## Rischio residuo non bloccante

- `sandbox: false` continua a chiamare `runLocal` (`src/tests.mjs:87-88`) ed è passato dal daemon (`src/daemon.mjs:601`). È un opt-out API documentato esclusivamente per i test del motore (`docs/api-contract.md:8647-8649`), senza interruttore ambiente: non segnalato come nuovo difetto, ma non va usato su piano/codice non fidato.
- HTTPS pubblico resta un canale di egress quando `YANO_TESTS_NET` viene aperto; la chiusura rete `none` predefinita resta la mitigazione principale.

## Errore di consegna

`yano_submit` non è stato registrato: `[ERROR] oldBugs vale solo nelle consegne di lavoro`. Causa: campo `oldBugs: []` incluso per errore nel submit del gate security. Come indicato dal brief, nessun ulteriore retry; serve ripresa/decisione del coordinatore. Il verdetto richiesto era **failed** con D3 e D4 bloccanti.
