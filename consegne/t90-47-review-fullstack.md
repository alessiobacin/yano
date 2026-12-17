# t90-47 — review passo fullstack (giro 8)

Incarico attivo (progress accepted). Codice invariato da HEAD 1078cbf: nessuna correzione applicata.
mtimes: src/engine.mjs 09:01:34, src/tests.mjs 08:31:56, docs/api-contract.md 10:05:20. Nessun commit/push/deploy.

## Test selettivi
`node --import ./test/scrub-env.mjs --test test/tests-declared.test.mjs test/engine-plan-tests.test.mjs`
→ 11 pass, 0 fail, 624 ms. Verdi e ciechi sui due bloccanti.

## Bloccante 1 — src/engine.mjs:891 (backend)
`proofResult` mette `step.status = "review_queued"` senza la guardia `if (d.review)` che il percorso
normale ha (`:1101-1106`). Per un passo `perBlock` senza review (blockqa) `roleFor` → undefined e
`schedule` (`:162`) scrive `task.assignments[undefined]`.
Riprodotto: `assignments keys: ["undefined"]` → `{"id":"tb-1","step":"blockqa","kind":"review"}`,
`agentId: tb.undefined`. Nessun agente lo riceve: passo fermo.

## Bloccante 2 — src/tests.mjs:50 (backend, sicurezza)
`PROOF_FLAGS.node` contiene `-e`. Il commento sopra la costante dice di voler impedire proprio che
`node -e` legga/scriva fuori dal worktree, poi `-e` è nella lista ammessa.
Riprodotto: `validProof: true`; `runDeclared` → `{"ok":true, status:"passed", exitCode:0}` per
`node -e require("fs").writeFileSync("/tmp/yano-proof-pwned3","x")`; `file creato fuori dal worktree: true`.
Artefatto rimosso. Contraddice il commento e §D del contratto v39.

## Copertura dei test
`test/tests-declared.test.mjs:63-70` prova `curl file://`, `curl --upload-file`, `npm exec`,
`curl -o /tmp/...` — ma non `node -e`. Nessun test prova `proofResult` su passo perBlock senza review.

## Consegna
`yano_submit` accettato per t90-47 (progress accepted). Il pending `[probe] true`
(2026-12-16T08:35:49.712Z) è ancora presente: `guard command:"true"` → "c'è già una richiesta in
attesa ([probe] true)". Il loop di review (t90-32→t90-47) non si chiude finché quel pending resta.
