# Riproduzioni — revisione di sicurezza t91 (gate `src/heavy.mjs`)

Tutto contro `src/heavy.mjs` del commit consegnato, config di **default** (`pollMs: 100`,
`alive: pidAlive`). Node 24. Nessuna modifica al progetto: le prove girano da `/work/tmp`.

## Difetto 1 — lock creato vuoto, poi scritto (two-step)

`heavy.mjs:39-41`: `open(file,"wx")` crea il lock **vuoto**, `handle.writeFile(body)` lo riempie
dopo. Nell'intervallo un altro processo legge `""` → `JSON.parse` fallisce → `owner = null` →
ramo "stale" → `unlink` → acquisisce. **Due prove pesanti insieme.**

| script | comando | risultato |
|---|---|---|
| `det3.mjs` | `node det3.mjs` | `entrato? true` (atteso `false`) — deterministico, 100% |
| `mech.mjs` | `node mech.mjs 250 12` | `unlink ... su file VUOTO(0 byte)=3` |
| `trace.mjs` | `node trace.mjs 150 12` | `nessuna sovrapposizione` dal marker atomico (prima dava falsi positivi dall'ordine degli eventi a ms pari) |
| `load.mjs` | `node load.mjs 600 4` | `entrateSenzaLock=1 coppieSovrapposte=1` |

`det3.mjs` è la prova minima: il lock viene creato con `openSync(file,"wx")` e lasciato vuoto
per 200 ms, esattamente lo stato che `acquire()` produce. Il secondo gate entra subito.

## Difetto 2 — recupero stale non atomico

`heavy.mjs:77-82`: `readFile` → confronto → `unlink`. Due processi leggono lo **stesso** stale:
A cancella e scrive il suo lock, poi B cancella il lock **nuovo di A** e acquisisce.
Non serve la finestra da 0 byte: lo stale ha già un corpo completo.

| script | comando | risultato |
|---|---|---|
| `stale4.mjs` | `node stale4.mjs` | `round 13: maxConcorrenza=2` (liveness reale, 200 round) |
| `stale3.mjs` | `node stale3.mjs` | `maxConcorrenza=2` con barriera deterministica |

> Nota (t91-36): `stale3.mjs` inietta `alive: () => false` **per entrambi** i gate. Il recupero di
> uno stale scrive un lock con il PID vero del processo, che per un gate con `alive` forzato a falso
> è subito "stale” anche quando l'altro sta lavorando: il `maxConcorrenza=2` è un artefatto del
> doppio. Con la liveness di default lo stesso script dà `maxConcorrenza=1`, e con l'`alive` di
> default la correzione regge (`stale4.mjs`, 200 round).

## Difetto 3 — coda appesa per sempre (indisponibilità)

`stall.mjs`: se il PID del lock stale appartiene a un processo vivo (PID riusato dopo un riavvio),
`alive()` è vero e il gate attende **senza timeout**. Misurato: `eseguita=false` dopo 3 s, per sempre.
`onWait` scatta una volta e l'attesa non finisce mai.

## Altre prove

- `partial.mjs`: lock con JSON valido ma senza `pid` → `alive(undefined)` falso → scavalcato.
- Con la correzione (tmp + `link` atomico, grazia sui lock illeggibili, recupero serializzato
  su `<file>.recover`) tutti questi script danno l'esito atteso e `test/heavy.test.mjs`
  (10/10) e `test/daemon-heavy.test.mjs` (1/1) restano verdi.
## Conferma sul commit finale `f5fd7f5` (QA)

`src/heavy.mjs` ha lo stesso contenuto già bocciato (md5 `a615c667505c21598bc01c8124e082c2`,
righe 39-41 / 60 / 77-82 invariate). Rilanciate le prove su questo commit:

```
node det3.mjs     -> entrato? true (atteso false)
node stale4.mjs   -> round 49: maxConcorrenza=2 — DIFETTO
node stall.mjs    -> dopo 3 s: prova eseguita=false onWait chiamato=1 (gate ancora appeso)
node partial.mjs  -> lock senza pid scavalcato: true
```

I tre difetti sono quindi presenti anche dopo QA, nonostante `npm test` verde: la suite del
progetto non copre queste finestre (i test di `test/heavy.test.mjs` usano `alive`/`sleep`
iniettati e non creano mai il lock a metà scrittura).

## Stato dopo la correzione (t91-33)

Rilanciate sullo stesso `src/heavy.mjs` corretto:

```
node det3.mjs     -> il secondo gate non entra (atteso false) — difetto 1 chiuso
node stale4.mjs   -> 200 round: maxConcorrenza sempre 1 — difetto 2 chiuso
node stall.mjs    -> prova eseguita=true, onWait chiamato=1 — difetto 3 chiuso (scadenza staleMs)
node partial.mjs  -> lock senza pid: trattato come corrotto, scartato solo dopo la grazia (graceMs)
```

`test/heavy.test.mjs` (16/16) copre le quattro finestre: lock a 0 byte dentro la grazia, PID
vivo ma fermo oltre `staleMs` (riuso PID), heartbeat di una prova lunga, recupero serializzato.

## Difetto 4 — `heavy.lock.recover` orfano (chiuso in t91-36)

La sezione critica del recupero non aveva proprietario né scadenza: se il processo che recuperava
moriva dentro di essa, il file restava e ogni recupero successivo usciva su `EEXIST`; la coda
restava appesa per sempre. Riproduzione: `node /work/tmp/t91/rev/recover-stall.mjs`
(`eseguita=false`) e `node /work/tmp/t91/rev/recover-crash.mjs` (figlio SIGKILLato dentro la
sezione). Dopo la correzione (sezione creata con corpo completo + `link` atomico, come il lock, e
recuperata oltre la grazia quando il suo proprietario è morto): entrambe danno `eseguita=true`.
