---
name: security-review
description: Revisione di sicurezza di quanto un task consegna, prima del merge
---

1. Delimita: `git diff` dal ramo di partenza. Per un'applicazione nuova guarda tutto.
2. Parti dal rapporto della scansione (`Risultato di "scan"` nel brief; finding completi in
   `.yano/scan/scan.json`). È ripetibile e non conosce falsi positivi: per ogni finding scrivi nel
   summary se è vero o falso positivo e **perché**.
   - Falso positivo dimostrato (fixture, chiave finta, esempio nella documentazione): proponi la riga
     in `suppressions` di `yano_submit` con `reason`. Una chiave finta costruita a pezzi (`"sk" + "-finta"`)
     è dimostrabile; una stringa intera no: è indistinguibile da un segreto vero. Le eccezioni le salva yano solo dopo l'ok
     dell'utente: non scriverle tu, e senza ok non valgono. Senza motivo la scansione la rifiuta: non
     è un'eccezione.
   - Vero difetto: va in `defects`, con file, riga e come riprodurlo.
3. Cerca ciò che gli scanner non vedono, perché non è un pattern:
   - autenticazione e autorizzazione su ogni operazione, anche sui dati di altri utenti o clienti
   - iniezioni: SQL/NoSQL, comandi di shell, percorsi di file, HTML, URL richiesti dal server
   - segreti nel codice, nei log, nelle risposte, negli argomenti dei processi
   - permessi dei file, porte in ascolto su tutte le interfacce, CORS e cookie
   - limiti: dimensioni, tentativi ripetuti, timeout
   - dipendenze nuove: che il nome sia quello giusto (typosquatting)
4. Prova le falle sospette sulla tua istanza locale con uno script. Senza prova è un rischio da annotare, non un difetto.
5. Per ogni difetto scrivi la correzione attesa e il test che la dimostra (`defects`: step, file e riga,
   come riprodurre, correzione, test). La correzione la fa il team dev in TDD: tu non tocchi il codice.
6. In summary: cosa hai controllato, veri e falsi positivi con motivo, falle trovate, rischi residui.
