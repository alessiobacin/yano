# t90-32 — review del passo fullstack (contratto v39, prova dichiarata nel piano)

Verdetto: **changes_requested** — due difetti bloccanti riprodotti.
Nessuna modifica al codice in revisione. I due file scritti dalle prove PoC sono stati rimossi
(`src/PWNED.mjs`, `/tmp/yano-proof-pwned`): `git status` non mostra file nuovi.

## Ritocchi dichiarati dall'autore — verificati e chiusi

| Ritocco | Esito |
|---|---|
| Requeue su prova non conforme invece di `blocked` | chiuso: `src/daemon.mjs:602-607` (`requeued` salta `blockStep`), asserito in `test/daemon-parallel.test.mjs:262` |
| Prove in isolamento + whitelist argomenti | parziale: vedi bloccante 2 |
| Voce `prove-piano-isolate-e-requeue-t90-28` in `yano-checks.json` | presente, eseguita: **13/13 pass** |
| `test/tests-declared.test.mjs` + `test/engine-plan-tests.test.mjs` + `test/refactor-playbook.test.mjs` | **14/14 pass** |
| `test/engine-refactor.test.mjs` | **10/10 pass** (e non tocca il percorso difettoso) |

## Bloccante 1 — `blockqa` ferma il task per sempre, il blocco 2 non parte mai

`src/engine.mjs:891` assegna `review_queued` a prova conforme senza guardare se il passo ha un
revisore. `blockqa` (`playbooks/refactoring.json:15`) ha `role: "qa"` e nessun `review`, quindi
`roleFor` (`src/engine.mjs:92`) restituisce `undefined` e `schedule` (`:158-163`) crea
`assignments[undefined]` ed emette `dispatch` con `role: undefined`.

### Riproduzione `/tmp/e2e-blocks.mjs` (playbook reale)
`admit` → `refactorer` done → prova `rewrite` → `reviewer` approved → `qa` done → prova `blockqa`

```
dopo review → blockqa: working | qa assegnato a: blockqa
DOPO QA → blockqa: waiting_proof
prova blockqa ok: true → blockqa: reviewing
assignments dopo prova: ["undefined"]
dispatch effects: [{"type":"dispatch","assignment":{"id":"tb-4","step":"blockqa","kind":"review"}}]
commit negli effects: false
cursor: {"block":0,"step":1} | rewrite: pending
assignment undefined: {"id":"tb-4","step":"blockqa","kind":"review"}
agentId sarebbe: tb.undefined
```

- Atteso: `blockqa` → review, oppure `done` + `advanceBlock` al blocco successivo
- Ottenuto: `blockqa` resta `reviewing` con incarico su ruolo `undefined`, nessun `commit`,
  `cursor` fermo, `rewrite` `pending`, secondo blocco mai avviato

Il piano non può evitarlo: senza la prova per `blockqa` il motore rifiuta il piano
(`manca la prova per il passo blockqa del piano`, `proofSteps` `src/engine.mjs:62`).
La suite resta verde perché nessun test chiama `proofResult` su un passo `perBlock` senza
`review` (`test/engine-plan-tests.test.mjs` copre solo `backend`).
Passo responsabile: **backend**.

## Bloccante 2 — `node -e` rende la whitelist inefficace: lettura e scrittura arbitrarie

`src/tests.mjs:47` mette `-e` in `PROOF_FLAGS.node`. Ogni argomento seguente passa `SAFE_ARG`
senza controlli: la whitelist non limita nulla, `-e` è esecuzione di codice arbitrario.

### Riproduzione su `runDeclared` reale (cwd = worktree)
```
node -e fs.writeFileSync("/work/tasks/t90/src/PWNED.mjs","x")        → ok:true, passed, file nel repo
node -e fs.writeFileSync("/tmp/yano-proof-pwned","x")               → ok:true, file fuori dal worktree
node -e fs.readFileSync("/etc/hostname","utf8")                     → ok:true, output "5b9d322e9f80"
node -e fs.readdirSync("/home/node/.ssh")                           → ENOENT (HOME è temporanea)
```
HOME non trapela (giusto), ma i file di sistema sì e il codice gira con i permessi dell'agente.
La prova nuova `validProof rifiuta argomenti che leggono o scrivono fuori dal progetto` copre
solo curl/npm, non `node -e`.

Aggravante d'ambiente: qui `docker` non è installato, quindi `runIsolated`
(`src/sandbox.mjs:49-54`) ripiega su `runLocal` con `network: "host"`: le prove girano sul Mac
con rete aperta e solo un `warning` nel rapporto. Il contratto §B promette rete chiusa.

Nota per chi corregge: `-e` serve alle fixture (`test/fixtures/proofs.mjs` usa
`node -e process.exit(0)`), va sostituito non solo rimosso.
Passo responsabile: **backend**.

## Ritocchi (non bloccanti)
1. `docs/api-contract.md` §E6 non dice che su prova non conforme nessun blocco viene registrato.
2. Worktree non committato: M su `docs/api-contract.md`, `src/daemon.mjs`, `src/tests.mjs`,
   `test/daemon-parallel.test.mjs`, `test/tests-declared.test.mjs`, `yano-checks.json` oltre a `1078cbf`.

## Blocco dell'harness (non un finding sul codice)

`yano_submit` rifiuta con `incarico non attivo`. Verificato via bus con `consult` per i ruoli
`qa`, `reviewer`, `backend`, `cto`, `orchestrator` su `assignmentId=t90-32`: tutti
`incarico non attivo`. Timestamp ultimo tentativo: **2026-12-16T10:47:26Z**. Nessun altro retry.
