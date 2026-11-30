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

# Intervento t44 — suite rossa su main 1a812a1 (`test/stall.test.mjs` stantio, queue vs written)

Applicato il piano di `consegne/diagnosi.md`. Causa confermata: **test stantio**, non un difetto
della memoria. t43 (contratto v26) ha spostato le scritture su `task.memory.queue` (record
`pending`) + `flush()` async che le passa in `written` solo con l'`id` del servizio; il test
asseriva ancora `written.length === 2` su `YANO_MEMORY_URL=http://127.0.0.1:9` (porta morta, di
proposito), dove il flush fallisce sempre → `0 !== 2` a ogni suite → `phase=tests_failed`.

Nessuna modifica a `src/` (`memory.mjs`, `daemon.mjs`, `health.mjs`, `gateway.mjs` intatti),
contratto v26 non toccato, `.yano-scan-ignore.json` non toccato, nessun commit (li fa yano),
`~/.yano/update.json` mai aperto.

## Modifica unica: `test/stall.test.mjs`, test "una consulenza fallita non consuma il tetto…"

1. `const { task, daemon, call } = h;` → `const { task, daemon, call, wait } = h;`
   (`wait` è già restituito da `harness()`, riga 70 del file: serviva solo nel destructuring).
2. `t.memory = { enabled: true, written: [] };` → `{ enabled: true, written: [], queue: [] }`
   (il modello v26 usa anche la coda; `remember`/`flush` la inizializzano comunque con `??=`).
3. Dopo le consulenze **fallite**, oltre a `written == []`:
   `assert.deepEqual(t.memory.queue, [], "una fallita non accoda lezioni")` — così il caso
   "fallita non lascia lezioni" copre anche la coda, non solo `written` (prima passava per il
   motivo sbagliato).
4. Dopo la consulenza **riuscita** (2 lezioni: progetto + ruolo), al posto di
   `written.length === 2` / `written.map(kind)`:

   ```js
   for (let i = 0; i < 50 && !(t.memory.queue.length === 2 && t.memory.queue.every((q) => (q.attempts ?? 0) >= 1)); i += 1) await wait(100);
   assert.deepEqual(t.memory.written, [], "senza servizio non si dà per scritto niente");
   assert.equal(t.memory.queue.length, 2, "le due lezioni restano in coda");
   assert.deepEqual(t.memory.queue.map((q) => q.kind), ["consulenza", "consulenza"]);
   assert.deepEqual(t.memory.queue.map((q) => q.status), ["pending", "pending"], "sotto il limite si ritenta");
   assert.ok(t.memory.queue.every((q) => (q.attempts ?? 0) >= 1), "i tentativi falliti sono contati");
   ```

   Il ciclo non è un'attesa fissa: esce appena il flush innescato da `remember()` (`void flush`)
   ha registrato il tentativo; massimo 5 s, sotto il timeout di 30 s del caso. Le voci restano
   `pending` con `attempts >= 1` esattamente come prescrive `runFlush` (`src/memory.mjs`, al terzo
   tentativo `failed`): nessuna lezione finta data per salvata, nessun contatto col servizio vero.

Le asserzioni restanti del caso (tetti passo/task, `advisorModels`, alert, log) sono invariate.

## Verifica (container, solo il file toccato, env del motore)

Prerequisito ambiente, fuori dal repo (`node_modules/` è `.gitignore` riga 1):

- radice: `npm ci --silent` → ok (`aedes` presente);
- `broker/`: `npm ci --silent` → ok (`ssh2` presente; senza, ogni test di `stall.test.mjs` moriva
  con `ERR_MODULE_NOT_FOUND` da `broker/lib/model.mjs`).
  Annullare: `rm -rf node_modules broker/node_modules`.

Riproduzione del rosso **prima** della patch (stesso comando del motore, `TMPDIR=/work/tmp/t44`):

```
node --import ./test/scrub-env.mjs --test --test-force-exit --test-timeout=60000 --test-concurrency=1 test/stall.test.mjs
✖ ... si legge con i numeri
  AssertionError: 0 !== 2  at test/stall.test.mjs:221
ℹ pass 5 | fail 1
```

Dopo la patch, tre esecuzioni consecutive identiche: `ℹ pass 6 | fail 0` (nessun fail, nessuno
skip). Suite completa, come da incarico, la lancia il motore sul worktree fixato.

## Rollback

- `git checkout -- test/stall.test.mjs` (unico file di codice toccato);
- `rm -rf node_modules broker/node_modules` (dipendenze, fuori dal repo);
- `rm consegne/intervento.md.bak-20261130` (copia di sicurezza di questo documento) — il
  `consegne/diagnosi.md` è una consegna e resta.

## Resta da fare (fuori dal container)

`yano update retry` lo lancia l'operatore sul Mac: qui `/Users` non esiste, `yano` non è nel
`PATH` e `~/.yano/update.json` non c'è (in `/home/node/.yano` solo `run/`). Attesi: `phase=idle`,
`lastGood` sul commit fixato, gateway+segreti sul nuovo commit, coda che riparte (una q dopo t43).
