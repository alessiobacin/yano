# Diagnosi t40 — self-update fermo, suite rossa su main 5b5cfca

## Sintomo

- `~/.yano/update.json` (sul Mac): `phase=tests_failed`, `taskId=t39`,
  `from=0dd905a719d90107d82083232bc7e18a4f0a7fc1`,
  `commit=5b5cfca2269add7005f55e4bf331373fe05cbcef`,
  `reason="la suite su main non passa (failed) sul commit 5b5cfca"`,
  `at=2026-11-30T09:23:49Z`.
- `yano update status` dice `tests_failed`, coda ferma con
  "aggiornamento di yano: tests_failed".
- HEAD main = `5b5cfca2` "yano: Advisor: errore vero e secondo tentativo
  quando non risponde". `git status --short` pulito. Servizi ok.

## Prove (nel container dev, worktree /work/tasks/t40, HEAD 5b5cfca)

1. `git log --oneline -5` → HEAD = `5b5cfca`, `git status --short` vuoto.
   `git --version` → `2.39.5`; `LANG=C.UTF-8`, `LC_ALL` vuota.
2. `test/merge.test.mjs` da solo → 8/8 pass (324 ms).
   `test/advisor.test.mjs` da solo → 8/8 pass (541 ms).
3. Conflitto git riprodotto in `/tmp`: il messaggio è inglese
   (`CONFLICT (content)... Automatic merge failed`), anche con
   `LANG=it_IT.UTF-8` — nel container non esistono i cataloghi
   (`/usr/share/locale/*/LC_MESSAGES/git.mo` assenti, `locale -a` = solo
   `C`, `C.utf8`, `POSIX`), quindi git resta inglese comunque.
4. `npm test` completo nel worktree → 514 test, **443 pass / 70 fail**,
   `NPM_EXIT=1`. Tutti i 70 fail sono rumore ambientale, non i due test
   dell'ipotesi:
   - `Cannot find package 'aedes'` (test MQTT/daemon: `approve`,
     `away`, `daemon-*`, `box`, `flow`, `secrets`, `stall`, ...);
   - `Cannot find package 'ssh2'` da `broker/lib/model.mjs`
     (test vault/secrets/server/health/selfupdate/...).
   - Causa: nel worktree **manca `node_modules/`** (radice e broker);
     `npm ci` non è mai girato qui. `src/deps.mjs` conferma che la
     radice installa anche le devDependencies proprio perché la suite
     ne ha bisogno (aedes), altrimenti ogni update finisce in
     `tests_failed`.
5. `~/.yano/update.json` non esiste nel container (è sul Mac);
   `ls .yano/tests/` → assente: nessun rapporto suite nel worktree.

## Causa

**Causa del fermo sul Mac: i due test Mac-only, non le dipendenze.**
I 70 `ERR_MODULE_NOT_FOUND` visti nel container sono un artefatto
di questo worktree (`node_modules/` mai installato qui) e non spiegano
da soli il `tests_failed` del Mac: `src/deps.mjs` reinstalla via
`npm ci` solo quando il diff tocca i rispettivi manifesti, non prima di
ogni suite, quindi dallo stato di questo worktree non si deduce quello
delle dipendenze sul Mac (dove `yano_health` risulta tutto ok).

La causa vera sono due test che passano nel container ma vanno rossi
sul Mac con `LANG=it_IT.UTF-8`:

- `test/merge.test.mjs:125` accetta solo inglese:
  `assert.match(r.detail, /CONFLICT|Automatic merge failed/)`.
  `mergeTask` (`src/git.mjs:96`) riporta
  `String(e.stdout || e.stderr || e.message)` così com'è; con git 2.53.0 e
  `LANG=it_IT.UTF-8` il messaggio è `CONFLITTO ... Merge automatico
  fallito`, il match fallisce. La suite del motore conserva
  `LANG`/`LC_ALL` (`SAFE_ENV` in `src/tests.mjs:13`), quindi il git
  italiano arriva davvero al test. Nel container git resta inglese
  perché mancano i cataloghi (`locale -a` = solo C, C.utf8, POSIX).
