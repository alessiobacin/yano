# Grafo del codice (omni-memory) per gli agenti

Il grafo del codice vive in omni-memory, scope progetto `github.com/alessiobacin/yano` (da `.om/config.json`, override: `OMNI_YANO_SCOPE`).
Se nessuno dei due c'è, gli strumenti `code_*` rispondono con un errore leggibile (`scope del progetto mancante`).
Yano lo aggiorna a ogni commit del motore e a ogni merge andato a buon fine; nessun server remoto viene toccato senza ok dell'utente.

## Configurazione

`OMNI_CODE_URL` e `OMNI_CODE_KEY` (nel `.env` di yano, dichiarate in `team.json` di `dev` e `team-and-agent-builder`).
Se mancano si usa la configurazione locale di om (`~/.config/omni`, come `omshim.mjs`).
Chiave e URL si passano agli agenti via `env` dell'MCP; il server remoto non si modifica.

Agenti con MCP `code` (`yano code-mcp`, esposizione `deferred`, sola lettura):
- team `dev`: `cto`, `backend`, `frontend`, `reviewer`, `qa`, `security`
- team `team-and-agent-builder`: `researcher`, `designer`, `builder`, `tester`, `agent-builder`
Il server MCP resta spento se `OMNI_CODE_URL` o `OMNI_CODE_KEY` mancano (`usableMcp`). `OMNI_YANO_SCOPE` è facoltativa.

## Strumenti MCP

Tutti sono POST verso `${OMNI_CODE_URL}/v1/<nome>`, con body JSON `{ ...parametri, scopeId }`, header `Authorization: Bearer ${OMNI_CODE_KEY}`, timeout 8 s.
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
Richiamato dal motore solo dopo un commit riuscito di un passo e dopo un merge andato a buon fine (`src/daemon.mjs`); non fa fallire commit o merge.

## Regola nei prompt

Tutti i ruoli dei due team hanno la regola: prima `code_overview` / `code_find` / `code_callers` / `code_impact`, poi leggere solo gli intervalli indicati dal grafo; `grep` o `rg` solo se il grafo non basta o non risponde.

## Misura prima/dopo

Nessun aggregatore nuovo: `yano usage --days N --json` espone già `roles[].avgReadPerInference` (token letti per inferenza) per ogni ruolo, `backend`, `cto` e `reviewer` compresi.
Si prende la serie `prima` prima di attivare `OMNI_CODE_URL`/`OMNI_CODE_KEY` e la serie `dopo` dopo, con la stessa finestra (`--days N`) e gli stessi task.
