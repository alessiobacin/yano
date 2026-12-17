# Review t90-116 — gate, giro 6

**Verdetto: FAILED** sul commit `760a5af`; controllo limitato al delta da `e772749`. Suite non rilanciata.

## Difetti precedenti

Tutti chiusi con probe mirati:
- HTTPS verso `169.254.169.254` e `10.0.0.5`: `validProof === false`.
- `declared.json` symlink pendente: rifiutato, destinazione non creata; hard link: rifiutato, vittima `INTATTO`.
- DNS pubblico→privato: comando ora contiene `--resolve=rebind.example:443:93.184.216.34`, nessuna risoluzione libera nel runner.
- `http://localhost:3100/health`: `ok:true`, runner chiamato.

## Bloccante nuovo nel delta

### IPv6 non racchiuso tra parentesi nelle opzioni `--resolve`

`src/tests.mjs:112`: per un hostname HTTPS con risultato IPv6 viene generato, per esempio,
`--resolve=example.com:443:2001:4860:4860::8888`. Curl richiede l'indirizzo IPv6 tra `[...]`.

Riproduzione sul comando realmente generato da `runDeclared` e curl 7.88.1:

```text
curl: option --resolve=example.com:443:2001:db8::1: is unknown
exit=2
```

Quindi una prova HTTPS valida su host dual-stack o IPv6-only non può chiudersi: il motore introduce un'opzione malformata prima del runner.

Correzione dev: formattare l'indirizzo con `[${a.address}]` quando `family === 6` o `net.isIP(a.address) === 6`, lasciando IPv4 invariato. Test TDD: lookup IPv6-only e dual-stack; verificare argv con `--resolve=example.com:443:[2001:4860:4860::8888]` e un'esecuzione curl reale/controllata che superi il parsing, oltre al caso IPv4 già presente.

## Scan

Le tre righe segnalate sono immutate nel delta e restano falsi positivi già verificati: valori rifiutati nel test MFA, output `ss` simulato e codice della regex dello scanner. Il gate non accetta `suppressions`; nessuna eccezione o codice modificato.
