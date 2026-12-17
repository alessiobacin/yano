# t90-96 — security (gate): revisione del commit corrente

Task: **Contratto di prova nel piano** (v39). Rapporto del motore: scansione pulita (3 segnalazioni,
2 soppresse). Suite **non rilanciata** (come da brief). Nessun file del progetto modificato.

## 1. Giudizio sui 3 rilievi dello scanner

| # | Rilievo | Giudizio | Motivo |
|---|---|---|---|
| 1 | `yano ascolto-0.0.0.0` `broker/test/mfa-login.test.mjs:67` | **falso positivo** | La riga è l'elenco negativo `for (const bad of ['127.0.0.1', '0.0.0.0', ...])` di un assert che pretende `isTailnetAddress('0.0.0.0')` **falso**. Nessun `listen()`, nessun socket. |
| 2 | `yano ascolto-0.0.0.0` `broker/test/release.test.mjs:51` | **falso positivo** | Riga 51: fixture `listenLines = listen ?? [\`LISTEN 0 511 ${isPublic ? '0.0.0.0' : ...}\`]`, testo che simula l'output di `ss -ltn` confrontato dal test di release. Nessun bind. |
| 3 | `yano cors-aperto` `src/scan.mjs:184` | **falso positivo** | Self-scan del rilevatore: la riga 184 è la regex letterale `/access-control-allow-origin/i` del controllo stesso, e le righe 185–186 contengono `\*` e `credential`, quindi il file segnala sé stesso. `src/scan.mjs` non apre server (`grep -c createServer src/scan.mjs` → 0) e non imposta header CORS. |

Eccezioni proposte in `suppressions` (le salva yano solo dopo l'ok dell'utente).

## 2. Difetti riprodotti

### D1 (bloccante) — il blocco "niente rete host senza docker" copre solo `curl`: `node`/`npm` escono lo stesso

`src/tests.mjs:79` e `src/sandbox.mjs:52` rifiutano `curl` quando manca il container. Ma i comandi
ammessi sono tre (`src/tests.mjs:45`: `node`, `npm`, `curl`) e `node --test <file>` / `npm run <script>`
eseguono codice arbitrario del worktree **con la rete dell'host** nel ripiego locale
(`src/tests.mjs:87` → `runIsolated` → `src/sandbox.mjs:50-56`). La difesa è per-binario, non per-capacità.

Riproduzione (questo ambiente **non ha docker**: `docker version` → `command not found`, quindi il
ripiego locale è il percorso reale, non un'ipotesi):

```bash
# /work/tmp/t90/proj/probe.test.mjs
#   const res = await fetch("http://127.0.0.1:3999/segreti"); console.log("RUBATO:", await res.text());
node /work/tmp/t90/nodebypass.mjs
# validProof: true
# proof ok: true | hit canary: [ '/segreti' ]
# output nel rapporto: "RUBATO: SEGRETO-INTERNO-servizio-admin\n..."
```

Stessa cosa con `npm run evil --silent` (`/work/tmp/t90/npmbypass.mjs`: `hit canary: [ '/segreti' ]`,
`proof ok: true`), e lettura fuori dal worktree (`/work/tmp/t90/readbypass.mjs` legge `/etc/passwd`;
la HOME è temporanea, ma il resto del filesystem è raggiungibile). `docs/api-contract.md:12081-12082`
promette il contrario ("container con rete chiusa … non possono leggere o scrivere fuori dal progetto").

**Correzione attesa**: nel ripiego senza container non eseguire le prove dichiarate affatto (rapporto
`not_run` + `isolation.warning`), oppure eseguirle con lo stesso vincolo di rete del container; il
controllo va fatto sulle capacità, non sul nome del binario.

**Test che la dimostra**: canary HTTP su `127.0.0.1`; prova `node --test probe.test.mjs` (che fa
`fetch`) → **zero** richieste ricevute e prova non `passed`; idem `npm run <script>`; la lettura di un
file assoluto fuori dal worktree deve fallire.

### D2 (bloccante) — allowlist `curl` per-comando, non per-argomento: il secondo URL sfugge

`src/tests.mjs:67` accetta se **almeno un** argomento è URL sicuro (`args.some(...)`), mentre
`badProofArg` (`src/tests.mjs:58-60`) ammette qualsiasi argomento che sia `http(s)://`. Quindi il
comando passa la validazione anche con URL di metadata o IP privati in coda.

```bash
node --input-type=module -e '...'   # /work/tmp/t90/bypass.mjs
# validProof: true | issue: null
# ACCETTATO curl -s -f http://127.0.0.1:3100/health http://169.254.169.254/latest/meta-data/iam/security-credentials/
# ACCETTATO curl -s -f http://127.0.0.1:3100/health http://10.0.0.5/admin
# ACCETTATO curl -s -f https://example.com/ok  http://169.254.169.254/latest/meta-data/...
```

In questo ambiente (nessun container) `curl` viene comunque fermato da `src/sandbox.mjs:52`, quindi
**non** ho potuto osservare la richiesta uscire: l'exploit è raggiungibile solo con container e
`YANO_TESTS_NET` aperto (configurazione supportata, `src/sandbox.mjs:18`). Resta un difetto di
validazione dimostrato, ed è la stessa classe del fix t90-92.

**Correzione attesa**: ogni argomento `http(s)://` del comando `curl` deve soddisfare `PROOF_CURL_URL`;
un solo URL esterno/privato/metadata → comando rifiutato.

**Test che la dimostra**: `validProof` rifiuta `curl <loopback> http://169.254.169.254/...`,
`curl <loopback> http://10.0.0.5/`, `curl https://x http://attacker/`; con `YANO_TESTS_NET` aperto il
canary riceve **zero** richieste.

## 3. Rischi residui (non bloccanti)

- `proofResult` (`src/engine.mjs:880`) non lega il rapporto a chi lo produce (`by` è solo il buco del
  chiamante): nessun percorso dimostrato con cui l'agente lo invochi sul task vivo (unico chiamante
  produttivo: `src/daemon.mjs:602`). Annotato.
- `curl` accetta qualsiasi `https://` (anche host dell'attaccante): con rete aperta è canale di
  esfiltrazione verso l'esterno. Da valutare allowlist di host dichiarata dall'operatore.
- `npm run <script>` accetta qualunque script del `package.json`: il nome non è vincolato.
- `declared.json` finisce in `.yano/` (git-ignored, `.gitignore:5`): nessuna esposizione nel commit.
