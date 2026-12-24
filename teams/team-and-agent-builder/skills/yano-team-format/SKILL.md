---
name: yano-team-format
description: Formato esatto dei team e degli agenti di yano (team.json, agent.json, playbook, skill) da rispettare quando si progetta, scrive o controlla un team nuovo o un agente da aggiungere
---

## Cartella
`team.json`, `README.md`, `prompts/<ruolo>.md`, `skills/<skill>/SKILL.md` (frontmatter name e description), `playbooks/<nome>.json`. Nient'altro: niente Dockerfile, script o binari.

## team.json
```json
{
  "name": "seo-italia", "label": "seo", "description": "cosa fa e quando usarlo", "reportsTo": "cto",
  "playbook": "audit", "playbooks": ["audit"], "workspace": "documents",
  "extensions": ["caveman"],
  "dependencies": { "apt": [], "npm": [], "rust": "1.97.0" },
  "variables": [{ "name": "SERP_API_KEY", "description": "a cosa serve e dove si ottiene", "required": true, "secret": true }],
  "agents": {
    "lead": { "level": "worker", "prompt": "lead.md", "skills": ["..."], "cli": { "curl": "a cosa serve" },
      "mcp": { "nome": { "command": "npx", "args": ["-y", "pacchetto@versione"], "env": { "SERP_API_KEY": "${SERP_API_KEY}" }, "requires": ["SERP_API_KEY"], "exposure": "deferred" } } }
  }
}
```
- `reportsTo` dentro un agente (facoltativo): il suo capo nell'organigramma, un altro ruolo del team o `cto`. Serve a mostrare la struttura, non cambia il flusso. Se manca, il capo è il CTO.
- `workspace`: "documents" se produce documenti; ometterlo se lavora su un progetto di codice.
- `reportsTo: "cto"` è la regola per ogni team tecnico: il CTO (responsabile tecnico dell'azienda, definito in yano) sta sopra il team, riceve le escalation di ogni suo playbook e non va scritto fra gli `agents` né in `prompts/`.
- `level` è obbligatorio per ogni ruolo: con `reportsTo` tutti i ruoli del team sono `worker` (chi lavora o controlla). `manager` serve solo a un team senza `reportsTo`, per chi decide (il `escalateTo` del playbook). I modelli non si scrivono nel team: li sceglie chi installa nei suoi livelli (`~/.yano/levels.json`), così il pacchetto non invecchia. `model` resta ammesso solo come eccezione dichiarata, con un id servito da llmProxy.
- Chi controlla ha un modello diverso da chi ha fatto: lo garantiscono i livelli (controllori da `workers[0]`, autori da `workers[1]`). Se due ruoli che si controllano hanno lo stesso `model` esplicito, il pacchetto viene bocciato.
- `cli`: solo comandi che esistono nel container (git, rg, curl, node, npm, npx) o portati da `dependencies`.
- MCP remoti: `{ "url": "https://…", "headers": { "Authorization": "Bearer ${NOME}" } }`. In env e headers solo `${NOME}`, mai valori.
- `dependencies`: nomi di pacchetti Debian (apt) e npm globali; il container lo genera yano. Per un team che compila Rust si aggiunge `dependencies.rust`, con la versione **esatta** `x.y.z` (es. `"1.97.0"`), non un canale (`stable`, `nightly`) né una versione approssimativa (`1.97`): altrimenti la build si ferma con `versione rust non valida`. Se il team non usa Rust il campo si **omette**: un `rust: null` esplicito è una versione non valida e fa fallire la validazione del pacchetto. L'immagine porta `rustc`/`cargo` a quella versione più i componenti `rustfmt` e `clippy` (sempre presenti, non si dichiarano), in `/opt/rust` e sul `PATH`, con il cargo dir intestato all'utente `node` che esegue l'agente (cargo ci scrive registry e cache). Si usano `cargo build|test`, `cargo fmt` e `cargo clippy` senza altri pacchetti (build-essential e curl li aggiunge yano).

## playbook
```json
{ "name": "audit", "title": "Audit", "description": "quando usarlo", "maxRounds": 3, "escalateTo": "cto", "taskLimitMin": 60,
  "steps": [
    { "id": "plan", "role": "lead", "review": "critic", "allowSkip": true, "limitMin": 10, "goal": "…" },
    { "id": "a", "role": "autore1", "needs": ["plan"], "optional": true, "review": "critic", "goal": "…" },
    { "id": "b", "role": "autore2", "needs": ["plan"], "optional": true, "review": "critic", "goal": "…" },
    { "id": "check", "role": "critic", "kind": "gate", "needs": ["a", "b"], "fixes": ["a", "b"], "goal": "…" },
    { "id": "merge", "type": "merge", "needs": ["check"], "review": "critic" }
  ] }
```
- Chi pianifica parte per primo; tutto ciò che non dipende va in parallelo (stesso `needs`).
- L'ultimo passo è sempre `merge`. `escalateTo` e `merge.review` hanno modelli diversi.
- Ogni agente lavora in un passo per volta: due passi in parallelo servono due ruoli.
- `goal` dice cosa consegnare (file in consegne/) e quando è finito.

## Modifica di un team esistente
`teams-attuali/<team>/` contiene la definizione installata (playbook compresi). Copiala in `consegne/<team>/`, lascia lo stesso `name` e cambia solo ciò che è stato concordato: ruoli, capi (`reportsTo`), modelli (`model`, solo se chiesti), prompt, skill, MCP, flussi. Le skill di yano (design, shadcn, review…) si citano per nome senza copiarne la cartella. Il file consegnato resta `consegne/<team>.yano-team.json`: il proprietario vede le differenze e le applica dal menu Team di Yano Studio o con `yano team apply <file>`.

## Agente singolo
Quando il brief chiede un solo ruolo da aggiungere a un team che esiste già, la cartella consegnata è:
```
agent.json  prompts/<ruolo>.md  skills/<skill>/SKILL.md  README.md (facoltativo)
```
`agent.json` ha la stessa forma del pacchetto ma senza `format` e senza `files`:
```json
{
  "role": "seo-auditor", "into": "dev", "description": "cosa fa e quando usarlo",
  "agent": { "level": "worker", "prompt": "seo-auditor.md", "skills": ["seo-audit"],
    "cli": { "curl": "leggere pagine pubbliche" },
    "mcp": { "serp": { "command": "npx", "args": ["-y", "serp-mcp@1.2.3"], "env": { "SERP_API_KEY": "${SERP_API_KEY}" }, "exposure": "deferred" } } },
  "variables": [{ "name": "SERP_API_KEY", "description": "a cosa serve e dove si ottiene", "secret": true }],
  "dependencies": { "apt": [], "npm": [] }, "extensions": ["caveman"]
}
```
- `role`: minuscole, numeri e trattini, un ruolo che il team di destinazione non ha già.
- `prompt` è il nome del file dentro `prompts/`; ogni skill ha `skills/<skill>/SKILL.md`.
- `agent.level` (`manager` o `worker`) basta; `agent.model` è l'eccezione. Senza né `level` né `model` il pacchetto non passa.
- Soliti vincoli: MCP con `command` o `url`, in env/headers solo `${NOME}`, `variables` senza valori.
- L'import aggiunge solo il ruolo e i file: non tocca gli altri agenti, le variabili esistenti, i permessi o i segreti del team. Le dipendenze si sommano: se l'agente chiede `dependencies.rust` e il team non ne ha una, la porta lui (una versione diversa da quella del team la sostituisce).

## Controllo
`node "$YANO_ROOT/bin/yano.mjs" team pack <cartella>` valida un team e simula il flusso;
`node "$YANO_ROOT/bin/yano.mjs" agent pack <cartella>` valida un singolo agente.
