# Diagnosi t44 — self-update fermo, suite rossa su main 1a812a1 (memoria queue vs stall.test)

## Sintomo

- Self-update fermo in `phase=tests_failed` (`update.json` sul Mac: reason "la suite su main non passa (failed) sul commit 1a812a1", taskId t43, at 2026-11-30T12:58:13Z). Motore resta su f2ebb2a, gateway+segreti su f2ebb2a invece di 1a812a1, coda ferma.
- Suite come la lancia il motore (`node --import ./test/scrub-env.mjs --test ... test/*.test.mjs`): 649 pass, 1 fail. Unico rosso: `test/stall.test.mjs:185` "una consulenza fallita non consuma il tetto…", `AssertionError 0 !== 2` a riga 221 (`assert.equal(t.memory.written.length, 2)`). Log: `/tmp/suite-t43.log` (sul Mac).
- Da quando: dopo merge t43 (commit 1a812a1, 30/11/2026 ~12:58 UTC). Base precedente f2ebb2a.

## Prove (worktree /work/tasks/t44, sola lettura, nulla modificato)

1. `git rev-parse HEAD` → `1a812a159e99e30f0cc5be42a86e4f4783c29d77`; `git status --short` → pulito (solo branch `yano/t44` sullo stesso commit). `git log --oneline -2` → `1a812a1` sopra `e50ef22`.
2. `git diff f2ebb2a..1a812a1 --stat -- test/` → toccati `daemon-memory`, `gateway`, `health`, `memory-cli`, `memory` — **`test/stall.test.mjs` non toccato**. `git log --oneline -3 -- test/stall.test.mjs` → ultimo `7b03860` (pre-t43). Il test è rimasto al vecchio modello.
3. Vecchio modello (f2ebb2a, `src/memory.mjs`): `remember()` faceva `mem.written.push(...)` diretto + `writeAll` riempiva `id`. Nuovo modello (HEAD, contratto v26): `remember()` (`src/memory.mjs:217-239`) accoda in `mem.queue` record `pending` (`attempts: 0`, con `text`) e lancia `void flush()`; `runFlush` (`:252-285`) sposta in `mem.written` solo a scrittura riuscita **con `id`** (`:273`), altrimenti `attempts+1`, `status pending`, al terzo `failed` (`:280`, `MAX_WRITE_ATTEMPTS = 3` a `:16`). Senza `text` la voce aspetta `recover`, non si inventa (`:266`).
4. Chiamante (`src/daemon.mjs:1306-1310`): `remember(task, memory.entries.consult(...))` (2 voci: progetto + ruolo) solo se `ok && used`. Fallita → nessun `remember`: la metà "fallita" del test resta valida.
5. Test stantio (`test/stall.test.mjs:185-223`): punta `YANO_MEMORY_URL=http://127.0.0.1:9` (porta morta), init `t.memory = { enabled: true, written: [] }` (senza `queue`), poi dopo `consulted ok` asserisce `t.memory.written.length === 2` (`:221`) e `kind === ["consulenza","consulenza"]` (`:222`). Con URL morto il `flush` fallisce subito (conn refused) → 2 voci restano in `queue` (`attempts: 1`, `pending`), `written` resta `0` → `0 !== 2`. L'assert `written == []` dopo le fallite (`:207`) passa ancora, ma per il motivo sbagliato (non copre `queue`).
6. Il resto della suite codifica già il nuovo modello: `test/memory.test.mjs:173-177` (rifiutata: `written` 0, `queue` 1, `attempts` 1), `:183-188` (3 tentativi → `failed`, non si ritenta), `test/daemon-memory.test.mjs:336-344` (coda → `written` con `id` solo a servizio su). Solo `stall.test.mjs` legge ancora `written` diretto.
7. Container dev: `node_modules/` assente in worktree (radice e broker; `stall.test.mjs` senza `aedes` muore con `Cannot find package 'aedes'`) e `/home/node/.yano/update.json` assente (è sul Mac) — suite di questo passo: tests 527, pass 455, fail 71, tutti `aedes`/`ssh2` mancanti (rumore ambientale, non il rosso t43). Nessun file lasciato in `/tmp`. Registry raggiungibile (`curl registry.npmjs.org` = 200); `node_modules/` è in `.gitignore` riga 1, quindi `npm ci` non sporca la repo.

