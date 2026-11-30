# Verifica t40 — self-update fermo, suite rossa (fix solo test)

Esito: PASS — suite completa verde come motore, fix reali, nessun tocco fuori ambito.

## Fix dichiarati vs reali

Diff main..HEAD: solo `test/merge.test.mjs`, `test/advisor.test.mjs`, `consegne/`. `git diff main..HEAD -- src/` = 0 byte. `git status --short`: solo `?? consegne/verifica.md`. HEAD `5ee6ba1`, branch `yano/t40`.

1. merge.test.mjs:126 regex `/CONFLICT|CONFLITTO|Automatic merge failed|Merge automatico fallito/` + commento git localizzato. Match dichiarazione.
2. advisor.test.mjs:92 `timeoutMs: 200` → `2000`, `retryDelayMs: 10` invariato + commento Gatekeeper. Match dichiarazione.
3. Non toccati: `src/`, `~/.yano/update.json`, nessun push/deploy, nessun segreto in log/chat. Confermato.

## Prove mie

- Suite come motore, `TMPDIR=/work/tmp/t40 npm test --silent` → log `/work/tmp/t40/verifica-t14.log`, EXIT=0, tests 641, pass 640, fail 0, cancelled 0, skipped 1, duration ~170 s. Nessuna riga `✖`/`failing tests`.
- Target nel full: `processo ucciso dal limite di tempo` ✔ 4028 ms attempts=2; `conflitto kind conflict` ✔ 41 ms; `sorgenti ... zip` ✔ 40 ms. Skipped unico: `i controlli leggono overflow ... # playwright-cli non disponibile` — preesistente, fuori ambito.
- Regex prova diretta: IT true, EN true. Shim zip/unzip round-trip: file + symlink preservato → SHIM-RT-OK.
- Ambiente container = Mac funzionale: `node_modules/` radice + broker presenti, shim `/home/node/yano-agent/bin/zip|unzip` su PATH. Artefatti fuori repo, `node_modules` in `.gitignore`, rollback documentato in intervento.md.
- `~/.yano/update.json` assente container; `node bin/yano.mjs update status` → `yano: il motore non è attivo (yano up)`. Retry verso phase=idle/lastGood solo operatore Mac dopo commit su main — non eseguibile qui, `update.json` mai toccato a mano.
- Servizi: porta 3100 riservata task, nessun listener in container (`curl 127.0.0.1:3100` refuse 000). Nessun processo yano/node attivo. Task senza interfaccia: niente browser/screenshot. Nessun file in `/tmp` lasciato da mie run (temp dir verifica rimossa); `/work/tmp/t40` 680 voci = log + residui preesistenti test (root mkdtemp senza after, preesistente fuori ambito).
- Riavvio servizio: non pertinente — solo test cambiati, nessun servizio toccato. Persistenza: fix in git, shims/node_modules restano nel container dev.

## Cosa tenere d'occhio

- Mac reale: suite verde attesa con soli due fix test; `yano update retry` operatore → attesi phase=idle, lastGood su fix, coda riparte.
- Container dipende da `node_modules` worktree + shim zip/unzip; se worktree ricreato, reinstallare come `src/deps.mjs` + ricreare shim.
- Pulizia `/work/tmp/t40`: cresce per root mkdtemp senza `test.after` (preesistente).
