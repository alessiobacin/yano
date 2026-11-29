# Consegne

Pacchetti importabili che escono dalla repo. Qui: il team `remediation`, che non fa più parte del
motore e va installato **fuori dalla repo** (`~/yano-work/teams`).

```
yano team import consegne/remediation.yano-team.json --outside --yes
```

Il file è in formato `yano-team/v1`: contiene il team (agenti, prompt, skill, playbook), nessun
Dockerfile (lo riscrive yano) e nessun segreto. Dopo l'import serve:

- `yano env` per vedere le variabili richieste e `yano env set <NOME>` per i valori;
- `yano vault allow remediation <segreto>` per dare al team i server che può usare (i server si
  raggiungono solo dal broker dei segreti, mai con ssh dal container);
- `yano build remediation` per costruire l'immagine (il container si accende al primo task).

`yano team` mostra il team con la provenienza `~/yano-work/teams`.
