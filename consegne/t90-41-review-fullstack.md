# t90-41 — review del passo fullstack (quinto giro)

Verdetto: **changes_requested** — gli stessi due difetti bloccanti, codice invariato.
Nessuna modifica al codice in revisione. Artefatti delle prove PoC rimossi
(`/tmp/yano-proof-pwned`, `src/PWNED.mjs`): `git status` non mostra file nuovi.

## La consegna di t90-40 non regge

Dichiara «contratto v39 verificato completo e coerente … nessuna nuova modifica in questo giro,
nessun commit» e «21 test pass». Le mtime lo confermano, ma nel senso opposto a quello che serve:

| file | mtime | ultima modifica reale |
|---|---|---|
| `src/engine.mjs` | `12-15 09:01:34` | mai dal giro t90-32 |
| `src/tests.mjs` | `12-16 08:31:56` | giro t90-28 (rafforzamento curl/npm) |
| `docs/api-contract.md` | `12-16 10:05:20` | solo documentazione |

- HEAD resta `1078cbf`; stessi sei file non committati.
- `src/engine.mjs:891` è ancora `step.status = "review_queued";`.
- `src/tests.mjs:50` è ancora `node: ["--test", "--test-force-exit", "-e"]`.
- I 21 test pass restano verdi sui due difetti.

## Bloccante 1 — `blockqa` ferma il task per sempre (quinta volta)

`roleFor` (`:88-95`) su `review_queued` torna `def(task,id).review` = `undefined` per `blockqa`
(`playbooks/refactoring.json:15`, `role:"qa"`, nessun `review`); `schedule` (`:158-163`) scrive
`task.assignments[undefined]`.

`/tmp/e2e-blocks.mjs`, playbook reale:
```
assignment undefined: {"id":"tb-4","step":"blockqa","kind":"review"}
agentId sarebbe: tb.undefined
blockqa.status finale: reviewing | rewrite: pending | cursor.block: 0
```
Il piano non può evitarlo: `proofSteps` (`:62`) include `blockqa`.
Passo responsabile: **backend** — `src/engine.mjs:891`.

## Bloccante 2 — `node -e` vanifica la whitelist (quinta volta)

```
validProof({command:'node -e fs.writeFileSync("/tmp/yano-proof-pwned","x")'}) → true
runDeclared(...) → ok: true, status passed, /tmp/yano-proof-pwned creato
```
Passo responsabile: **backend** — `src/tests.mjs:50`.

## Ritocchi (non bloccanti, invariati)
1. `docs/api-contract.md` §E6 non dice che su prova non conforme nessun blocco viene registrato.
2. Sei file non committati: lo stato revisionato non è quello del commit `1078cbf`.
3. `docker version` fallisce qui → `runIsolated` ripiega su `runLocal` con `network:"host"`, mentre
   il contratto §B promette rete chiusa.

## Osservazione sul processo
Quinto giro, codice identico, quinta bocciatura identica. Gli ultimi tre giri (t90-36, t90-39, t90-41)
hanno prodotto **solo** aggiornamenti a `docs/api-contract.md`: il contratto è già completo, il
difetto è nell'implementazione. Il passo non si chiude senza una modifica a `src/engine.mjs:891` e
`src/tests.mjs:50`.

## Blocco dell'harness
`yano_submit` chiude con `incarico non attivo`. Timestamp: **2026-12-16T10:52Z**.
