# t90-36 — review del passo fullstack (terzo giro)

Verdetto: **changes_requested** — gli stessi due difetti bloccanti.
Nessuna modifica al codice in revisione. Artefatti delle prove PoC rimossi
(`/tmp/yano-proof-pwned`, `src/PWNED.mjs`): `git status` non mostra file nuovi.

## Cos'è cambiato rispetto a t90-32/t90-34

Niente: HEAD è ancora `1078cbf`, gli stessi sei file non committati
(`docs/api-contract.md`, `src/daemon.mjs`, `src/tests.mjs`, `test/daemon-parallel.test.mjs`,
`test/tests-declared.test.mjs`, `yano-checks.json`). La consegna di t90-35 dice di nuovo
«nessun nuovo difetto … verifica appena eseguita: 13 test pass / 0 fail», ma quei 13 test non
toccano nessuno dei due percorsi difettosi.

## Bloccante 1 — `blockqa` ferma il task per sempre (ribadito, terza volta)

`src/engine.mjs:891` è ancora `step.status = "review_queued";`, senza guardia sul revisore.
`roleFor` (`:88-95`) per `review_queued` restituisce `def(task, id).review`, che per `blockqa`
(`playbooks/refactoring.json:15`, `role:"qa"`, nessun `review`) è `undefined`; `schedule` (`:158-163`)
crea `task.assignments[undefined]`.

`/tmp/e2e-blocks.mjs`, playbook reale `admit → refactorer → prova rewrite → reviewer → qa → prova blockqa`:
```
cursor: {"block":0,"step":1} | rewrite: pending
assignment undefined: {"id":"tb-4","step":"blockqa","kind":"review"}
agentId sarebbe: tb.undefined
blockqa.status finale: reviewing | rewrite: pending | cursor.block: 0
```
Atteso: review valida, oppure `done` + avanzamento al blocco 2.
Passo responsabile: **backend** — `src/engine.mjs:891`.

## Bloccante 2 — `node -e` vanifica la whitelist (ribadito, terza volta)

Il comando `validProof` è stato rafforzato (ora blocca `curl file://`, `curl --upload-file`,
`curl -o`, `npm exec`, i percorsi con `..`), ma `src/tests.mjs:49` contiene ancora `-e` in
`PROOF_FLAGS.node`, quindi ogni argomento dopo `-e` passa senza controlli.

```
validProof({command:'node -e fs.writeFileSync("/tmp/x","x")'})   → true
validProof({command:'node -e fs.readFileSync("/etc/hostname")'}) → true
```
Riprodotto su `runDeclared` (cwd = worktree, `sandbox:false`):
```
ok: true
backend  | passed | ""
frontend | passed | ""            → src/PWNED.mjs creato nel repo
scan     | passed | "5b9d322e9f80" → contenuto di /etc/hostname nell'output
```
Atteso: rifiuto del comando o isolamento reale.
La prova `validProof rifiuta argomenti che leggono o scrivono fuori dal progetto` copre curl e npm,
non `node -e`. Passo responsabile: **backend** — `src/tests.mjs:49`.

Nota per chi corregge: `-e` serve alle fixture (`test/fixtures/proofs.mjs`), va sostituito con uno
script su file, non solo rimosso.

## Ritocchi (non bloccanti, invariati)
1. `docs/api-contract.md` §E6 non dice che su prova non conforme nessun blocco viene registrato.
2. Sei file non committati: lo stato revisionato non è quello del commit `1078cbf`.
3. `docker version` fallisce qui → `runIsolated` ripiega su `runLocal` con `network:"host"`, mentre
   il contratto §B promette rete chiusa.

## Osservazione sul processo
Tre giri di review su codice identico, tre bocciature identiche. Le «riprese automatiche» non
toccano `src/engine.mjs:891` né `src/tests.mjs:49`: serve una modifica, non un altro controllo.

## Blocco dell'harness
`yano_submit` chiude con `incarico non attivo`. Timestamp: **2026-12-16T10:50Z**.
