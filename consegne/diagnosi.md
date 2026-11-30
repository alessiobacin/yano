# Diagnosi t46 — self-update fermo, suite rossa su main 51c960d (test isolamento legge environ come root)

## Sintomo

- Self-update fermo in `phase=tests_failed` (update.json sul Mac: reason "la suite su main non passa (failed) sul commit 51c960d", taskId t45, at 2026-11-30T16:29:52Z). Motore resta su d56df40, gateway+segreti su d56df40 invece di 51c960d, coda ferma.
- Suite come la lancia il motore (`node --import ./test/scrub-env.mjs --test --test-force-exit --test-timeout=60000 --test-concurrency=1 test/*.test.mjs`): 658 test, 652 pass, 1 fail. Unico rosso: `test/vault-isolation.test.mjs:99` "nel container A non legge il token di B" — `AssertionError 1 !== 0` a riga 117 (`assert.equal(environB.status, 0)`). Log: `/tmp/suite-t45.log` (sul Mac).
- Da quando: dopo merge t45 (commit 51c960d, 30/11/2026 ~16:30 UTC). Base precedente d56df40.

## Prove (worktree /work/tasks/t46, sola lettura, nulla modificato)

1. `git rev-parse HEAD` → `51c960dfff465f1e5e94e2371b26aee7be1660d2`; `git status --short` → pulito. `git log --oneline -4` → `51c960d` (merge t45) sopra `5336c52` (backend t45), `acade02`, `d56df40`.
2. Test rosso introdotto da t45: `git show 5336c52 --stat -- test/vault-isolation.test.mjs` → 136 righe nuove, file nuovo. Il controllo preliminare incriminato è riga 115-117:
   ```js
   // il suo processo ha il token nell'environ solo per il suo uid
   const environB = run('cat', `/proc/${pidB}/environ`);
   assert.equal(environB.status, 0);
   ```
   con `run = (...args) => docker('exec', name, ...args)` (riga 105, senza `--user` → root) contro `asA`/`asB` con `--user 2001/2002` (righe 106-107). Il resto del test (tre asserzioni `A non deve leggere` + grep + HOME + worktree condiviso) è il cuore della prova.
3. Immagine base senza direttiva USER: `grep -n USER teams/yano-base.Dockerfile` → nessun match (solo commenti/users). Quindi `docker exec` senza `--user` gira come root. Utenti per-agente creati nel Dockerfile (righe 56-65): `groupadd -g 1500 agents`, `useradd ... -u uid ... yano-a<slot>` uid 2001+, home `/home/node/agents/a<slot>` `700`, coerente con `src/box.mjs:27-38` (`slotUid = 2001 + slot`, `AGENTS_MAX = 16`).
4. Perché rosso solo ora: prima di t45 il test non esisteva; sul Mac immagine `yano-base:latest` vecchia (29/11, senza uid 2001..2016) → `hasBaseImage()` falso → skip. Immagine ricostruita da Dockerfile corrente → uid presenti (`id 2001` → yano-a1, verificato a mano sul Mac) → test gira davvero e cade sul preliminare root.
5. Meccanismo verificato a mano sul Mac: root nel container riceve `Permission denied` su `/proc/<pidB>/environ`, `cwd`, `exe` di processo uid 2002 (Docker Desktop senza CAP_SYS_PTRACE droppata di default + Yama ptrace_scope blocca lettura environ cross-uid); B (uid 2002) legge proprio environ (EXIT 0); A (uid 2001) negato su environ/home/token di B (EXIT 1, Permission denied). Proprietà sicurezza TIENE; cade solo assunto "root legge tutto".
6. Container lavoro: `docker` assente (`docker info` → `command not found`), socket non montato → test resta skippato per disegno (`skip: ... docker assente o immagine non costruita`). `node_modules/` assente (radice e broker) — nessuna installazione fatta in questo passo (diagnosi non modifica nulla). `package.json` test = stesso comando motore; `test/scrub-env.mjs` pulisce `YANO_*`/`PI_SESSION_*`/`CELERIS_*`. TMPDIR task `/work/tmp/t46` vuoto. Nessun segreto in log, nessun file in `/tmp`, `~/.yano/update.json` mai aperto.

## Causa

**Difetto nel test, non nel isolamento.** Riga 116 legge `/proc/<pidB>/environ` come root (`run` senza `--user`) e pretende EXIT 0. Su Docker Desktop root senza CAP_SYS_PTRACE + Yama non legge environ di altro uid → EXIT 1 → `1 !== 0`. Le tre asserzioni vere (A negato su environ/home/token di B) passano già. Fix una riga: leggere environ come owner (`asB`), prova che environ leggibile da owner, resto identico.

## Piano di riparazione (lo applica passo repair, non saltato)

QA visuale: solo desktop.

0. Prerequisiti (evitano loop t40: suite rossa per ambiente, non per fix). `npm ci` in radice (serve `aedes`, package.json:23) e in `broker/` (serve `ssh2`, broker/package.json:18); `node_modules/` è in `.gitignore`, rollback `rm -rf node_modules broker/node_modules`. Registry ok. Senza dipendenze la suite qui muore con `ERR_MODULE_NOT_FOUND` (vedi punto 2). Repair non deve ricostruire immagini né committare tag docker.
1. Patch solo `test/vault-isolation.test.mjs` (mai `src/`, `broker/`, Dockerfile, contratto v27, `.yano-scan-ignore.json`, `update.json`):
   a. Riga 115: adeguare commento (environ leggibile da owner).
   b. Riga 116: `const environB = run('cat', ...)` → `const environB = asB('cat', ...)`.
   c. Resto test identico (cuore `A non deve leggere` invariato).
