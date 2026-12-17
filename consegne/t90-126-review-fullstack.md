# Review t90-126 — gate, giro 8

**Verdetto: FAILED** sul commit `9dadbd3`; delta `4485d06..9dadbd3`. Suite non rilanciata.

## Chiuso

Il difetto precedente è corretto: l'argv generato usa ora `--resolve` e valore separati. Probe con curl 7.88.1 sull'argv reale di `runDeclared`: IPv4, IPv6 e dual-stack non producono più `option ... unknown` né exit 2. Le quadre IPv6 restano corrette.

## Nuovo bloccante sulle stesse righe: più `--resolve` per lo stesso host/porta non conservano tutti gli indirizzi

`src/tests.mjs:111-115` emette un `--resolve` per ogni risposta DNS. Curl sostituisce la voce precedente per lo stesso host/porta: usa soltanto l'ultimo indirizzo. Un host dual-stack con IPv6 irraggiungibile in coda fallisce senza provare l'IPv4 valido.

Riproduzione con lookup finto `[93.184.216.34, 2001:db8::1]`, argv reale di `runDeclared` e curl (`-v --max-time 1` aggiunti solo dal runner per osservare la connessione):

```text
curl --resolve example.com:443:93.184.216.34 \
     --resolve example.com:443:[2001:db8::1] ...
exitCode=7
Trying [2001:db8::1]:443...
```

Non compare alcun `Trying 93.184.216.34`. Invertendo le opzioni curl usa invece solo l'IPv4. Con un solo valore aggregato `--resolve 'example.com:443:[2001:db8::1],93.184.216.34'` curl prova entrambi gli indirizzi, come previsto dal suo formato `host:port:addr[,addr]...`.

Correzione dev: per ciascun URL creare **un solo** `--resolve`; unire con virgole tutti gli indirizzi pubblici risolti, mantenendo ogni IPv6 tra quadre. Test TDD: lookup dual-stack e controllo dell'argv aggregato; integrazione con curl reale e lookup `[2001:db8::1, 93.184.216.34]`, asserendo nel verbose entrambi i `Trying` (il codice attuale mostra solo l'ultimo). Conservare i casi IPv4/IPv6 singolo, HTTPS privato rifiutato e assenza di una seconda risoluzione libera.

## Scan

Tre righe immutate e già verificate come falsi positivi: input rifiutato MFA, output `ss` finto e regex dello scanner. Nessuna modifica al codice, nessuna eccezione nuova.
