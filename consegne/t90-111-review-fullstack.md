# Review t90-111 — fullstack (gate, giro 5)

**Verdetto: FAILED** sul commit `84c3f48` (delta dal merge-base `a44c6f3`). Solo `src/tests.mjs`, `test/tests-declared.test.mjs` e `yano-checks.json` cambiano. Nessuna suite rilanciata; prove mirate con `node --input-type=module` e runner/lookup controllati.

## Difetti precedenti verificati chiusi

- `https://169.254.169.254/...` e `https://10.0.0.5/...` → `validProof === false`.
- Symlink pendente di `declared.json` → `ok:false`, destinazione esterna non creata.
- Hard link di `declared.json` → `ok:false`, file vittima rimasto `INTATTO`.
- HTTPS con risoluzione pubblica arriva al runner; la regressione sotto riguarda solo il loopback HTTP ammesso.

## Bloccanti

### 1. DNS controllato una volta, ma la connessione non è vincolata all'indirizzo approvato

`src/tests.mjs:93-100,104-111`. Il nuovo `lookup` filtra la prima risposta, poi passa a curl il comando originale con hostname, senza `--resolve`/pinning o proxy di egress. Con rete dei test aperta, un DNS che risponde prima con IP pubblico e poi con loopback supera il gate e la seconda risoluzione usata dal client può finire su un servizio interno.

Riproduzione deterministica: `lookup` finto restituisce in sequenza `93.184.216.34`, `127.0.0.1`; il runner finto effettua la seconda risoluzione prima della richiesta. Risultato:

```json
{"ok":true,"seen":["curl","-sf","https://rebind.example/health"],"secondAddress":"127.0.0.1","pinned":false}
```

Correzione dev: vincolare curl agli indirizzi appena approvati (opzione di risoluzione aggiunta dal motore, non dal piano) oppure fare passare la richiesta da un proxy che applica il filtro alla destinazione effettiva; bloccare anche redirect verso destinazioni non approvate. Test TDD: due risposte DNS pubblico→privato, canary loopback con zero hit e prova rifiutata; HTTPS pubblico normale ancora eseguito.

### 2. `http://localhost` è valido ma non raggiunge più il runner

`src/tests.mjs:95-98`. Il controllo DNS è applicato anche agli URL HTTP, mentre `safeProofUrl` ammette per HTTP solo loopback letterale o `localhost`. Perciò ogni risoluzione reale di `localhost` (`::1`/`127.0.0.1`) viene classificata non pubblica e la prova viene rifiutata prima dell'esecuzione.

Riproduzione con `lookup` reale e runner finto:

```json
{"valid":true,"ok":false,"error":"prova non valida","runnerCalled":false}
```

Correzione dev: per gli URL HTTP già limitati staticamente a loopback, non applicare il requisito di IP pubblico; mantenere il filtro DNS per HTTPS. Test TDD: `curl -sf http://localhost:3100/health` e `http://127.0.0.1:3100/health` arrivano entrambi al runner, mentre `https://localhost/` resta rifiutato.

## Scan

I tre file segnalati non cambiano nel delta; confermati falsi positivi già esaminati: valori rifiutati nel test MFA, output `ss` simulato nel test release e regex dello scanner stesso. Il passo gate non accetta il campo `suppressions`; nessun file di codice o eccezione modificato dalla review.
