# Verifica t44 — self-update fermo, suite rossa 1a812a1 (queue vs stall.test)

Esito: PASS — guasto riprovato sparito, suite completa verde come motore, fix reali in ambito.

## Fix dichiarati vs reali

HEAD `ac2bc24`, branch `yano/t44`. `git status --short` pulito.
`git diff 1a812a1..HEAD --name-only` = `consegne/diagnosi.md`, `consegne/intervento.md`, `test/stall.test.mjs`. Solo test + consegne.
`git diff 1a812a1..HEAD --name-only -- src/ | wc -l` = 0. `src/memory.mjs`, `daemon.mjs`, `health.mjs`, `gateway.mjs` intatti, contratto v26 intatto.
`.yano-scan-ignore.json` diff vuoto. `~/.yano/update.json` assente container, mai toccato.
`test/stall.test.mjs` diff matcha dichiarazione: destructuring +`wait`, `t.memory` +`queue: []`, `queue == []` dopo fallite, attesa poll flush max 5s poi `written == []`, `queue.length == 2`, `kind == [consulenza x2]`, `status == [pending x2]`, `attempts >= 1`. Resto caso invariato.

## Prove mie

- Controllo diagnosi, stesso comando motore, `TMPDIR=/work/tmp/t44`: `node --import ./test/scrub-env.mjs --test --test-force-exit --test-timeout=60000 --test-concurrency=1 test/stall.test.mjs` → `tests 6, pass 6, fail 0, EXIT 0`. Target `una consulenza fallita non consuma il tetto...` ✔ 1383ms.
- Suite completa `TMPDIR=/work/tmp/t44 npm test --silent`, log `/work/tmp/t44/verifica-t44-7-full.log` → `NPM_EXIT 0`, `tests 655, pass 654, fail 0, cancelled 0, skipped 1`. Zero righe `✖`/`failing tests`. Target nel full ✔ 1386ms. Skip unico preesistente: `i controlli leggono overflow... # playwright-cli non disponibile`, fuori ambito.
- Rosso originale `0 !== 2 a stall.test.mjs:221` non più riproducibile: assert `written.length === 2` rimosso, sostituito da assert coda v26.
- Servizi: porta 3100 riservata task, nessun listener (`curl 127.0.0.1:3100/version` → `000`, exit 7). Nessun motore yano attivo container — retry `yano update retry` solo operatore Mac, non eseguibile qui. Fix in git, sopravvive riavvio; nessun servizio toccato, riavvio servizio non pertinente oltre persistenza git.
- Vincoli: `src/` 0 file, scan-ignore 0, nessun update.json toccato, nessun segreto in log, `/tmp` solo `node-compile-cache` preesistente, niente file miei in `/tmp`. `node_modules/` radice + broker presenti (gitignored riga 1), shim `zip`/`unzip` in `/home/node/yano-agent/bin` su PATH — artefatti fuori repo, stessi di t40.

## Cosa tenere d'occhio

- Operatore Mac: dopo commit fix su main, `yano update retry` → attesi `phase=idle`, `lastGood` su fix, gateway+segreti su nuovo commit, coda riparte (q dopo t43).
- Worktree ricreato: reinstallare `node_modules` radice + broker (`npm ci`) e ricreare shim zip/unzip, altrimenti `stall.test.mjs` muore `Cannot find package 'aedes'` e `teams.test.mjs` `spawnSync zip ENOENT` — rumore container, non rosso t43.
- `/work/tmp/t44` cresce per mkdtemp test senza after (preesistente).
