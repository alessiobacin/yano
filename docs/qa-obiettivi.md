# QA a obiettivi con utente sintetico (Celeris)

Parte della QA visuale (`src/visual.mjs`, modulo `src/visual/s1.mjs`). Misure e scelte: Project yano-orchestrator, `claude/yano-qa-system1-banco-di-prova-18-12.md`.

## Cosa si dichiara
Nella feature map del progetto (`yano-features.json`), accanto ai flussi con passi, si possono scrivere **obiettivi**:

```json
{ "id": "crea-utente", "title": "Creare un utente",
  "goal": "Voglio creare un nuovo utente con questi dati e salvarlo",
  "start": "/utenti",
  "data": { "Nome": "Mario Rossi", "Email": "mario@example.com" },
  "expect": [{ "text": "mario@example.com" }] }
```

- `goal`: cosa vuole fare l'utente, a parole sue. Niente passi: la strada la cerca il motore.
- `start` (facoltativo): pagina di partenza.
- `data` (facoltativo): gli unici valori che si possono scrivere nei campi.
- `expect`: l'oracolo (`url`, `text`, `selector`, `noText`), controllato dal motore **dopo ogni azione**.

## Come gira
1. **Percorso imparato** (giro precedente, `<progetto>/.yano/visual/learned.json`, fuori da git): replay senza modelli.
2. **Celeris** sceglie un'azione per passo fra quelle costruite dal codice (clic, scrittura dei `data`, scelte). ~0,4 s e frazioni di centesimo per passo.
3. Se fallisce, **Celeris con esplorazione** (prova la migliore azione non ancora tentata).

Esiti in `report.goals`:
- `ok` → percorso salvato per il giro dopo;
- `usability` → raggiunto solo esplorando: **avviso** (`report.advisories`), non blocca;
- `failed` → **rilievo** `kind: "goal"` con traccia ed eventi di console/rete graduati (`certo`: eccezione o 5xx; `probabile`: errore entro 3 s da un'azione; `rumore`): lo giudicano QA e sviluppatori;
- `not_run` → Celeris non disponibile o ambiente non di sviluppo: mai contato come superato.

Celeris non giudica mai l'esito: decide solo la prossima azione. Il testo della pagina esce verso Celeris alle stesse condizioni degli screenshot (app locale, ambiente non di produzione, `YANO_VISUAL_CELERIS=off` lo spegne).

## Chiave
Sul Mac `CELERIS_API_KEY` della cassaforte; nei container il gateway espone `POST /celeris/v1/systemone` con la password del team (la chiave non entra mai nel container).
