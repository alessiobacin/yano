---
name: security-review
description: Revisione di sicurezza di quanto un task consegna, prima del merge
---

1. Delimita: `git diff` dal ramo di partenza. Per un'applicazione nuova guarda tutto.
2. Elenca chi può mandare input (utente, rete, file, altri processi, agenti) e cosa va protetto (dati, segreti, comandi).
3. Controlla per ciascun ingresso:
   - autenticazione e autorizzazione su ogni operazione, anche sui dati di altri utenti o clienti
   - iniezioni: SQL/NoSQL, comandi di shell, percorsi di file, HTML, URL richiesti dal server
   - segreti nel codice, nei log, nelle risposte, negli argomenti dei processi
   - permessi dei file, porte in ascolto su tutte le interfacce, CORS e cookie
   - limiti: dimensioni, tentativi ripetuti, timeout
4. Dipendenze: `npm audit`; per quelle nuove verifica che il nome sia quello giusto.
5. Prova le falle sospette sulla tua istanza locale con uno script. Senza prova è un rischio da annotare, non un difetto.
6. In summary: cosa hai controllato, falle trovate, rischi residui. In defects: step, file e riga, come riprodurre, correzione attesa.
