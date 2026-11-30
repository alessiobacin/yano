# Rapporto Celeris — stato misurato (task t34)

Questo file porta i **numeri veri**. Oggi sono zero perché nessuna chiamata è partita: la chiave
`CELERIS_API_KEY` non è fornita e tutti gli usi restano spenti. Il file si aggiorna con l'uscita di
`yano celeris report` quando l'ombra avrà raccolto casi; fino ad allora nessun uso si accende.

## Condizioni di misura (fissate prima, non si aggiustano dopo)

| Uso | Cosa decide | Soglia | Casi minimi | Etichetta vera |
|---|---|---|---|---|
| `advisor` | una consulenza sbloccherebbe il passo | precisione ≥ 0,85, richiamo ≥ 0,50, probabilità ≥ 0,85 | 30 | il passo passa al giro dopo |
| `route` | serve subito il modello più forte | precisione ≥ 0,85, richiamo ≥ 0,50, probabilità ≥ 0,85 | 30 | il passo escalated passa al giro dopo |
| `watchdog` | `working`/`idle`/`stuck` quando Herdr dice `unknown` | accuratezza ≥ 0,90, confidenza ≥ 0,80 | 50 | stato vero entro 120 s |
| `toolout` | la riga è la causa di un guasto | precisione ≥ 0,90, probabilità ≥ 0,70 | 200 righe | riga che il regex `ERROR_LINE` tiene |
| `triage` | `difetto`/`instabile`/`ambiente` dopo suite rossa | accuratezza ≥ 0,80, confidenza ≥ 0,85 | 40 | esito della suite al giro dopo |

Metriche per uso: accuratezza (o precisione/richiamo), calibrazione (Brier, ECE su 10 fasce),
latenza p50/p95, token in ingresso, costo in dollari, risparmio netto, costo di un errore.

Formule (in `src/celeris.mjs`, `report()`):

- `Brier = media((p − y)²)` con `p` = probabilità (sì/no) o confidenza (scelta) e `y` = 1 se la
  decisione è andata bene.
- `ECE = Σ (n_fascia / casi) · |prob_media_fascia − accuratezza_fascia|`, 10 fasce.
- `risparmio netto = Σ (token evitati × prezzo del modello forte / 10⁶ − costo Celeris)`. I token
  evitati e i token di una correzione (`savedTokens`, `tokensFix`) arrivano dall'esito vero, non
  sono stimati; senza `price.strongUsdPerMillionTokens` il risparmio resta 0 e lo dice.
- `costo di un errore = media(tokensFix) × prezzo del modello forte / 10⁶`; `n/d` se nessun esito
  porta i token.

## Prezzo

`docs.celeris.ai/pricing`: **0,004 USD per milione di token in ingresso, uscita gratuita** per
`celeris-1.1-decision`. Le fonti discordanti citano 0,04. Il prezzo in vigore è scritto in **ogni
riga** del registro, quindi un cambio di prezzo non riscrive lo storico. Riconciliazione: dopo le
prime chiamate vere si legge la spesa in `console.celeris.ai/settings/billing` e, se è 0,04, si
cambia la sola costante `price.usdPerMillionInputTokens` in `~/.yano/celeris.json`. Anche a 0,04 il
costo per chiamata è nell'ordine dei centomillesimi di dollaro: la misura che conta sono i token.

## Dati e conservazione

Politica dichiarata da Celeris (`docs.celeris.ai/security`): conserva metadati, record di
fatturazione e campioni di prompt/risposte per diagnosi e miglioramento, salvati dopo la rimozione
dei dati personali rilevati dal servizio; l'opt-out si attiva dalla console (anche per tutta
l'organizzazione). Misure prese qui: oscuramento prima di ogni invio, solo dati finti o pubblici del
repository di yano, altri progetti spenti finché non abilitati con `yano celeris allow`, registro
senza testo (solo hash). **L'opt-out nella console va attivato prima di accendere qualunque uso.**

## Cosa manca per avere i numeri

1. `CELERIS_API_KEY` in `~/.yano/.env` e opt-out attivo nella console.
2. Girare con l'ombra accesa (default) su task veri del repository di yano: le righe finiscono in
   `~/.yano/celeris.jsonl`, gli esiti veri in `~/.yano/celeris-outcomes.jsonl`.
3. Etichette vere (nessun dataset inventato, nessun oracolo che coincide con la misura): `advisor`
   dalla review successiva alla consulenza, `route` dall'esito dell'escalation, `watchdog` dallo
   stato vero riletto dopo 120 s, `triage` dall'esito della suite successiva (`labelTriage`).
4. `yano celeris report --giorni 30` e, solo per gli usi sopra soglia, `yano celeris on <uso>`.

## `toolout`: n/200, uso spento

Fonte delle etichette: campioni di output reali di comandi falliti, con **etichetta manuale**
(«questa riga spiega il guasto: sì/no») e provenienza scritta (`source`). Non è mai `ERROR_LINE`,
né `shorten()`, né la risposta di Celeris: sarebbe un oracolo che coincide con la misura.

Procedura quando ci saranno campioni:

```bash
# una riga per campione, etichetta messa a mano dopo aver guardato l'output integrale
yano celeris eval toolout campioni.jsonl
yano celeris report --giorni 30          # precisione/richiamo finché i casi sono < 200 → uso spento
```

Stato verificato oggi: **etichette reali disponibili 0/200, uso spento**. I campioni in
`test/celeris.test.mjs` sono finti e servono solo a collaudare il meccanismo (esito solo per le
decisioni vere, nessun esito per i ripieghi): non valgono come accuratezza reale. Le righe
conservate in `.yano/tool-output/` sono output dei comandi di questo stesso task: etichettarle ora
sarebbe ricostruzione retrospettiva, non una verità indipendente.

## Cosa non è stato verificato

- **Prezzo fatturato dalla console** (`console.celeris.ai/settings/billing`): serve una chiave vera.
  Resta la costante 0,004 USD/M in ingresso, scritta in ogni riga del registro.
- **Opt-out dalla conservazione dei campioni** nella console: non attivabile senza un account.
- **Attivazione di un uso dal vivo**: nessun uso ha raggiunto la soglia, quindi `mode: "live"` non è
  mai stato eseguito in produzione. Il ramo è coperto dai test sul servizio finto.
- **accuratezza, risparmio netto e costo di un errore reali**: nessun caso reale etichettato; il
  rapporto li mostra come `n/d` e non inventa numeri.

Nessuna chiamata di rete vera è stata fatta durante lo sviluppo: i test usano il servizio finto su
`127.0.0.1:3100` (`test/fixtures/celeris-server.mjs`).
