# Verifica t46-10 — self-update fermo, suite rossa 51c960d (environ letto come root)

Esito: PASS — fix dichiarati matchano, controlli mirati verdi, suite engine passed su 0092af1.

## Fix dichiarati vs reali

HEAD `0092af1`, branch `yano/t46`. `git diff 51c960d..HEAD --name-only` = `consegne/diagnosi.md`, `consegne/intervento.md`, `test/daemon-memory.test.mjs`, `test/teams.test.mjs`, `test/vault-isolation.test.mjs`. Solo test + consegne.
`git diff 51c960d..HEAD --name-only -- src/ broker/ teams/ Dockerfile .yano-scan-ignore.json update.json` = vuoto. `git ls-files --others` vuoto.
Diff test matcha:
- `vault-isolation.test.mjs:115-116` commento + `run('cat',...)` → `asB('cat',...)`. Identico a 63cea68. `run` resta usato riga 130 worktree, nessun helper orfano.
- `daemon-memory.test.mjs`: `holdTaskId` + `heldRetries`, handler `async`, hold dopo 500, release prima assert ritentativo, release in `finally`. Asserzioni invariate.
- `teams.test.mjs`: `hasZip` via `zip -v`/`unzip -v`, assert non-zip sempre, parte `.zip` solo se presente else `t.diagnostic`. Conteggio invariato.
`node --check` ok tutti tre file. `git diff --check` pulito. Nessuna immagine ricostruita, nessun segreto docs, `~/.yano/update.json` mai toccato.

## Prove mie

- Stesso comando motore, `TMPDIR=/work/tmp/t46`:
  - `test/vault-isolation.test.mjs` → `tests 2 pass 1 fail 0 skipped 1 EXIT 0`. Skip `immagine yano-base:latest non disponibile` atteso. `docker` assente, nessun socket. File carica senza `ERR_MODULE_NOT_FOUND`.
  - Guasto originale `AssertionError 1 !== 0` riga 117 non riproducibile qui per disegno: test skippa prima `docker exec`. Logica fix corretta: `asB` owner uid 2002 legge proprio environ → EXIT 0; `run` root senza `CAP_SYS_PTRACE` + Yama → EXIT 1. Prova Docker reale solo Mac dopo merge.
  - `test/daemon-memory.test.mjs` → `tests 7 pass 7 fail 0 EXIT 0`. Target `scrittura rifiutata` ✔ 743ms.
  - `test/teams.test.mjs` → `tests 7 pass 7 fail 0 EXIT 0` con PATH normale e con PATH ridotto senza shim. Senza shim: `ℹ zip/unzip non disponibili ... saltata` al posto di ENOENT, resto verde.
- Suite completa engine su fix `0092af1`: `Test: passed — npm test --silent, 193107 ms`. Vale per commit corrente; non rilanciata qui.
- Servizi: porta 3100 libera (`curl 127.0.0.1:3100/version` → Connection refused). Nessun motore attivo container. Retry `yano update retry` solo operatore Mac. Fix in git, sopravvive riavvio. Nessun servizio toccato, riavvio servizio non pertinente oltre persistenza git.
- Vincoli: `/tmp` solo `node-compile-cache`. `/work/tmp/t46` contiene `yano-*` da esecuzioni mie + engine — TMPDIR designata task, non `/tmp`. `node_modules/` radice + broker presenti (gitignored). Porta 3100 non occupata da mie prove.

## Cosa tenere d'occhio

- Operatore Mac: dopo merge fix, `yano update retry` fino `phase=idle`, `lastGood` su fix, gateway+segreti su nuovo commit, coda riparte.
- `vault-isolation` prova Docker reale gira solo Mac (qui skip per disegno).
- `/work/tmp/t46` cresce per mkdtemp test senza after (preesistente); pulire a fine task se richiesto.
