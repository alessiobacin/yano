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

## Revisione t40-12 — suite completa davvero verde (ambiente del container)

La QA aveva ragione: la suite completa sul commit fix era ancora rossa **solo per il container**,
non per i due test riparati. Causa: `node_modules/` assente in radice e broker (70 fail,
122 `ERR_MODULE_NOT_FOUND` per `ssh2`/`aedes`) e, una volta installate le dipendenze, un solo
altro fail: `spawnSync zip ENOENT` in `test/teams.test.mjs` (`zip`/`unzip` assenti nell'immagine).
Nessuno di questi è un difetto del codice: sul Mac `node_modules` è installato e `zip`/`unzip`
sono nel sistema. Ho quindi allestito l'ambiente del container come il Mac, senza toccare il repo:

1. Dipendenze (come `src/deps.mjs`, stessi comandi di `install.sh`):
   - radice: `npm ci --legacy-peer-deps --no-audit --no-fund` → 56 pacchetti (include le
devDependencies, serve `aedes`);
   - `broker/`: `npm ci --omit=dev --no-audit --no-fund` → 6 pacchetti (serve `ssh2`).
   `node_modules/` è in `.gitignore`, non entra nel commit. Annullare:
   `rm -rf node_modules broker/node_modules`.
2. `zip`/`unzip`: assenti e non installabili con `apt-get` (niente root/sudo in questo container,
   `apt` senza liste). Ho messo due shim in Python (solo standard library, symlink preservati
   come fa `zip -y`) in `/home/node/yano-agent/bin/`, che è già sul `PATH`:
   - `/home/node/yano-agent/bin/zip` → supporta `zip -qry ARCHIVIO PERCORSO...`;
   - `/home/node/yano-agent/bin/unzip` → supporta `unzip -q ARCHIVIO -d DIR`.
   Sono **solo per il container dev**: sul Mac `zip`/`unzip` sono nativi, gli shim non servono.
   Annullare: `rm /home/node/yano-agent/bin/zip /home/node/yano-agent/bin/unzip`.
   Round-trip verificato a mano (file + symlink → zip → unzip ricrea il symlink).

Esito suite completa dopo l'allestimento, stesso comando del motore con `TMPDIR=/work/tmp/t40`
(`npm test --silent`, log in `/work/tmp/t40/verifica-full.log` e `verifica-full-2.log`), **due
esecuzioni consecutive entrambe verdi**:

```
ℹ tests 641 | pass 640 | fail 0 | cancelled 0 | skipped 1 | EXIT=0
```

I due test riparati passano nel full (`processo ucciso dal limite di tempo` 4033 ms,
`conflitto kind conflict` 35 ms) e `teams.test` "sorgenti ... zip" 37 ms. L'unico skipped è
preesistente e non legato al task: "i controlli leggono overflow ..." (`playwright-cli non
disponibile`). `git diff -- src/` resta vuoto, `git status` mostra solo documenti `consegne/`.

## Pulizia

Le directory temporanee delle mie esecuzioni (`yano-fake-*`, `yano-merge-*`, `yano-teams-*`
nuove in `/work/tmp/t40`) sono state rimosse; resta solo il log `verifica-full.log` come prova.
`test/merge.test.mjs` (root `yano-merge-*`) e il primo test di `test/advisor.test.mjs`
(`yano-fake-*`) non hanno `test.after`: è un comportamento preesistente dei test, non
introdotto qui e fuori ambito — non l'ho cambiato.

## Dopo il commit

L'operatore con accesso all'installazione reale sul Mac lancia `yano update retry`:
attesi `phase=idle`, `lastGood` sul commit fixato, coda che riparte da sola.
Non eseguibile dal fixer nel container (`/home/node/.yano/update.json` qui non esiste).
