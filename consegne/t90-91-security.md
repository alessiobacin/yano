# t90-91 — security (gate): revisione di sicurezza del commit 91d3f10

Task: **Contratto di prova nel piano** (v39). Rapporto del motore sul commit corrente: scansione
pulita (3 segnalazioni). Non ho rilanciato la suite.

## 1. Giudizio sui 3 rilievi dello scanner

| # | Rilievo | Giudizio | Motivo |
|---|---|---|---|
| 1 | `yano ascolto-0.0.0.0` `broker/test/mfa-login.test.mjs:67` | **falso positivo** | La riga è `for (const bad of ['127.0.0.1', '0.0.0.0', ...])` dentro un test che pretende che `isTailnetAddress('0.0.0.0')` sia **falso**: stringa negativa in un assert, nessun socket. |
| 2 | `yano ascolto-0.0.0.0` `broker/test/release.test.mjs:51` | **falso positivo** | Riga 51: fixture passata all'helper (`listen ?? [...]`) che simula l'output di `ss -ltn` per il test di release. Nessun `listen()`: è testo confrontato, non un bind. |
| 3 | `yano cors-aperto` `src/scan.mjs:184` | **falso positivo** | Self-scan del rilevatore: righe 184–185 contengono sia `access-control-allow-origin` sia `*` (la regex `/…\*…/`) e la parola `credential`, quindi il file segnala sé stesso. `src/scan.mjs` non apre nessun server HTTP (nessun `createServer`, nessun header CORS). |

Eccezioni proposte in `suppressions` (le salva yano solo dopo l'ok dell'utente).

## 2. Difetto bloccante (riprodotto)

**SSRF/rete non autorizzata tramite `curl` dichiarato nel piano.**
`curl` è uno dei tre comandi ammessi (`src/tests.mjs:45`), `validProof` accetta **qualsiasi** URL
`http(s)` (`src/tests.mjs:56`, `SAFE_URL = /^https?:\/\//i`) e `runDeclared`
(`src/tests.mjs:70-89`) lo esegue con `runIsolated` (`src/daemon.mjs:601`). Senza docker
`runIsolated` ripiega sul **Mac con la rete dell'host** (`src/sandbox.mjs:50-58`, warning
dichiarato), e la documentazione delle prove (`docs/api-contract.md` §D) promette l'isolamento.

Il piano lo scrive l'agente (LLM), non l'utente: può quindi far uscire una richiesta dal processo
del motore verso qualunque host raggiungibile — loopback e servizi interni compresi — e la risposta
finisce in `.yano/tests/declared.json` (`src/tests.mjs:89-91`), cioè nel rapporto che il motore
rilegge.

Riproduzione eseguita (canary HTTP su loopback, stesso percorso del daemon):

```js
// /work/tmp/t90/canary.mjs
const srv = http.createServer((req, res) => { hits.push(req.url); res.end("SEGRETO-INTERNO servizio admin"); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
await runDeclared(dir, [{ step: "backend",
  command: `curl -s -f --max-time 5 http://127.0.0.1:${port}/admin/secret?leak=1`,
  expected: "exit 0: il servizio risponde" }], {});
```

Esito: `canary richieste ricevute: ["/admin/secret?leak=1"]`, `proof ok: true`,
`output nel rapporto: "SEGRETO-INTERNO servizio admin"`. In questo ambiente docker non c'è
(`dockerUp() === false`), quindi si è usato il percorso locale; senza docker è il percorso reale,
non un'ipotesi. Con docker e `YANO_TESTS_NET` aperto vale lo stesso (rete host/aperta).

**Correzione richiesta** (TDD, il team dev): per `curl` accettare solo URL loopback letterali quando
la prova gira in container a rete chiusa, o destinazioni esplicitamente autorizzate dall'operatore;
**mai** eseguire `curl` nel ripiego locale/host. Test che la dimostra: canary HTTP locale con
**zero** richieste ricevute e prova non eseguita/fallita; URL esterni e di metadata rifiutati da
`validProof`; le prove `node`/`npm` continuano a girare.

## 3. Controlli senza difetto dimostrato (nessun blocco)

- `proofResult` (`src/engine.mjs:880`) non lega il rapporto a chi lo produce: `by` è solo il buco
  documentato dal chiamante. Nessun percorso dimostrato con cui l'agente lo invochi sul task vivo
  (l'unico chiamante produttivo è il daemon, `src/daemon.mjs:602`). Annotato come rischio residuo.
- `runDeclared` con `sandbox:false` gira sul Mac: è un'opzione dell'operatore, non del piano.
  Resta il punto 2 come difetto.
- `declared.json` è scritto in `.yano/`, ignorata da git (`.gitignore:5`): nessuna esposizione nel
  commit, nessun file sensibile con permessi larghi.

Nessun push, nessun file di progetto modificato.
