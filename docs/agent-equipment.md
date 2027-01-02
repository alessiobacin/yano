# Dotazioni degli agenti: strumenti, modelli, API, comandi

Tutto si fa da Yano Studio (Team → un team) o dal terminale. Le scelte stanno in `~/.yano`, mai nei file dei team.

## Strumenti arrivati con un team

`team.json` può elencare in `mcpAvailable` i server MCP che il team conosce ma che nessuno ha acceso. `src/mcpknown.mjs` completa quelli noti (comando giusto, chiavi, accesso dal browser). Ciò che manca è in rosso.

| Cosa | Comando |
|---|---|
| Accendere | `yano mcp enable <nome> --team t --role r` (oppure `enable all --team t`: tutti quelli completi) |
| Dare una chiave | `yano env set NOME` (chiesta nascosta) |
| Usare una chiave già in cassaforte | `yano env link NOME <segreto>` (il valore resta cifrato, in `.env` c'è solo il rimando) |
| Entrare in un servizio dal browser | `yano mcp login <nome>` |

Un server acceso ma incompleto non parte: non blocca l'agente.

**Accesso dal browser (OAuth, PKCE).** `src/mcpoauth.mjs`. I token stanno in `~/.yano/mcp-oauth.json` (0600) e si rinnovano da soli. L'agente chiama `gateway/mcp/<nome>` con la password del team; il token lo mette il gateway, solo se un agente di quel team ha il server acceso. Google e Meta vogliono una tua applicazione OAuth con indirizzo di ritorno `http://127.0.0.1:7046/oauth/callback`; quella di Google vale per tutti i suoi servizi.

## Modello di un singolo agente

`yano model set <team> <ruolo> <modello|off>` (in `~/.yano/agent-models.json`). Prima di salvare si fa una domanda vera al modello e si controlla che chi verifica non abbia lo stesso modello di chi ha fatto.

Oltre a llmProxy: OpenAI, Anthropic, Z.ai, OpenRouter, Google Gemini, DeepSeek, Moonshot, Mistral, xAI, Groq (`yano model providers`) e qualsiasi servizio compatibile, anche locale (`yano model provider add`). Un modello diretto si scrive `direct.<provider>:<modello>`. Vale solo per i team in container: la chiave (`LLM_<PROVIDER>_API_KEY`) resta sul Mac, la aggiunge il gateway, che serve a un team soltanto i modelli scelti per i suoi agenti. Un provider che rifiuta o non risponde segue il failover di sempre. La spesa di questi modelli la vedi dal provider, non da llmProxy.

## API studiate da un modello

`yano api add <nome> <file|https://…>` (OpenAPI 3 o Swagger 2, JSON o YAML). Subito dopo, in sottofondo, un modello dei lavoratori legge le operazioni a gruppi di 25 e scrive `<nome>.guide.json`:

- per ogni operazione quando usarla, parole per trovarla in italiano e inglese, trappole;
- un indice breve: a cosa serve l'API, gruppi, ricette, regole generali.

L'agente ha nel prompt solo l'indice (tetto: 2400 caratteri per tutte le API), con la firma delle operazioni principali: spesso chiama senza cercare. Il resto lo chiede. Prova su 19 operazioni: 426 token di indice contro 2881 della descrizione completa.

Al modello va solo la specifica, mai chiavi o risposte. Nomi di operazioni inventati si scartano. Ricaricando una specifica si studia solo ciò che è cambiato (`yano api analyze` per rifarlo).

## Comandi

`yano team cli add <team> <ruolo> <comando> --apt|--npm <pacchetto>`: il pacchetto entra nell'immagine del team, che si prepara subito in sottofondo.
