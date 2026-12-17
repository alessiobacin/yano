# t90-34 — review del passo fullstack (giro successivo a t90-32)

Verdetto: **changes_requested** — gli stessi due difetti bloccanti, codice invariato.
Nessuna modifica al codice in revisione. I file scritti dalle prove PoC sono stati rimossi
(`/tmp/yano-proof-pwned`, `src/PWNED.mjs`): `git status` non mostra file nuovi.

## La consegna di t90-33 non regge

«Nessun nuovo difetto, lavoro già completo e confermato» non corrisponde al worktree:

- HEAD è ancora `1078cbf` — nessun commit nuovo dal giro bocciato
- `git status --short` mostra gli stessi sei file modificati non committati:
  `docs/api-contract.md`, `src/daemon.mjs`, `src/tests.mjs`, `test/daemon-parallel.test.mjs`,
  `test/tests-declared.test.mjs`, `yano-checks.json`
- `src/engine.mjs:891` è ancora `step.status = "review_queued";` senza guardia sul revisore
- `src/tests.mjs:49` è ancora `node: ["--test", "--test-force-exit", "-e"]`
- `docker version` fallisce → `runIsolated` ripiega ancora su `runLocal` con `network:"host"`

## Controlli eseguiti (verdi, e verdi sui difetti)

| Comando | Esito |
|---|---|
| `node --import ./test/scrub-env.mjs --test --test-force-exit test/tests-declared.test.mjs test/engine-plan-tests.test.mjs test/git-bin.test.mjs` | 12/12 pass |
| voce `prove-piano-isolate-e-requeue-t90-28` in `yano-checks.json` | 13/13 pass (invariata) |

La suite resta verde **sui due difetti**: nessun test chiama `proofResult` su un passo `perBlock`
senza `review`, e nessuno passa `node -e` a `runDeclared`.

## Bloccante 1 — `blockqa` ferma il task per sempre (ribadito)

`/tmp/e2e-blocks.mjs`, playbook reale: `admit` → refactorer → prova `rewrite` → reviewer → qa → prova `blockqa`

```
prova blockqa ok: true → blockqa: reviewing
assignments dopo prova: ["undefined"]
dispatch effects: [{"type":"dispatch","assignment":{"id":"tb-4","step":"blockqa","kind":"review"}}]
commit negli effects: false
cursor: {"block":0,"step":1} | rewrite: pending
agentId sarebbe: tb.undefined
blockqa.status finale: reviewing | cursor.block: 0
```

Atteso: review valida, oppure `done` + avanzamento al blocco 2.
Passo responsabile: **backend** — `src/engine.mjs:891`, `roleFor`:92, `schedule`:158.

## Bloccante 2 — `node -e` vanifica la whitelist (ribadito)

`runDeclared` reale, cwd = worktree:
```
node -e fs.writeFileSync("/tmp/yano-proof-pwned","x")   → status passed, file creato
node -e fs.readFileSync("/etc/hostname")                → status passed, output "5b9d322e9f80"
```
Atteso: rifiuto del comando o isolamento reale. La prova `validProof rifiuta argomenti che leggono
o scrivono fuori dal progetto` copre solo curl/npm, non `node -e`.
Passo responsabile: **backend** — `src/tests.mjs:49`.

## Ritocchi (non bloccanti, invariati)
1. `docs/api-contract.md` §E6 non dice che su prova non conforme nessun blocco viene registrato.
2. Sei file non committati: lo stato revisionato non è quello del commit `1078cbf`.

## Osservazione sul processo (non un finding sul codice)
Le indicazioni dell'orchestratore sono tre «ripresa automatica (passo bloccato da 20 min)».
Una review su codice identico non può che riprodurre la stessa bocciatura: serve un intervento
che cambi `src/engine.mjs:891` e `src/tests.mjs:49`, non un altro giro di controllo.

## Blocco dell'harness
`yano_submit` chiude con `incarico non attivo` (nel giro precedente lo stesso rifiuto arrivava
anche via bus, per ogni ruolo). Timestamp: **2026-12-16T10:48Z**. Nessun retry oltre quello previsto.
