# QA t95 — Revisore a contesto pulito e di altra famiglia (gate)

Commit controllato: `37bfb04fffd059a849f6c944dc86df13b7d9d6eb` (branch `yano/t95`), estratto in una
copia pulita (`git archive`) perché nel worktree erano rimaste modifiche non committate
(`src/daemon.mjs`, `test/daemon-model-task.test.mjs`) successive al commit: le ho verificate a parte
e non contano come commit.

Il task **non ha interfaccia**: il piano dichiara frontend saltato, `git diff main` non tocca nessuna
pagina. Nessun browser, nessuna misura desktop/telefono/tablet, nessuno screenshot (come da incarico).
WebKit/Safari non applicabile.

## Criteri del piano e verifica

| # | Criterio | Esito | Prova |
|---|----------|-------|-------|
| 1 | Con alternativa sana di famiglia diversa il revisore effettivo usa quella famiglia | PASS | `node consegne/t95-qa-probe/e2e.mjs` → «criterio 1 e2e»; `criteri.mjs` «alternativa sana» + «configurato già di altra famiglia resta invariato» |
| 1b | La scelta è registrata con motivo, non solo applicata | PASS | e2e «criterio 1 e2e: la scelta è registrata con motivo» |
| 2 | Assignment distinti non condividono contesto (sessione per assignment, stabile su retry) | PASS | e2e «criterio 2 e2e»; `criteri.mjs` «assignment diversi => sessioni diverse, retry stessa => stessa» |
| 3 | Il payload review non contiene memoria né output autore fuori da diff/prove | PASS | e2e «criterio 3 e2e»: il brief consegnato al revisore contiene diff reale (letto da git), prove e richiesta, e **non** memoria/summary dell'autore; `criteri.mjs` «brief review esclude memoria, summary autore e credenziali» |
| 4 | Senza alternative il fallback non rompe il flusso | PASS | e2e «criterio 4 e2e»: resta il modello configurato, il passo backend resta in `review_queued` |
| 5 | Ruoli non review invariati | PASS | `criteri.mjs` «brief di lavoro conserva memoria e summary del passo precedente», «session review non tocca i ruoli non review» |
| — | Nessuna scrittura su `team.json` | PASS | e2e, confronto byte del file prima/dopo |
| — | Famiglia ignota non presunta indipendente | PASS | `criteri.mjs` |

## Prove eseguite (tutte sul commit, non sul worktree sporco)

- `node consegne/t95-qa-probe/criteri.mjs` → **ESITO: PASS** (10/10), sonda unitaria su `src/review.mjs`,
  `src/herdr.mjs`, `src/engine.mjs`.
- `node consegne/t95-qa-probe/e2e.mjs` → **ESITO: PASS** (6/6): daemon vero, broker MQTT vero su porta
  effimera, Herdr/LLM finti, repo git vero per il diff. Nessuna scrittura nel worktree.
- `node --test test/review.test.mjs test/session.test.mjs test/engine-tests.test.mjs test/daemon-model-task.test.mjs`
  → **28 pass, 0 fail** (prova dichiarata dal piano).

## Cosa NON ho provato

- Nessuna misura grafica: il task non ha interfaccia (frontend saltato, nessuna pagina nel diff).
- WebKit/Safari e dispositivo reale: non applicabile.
- Non ho rieseguito la suite intera (lo fa il motore, come da incarico).
- Le modifiche non committate nel worktree (`selectReviewModel` estratta in funzione e chiamata anche
  in `spawnAgentInner`, +1 test): verificate solo con i due script sopra sul worktree, non sono nel
  commit `37bfb04ff`. Se il motore committa dopo di me, il QA vale per il nuovo commit solo se il diff
  resta quello.

## Difetti

Nessuno. Tutti i criteri di accettazione del piano sono soddisfatti sul commit `37bfb04ff`.
