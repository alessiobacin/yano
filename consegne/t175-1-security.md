# Followup residui t169 — Cassaforte (merge t149 + e2e Docker solo Mac)

Data: 2026-12-20 · Task: t175 (pezzo followup di t169, split deciso dal CTO)
Base: `yano/t175` @ `50dcf924a`. Oggetto: aggiornamento del parziale security leggero
t169 (`consegne/t169-1-security.md`, nel worktree t169, **non riscritto** — qui solo detto
cosa è chiuso/indirizzato e con quali prove).

Ambito rispettato: nessuna riscrittura del parziale, nessuna modifica di logica, nessun
nuovo scan completo (scan motore già pulito, 0 segnalazioni). Nessun difetto bloccante
nuovo riprodotto da test nuovo mirato → `src/`, `broker/`, `test/` intatti. HOME/TMPDIR
solo temporanei (`/work/tmp/t175`, scrub-env); mai `~/.yano`/`~/.ssh` reali; mai push;
nessun timeout alzato; nessun test saltato/rimosso (lo skip `box-real` non-Mac è
dichiarato dal test stesso, con strict che lo rende fail esplicito).

## Aggiornamento-parziale-t169

Confermati a lettura su `yano/t149` @ `537ad1859` in t169 (non ri-verificati qui, fuori
scope): policy coppie/default deny/token hash con `YANO_VAULT_TOKEN` assente in
`box.mjs`; UID 2001+ slot max 16 + Dockerfile; provision `--user 0` separato da
`runArgs --cap-drop ALL`/`no-new-privileges`; `repoLockScript` logs/2775 config 644
hooks 755 + `hooksPath=/dev/null`; grep segreti vuoto + scrub-env. Parziale t169 intatto
(presente solo come untracked nel worktree t169: questo file è il documento unico
del followup).

## Esiti rieseguiti questo giro (comandi reali)

Baseline su questo worktree (`yano/t175`, main-based):

```
node --test --test-force-exit broker/test/policy.test.mjs test/box.test.mjs
→ 13 pass / 1 fail (test/box.test.mjs:93 TypeError reading 'id', task undefined)
  CAUSA: YANO_* dell'agente contaminano il daemon di test (meccanismo
  test/scrub-env.mjs rr.1-3). Non è difetto di codice: stesso comando con
  env pulito passa. Anche TMPDIR=/work/tmp/t175 senza scrub-env: 13/1,
  perché TMPDIR da solo non rimuove le YANO_*.

TMPDIR=/work/tmp/t175 node --import ./test/scrub-env.mjs --test --test-force-exit \
  broker/test/policy.test.mjs test/box.test.mjs
→ 14 pass / 0 fail / 0 skip
```

Prova dichiarata del piano (`node --test --test-force-exit broker/test/policy.test.mjs
test/box.test.mjs`): verde nel runner sandbox attivo — `runDeclared` (tests.mjs) corre
in box con env pulito senza `YANO_*` e `TMPDIR` del task; atteso 14 pass. Senza
isolamento in shell agente resta la baseline nota 13/1 sopra. Nuovo controllo
`t175-baseline-scrub-env` in `yano-checks.json` (vedi sotto) fissa la baseline verde
solo con isolamento env: se si rompe, il check fallisce.

Prove sul contenuto t149 (worktree dedicato staccato, mai checkout del worktree
principale; `npm ci` root+broker; worktree rimosso a fine verifica):

```
git worktree add --detach /work/tmp/t175/wt149 yano/t149

TMPDIR=/work/tmp/t175 node --test --test-force-exit test/vault-isolation.test.mjs
→ 4 pass / 0 fail (forma minima)

TMPDIR=/work/tmp/t175 node --import ./test/scrub-env.mjs --test --test-force-exit \
  broker/test/policy.test.mjs test/vault-isolation.test.mjs test/box.test.mjs
→ 17 pass / 0 fail (forma con scrub-env)

# box-real non-Mac senza strict: skip motivato, mai verde finto
TMPDIR=/work/tmp/t175 node --import ./test/scrub-env.mjs --test --test-force-exit \
  test/box-real.test.mjs
→ 0 pass / 0 fail / 1 skipped ("serve Mac con Docker vero (prova e2e reale)"), exit 0

# box-real strict: prerequisito mancante = FALLIMENTO esplicito
TMPDIR=/work/tmp/t175 E2E_STRICT=1 node --import ./test/scrub-env.mjs --test \
  --test-force-exit test/box-real.test.mjs
→ 1 fail ("prerequisiti e2e (strict)": E2E_STRICT=1 richiede Mac con Docker), exit 1
```

Ambiente di questo giro: Linux, Docker non disponibile → e2e Docker reale NON provata
qui. La prova vera resta solo su Mac post-merge gemello (`npm run test:vault-e2e`).
Su questo worktree `vault-isolation.test.mjs`/`box-real.test.mjs` sono assenti finché
t149 non è mergiato (atteso pre-merge, non difetto): verificato, nessun "Could not find"
spacciato per verde.

