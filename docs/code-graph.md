# Grafo del codice (omni-memory) per gli agenti

Il grafo del codice vive in omni-memory, scope progetto `github.com/alessiobacin/yano` (da `.om/config.json`, override: `OMNI_YANO_SCOPE`).
Se nessuno dei due c'è, gli strumenti `code_*` rispondono con un errore leggibile (`scope del progetto mancante`).
Yano lo aggiorna a ogni commit di passo sul Mac e a ogni merge andato a buon fine; nessun server remoto viene toccato senza ok dell'utente.

## Configurazione

`OMNI_CODE_URL` e `OMNI_CODE_KEY` (nel `.env` di yano) sono **solo del motore**: la chiave autorizza anche
`/v1/code_index`, quindi non arriva ai team, ai container né all'orchestratore (`ENGINE_ONLY` in `src/env.mjs`).
Se mancano si usa la configurazione locale di om (`~/.config/omni`, come `omshim.mjs`); il server remoto non si modifica.

Gli agenti leggono il grafo dal gateway (`src/gateway.mjs`): ricevono `YANO_CODE_URL` (`…/code`) e il token
del team `YANO_TEAM_TOKEN`. Il gateway inoltra solo `code_overview`, `code_find`, `code_callers`, `code_impact`
con la chiave del motore; qualunque altra rotta `code_*` (in particolare `code_index`) risponde `403`.
L'MCP `code` (`yano code-mcp`) usa `YANO_CODE_URL` + `YANO_TEAM_TOKEN` quando ci sono, altrimenti la
configurazione del motore. Il server MCP resta spento se mancano URL o chiave (`usableMcp`).

Agenti con MCP `code` (`yano code-mcp`, esposizione `deferred`, sola lettura). Nei container il comando
`yano` è nel `PATH` grazie al link `/usr/local/bin/yano` creato dai Dockerfile dei team:
- team `dev`: `cto`, `backend`, `frontend`, `reviewer`, `qa`, `security`
- team `team-and-agent-builder`: `researcher`, `designer`, `builder`, `tester`, `agent-builder`
Nei container gli agenti ricevono `YANO_CODE_URL` e `YANO_TEAM_TOKEN` dal motore; lo scope arriva come `OMNI_YANO_SCOPE` dal motore quando è impostato nel `.env`/ambiente del team (`envFor`/`boxEnv`), altrimenti `codeScope()` lo legge da `.om/config.json` del repo. Se manca in entrambi i posti gli strumenti `code_*` rispondono `scope del progetto mancante`. Sul percorso Mac, prima di passare lo scope all'agente, il daemon usa `envFor(...).OMNI_YANO_SCOPE`, poi `process.env.OMNI_YANO_SCOPE`, poi `yanoScope(task.root)` (`src/daemon.mjs:320`).

## Strumenti MCP

Tutti sono POST verso `${OMNI_CODE_URL}/v1/<nome>`, con body JSON `{ ...parametri, scopeId }`, header `Authorization: Bearer ${chiave}`, timeout 8 s.
Per l'agente `${OMNI_CODE_URL}` è il gateway col token del team; sul Mac per il motore è l'URL di om con la sua chiave.
La risposta è `result` (o il corpo intero se non c'è `result`). In errore: HTTP non 2xx → `"<nome>: HTTP <status>"`.

| strumento | parametri | uso |
|---|---|---|
| `code_overview` | `query?`, `file?`, `limit?` | orientarsi nel progetto: simboli, file, moduli |
| `code_find` | `name`, `kind?`, `limit?` | trovare definizioni di simboli |
| `code_callers` | `symbol`, `limit?` | chi chiama un simbolo |
| `code_impact` | `symbol`, `limit?` | chiamanti e dipendenze di una modifica |

Nessuno strumento di scrittura è esposto dall'MCP stdio (`src/codemcp.mjs`): JSON-RPC su stdin/stdout, `initialize`, `ping`, `tools/list`, `tools/call`.
Uno strumento sconosciuto o un errore di om risponde con `result.isError: true` senza chiudere il server.

## Indice

`reindexCode(root)` in `src/omcode.mjs` legge `git rev-parse HEAD` e chiama `/v1/code_index` con `{ scopeId, root, commit }` solo se il commit è cambiato rispetto a `$YANO_HOME/code-index.json`, dove lo stato è tenuto per scope (`scopes[scope]`).
Se om non risponde, l'errore si registra nel log e il commit non viene segnato: al prossimo giro si riprova.
Richiamato dal motore sul Mac con la chiave del motore:
- per un task sul Mac, dopo ogni commit di passo realmente creato (`committed` vero; con working tree pulito non parte) e dopo un merge andato a buon fine sul repo Mac (`task.root`);
- per un task in container, i commit di passo restano nel container e NON vengono indicizzati sul Mac (`commitStep` salta se `task.box`): l'indice si aggiorna solo al merge andato a buon fine sul repo del Mac (`task.root`) tramite `reindexCode(task.root)`.

Non fa fallire commit o merge.

## Regola nei prompt

Tutti i ruoli dei due team hanno la regola: prima `code_overview` / `code_find` / `code_callers` / `code_impact`, poi leggere solo gli intervalli indicati dal grafo; `grep` o `rg` solo se il grafo non basta o non risponde.

## Misura prima/dopo

Nessun aggregatore nuovo: `yano usage --days N --json` espone già `roles[].avgReadPerInference` (token letti per inferenza) per ogni ruolo, `backend`, `cto` e `reviewer` compresi.
Si prende la serie `prima` prima di attivare `OMNI_CODE_URL`/`OMNI_CODE_KEY` e la serie `dopo` dopo, con la stessa finestra (`--days N`) e gli stessi task.
