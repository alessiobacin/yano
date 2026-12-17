# t90-107 — security gate, controllo di seguito

Commit: `a44c6f34d`. Scope: solo `git diff 0718a0fdb2a462646a1ce2f182b99a3089d70a87..HEAD` e chiusura dei due difetti precedenti. Suite non rilanciata. Prove mirate eseguite in `/work/tmp/t90`; nessun codice del progetto modificato.

## Esito sintetico

**FAILED**. I PoC originari sono chiusi, ma entrambe le correzioni lasciano un bypass concreto nelle righe appena cambiate:

1. il rapporto non segue più un **symlink**, ma segue un **hard link** e sovrascrive lo stesso inode fuori dal progetto;
2. gli IP privati HTTPS letterali sono rifiutati, ma `localhost.` (FQDN con punto finale) e hostname risolti su loopback superano ancora il filtro.

## Verifica dei fix originari

- `src/tests.mjs:61-70,80`: tutti i vecchi casi HTTPS verso `169.254.169.254`, `10.0.0.5`, `127.0.0.1`, `localhost`, `[::1]`, `[fd00::1]`, incluso metadata come secondo URL, ora danno `validProof=false`.
- `src/tests.mjs:109-115`: ripetuto il PoC con `declared.json` symlink e isolamento simulato `mode='container'`. Risultato: `ok=false`, errore `rapporto non scrivibile: symlink fuori dal progetto`, canary ancora `ORIGINALE`.

## D5 — hard link di declared.json: sovrascrittura fuori dal worktree ancora riprodotta

**Dove**: `src/tests.mjs:109-115`. Il controllo `lstat().isSymbolicLink()` non riconosce un hard link; `realpath(folder)` resta dentro al progetto e `writeFileSync(file)` trunca/sovrascrive l'inode condiviso con la vittima.

PoC eseguito:

```js
fs.mkdirSync(path.dirname(declaredReportPath(dir)), { recursive: true });
fs.writeFileSync(victim, "ORIGINALE");              // victim fuori da dir
fs.linkSync(victim, declaredReportPath(dir));        // hard link, non symlink
const r = await runDeclared(dir, [entry], {
  run: async () => ({ status: 0, stdout: "ok", stderr: "" })
});
```

Output osservato:

```text
hardlink {"ok":true,"victim":"{\n  \"version\": 1, ... },"sameInode":true,"links":2}
```

Il file esterno è stato sostituito dal rapporto JSON. Un agente che lavora con lo stesso utente può creare un hard link verso un file posseduto dall'utente sullo stesso filesystem; non servono privilegi aggiuntivi. È la stessa perdita di dati del difetto symlink, con un tipo di collegamento non coperto dal fix.

**Correzione attesa**: non scrivere mai dentro un inode preesistente controllato dall'agente. Creare un file temporaneo nuovo nella directory verificata e sostituire la voce con rename atomico; rifiutare anche un rapporto preesistente con `nlink > 1` come difesa immediata. La directory dei rapporti deve essere fidata o l'operazione deve resistere alla sua sostituzione concorrente.

**Test TDD**: hard link da `declared.json` a un canary esterno; `runDeclared` deve fallire oppure sostituire solo la voce interna, e il canary deve restare `ORIGINALE` con inode/distinti contenuti corretti. Conservare i test symlink già aggiunti e il caso file regolare legittimo.

## D6 — HTTPS: `localhost.` e DNS privato aggirano `safeProofUrl`

**Dove**: `src/tests.mjs:61-70`. La regex rifiuta `localhost` solo se la stringa finisce lì. Il nome DNS assoluto `localhost.` conserva il punto in `new URL().hostname`, non è un IP letterale e quindi cade nel `return true`. Più in generale nessun hostname viene risolto prima dell'esecuzione.

Riproduzione osservata:

```text
proof true curl -sf https://localhost./admin
proof true curl -sf http://127.0.0.1:3102/health https://localhost./admin
proof true curl -sf https://localtest.me/admin
dns localhost.  [ { address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 } ]
dns localtest.me [ { address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 } ]
```

Con `YANO_TESTS_NET` aperto, curl risolve questi nomi e raggiunge loopback dal container; il secondo esempio mostra che resta aperto anche il vettore del secondo URL. Docker è assente in questo ambiente: è dimostrato il bypass di validazione più la risoluzione reale a loopback, non una richiesta HTTPS ricevuta dal servizio interno.

**Correzione attesa**: normalizzare il punto finale DNS e rifiutare i nomi locali dopo la normalizzazione. Prima dell'esecuzione risolvere ogni hostname e rifiutare se anche un solo indirizzo non è pubblico secondo `isPublicIp`; evitare una seconda risoluzione non controllata da parte di curl (pin dell'indirizzo o egress proxy), mantenendo redirect disabilitati.

**Test TDD**: `https://localhost./admin` e lo stesso URL come secondo argomento devono essere rifiutati. Un hostname con lookup simulato che restituisce `127.0.0.1` o `10.0.0.5` non deve raggiungere il runner. Mantenere validi HTTPS pubblico e HTTP loopback letterale.

## Scanner deterministico

I tre finding restano **falsi positivi**, per gli stessi motivi verificati al giro precedente; nessuna riga interessata è cambita in questo diff:

- `broker/test/mfa-login.test.mjs:67`: fixture negativa di `isTailnetAddress`, nessun bind;
- `broker/test/release.test.mjs:51`: testo finto dell'output di `ss`, nessun socket;
- `src/scan.mjs:184`: self-match della regex del rilevatore CORS, non risposta/header HTTP.

Il passo security ha già rifiutato il campo `suppressio`/`suppressions` al submit precedente (`suppressions vale solo quando giudichi la scansione`): i motivi restano registrati qui, senza eccezioni scritte manualmente.

## Rischio residuo

La sequenza check/`realpath`/`writeFileSync` resta dipendente da una directory scrivibile dall'agente; non ho trasformato la possibile gara di sostituzione in un difetto separato perché non è stata riprodotta. La correzione atomica/fd indicata sopra deve coprirla.