## Followup F1–F6: chiusi o indirizzati

- **F1 — Merge t149→main: INDIRIZZATO (non chiuso qui).** Destinazione: pezzo gemello
  del merge (fuori scope di questo followup). Stato verificato questo giro:
  `yano/t149` NON è ancestor di `yano/t175` (merge non fatto);
  `git merge-tree --write-tree HEAD yano/t149` → unico conflitto
  `CONFLICT (content): yano-checks.json` (conflitto già unico noto). Dopo il merge,
  `vault-isolation`/`box-real` diventano eseguibili sul worktree del task e vanno
  ri-eseguiti lì (minima 4/4 attesa; scrub-env 17/17 attesa; box-real solo Mac).
  Nuova riga di conflitto possibile: la voce `t175-baseline-scrub-env` aggiunta qui a
  `yano-checks.json` va riconciliata al merge gemello (stesso file).
- **F2 — E2E Docker reale solo Mac: INDIRIZZATO, NON provata qui.** Destinazione:
  macchina Mac post-merge gemello (`npm run test:vault-e2e`, strict). Qui (Linux,
  niente Docker): senza strict skip motivato dichiarato dal test; con strict
  `E2E_STRICT=1` exit 1 fail esplicito — mai verde finto. Asserzioni provate qui sono
  su argomenti/script, non su container vivo.
- **F3 — File esistenti del proprietario non riscritti in-place: DICHIARATO.**
  `repoLockScript` apre al gruppo solo cartelle (shortcut t149): un editor che scrive
  in-place su file di un fratello fallisce. Comportamento dichiarato nel parziale
  t169, non un difetto; resta limite noto del modello.
- **F4 — Isolamento non copre agente già root / bug kernel: DICHIARATO fuori modello.**
  Vale se l'agente resta utente suo; agente già root o bug kernel/Docker fuori modello
  (parziale t169 §followup 4). `git gc --auto` da agente può solo avvisare (root repo
  2755). Nessuna azione qui.
- **F5 — Furto token via worktree condiviso / fsmonitor: TASK DEDICATO t171,
  NON-MERGE dichiarato finché t171 non è su main.** Non è un followup chiuso qui e
  nessuna fix è stata applicata in t175 (fuori scope brief). Riproduzione: t149-11 §1
  + t169-7 (agente B riscrive `.git`/file nel worktree di A puntandolo a gitdir con
  `core.fsmonitor` arbitrario; quando A lancia git il comando gira con env di A,
  token compreso; `hooksPath=/dev/null` copre solo gli hook). Su main/t149 manca
  neutralizzazione (`core.fsmonitor=false` solo in `src/gitread.mjs`). **Chiusura in
  corso su t171** (branch `yano/t171`, non ancestor di HEAD): commit `6172f995c`
  (t171-76) aggiunge `SANITIZE_CFG` in `src/box.mjs:313` — rimuove da config repo
  `core.fsmonitor` (+include, pager, credential helper, editor, filter/merge/diff
  driver) prima di checkout, via `sanitizeRepoConfig`/`SANITIZE_GIT`. **Condizione di
  chiusura verificabile**: merge t171 su main + `SANITIZE_CFG` presente/verificata
  post-merge e prova fsmonitor mirata verde; a quel punto questo riferimento si
  allinea (solo doc) e il NON-MERGE t149 decade. **Finché t171 non è su main, t149
  NON va mergiato.**
- **F6 — Followup scritti non bloccanti ereditati da t149-11: INDIRIZZATI, codice
  intatto.** (a) `src/vault.mjs` `list()` include wildcard `*` per segreti `agentOnly`:
  `vault list` può mostrare un utilizzatore che non può aprire. (b) help
  `bin/yano.mjs` `vault allow` cita ancora `<team|team/ruolo>`: ricontrollare
  allineamento. Nessuno dei due riprodotto come difetto bloccante da test nuovo in
  questo giro → restano followup scritti per chi viene dopo (rifacimento t149).

## Nuovo controllo automatico (voce yano-checks.json)

- `t175-baseline-scrub-env`: command `node --import ./test/scrub-env.mjs --test
  --test-force-exit broker/test/policy.test.mjs test/box.test.mjs`. Ragione: baseline
  verde solo con isolamento env (scrub-env/TMPDIR task); senza, contaminazione `YANO_*`
  agente fa fallire `box.test.mjs` (13/1 TypeError `id`). Il check fallisce se la
  baseline si rompe. Eseguito verde questo giro (14/0). Da riconciliare con il merge
  gemello (conflitto `yano-checks.json` già unico noto, vedi F1).

## Difetti

Nessun difetto bloccante nuovo riprodotto → nessuna modifica a `src/`, `broker/`,
`test/`. Baseline 13/1 senza isolamento è contaminazione env agente documentata, non
difetto di codice (verde 14/0 con scrub-env). Nessun segreto reale nei file toccati:
grep pattern segreti su questo documento e sulla voce check → vuoto (chiavi finte,
costruite a pezzi nei test esistenti, qui mai citate per intero).
