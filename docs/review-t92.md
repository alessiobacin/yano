# Security review t92 — giro 2 (security gate, controllo di seguito)

Commit: 9625198. Incarico: t92-35 (passo `security`, kind gate, controllo di seguito).

## Verifica chiusura D1 — token broker in argv docker exec

Confermato chiuso e rafforzato:
- `src/daemon.mjs:151` `splitBrokerEnv` sposta `YANO_VAULT_URL/YANO_VAULT_TOKEN/YANO_MCP` da `env` a `secrets`.
- `src/daemon.mjs:1248` chiama `splitBrokerEnv` prima di `launchScript`.
- `src/herdr.mjs:131-145` scrive `secrets` in file `0600` e passa con `--env-file`, senza `-e k=v` in argv.
- **Nuovo**: `src/herdr.mjs:130-133` aggiunge guardia `SECRET_ENV` interna che intercetta `YANO_VAULT_TOKEN|YANO_MQTT_PASSWORD|YANO_MCP` anche se il chiamante li passa in `env` per errore. Defense-in-depth.

## Righe cambiate dall'ultimo controllo (728d1524a..HEAD)

File del task toccati: `src/daemon.mjs`, `src/herdr.mjs`, `bin/yano.mjs`.
- `daemon.mjs`: modifiche su dispatch/update/cap/teamBusy, non su token/secrets.
- `herdr.mjs`: guardia `SECRET_ENV` (miglioramento D1).
- `bin/yano.mjs`: nuovi comandi `page`, `pending`, `solo`, `waive`. Nessuna modifica a `vault allow/deny/token`.

Nessuna regressione su autorizzazioni, filtri tool, SSRF/tailnet, redazione bearer.

## Falsi positivi scansione — motivi verificati

| Regola | File:riga | Verdetto |
|---|---|---|
| `ascolto-0.0.0.0` | `broker/test/mfa-login.test.mjs:70` | FP: elenco valori *rifiutati* da `isTailnetAddress`. |
| `ascolto-0.0.0.0` | `broker/test/release.test.mjs:51` | FP: stringa finta di output `ss -ltn` per deploy app pubblica. |
| `cors-aperto` | `src/scan.mjs:184` | FP: è la regex della regola stessa. |
| `ascolto-0.0.0.0` | `test/statuspage.test.mjs:98` | FP: test che verifica **rifiuto** di `--host 0.0.0.0`. Asserzione negativa. |
| `ascolto-0.0.0.0` | `test/suite-isolation.test.mjs:90` | FP: commento che cita fixture non bindata. |

Tutte già approvate nel giro precedente tranne `test/statuspage.test.mjs:98` (nuova riga, stesso pattern).

## Test eseguiti

- `broker/test/android-mcp.test.mjs + mfa-push.test.mjs + mcp-http.test.mjs`: 29/29 pass
- `test/daemon.test.mjs + test/vault.test.mjs`: 14/14 pass
- Suite completa: rapporto motore `passed` (54075 ms, commit 9625198)

## Rischi residui (non bloccanti)

- `actionFor` distingue bottoni testuali via flag noti ARC: da confermare con prova reale sul telefono.
- Webhook SMS: HMAC con chiave condivisa, rotazione manuale.
- `yano vault allow team/ruolo` senza voce `teams.<team>`: grant scritto ma `vaultEnv` restituisce `{}`. Buco funzionale, non falla.

## Verdetto

D1 chiuso e rafforzato. Nessuna nuova falla sfruttabile. Le 5 segnalazioni scanner sono FP dimostrati.
Propongo suppression e chiudo `passed`.
