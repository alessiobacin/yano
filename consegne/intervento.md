# Intervento t40 — suite rossa su main 5b5cfca (solo test)

Applicato il piano di `consegne/diagnosi.md`: due correzioni, entrambe solo nei test.
Nessuna modifica a `src/` (`src/advisor.mjs`, `src/git.mjs` intatti), nessun tocco a
`~/.yano/update.json`, nessun commit (li fa yano).

## Modifiche

### 1. `test/merge.test.mjs` — regex conflitto accetta il git italiano

Riga ~125, test "conflitto: `kind: "conflict"`, ...":

```
-  assert.match(r.detail, /CONFLICT|Automatic merge failed/);
+  // git localizzato (Mac LANG=it_IT.UTF-8): "CONFLITTO ... Merge automatico fallito".
+  assert.match(r.detail, /CONFLICT|CONFLITTO|Automatic merge failed|Merge automatico fallito/);
```

Motivo: su macOS git 2.53.0 con `LANG=it_IT.UTF-8` scrive
`CONFLITTO (aggiunta/aggiunta) ... Merge automatico fallito`; la suite conserva
`LANG`/`LC_ALL` (`SAFE_ENV` in `src/tests.mjs`), quindi il messaggio italiano arriva al test.
Nel container git resta inglese (mancano i cataloghi: `locale -a` = `C`, `C.utf8`, `POSIX`),
per questo lì passava già.

Annullare: `git checkout -- test/merge.test.mjs`.

### 2. `test/advisor.test.mjs` — timeout del caso "ucciso dal limite di tempo" 200 → 2000 ms

Test "processo ucciso dal limite di tempo":

```
-  timeoutMs: 200, retryDelayMs: 10
+  // Gatekeeper sul Mac ritarda il primo avvio dello script in /tmp (fino a ~340 ms),
+  // quindi 200 ms uccideva il primo tentativo prima del conteggio. Non è semantica retry:
+  // il timeout resta stretto rispetto a `sleep 5`.
+  timeoutMs: 2000, retryDelayMs: 10
```

Motivo: il finto pi scrive il contatore all'inizio dello script; al primo avvio fresco in
`/tmp` su macOS la verifica Gatekeeper (`com.apple.provenance`) ritarda l'esecuzione fino a
~340 ms, il SIGTERM arriva prima di `echo $n > count` e `attempts()` resta 1.
Semantica invariata: il timeout (2 s) resta molto sotto `sleep 5`, quindi il processo viene
comunque ucciso e i tentativi restano 2. Il test dura ora ~4 s (2 s × 2 tentativi).

Annullare: `git checkout -- test/advisor.test.mjs`.

## Verifica fatta nel container (solo i file toccati)

Comando identico alla suite del motore, con `TMPDIR=/work/tmp/t40`:

- `test/merge.test.mjs` → 8 pass / 0 fail.
- `test/advisor.test.mjs` → 8 pass / 0 fail (caso timeout 4028 ms, `attempts=2`).
- Regex verificata a mano contro il messaggio italiano e inglese (entrambi match).

La suite completa `npm test` NON è stata eseguita qui: la esegue il motore su main
nell'ambiente reale (Mac, `LANG=it_IT.UTF-8`). Nel container 70 fail preesistenti sono solo
`ERR_MODULE_NOT_FOUND` per `node_modules/` assente nel worktree, non c'entrano con il fermo.

## Pulizia

Le due directory temporanee della mia esecuzione (`yano-fake-*`, `yano-merge-*` in
`/work/tmp/t40`) sono state rimosse. `test/merge.test.mjs` (root `yano-merge-*`) e il primo
test di `test/advisor.test.mjs` (`yano-fake-*`) non hanno `test.after`: è un comportamento
preesistente dei test, non introdotto qui e fuori ambito — non l'ho cambiato.

## Dopo il commit

L'operatore con accesso all'installazione reale sul Mac lancia `yano update retry`:
attesi `phase=idle`, `lastGood` sul commit fixato, coda che riparte da sola.
Non eseguibile dal fixer nel container (`/home/node/.yano/update.json` qui non esiste).