## Causa

**Test stantio, non difetto funzionale della memoria.** t43 (contratto v26) ha spostato le scritture su coda `pending` + `flush` async con `id` da supermemory; `test/stall.test.mjs:221-222` asserisce ancora `written` diretto. Sotto `YANO_MEMORY_URL=http://127.0.0.1:9` il flush fallisce per disegno (nessuna lezione finta al servizio vero) e le 2 lezioni "consulenza" restano in `queue`: `written.length` è `0`, mai `2`. Comportamento motore corretto (ricordo non salvato ma tracciato in coda con `attempts`/`error`, riga `memoria non scritta` via `onError` in `daemon.mjs:115-122`); rosso atteso finché il test non legge la coda.

## Piano di riparazione (lo applica il passo repair, non saltato)

QA visuale: solo desktop.

0. Prerequisito eseguibile qui: `npm ci` in worktree (radice + broker se serve) prima di ogni test — senza, `stall.test.mjs` muore con `Cannot find package 'aedes'` (punto 7). `node_modules/` è in `.gitignore` riga 1: nessuna modifica di repo; rollback `rm -rf node_modules broker/node_modules`. Registry ok (200). Il verde che conta è la suite lanciata qui dal motore, non sul Mac.
1. Patch solo `test/stall.test.mjs` (mai `src/memory.mjs`, `src/daemon.mjs`, `src/health.mjs`, `src/gateway.mjs`, contratto v26, `.yano-scan-ignore.json`):
   a. Init: `t.memory = { enabled: true, written: [], queue: [] }`.
   b. Destructuring riga 191: aggiungere `wait` (`const { task, daemon, call, wait } = h;`) — serve al passo c, altrimenti `wait()` non è in scope.
   c. Dopo le `fail()`: `written == []` **e** `queue == []` (fallita non accoda).
   d. Dopo `consulted ok`: attesa breve di assestamento del `flush` (`wait()` dell'harness), poi `written == []`, `queue.length == 2`, `queue` con `kind == ["consulenza","consulenza"]`, `status == "pending"`, `attempts >= 1`, nessun `failed`; invariati `advisorModels == ["forte"]` e tetti passo/task. Alternativa equivalente: `await memory.flush(t)` esplicito prima degli assert (import `../src/memory.mjs` nel test).
   e. Eseguire nel container **solo** `test/stall.test.mjs` con `TMPDIR=/work/tmp/t44` (stessa env del motore via `scrub-env.mjs`).
2. Suite completa `npm test --silent` la esegue il motore qui sul worktree fixato; poi **operatore con accesso al Mac** lancia `yano update retry` (mai a mano su `update.json`, assente nel container): attesi `phase=idle`, `lastGood` sul commit fixato, gateway+segreti sul nuovo commit, coda che riparte (verificare una q successiva a t43).
3. Rollback: `git checkout -- test/stall.test.mjs` (solo test; `consegne/diagnosi.md` è consegna e resta) + `rm -rf node_modules broker/node_modules` (fuori repo). Mai `~/.yano/update.json` a mano, nessuna chiave/password in chat o file, nessun push/deploy fuori main, nessun tocco a `~/.yano` vero né supermemory vero (`YANO_MEMORY_URL` su porta morta), nessun file lasciato in `/tmp`, DB di prova `yano_t44`, porta 3100.

## Controllo che dimostra la risoluzione

- `npm ci` poi solo `test/stall.test.mjs` verde nel container; suite completa verde lanciata dal motore qui sul worktree fixato; dopo `yano update retry` (operatore Mac): `phase=idle`, `lastGood` sul commit fixato, servizi sul nuovo commit, coda ripartita. Finché `written.length === 2` resta nel test, il rosso `0 !== 2` si riproduce a ogni suite e l'update resta in `tests_failed`.
