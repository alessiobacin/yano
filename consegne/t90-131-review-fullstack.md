# Review t90-131 — gate, giro 9

**Verdetto: PASSED** sul commit `9f6d80f`; delta `9dadbd3..9f6d80f`. Suite non rilanciata.

Il pinning ora aggrega tutte le risposte in un solo `--resolve` per URL (`src/tests.mjs:112-114`), con IPv6 tra quadre. Probe sull'argv realmente generato da `runDeclared`, passato a curl 7.88.1 con lookup `[2001:db8::1, 93.184.216.34]`:

```text
--resolve example.com:443:[2001:db8::1],93.184.216.34
Trying [2001:db8::1]:443...
Trying 93.184.216.34:443...
```

Entrambi gli indirizzi vengono quindi usati; nessuna opzione sconosciuta. Il probe usa `--max-time 1`, quindi l'exit 28 per rete di prova è atteso e non riguarda parsing o fallback.

Probe mirati confermano anche le chiusure precedenti: URL HTTPS privati rifiutati da `validProof`; `http://localhost` eseguito senza lookup pubblico; una sola risoluzione DNS e hostname pinnato; symlink pendente del rapporto rifiutato senza creare la destinazione sia nel ramo con runner sia in quello container.

Nessuna regressione riprodotta nel delta. Nessun codice modificato. Le tre segnalazioni scan sono immutate e già verificate come falsi positivi; nessuna nuova eccezione proposta.
