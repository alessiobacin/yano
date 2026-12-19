# t149-9 backend — consegna/verifica t149-7 — rifacimento correttivo (difetti review su q52.7/t149-5)

Difetti corretti:
1. Repo/worktree nati dopo il provisioning: `repoLockScript` (idempotente, in
   src/box.mjs) crea logs/refs/heads, objects/{pack,info}, refs/{heads,tags},
   info; 2775+setgid su objects/refs/logs e worktree (find sulle sottocartelle),
   config 644 e hooks chiusi. Chiamata in createBoxWorktree (prima e dopo
   `worktree add`) e resumeBoxWorktree. Commit agente su volumi esistenti ok.
   Prova locale: test/vault-isolation.test.mjs esegue lo script vero su repo
   finto (permessi + idempotenza).
2. E2E `test/box-real.test.mjs`: id worktree unico (randomUUID), cleanup in
   finally di worktree e tmp (niente rm di container/volumi condivisi col
   team reale), anche commit del secondo agente. `npm run test:vault-e2e`
   (E2E_STRICT=1): fuori Mac/Docker FALLISCE (exit 1 verificato qui), non salta.
3. Paperclip: comando proposto e grant applicato per coppia
   `<team>/<ruolo>` (`yano vault allow dev/backend …`), mai per team intero.
4. Commento bin/yano.mjs allineato (token della coppia).
5. `test/vault-isolation.test.mjs` registrato in yano-checks.json
   (t149-vault-isolation-regressione) insieme a test/suite-sandbox.test.mjs
   (nome attuale su main di ex sandbox.test.mjs: non duplicato).
   Feature aggiunta in yano-features.json.
6. docs/CHEATSHEET.md allineato a <team>/<agente>.

Prove: vault-isolation 4/4; box+vault+vault-cli+paperclip+vault-isolation+
suite-sandbox 61 pass/0 fail/2 skipped; broker 245 pass/0 fail/8 skipped.

NON VERIFICATO: e2e su container reale (serve Mac con Docker): qui salta in
suite, fallisce in strict. Da eseguire sul Mac prima del merge
(`npm run test:vault-e2e`). Limite dichiarato: file esistenti del checkout
restano del proprietario (editor in-place su file di node non scrive);
isolamento non copre agente già root né bug kernel.

Verifica t149-9: isolation 4/4 (con skip dichiarato se il FS rifiuta chmod setgid, es. Mac TMPDIR=/tmp; la prova vera resta box-real in container); box+vault+vault-cli+paperclip+suite-sandbox 57 pass/0 fail/2 skipped; broker 245 pass/0 fail/8 skipped. E2E Mac non eseguibile qui (Linux senza Docker): npm run test:vault-e2e in strict fallisce exit 1 — obbligatoria sul Mac prima del merge, il passo merge deve fermarsi a needs_user se manca.
