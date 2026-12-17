# Review t90-138 — gate, follow-up

**Verdetto: PASSED** sul commit `b2963c361e844ea0e78ca87f637fce8ba5710587`. Suite completa non rilanciata.

Delta richiesto: `e705f5ffc..HEAD`, merge di `main`. `src/tests.mjs` e `test/tests-declared.test.mjs` sono invariati dal controllo precedente: restano chiuse tutte le sette correzioni già verificate (URL privati, symlink pendente, DNS pinning/TOCTOU, localhost, IPv6, argv separati e aggregazione dual-stack).

Verifica mirata dopo il merge:

```text
node --import ./test/scrub-env.mjs --test test/tests-declared.test.mjs test/engine-plan-tests.test.mjs
29 pass, 0 fail
```

Copre piano/waiting_proof/rapporto del motore e tutti i casi di sicurezza sopra. Nessuna regressione riprodotta nelle parti del contratto toccate dal merge. Nessun codice modificato.

## Scan: nuovi falsi positivi dimostrati

- `test/statuspage.test.mjs:98`: test negativo che passa `--host 0.0.0.0` alla CLI e richiede exit non zero/`host non ammesso`; non apre socket.
- `test/suite-isolation.test.mjs:90`: commento con esempio testuale `app.listen(3000, "0.0.0.0")`; nessuna chiamata.
- `src/scan.mjs:184`: pattern del rilevatore CORS dentro lo scanner; non configura una risposta HTTP.

Eccezioni proposte per queste tre occorrenze; le due soppressioni già presenti non sono duplicate.
