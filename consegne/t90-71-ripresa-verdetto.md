# t90-71 — ripresa limitata: acquisizione verdetto QA t90-67

Richiesta (indicazioni orchestratore): recuperare il submit yano_submit già inviato per
assignmentId **t90-67** (verdict `approved`, summary «Review fullstack: nessun difetto
bloccante»), senza avviare nuova QA/review, senza riaprire fullstack, senza nuovi agenti e
senza aumentare il tetto token (task a 46.102.007 / 43.000.000).

## Verdetto recuperato (esistente, non rigenerato)

- File sessione: `~/yano-agent/sessions/--work-tasks-t90--/2026-12-15T06-18-40-100Z_yano-t90-qa-fullstack.jsonl`
- assignmentId: **t90-67**
- verdict: **approved**
- summary: «Review fullstack: nessun difetto bloccante. Difetto review precedente
  (engine.mjs:891 proofResult senza guardia review su perBlock) corretto: ora
  `if (d.review) review_queued` / `else if (d.perBlock)` commit+advanceBlock / `else` done,
  con test dedicato (test/engine-plan-tests.test.mjs «prova conforme su un passo perBlock senza
  review...»). Aggiunte difese a tests.mjs: validProof rifiuta node -e, curl file:/upload,
  npm exec e path con ".." (SAFE_ARG/SAFE_URL/PROOF_FLAGS); runDeclared gira in isolamento
  (runIsolated, sandbox opt-out) con HOME/TMPDIR temporanee. daemon.mjs: prova non conforme non
  blocca il passo ma lo rimanda all'agente (requeued). Suite mirata verde: engine-plan-tests,
  tests-declared, daemon-parallel, daemon-tests, engine-review (33/33 pass).»
- findings (2, entrambi non bloccanti): docs/api-contract.md voce v39 rispecchia il nuovo
  comportamento; yano-checks.json check `prove-piano-isolate-e-requeue-t90-28` coerente.

Coincide con quanto indicato dall'orchestratore: `approved`, nessun difetto bloccante.

## Problema incontrato

`yano_submit` per l'incarico corrente **t90-71** rifiutato con `incarico non attivo`
(`src/engine.mjs:909`: `task.status !== "running" || !a || a.id !== assignmentId`).
L'incarico t90-71 è già stato superato: sul commit corrente 77ee947 il motore ha già in corso
la generazione successiva (attivo: security **t90-76**, reviewer **t90-72**). Il submit non è
quindi registrabile su t90-71.

## Consumo

Il recupero non ha richiesto nuova generazione (solo grep/lettura di log locali su disco).
Nessun reviewer/security/QA avviato, nessun gate forzato, nessuna eccezione autorizzata,
nessun push/deploy, nessuna modifica ai file di prodotto, nessun commit.

## Perimetro misure

Task senza interfaccia (frontend «nessuna», nessuna pagina toccata): browser e screenshot
non applicabili, non provati. WebKit/Safari non provato.