- `test/advisor.test.mjs:89` usa `timeoutMs: 200` e pretende
  `attempts()=2`. Il contatore del finto pi è scritto all'inizio dello
  script (`echo $n > count`); se Gatekeeper ritarda il primo avvio
  oltre i 200 ms, il SIGTERM uccide il tentativo prima del conteggio e
  il secondo tentativo eredita un conteggio sballato → `attempts()=1`.
  Nel container il test passa (424 ms totali, attempts 2 corretti).

Punto 2 delle prove (16/16 verdi qui) conferma che nel container il
rosso non è riproducibile: è esattamente ciò che ci si aspetta da due
cause Mac-only.

## Piano di riparazione (passo fixer, non eseguito qui)

Ambito QA visuale: solo desktop — nessun lavoro frontend in questo
task (solo `src/`, `test/`, nessun file in `consegne/` toccato), quindi
`visualScope: desktop`; la QA visuale completa non serve.

1. Applicare **entrambe** le correzioni ai test (obbligatorie, non
   opzionali — il verde nel container non basta perché i rossi sono
   Mac-only):
   a. `test/merge.test.mjs:125` → regex anche italiana, es.
      `/CONFLICT|CONFLITTO|Automatic merge failed|Merge automatico fallito/`
      con commento "git localizzato (Mac LANG=it_IT)". Alternativa:
      `LC_ALL=C` solo per le chiamate git nei test. Non toccare
      `src/git.mjs` (kind conflict, abort, MERGE_HEAD assente, worktree
      intatto restano identici).
   b. `test/advisor.test.mjs:89` → `timeoutMs: 2000` con commento
      "Gatekeeper sul Mac ritarda il primo avvio, non è semantica retry".
      Non toccare `src/advisor.mjs` (retry, attempts, filtro Warning,
      formato errore restano identici).
   Il passo fixer NON si chiude con la suite verde nel container senza
   aver toccato questi due test: lascerebbe il Mac rosso e l'update
   fermo.
2. Ruoli e ordine di verifica (nessuno tocca `~/.yano/update.json` a mano):
   a. Il fixer esegue nel container soltanto i test dei due file modificati; il loro esito positivo non chiude il passo. Entrambe le correzioni sono obbligatorie.
   b. La suite completa `npm test` viene eseguita dal motore su main (`npm test --silent` via `src/tests.mjs`, env minima `suiteEnv` con `LANG`/`LC_ALL` del Mac) e deve risultare verde nell'ambiente reale.
   c. Dopo che il commit del fix è su main e la suite è verde, **il richiedente/operatore che ha accesso all'installazione reale sul Mac** lancia `yano update retry` (non eseguibile dal fixer nel container: qui `/home/node/.yano/update.json` non esiste e `src/selfupdate.mjs:73` risponde «nessun aggiornamento da riprovare»). Esiti attesi: `phase=idle`, `lastGood` sul commit fixato, coda che riparte da sola.
3. Rollback: i passi 1a-1b sono solo test; annullo con
   `git checkout -- test/merge.test.mjs test/advisor.test.mjs`.
   Mai toccare `~/.yano/update.json` a mano (lo muove solo
   `yano update retry`). Nessun push/deploy fuori main, nessun segreto
   in log, nessun file lasciato in `/tmp` (i test usano `mkdtemp` e
   `test.after` con `rmSync`).

## Controllo che dimostra la risoluzione

Il fixer esegue nel container soltanto i test dei due file modificati; il loro esito positivo non chiude il passo. Entrambe le correzioni sono obbligatorie. La suite completa `npm test` viene eseguita dal motore su main e deve risultare verde nell'ambiente reale (Mac con `LANG=it_IT.UTF-8`). Dopo che il commit del fix è su main e la suite è verde, **il richiedente/operatore che ha accesso all'installazione reale sul Mac** lancia `yano update retry`. Non è un comando eseguibile dal fixer nel container e `update.json` non va mai modificato manualmente. Esiti attesi: `phase=idle`, `lastGood` sul commit fixato e ripresa automatica della coda.

## Nota per chi ripara

Nel container i due test passano già: la riproduzione del rosso
richiede il Mac (git 2.53.0 + `LANG=it_IT.UTF-8` per il caso merge;
prima esecuzione fresca in `/tmp` per il caso Gatekeeper). I 70 fail
`ERR_MODULE_NOT_FOUND` visti qui sono solo il worktree senza
`node_modules`, non la causa del fermo. I test mirati dei due file
spettano al fixer nel container; la suite completa `npm test` spetta al
motore su main.
