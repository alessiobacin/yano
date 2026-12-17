# QA t91 giro 2 — verifica artefatti sul commit corrente (gate)

Commit corrente: `9147ef8888184cc51335179ddd4616a674cabe97` (merge di `main` in `yano/t91`),
padri `192e66923` (qa) e `352c43cca` (main).

Incarico ridotto dall'orchestratore: niente suite completa, niente esplorazioni. Solo verificare che
gli artefatti del giro 1 siano ancora riferiti al commit corrente e coprano
`src/heavy.mjs`, `src/daemon.mjs`, `test/heavy.test.mjs`, `test/daemon-heavy.test.mjs`.

## Esito

- Il rapporto del motore dice `commit 9147ef8` = HEAD corrente (`npm test --silent`, 57860 ms).
- `consegne/t91-qa-giro1.md` è committato in `192e66923`, che è **un padre diretto** di HEAD: gli
  artefatti sono nella storia del commit corrente, non su un ramo diverge.
- `src/heavy.mjs` è identico byte a byte a `2b2d75f` (md5 `5335189d2aceb40285ab43c986c53198` su
  entrambi), quindi il commit che il giro 1 ha verificato è lo stesso codice di HEAD.
- `src/preflight.mjs`, `test/heavy.test.mjs`, `test/daemon-heavy.test.mjs`, `test/preflight.test.mjs`
  identici a `2b2d75f`. `src/daemon.mjs` è cambiato per il merge di `main`, ma i call site del
  semaforo sono intatti: `createHeavyGate` (`:26`), istanza unica (`:183`), `heavyWait` (`:184`),
  self-update (`:446-447`), stability (`:717-723`), parity (`:758-767`), suite (`:954-985`),
  visual (`:1242-1256`), `workable` con `engineBusy` (`:1634`), baseline preflight (`:2717`).
- `test/daemon-heavy-suite.test.mjs` differisce solo per il merge di `main` (`playbookProofs`,
  estraneo a t91).

## Test mirati, una volta, serialmente

| File | Esito |
|------|-------|
| `test/heavy.test.mjs` | 16/16 |
| `test/daemon-heavy.test.mjs` | 1/1 |
| `test/daemon-heavy-suite.test.mjs` | 2/2 |
| `test/preflight.test.mjs` | 4/4 |

Sonda QA `consegne/t91-qa-probe/probe.mjs` rilanciata su HEAD: **7/7 verdi**.

## Misure provate e non provate

- Provato: corrispondenza commit/artefatti, i 4 test mirati + preflight, sonda QA indipendente.
- **Non provato**: browser e misure desktop/telefono/tablet (il task non ha interfaccia: frontend
  saltato dal piano, nessuna pagina nel diff). Nessuna `npm test` rilanciata (rapporto del motore già
  valido per HEAD). iPhone/Safari non pertinente.

## Difetti

Nessuno bloccante.
