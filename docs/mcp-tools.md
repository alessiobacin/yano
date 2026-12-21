# Strumenti MCP degli agenti: modalità, permessi, metriche

Scopo: tenere basso il costo in token delle definizioni MCP anche con molti strumenti, e dare a ogni agente solo gli strumenti che gli spettano. Tutto è nativo di yano; nessun proxy o gateway esterno.

## Cosa fa pi-bolt e cosa aggiunge yano

Verificato sulla documentazione di pi-bolt installata (`docs/mcp.md`, `docs/codemode.md`) e con prove dal vivo (`test/mcptools.test.mjs`).

| Funzione | Chi la fa |
|---|---|
| Connessione stdio e HTTP, paginazione di `tools/list`, OAuth, riconnessioni | pi-bolt |
| Ricerca degli strumenti (BM25) e schema caricato a richiesta (`tool_search`, `searchTools`, `describeTool`) | pi-bolt |
| Sandbox degli script (`codemode`, QuickJS: niente Node, file system, rete, timer) | pi-bolt |
| Troncamento oltre 20 KB con integrale su file temporaneo | pi-bolt |
| **Modalità per agente** (classic, progressive, code) | yano (`src/mcptools.mjs`, `src/herdr.mjs`) |
| **Permessi per singolo strumento**: consentiti, vietati, con approvazione | yano (profilo + gate `tool_call` nell'estensione) |
| **Tetto sui risultati** più basso di quello di pi, con indicatore e integrale recuperabile | yano |
| **Metriche** di uso (`~/.yano/mcp-usage.jsonl`, `yano mcptools`) | yano |
| **Benchmark** riproducibile (`bench/mcp-tokens`) | yano |

Yano non ha un proprio registro degli strumenti né un proprio esecutore di script: sarebbero un doppione, meno provato, di quelli di pi-bolt. Il registro vive nel processo di pi-bolt dell'agente; l'unica copia degli schemi è lì.

## Modalità

Si sceglie per agente in `team.json` con `mcpMode`; il default per tutti si imposta con la variabile `YANO_MCP_MODE` del motore. Senza niente, la modalità è `progressive`.

| Modalità | Esposizione pi-bolt | Cosa vede il modello all'inizio |
|---|---|---|
| `classic` | `direct` | Tutti gli schemi MCP, come strumenti normali. Compatibile con tutto, costa token in proporzione agli strumenti. |
| `progressive` (default) | quella scelta dal team, di norma `deferred` | Nessuno schema MCP. `tool_search` trova gli strumenti e ne dichiara lo schema solo per quelli scelti. |
| `code` | `codemode` | Nessuno schema MCP. Lo strumento `codemode` esegue uno script che chiama gli strumenti; al modello torna solo ciò che lo script restituisce. |

In `progressive` un server con `exposure: "direct"` nel `team.json` resta diretto (utile per un server piccolo e usatissimo). Un server con `exposure: "hidden"` resta spento in ogni modalità.

## Permessi per agente

In `team.json`, per ogni agente:

```json
{
  "agents": {
    "backend": {
      "mcpMode": "progressive",
      "mcpPolicy": {
        "allowedServers": ["github", "docker"],
        "allowedTools": ["docker.get_logs"],
        "deniedTools": ["github.delete_*"],
        "approvalRequired": ["github.merge_pull_request"]
      },
      "mcp": { "github": { "url": "https://..." }, "docker": { "command": "..." } }
    }
  }
}
```

Nomi brevi equivalenti: `allow`, `deny`, `approve`. Un identificatore è `server.strumento`, con `*` come jolly; `server` da solo vale `server.*`. Il confronto è sui nomi normalizzati come li normalizza pi-bolt (ogni carattere che non sia lettera, cifra o `_` diventa `_`), sensibile alle maiuscole.

Regole, in quest'ordine:
1. Se lo strumento è tra i vietati: negato.
2. Se c'è una lista di consentiti (server o strumenti) e lo strumento non vi rientra: negato.
3. Se è tra quelli con approvazione: serve l'autorizzazione di chi ha chiesto il lavoro (lo stesso meccanismo di yano per i comandi rischiosi), per quella chiamata con quegli argomenti. Uno strumento con approvazione deve anche essere consentito: l'approvazione non allarga i permessi.
4. Altrimenti: consentito.

Applicati in due punti:
- **Alla partenza**: il profilo diventa `toolExposure` di pi-bolt. Gli strumenti vietati o non consentiti sono `hidden`, cioè non esistono per il modello né per gli script; un server senza strumenti consentiti non viene nemmeno avviato.
- **A ogni chiamata**: il gate `tool_call` dell'estensione blocca o chiede l'approvazione. Vale anche per le chiamate fatte da uno script `codemode`, perché pi-bolt le fa passare dalla stessa pipeline (con `parentToolCallId`). Verificato dal vivo.

L'identità dell'agente è quella con cui il motore l'ha avviato (`YANO_AGENT`) e il profilo gli arriva nell'ambiente del processo (`YANO_MCP_POLICY`): il modello non può cambiarli. Le annotazioni MCP (`readOnlyHint` e simili) non concedono niente: i permessi vengono solo dal profilo.

Limite: i permessi sono per agente e per strumento, non per tenant. L'isolamento tra team è quello già esistente (container e uid per agente, cassaforte con permessi per ruolo).

## Risultati

Un risultato MCP chiamato direttamente dal modello e più grande di 12.000 byte (`YANO_MCP_MAX_OUTPUT`, minimo 1.000) viene ridotto: inizio e fine, con un indicatore che dice quanti caratteri mancano e dove sta l'integrale (leggibile con `read`, oppure filtrabile con `codemode`). Se l'integrale non si è potuto salvare, l'indicatore lo dice. Gli script `codemode` ricevono sempre il risultato intero. Selezione dei campi e paginazione dei risultati li fa lo script stesso (è il suo scopo); yano non aggiunge un secondo livello.

## Code mode: garanzie e limiti

Garanzie, di pi-bolt: lo script gira in QuickJS senza Node, file system, rete, timer, né variabili d'ambiente o credenziali dell'agente; raggiunge solo gli strumenti attivi. Ogni chiamata passa dai permessi di cui sopra. Il testo che torna dai server MCP resta un dato non fidato: è nel risultato, non nelle istruzioni.

Limiti, da conoscere:
- Il tetto sul numero di chiamate per script e la memoria dello script non li impone yano. pi-bolt limita l'output (default 10.000 token, `max_output_tokens`) e accetta un `timeout_ms` per script, ma di default non c'è un tetto di durata né sul numero di chiamate.
- `codemode` è disponibile solo dove l'agente gira in pi-bolt con questa estensione; altri runtime avrebbero bisogno di un adattatore (la logica in `src/mcptools.mjs` è separata dal runtime).
- Non c'è ricerca semantica: pi-bolt cerca per parole (BM25). Un'interfaccia per sostituirla non è stata aggiunta perché pi-bolt non la espone.

## Metriche

Ogni chiamata MCP lascia una riga in `~/.yano/mcp-usage.jsonl` (ruota a 5 MB): agente (dal topic MQTT autenticato), server, strumento, durata, byte e token restituiti al modello, errore, via (`direct` o `code`), decisione. Mai argomenti né contenuti.

```
yano mcptools [--json] [--since ore]
```

Mostra, per ogni agente con MCP, modalità e profilo; poi chiamate, errori, negate, latenza e token per server e per agente.

I token sono una **stima locale** (caratteri/4). I token fatturati dal provider restano quelli dei consumi di yano: le due misure non vanno confuse. Numero di server e di strumenti, token del catalogo completo e cache hit non si registrano: pi-bolt non li espone all'estensione.

## Benchmark

```
node bench/mcp-tokens/run.mjs [--sizes 50,500,2500,5000] [--out report.json]
```

Lancia pi-bolt vero con un server MCP finto (strumenti sintetici, `tools/list` paginato a 100) e un LLM finto che registra la prima richiesta. Misura il peso di sistema e definizioni degli strumenti in quella richiesta, nelle tre modalità. Non servono chiavi né rete. Il report è `bench/mcp-tokens/report.json`.

Risultati del 20/12/2026 (stima locale, schema sintetico con 5 proprietà per strumento):

| Strumenti | classic | progressive | code |
|---|---|---|---|
| 50 | ~10.900 | ~2.100 | ~2.400 |
| 500 | ~93.000 | ~2.100 | ~2.400 |
| 2.500 | non misurato | ~2.100 | ~2.400 |
| 5.000 | non misurato | ~2.100 | ~2.400 |

- In `classic`, 2.500 e 5.000 strumenti non si sono potuti misurare: pi-bolt aspetta il server solo 10 secondi al primo prompt e non aveva ancora finito. Dai due punti misurati, ~182 token per strumento; il resto sarebbe un'estrapolazione, non un dato.
- Il costo di `progressive` e `code` non dipende dal numero di strumenti: nel prompt entrano solo `tool_search` o `codemode` e l'elenco dei server. Include i sette strumenti di base di pi-bolt.
- Non misurato (serve un provider vero): token fatturati, numero di giri col modello, latenza end to end, riuscita di un compito reale, costo di una ricerca che trova lo strumento sbagliato. Il banco non confronta quindi il costo *totale* di un compito, solo il costo iniziale del catalogo.
- Lo schema degli strumenti veri è più vario: i token per strumento in `classic` cambiano con i server reali.

Stato attuale di yano: gli agenti del team `dev` hanno solo i server `code` e `context7`, tutti `deferred`; il costo MCP iniziale è già quello di `progressive`. Il vantaggio cresce quando i server e gli strumenti aumentano.

## API come fonte del catalogo

Le API seguono la stessa idea degli MCP: l'agente non ha nel prompt l'elenco delle operazioni, le cerca quando servono. La fonte è una specifica **OpenAPI 3.x in JSON** (non YAML, non Swagger 2) per ogni segreto `api` della cassaforte.

```
yano api add <segreto> <openapi.json> [--team t]    controlla la specifica e la copia in teams/<team>/apis/<segreto>.json
yano api list [--team t] [--json]                    API del team, numero di operazioni, impronta
yano api search <testo> [--team t] [--limit n]       prova la ricerca come la farebbe l'agente
```

Il nome del file è il nome del segreto: la chiave e l'origine restano nella cassaforte, la specifica descrive soltanto le operazioni. Se il team ha una cartella `apis/`, gli agenti ricevono tre strumenti (e nessun altro):

| Strumento | Cosa fa |
|---|---|
| `yano_api_search` | Cerca per parole (`query`, `secret`, `limit`): una riga per operazione, `segreto.operazione METODO /percorso — riassunto`. |
| `yano_api_describe` | Argomenti (con tipo e obbligatorietà), corpo, risposte, in forma compatta; i `$ref` locali sono risolti, i cicli no. |
| `yano_api_call` | `id` e `args` (i nomi degli argomenti descritti, il corpo in `args.body`). |

La chiamata non esce mai dall'agente: la costruisce `src/apitools.mjs` (percorso con valori codificati, query, corpo JSON, argomenti sconosciuti o di tipo sbagliato rifiutati prima di toccare la rete) e la fa il broker della cassaforte (`/v1/http`), che fissa l'origine, inserisce la chiave, oscura i segreti nella risposta, blocca gli indirizzi interni e può chiedere l'autorizzazione (428), gestita come per `yano_http`.

Permessi: lo stesso `mcpPolicy` vale per le API, con identificatori `segreto.operazione` (per esempio `"deny": ["shop.delete_*"]`, `"approve": ["shop.refund_*"]`). Un'operazione vietata non compare nelle ricerche, non si descrive, non si chiama. Un segreto non concesso al team non si vede. I risultati più grandi di 12.000 byte sono ridotti come per gli MCP, con il percorso dell'integrale. Le metriche finiscono in `yano mcptools` con via `api`: mai argomenti né contenuti.

Costo (`node bench/mcp-tokens/api.mjs`, stima locale caratteri/4, specifica sintetica): una ricerca più una descrizione costano ~220 token con 100, 1.000 o 5.000 operazioni; la specifica intera nel prompt sarebbe ~19.000, ~194.000, ~977.000. Non misurato: token fatturati e riuscita di compiti veri.

Limiti:
- Solo OpenAPI 3.x JSON. Le operazioni con parametri `header` o `cookie` obbligatori si descrivono con l'avviso «parametri non supportati»: yano non li invia, quindi la chiamata può fallire.
- Ricerca per parole, senza semantica: usa descrizioni chiare nella specifica.
- Le specifiche stanno nella cartella del team sotto la radice di yano; un team fuori radice non le vede nel container.
- Corpi solo JSON; niente upload di file.

## Esempi

Un agente che usa solo la lettura dei log e può riavviare con approvazione:

```json
"mcpPolicy": { "allow": ["docker.get_logs", "docker.list_*", "docker.restart_container"], "approve": ["docker.restart_container"] }
```

Tutti gli agenti in `code` (ambiente del motore): `YANO_MCP_MODE=code`. Un solo agente in `classic`: `"mcpMode": "classic"`.

Script `codemode` che legge i log dei container fermi e restituisce solo il necessario:

```js
const list = await tools.mcp__docker__list_containers({});
const failed = list.filter((c) => c.status === "exited");
return Promise.all(failed.map(async (c) => ({ id: c.id, logs: await tools.mcp__docker__get_logs({ containerId: c.id, tail: 50 }) })));
```

## Problemi comuni

- *Lo strumento non si trova con `tool_search`*: il profilo lo nasconde, o il server non è connesso (`pi mcp list`), o il server richiede variabili che `yano` non ha (il server viene lasciato spento).
- *Rifiuto del lancio "modalità MCP sconosciuta"*: `mcpMode` o `YANO_MCP_MODE` non è classic, progressive o code.
- *Un agente non vede più gli strumenti di un server*: la lista dei consentiti non lo nomina; aggiungi `server` a `allowedServers`.
- *Risultato ridotto*: cerca nell'indicatore il percorso dell'integrale, oppure alza `YANO_MCP_MAX_OUTPUT`.
- *`yano mcptools` senza chiamate*: i dati si riempiono dagli agenti avviati dopo l'attivazione di questa funzione.

## Dove sta il codice

`src/mcptools.mjs` (logica pura), `src/apitools.mjs` (API: catalogo, ricerca, richieste), `bench/mcp-tokens/api.mjs`, `src/herdr.mjs` (applicazione al lancio), `extension/yano.ts` (gate, metriche, tetto), `src/daemon.mjs` (operazione `mcpUsage`), `bin/yano.mjs` (`yano mcptools`), `bench/mcp-tokens/` (benchmark e harness), `test/mcptools.test.mjs`.
