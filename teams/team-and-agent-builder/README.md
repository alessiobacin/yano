# team-and-agent-builder

È il «Team and agents creator»: ti intervista, fa ricerca e poi costruisce **un team intero**, **un singolo agente**
o la **modifica di un team esistente** (ruoli, capi, modelli, flussi). Consegna **un file importabile**: non installa nulla da sé.

- Team intero → `consegne/<nome>.yano-team.json`, si installa con `yano team import <file>`.
- Agente singolo → `consegne/<ruolo>.yano-agent.json`, si aggiunge al team con
  `yano team import <file> --into <team>`: aggiunge solo quel ruolo e i suoi file, senza toccare gli
  altri agenti, le variabili e i permessi del team.

## Ruoli

| Ruolo | Cosa fa |
|---|---|
| `researcher` | studia l'esigenza, verifica che pacchetti e servizi esistano, scrive il piano (team o agente) e le skill |
| `designer` | progetta il team più piccolo che basta, o il singolo agente; controlla gli altri passi |
| `builder` | scrive `team.json`, prompt e playbook del team |
| `agent-builder` | scrive `agent.json`, prompt e skill dell'agente singolo |
| `tester` | valida il file con `yano team pack` o `yano agent pack` e rilegge il risultato |

Playbook: `build` — piano → ricerca → progetto → (team e/o agente) → verifica → merge. Il piano decide
quale ramo serve e segnala in `skip` quello che non serve.

## Esempio di richiesta

> «Mi serve un agente che ogni settimana controlli la SEO tecnica dei miei siti e scriva un rapporto
> in consegne/. Ho già il team `dev`.»

Il team builder consegna `consegne/seo-auditor.yano-agent.json`; poi:

```
yano team import consegne/seo-auditor.yano-agent.json --into dev
```

Le variabili richieste dall'agente si vedono con `yano env` e si impostano con `yano env set <NOME>`.

## Cosa non fa

- Non installa e non modifica nulla da sé: consegna il file, che si applica dal menu Team di Yano Studio (o `yano team apply <file>`).
- Non scrive mai chiavi o password nei file: solo nomi di variabili (`${NOME}`).
- Non allarga i permessi di un team: policy dei segreti e `.env` restano dove sono.
