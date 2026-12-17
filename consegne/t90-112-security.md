# t90-112 — security gate, controllo di seguito

Commit: `e7727492a`. Scope: `git diff a44c6f34defb029338057241ba74b1684edee6f1..HEAD`. Suite non rilanciata. Prove mirate in `/work/tmp/t90`; nessun codice del progetto modificato.

## Esito

**FAILED**. I quattro PoC precedenti sono chiusi nelle loro forme originarie, ma il filtro curl lascia passare un secondo URL senza schema: curl lo interpreta comunque come HTTP e ha raggiunto un endpoint loopback reale.

## Fix precedenti verificati

- IP privati/metadata HTTPS letterali, IPv6 loopback/ULA e secondo URL HTTPS esplicito: `validProof=false`.
- `localhost.`, secondo URL `https://localhost./...` e `localtest.me`: `validProof=false`.
- Hostname con lookup simulato `10.0.0.5`: `runDeclared` restituisce `ok=false`, `error='prova non valida'`; runner non chiamato.
- `declared.json` symlink: `ok=false`, canary esterno ancora `ORIGINALE`.
- `declared.json` hard link: `ok=false`, canary ancora `ORIGINALE`, `sameInode=true` ma nessuna scrittura.

## D7 — secondo URL curl senza schema aggira tutti i controlli SSRF

**Dove**: `src/tests.mjs:72-81` e `src/tests.mjs:93-99`.

`badProofArg` ammette operandi generici tramite `SAFE_ARG`. Sia `proofIssue` sia il nuovo controllo DNS esaminano soltanto argomenti per cui `SAFE_URL.test(x)` è vero, cioè con `http://` o `https://` iniziale. Curl, invece, interpreta un operando come `127.0.0.1:46855/admin` o `169.254.169.254/latest/meta-data/` come URL HTTP.

PoC eseguito con server HTTP reale su loopback e porta effimera:

```js
const command = `curl -sf http://127.0.0.1:${port}/health 127.0.0.1:${port}/admin`;
console.log(validProof(proof(command)));
const r = await runDeclared(dir, [proof(command)], { run: actualCurlRunner });
```

Output:

```text
bare-second-valid true curl -sf http://127.0.0.1:46855/health 127.0.0.1:46855/admin
bare-second-run {"ok":true,"status":"passed","hits":["/health","/admin"]}
```

Il secondo URL non è stato validato né risolto, ma il server ha ricevuto `GET /admin`; il rapporto è `passed`. Sostituendo l'operando con `169.254.169.254/latest/meta-data/` lo stesso percorso raggiunge il metadata service quando la prova isolata ha rete aperta.

**Correzione attesa**: per curl analizzare opzioni e operandi, tenendo conto del valore di `--max-time`; ogni operando di rete deve essere un URL HTTP(S) esplicito e passare `safeProofUrl` più il controllo DNS. Rifiutare host/IP con porta ma senza schema e qualunque altro operando non necessario. Non limitare il filtro agli argomenti che già iniziano con HTTP(S).

**Test TDD**: usare un server loopback e il comando del PoC. Il secondo operando senza schema deve far fallire validazione/`runDeclared`, il runner non deve partire e il server non deve ricevere `/admin`. Aggiungere `169.254.169.254/latest/meta-data/` e `localhost:<porta>/admin` come secondo operando. Conservare un URL loopback HTTP esplicito legittimo e i casi HTTPS pubblici.

## Scanner deterministico

I tre finding restano **falsi positivi**, invariati rispetto ai controlli precedenti:

- `broker/test/mfa-login.test.mjs:67`: fixture negativa di `isTailnetAddress`, nessun bind;
- `broker/test/release.test.mjs:51`: testo finto dell'output di `ss`, nessun socket;
- `src/scan.mjs:184`: self-match della regex del rilevatore CORS, non header/risposta HTTP.

Il gate security ha già rifiutato il campo `suppressions` nei submit precedenti: motivi registrati qui, nessuna eccezione scritta manualmente.

## Rischio residuo

Il DNS validato e quello usato successivamente da curl non sono vincolati allo stesso indirizzo: resta il rischio di rebinding/seconda risoluzione. Non lo classifico come difetto separato in questo giro perché non ho riprodotto una risposta DNS pubblica seguita da una privata nella richiesta reale. Il blocco D7 è invece riprodotto end-to-end su loopback.
