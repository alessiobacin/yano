# Review t90-121 — gate, giro 7

**Verdetto: FAILED** sul commit `4485d06`; delta `760a5af..4485d06`. Suite non rilanciata.

## Verifiche chiuse

Probe mirati confermano: HTTPS privato rifiutato; symlink pendente/hard link non scritti; HTTP localhost arriva al runner. Il pinning IPv6 ora ha le parentesi quadre, ma resta un errore di sintassi più generale nel pinning.

## Bloccante: curl non accetta `--resolve=...` come singolo argv

`src/tests.mjs:112-115` genera `--resolve=host:port:address`. Con curl 7.88.1 questa forma è un'opzione sconosciuta: **IPv4 e IPv6 escono entrambi con status 2 prima della richiesta**.

Riproduzione end-to-end usando `runDeclared` e il suo argv reale, con lookup finto e runner `spawnSync`:

```text
IPv4: curl --resolve=example.com:443:93.184.216.34 ...
curl: option --resolve=example.com:443:93.184.216.34: is unknown
exitCode=2, ok=false

IPv6: curl --resolve=example.com:443:[2001:4860:4860::8888] ...
curl: option --resolve=example.com:443:[2001:4860:4860::8888]: is unknown
exitCode=2, ok=false
```

Controllo diretto: gli stessi valori passati come due argv, `--resolve` e `host:port:address`, superano il parsing (IPv4: timeout rete 28; IPv6: connect 7, non errore opzione 2). Quindi nessuna prova HTTPS con hostname può chiudersi; il fix DNS TOCTOU non è funzionante.

Correzione dev: aggiungere due elementi separati per ogni pin (`pins.push("--resolve", `${host}:${u.port || "443"}:${ip}`)`), mantenendo le quadre per IPv6. Test TDD: non limitarsi all'output del runner finto; passare l'argv generato a curl reale con `--max-time 1` e asserire che non esca 2 né riporti `option ... unknown`, per IPv4, IPv6 e risposta dual-stack. Conservare i test che vietano la seconda risoluzione libera.

Nota: t90-116 aveva attribuito il parsing fallito alle sole quadre IPv6; il probe IPv4 reale di questo giro mostra che la causa comune è il segno `=` nella stessa stringa argv.

## Scan

Le tre righe sono immutate nel delta e restano falsi positivi già verificati: input rifiutato MFA, output `ss` finto e regex dello scanner. Nessuna modifica al codice, nessuna eccezione nuova.
