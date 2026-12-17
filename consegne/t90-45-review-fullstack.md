# t90-45 — review fullstack (settimo giro)

Verdetto sostanziale: **changes_requested** — 2 bloccanti riprodotti sul codice corrente.
Consegna al motore: **rifiutata** (`incarico non attivo`), 4 vie provate.

## Stato verificato (2026-12-16T11:16Z)
- HEAD invariato. `docs/api-contract.md` mtime 10:05:20 (unico file del lavoro di questo passo);
  `src/engine.mjs` 09:01:34, `src/tests.mjs` 08:31:56 — identici al giro t90-28.
- Contratto v39 §A–H letto: completo, coerente col codice, criteri verificabili. Il contratto non è il difetto.

## Bloccante 1 — `src/engine.mjs:891` (backend)
`proofResult` mette `review_queued` senza la guardia sul revisore che il percorso normale ha
(`:1101-1106`: `if (d.review)`). Per `blockqa` (`role:"qa"`, `perBlock:true`, nessun `review`)
`roleFor` (:92) → `undefined`, `schedule` (:162) scrive `task.assignments[undefined]`.
Riprodotto su `createTask` reale + `reschedule`:
`{"undefined":{"id":"tb-1","step":"blockqa","kind":"review"}}` → agentId `tb.undefined`, nessuno lo riceve.
`proofSteps` include `blockqa`: il piano non può evitarlo.

## Bloccante 2 — `src/tests.mjs:50` (backend)
`PROOF_FLAGS.node` contiene `-e`. `validProof` → `true`; `runDeclared` → `ok:true`, `status:"passed"`,
`exitCode:0`, e `node -e fs.writeFileSync("/tmp/yano-proof-pwned3")` crea davvero il file fuori dal
worktree. Contraddice §D del v39. Artefatto rimosso, `/tmp` pulito.

## Test selettivi
`node --import ./test/scrub-env.mjs --test test/engine-plan-tests.test.mjs test/tests-declared.test.mjs`
→ 11 pass, 0 fail. Non coprono nessuno dei due bloccanti: `test/tests-declared.test.mjs:63-70` non
prova `node -e`; nessun test prova `proofResult` con passo `perBlock` senza `review`.

## Consegna rifiutata — diagnosi
- `submit`/`progress` su t90-45, t90-46, t90-47, t90-44 → `incarico non attivo`.
- `guard command:"true" server:"probe"` → `c'è già una richiesta in attesa ([probe] true)`.
  Il pending del 2026-12-16T08:35:49.712Z è ancora in `task.pending`; `task.assignments` è vuoto.
- `submit` richiede `task.status==="running" && task.assignments[role].id===assignmentId`
  (`src/engine.mjs:900`): con assignments vuoto nessun id può passare.
- `presence {online:true}` su `t90.qa` → `dispatch` esce subito (`if (!a) return`, `src/daemon.mjs:317`).
- Solo il manager può chiudere il pending (`ops.approve`, non in `TEAM_OPS`).

## Serve (motore, non agente)
Correzione del ciclo di vita dei probe: riconciliare/eliminare il pending `[probe] true` obsoleto e
ripristinare `task.assignments` per il passo fullstack. Task t90, assignmentId t90-45,
timestamp 2026-12-16T08:35:49.712Z, verificato 2026-12-16T11:16Z.

Nessuna modifica a test, timeout, gate, Dockerfile o guardie di isolamento. Nessun push, nessun deploy.

## Aggiornamento 2026-12-16T11:35Z — consegna ancora rifiutata
Riprovato dopo la riapertura dell'incarico:
- `submit` con payload completo, con payload minimo e con `progress` → sempre `incarico non attivo`
  per t90-44 / t90-45 / t90-46 / t90-47.
- `guard command:"true"` → `c'è già una richiesta in attesa ([probe] true)`: il pending c'è ancora.
- `guard missing:"OPENAI_API_KEY"` su 20 ruoli (qa, backend, frontend, reviewer, security, cto, visual,
  scan, plan, merge, design, refactor, stability, blockqa, judgment, gate, …) → `non è un ruolo del
  task` per tutti: `task.assignments` è vuoto.
- `presence {online:true}` su `t90.qa` → `dispatch` esce su `if (!a) return` (`src/daemon.mjs:317`),
  nessuna riassegnazione.
- `engine.submit` (`src/engine.mjs:900`) richiede `task.assignments[role].id === assignmentId`: con
  `assignments` vuoto nessun id può passare, quindi il rifiuto non dipende dal payload.

Non chiudo il pending con `ops.approve`: sarebbe l'agente che autorizza il comando che ha chiesto.
Serve il manager (o l'utente) su `task t90`, pending at 2026-12-16T08:35:49.712Z.
