---
name: yano-team-format
description: Formato esatto dei team di yano (team.json, playbook, skill) da rispettare quando si progetta, scrive o controlla un nuovo team
---

## Cartella
`team.json`, `README.md`, `prompts/<ruolo>.md`, `skills/<skill>/SKILL.md` (frontmatter name e description), `playbooks/<nome>.json`. Nient'altro: niente Dockerfile, script o binari.

## team.json
```json
{
  "name": "seo-italia", "label": "seo", "description": "cosa fa e quando usarlo",
  "playbook": "audit", "playbooks": ["audit"], "workspace": "documents",
  "extensions": ["caveman"],
  "dependencies": { "apt": [], "npm": [] },
  "variables": [{ "name": "SERP_API_KEY", "description": "a cosa serve e dove si ottiene", "required": true, "secret": true }],
  "agents": {
    "lead": { "model": "opencode-go:muse-spark-1.3-contributor", "prompt": "lead.md", "skills": ["..."], "cli": { "curl": "a cosa serve" },
      "mcp": { "nome": { "command": "npx", "args": ["-y", "pacchetto@versione"], "env": { "SERP_API_KEY": "${SERP_API_KEY}" }, "requires": ["SERP_API_KEY"], "exposure": "deferred" } } }
  }
}
```
- `workspace`: "documents" se produce documenti; ometterlo se lavora su un progetto di codice.
- Modelli disponibili: `opencode-go:muse-spark-1.3-contributor`, `opencode-go:deepseek-v4.1-flash`, `group:kimi-k3.1-pro`. Chi controlla ha un modello diverso da chi ha fatto.
- `cli`: solo comandi che esistono nel container (git, rg, curl, node, npm, npx) o portati da `dependencies`.
- MCP remoti: `{ "url": "https://…", "headers": { "Authorization": "Bearer ${NOME}" } }`. In env e headers solo `${NOME}`, mai valori.
- `dependencies`: nomi di pacchetti Debian (apt) e npm globali. Il container lo genera yano.

## playbook
```json
{ "name": "audit", "title": "Audit", "description": "quando usarlo", "maxRounds": 3, "escalateTo": "lead", "taskLimitMin": 60,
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

## Controllo
`node "$YANO_ROOT/bin/yano.mjs" team pack <cartella>` valida tutto e simula il flusso.