2. Verifica con `TMPDIR=/work/tmp/t46` ed env motore via `scrub-env.mjs`: solo file toccato, poi suite completa (`npm test --silent` o comando scrub-env). Nel container, con dipendenze installate e docker assente, `vault-isolation` resta skippato per disegno; senza dipendenze invece muore all'import (`src/vault.mjs` → `broker/lib/model.mjs:1` importa `ssh2`: `ERR_MODULE_NOT_FOUND`, nessuno skip). Verde 658 test / 0 fail atteso solo sul Mac dopo merge (self-update). Poi operatore Mac: `yano update retry` (mai a mano su update.json) fino a `phase=idle`, `lastGood` su commit fixato, gateway+segreti su nuovo commit, coda riparte da sola. Log verifica in `consegne/diagnosi.md` (questo file, integrato da repair/verifica).
3. Rollback: `git checkout -- test/vault-isolation.test.mjs` (unico file toccato; `consegne/diagnosi.md` è consegna e resta) + `rm -rf node_modules broker/node_modules` (fuori repo). Mai `~/.yano/update.json` a mano, nessuna chiave/password in chat o file, nessun push/deploy fuori main, HOME temporanea come fa scrub-env, nessun file lasciato in `/tmp` né in TMPDIR task `/work/tmp/t46` (pulire `yano-*` delle esecuzioni), DB prova `yano_t46`, porta 3100.

## Controllo che dimostra risoluzione

- Nel container (dipendenze installate): 0 fail, `vault-isolation` skippato per docker assente; sul Mac dopo merge sullo stesso main + fix commit: suite completa verde (658 test, 0 fail, skip solo preesistenti fuori ambito). Poi dopo `yano update retry` (operatore Mac): `phase=idle`, `lastGood` su commit fixato, servizi su nuovo commit, coda ripartita. Finché riga 116 usa `run` (root), rosso `1 !== 0` si riproduce a ogni suite e update resta `tests_failed`.

## Log di verifica (passo repair, t46-5)

- Patch applicata: `test/vault-isolation.test.mjs` riga 116 `run` → `asB` (+ commento riga 115).
  Nessun'altra riga del test cambiata: `git diff` = 2 righe (1 commento, 1 chiamata).
- Prerequisiti: `npm ci --silent` in radice e in `broker/` → ok (`aedes`/`ssh2` presenti).
- `TMPDIR=/work/tmp/t46 node --import ./test/scrub-env.mjs --test --test-force-exit --test-timeout=60000 --test-concurrency=1 test/vault-isolation.test.mjs`
  → `ℹ tests 2 | pass 1 | fail 0 | skipped 1` (skip `immagine yano-base:latest non disponibile`).
- `docker` assente nel container di lavoro (`command -v docker` → assente, `/var/run/docker.sock`
  inesistente) → test reale skippato per disegno, come previsto dal piano; il file si carica
  senza `ERR_MODULE_NOT_FOUND`, gli altri test del file restano verdi.
- Conferma del meccanismo atteso: con `run` (root) la riga 117 pretendeva `EXIT 0` su
  `/proc/<pidB>/environ` letto come root senza `CAP_SYS_PTRACE` → `1 !== 0`; con `asB` (uid 2002,
  owner del processo) l'environ è leggibile → `EXIT 0`.
- Suite completa (658 test / 0 fail) la lancia il motore sul Mac dopo il merge, poi `yano update
  retry` dell'operatore fino a `phase=idle` con `lastGood` sul commit fixato.

## Log di verifica t46-8 (suite completa verde, due rossi residui chiusi)

- Prima: `TMPDIR=/work/tmp/t46 npm test --silent` su `63cea68` → `tests 658 | pass 655 | fail 1 |
  skipped 2` (EXIT 1), rosso `daemon-memory.test.mjs:337 "la voce sta in coda, non fra i salvati"`
  (corsa fra rifiuto e ritentativo). `teams.test.mjs:48` `spawnSync zip ENOENT` non riproducibile
  qui (shim in PATH) ma stesso difetto: binario dato per scontato.
- Correzioni (solo test, nessun cambio di comportamento): `daemon-memory` tiene appesi i ritentativi
  del task dopo il 500 finché il test non li libera; `teams` salta la sola parte `.zip` con
  diagnostica se `zip`/`unzip` mancano.
- Dopo: `test/daemon-memory.test.mjs` 7/7 (×2), `test/teams.test.mjs` 7/7 (anche con `PATH` ridotto:
  diagnostica al posto di ENOENT), suite completa `tests 658 | pass 656 | fail 0 | skipped 2` in due
  esecuzioni, nessuna sezione `failing tests`. Skip: `vault-isolation` (docker assente), QA visuale
  (`playwright-cli`), entrambi preesistenti.
- Perimetro: `git diff 63cea68 -- src broker teams .yano-scan-ignore.json` vuoto; fix t46
  (`test/vault-isolation.test.mjs`) invariato; `~/.yano/update.json` mai aperto.
- Resta all'operatore sul Mac (per disegno, qui Docker e il motore non ci sono): suite del motore sul
  Mac → `yano update retry` fino a `phase=idle` con `lastGood` sul commit fixato, gateway+segreti sul
  commit nuovo, coda che riparte.
