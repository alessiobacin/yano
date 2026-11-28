---
name: server-remediation
description: Checklist per diagnosticare e riparare guasti su server Linux, container Docker, servizi web e database senza perdere dati
---

## Primo sguardo (sola lettura)
- Macchina: `uptime`, `df -h`, `df -i`, `free -m`, `dmesg -T | tail -n 50`
- Servizi: `systemctl --failed`, `systemctl status <servizio>`, `journalctl -u <servizio> -n 100 --no-pager`
- Container: `docker ps -a`, `docker logs --tail 100 <nome>`, `docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.RestartCount}}' <nome>`
- Rete: `ss -ltnp`, `curl -sS -o /dev/null -w '%{http_code}\n' <url>`, certificati con `openssl s_client`
- Cosa è cambiato: deploy recenti (`git log`), pacchetti (`/var/log/apt/history.log`), cron, riavvii (`last -x | head`)

Windows: usa comandi PowerShell non interattivi (`Get-Service`, `Get-EventLog`, `Get-PSDrive`).

## Cause frequenti
Disco o inode pieni, memoria esaurita (OOM nel dmesg), certificato scaduto, variabile o segreto cambiato, porta occupata, DNS, migrazione non eseguita, dipendenza aggiornata.

## Riparare
- Disco pieno: parti da cache e log già ruotati (`apt-get clean`, `journalctl --vacuum-size=200M`, `docker builder prune -f`). Volumi, database e backup non si toccano senza permesso.
- Configurazione: copia, modifica, valida (`nginx -t`, `docker compose config -q`), ricarica.
- Dopo ogni passo ripeti il controllo del sintomo.

## Rapporto
Causa, modifiche con il modo di annullarle, prova che è risolto, cosa evitare che ricapiti.
