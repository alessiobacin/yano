# Telefono Android secondario via Tailscale

Guida passo passo per collegare un telefono Android a yano e usarlo per due cose sole:

- **push 2FA**: leggere la notifica che il servizio ha già mandato e premere il bottone *Conferma*;
- **SMS 2FA**: ricevere l'SMS del servizio e passare il codice al broker.

Gli strumenti del telefono li offre [Android Remote Control MCP](https://github.com/danielealbano/android-remote-control-mcp)
(danielealbano, **GPL-3.0-or-later**), usato come **programma esterno** via rete: yano non ne incorpora
codice, APK o classi. Il gateway SMS è [android-sms-gateway](https://github.com/capcom6/android-sms-gateway)
(capcom6, **Apache-2.0**), anch'esso esterno. Vedi `NOTICE.md`.

Fanno i passi **tu e chi coordina**, dal terminale del Mac e dal telefono: nessun agente esegue queste
azioni e nessun agente legge i token. yano, dal canto suo, si limita a **rifiutare** tutto ciò che non
è dentro questo perimetro.

## 0. Cosa NON si fa (in nessun caso)

- niente tunnel pubblici (ngrok, Cloudflare Tunnel, `tailscale funnel`, `tailscale serve`): il traffico
  ARC resta **dentro la tailnet**, dove lo cifra WireGuard;
- niente HTTP in chiaro sulla LAN, niente "solo per prova" su `192.168.*`;
- niente verifica TLS disattivata, niente certificati accettati a mano: se un certificato manca il SMS
  si ferma;
- niente attestazione di sicurezza, root, ADB, USB debugging o shell sul telefono;
- niente token in file di progetto, brief, diario, chat o riga di comando: solo cassaforte e prompt
  nascosto.

## 1. Prerequisiti

1. Telefono e Mac nella **stessa tailnet** (`tailscale status` sul Mac mostra il telefono).
2. MagicDNS attivo nella tailnet: serve al certificato del Mac (passo 9).
3. ACL che consentano **solo Mac ↔ telefono** sulle porte necessarie (8080 per ARC, 3201 per il
   webhook SMS in ingresso al Mac). Nessun'altra macchina della tailnet deve raggiungere il telefono.
4. Sul Mac: `tailscale` installato e collegato; app Tailscale aggiornata sul telefono.

Spese, acquisti e modifiche ad ACL/tailnet le fai tu: yano non tocca né la tailnet né il telefono.

## 2. Installare Android Remote Control MCP (versione 1.13.0)

1. Se è già installato, **verifica la versione**: Impostazioni → App → Android Remote Control MCP →
   *Info app*: deve essere **1.13.0** dall'APK della release ufficiale.
2. Per una nuova installazione scarica l'APK dalla pagina *Releases* del repository ufficiale e scegli
   la variante **GMS** (telefono con Google Play services) oppure **FOSS** (senza Google). Non
   compilare dai sorgenti e non usare APK di terzi.
3. Dopo l'installazione, **revoca** il permesso *installa app sconosciute* all'app che hai usato per
   installare (browser o file manager): non serve più.

## 3. Restrizioni di Android 13 e superiori

Android 13+ blocca i permessi "sensibili" delle app installate fuori dal Play Store: l'app compare in
*Accessibilità* ma l'interruttore non si attiva. La strada prevista dal sistema è:

1. Impostazioni → App → Android Remote Control MCP → menu (⋮) → **Allow restricted settings**
   (*Consenti impostazioni limitate*), confermando con lo sblocco del telefono.
2. Poi: Impostazioni → Accessibilità → Android Remote Control MCP → **attiva** il servizio.
3. Impostazioni → Notifiche → Accesso alle notifiche (*Notification Listener*) → **attiva** per
   l'app: senza questo il tool delle notifiche non vede nulla.
4. Consenti la notifica persistente dell'app (permesso **POST_NOTIFICATIONS** su Android 13+): serve
   al servizio in primo piano, altrimenti Android lo chiude.
5. **Nega** camera, microfono, posizione, contatti, file/media e qualsiasi altro permesso non
   richiesto espressamente in questa guida. Se l'app li chiede, la risposta è no.

Privacy Mode dell'app è **facoltativo** e considerato *best effort*: non è una garanzia e non
sostituisce i passi sopra.

## 4. Tailscale sul telefono

1. Installa Tailscale dal Play Store e accedi **con lo stesso account** della tailnet del Mac.
2. Attiva la connessione e lasciala sempre attiva (l'opzione "VPN sempre attiva"/avvio automatico la
   offre il sistema, non yano).
3. Leggi l'**indirizzo Tailscale** del telefono (inizia per `100.`): è l'unico indirizzo che yano
   accetterà.
4. Nell'app ARC, su *Binding Address* scegli **Specific IP** e incolla **quell'indirizzo**, porta
   **8080**. Non `0.0.0.0`, non l'indirizzo LAN, non `127.0.0.1`.

## 5. Impostazioni di accesso dell'app ARC

| Voce | Valore |
|---|---|
| Bearer token / API key | **attivo** (il token si copia una volta, al passo 7) |
| OAuth / client pubblici | **spenti**, client OAuth revocati |
| Remote access / Tunnel / Public URL | **spenti**, campo URL vuoto |
| HTTPS dell'app | **spento**: il canale scelto è WireGuard sulla tailnet |
| Auto-start dell'app | spento (default) |
| USB debugging, ADB, root, shell | **spenti** |
| Device Slug | **vuoto** |

Il `401` che si vede chiamando l'app in HTTP è il comportamento atteso (bearer richiesto). L'errore di
protocollo TLS con `https://` è anch'esso atteso: quell'app **non** parla HTTPS. Per questo yano accetta
**solo** `http://<IP-Tailscale>:8080/mcp` dentro la tailnet e rifiuta LAN, loopback, nomi e IP diversi.

## 6. Solo due strumenti accesi

In *MCP Tools* lascia abilitati **soltanto**:

- `android_notification_list` (elenca le notifiche);
- `android_notification_action` (preme un bottone di una notifica).

Tutto il resto **off**: intent/URI, file e download, condivisione, camera, posizione, gestione app,
gesti/input/schermo, risposte alle notifiche, qualunque cosa somigli a una shell. Il broker ripete la
stessa allowlist: due difese, nessuna shell. Un tool estraneo non arriva nemmeno al telefono (il broker
lo blocca prima).

## 7. Il token: cassaforte, mai in chiaro

1. Dal telefono copia il bearer token dell'app in un modo che non lo lasci in giro (copia e incolla
   diretto sul terminale del Mac, oppure un file temporaneo che cancelli subito).
2. Sul Mac, con l'**IP Tailscale del telefono** al posto di `100.x.y.z`:

```bash
yano vault add ANDROID_PHONE --kind api \
  --origin http://100.x.y.z:8080 \
  --header Authorization --scheme Bearer \
  --methods POST --paths /mcp --allow-private \
  --tailnet-only --agent-only \
  --mcp-tools android_notification_list,android_notification_action
# al prompt nascosto incolla il bearer (oppure --password-stdin da stdin)
```

3. Concedi il permesso **solo ai ruoli che devono usarlo** (mai al team intero: `yano vault allow` lo
   rifiuta apposta):

```bash
yano vault allow dev/backend ANDROID_PHONE    # mostra una volta il token del ruolo, poi lo tiene lui
yano vault token dev/backend --rotate         # se il token del ruolo va cambiato
yano vault deny dev/backend ANDROID_PHONE     # revoca immediata, senza riavvii
```

4. Dichiara il 2FA del servizio, con l'azione **esatta** del bottone (maiuscole comprese):

```bash
yano vault mfa BANCA push --mcp ANDROID_PHONE --app com.banca.app \
  --text 'Conferma accesso' --approve-action 'Conferma'
```

5. Nel `team.json` l'MCP si dichiara **senza** token, solo con il nome del segreto che gli serve:

```json
"android-phone": { "url": "http://100.x.y.z:8080/mcp", "requires": ["ANDROID_PHONE"] }
```

`usableMcp()` riscrive l'indirizzo verso il broker: nel JSON del team non c'è nessun token.

6. **Rimuovi la vecchia voce LAN** `android-phone` da `~/.pi/agent/mcp.json` (e il token che ci fosse
   dentro): la configurazione diretta non è supportata e il token in quel file è leggibile dagli
   agenti. Questo passaggio lo fai tu insieme a chi coordina, non un agente.

## 8. Gateway SMS (secondo fattore via SMS)

1. Installa `android-sms-gateway` dall'APK della release ufficiale; concedi **solo** il permesso SMS
   (e le notifiche per il servizio in primo piano).
2. Nell'app: **Local Server ON**, **Cloud Server OFF**. Le credenziali Basic del gateway servono a te
   per registrare o eliminare il webhook: non finiscono in argv, brief o file del progetto.
3. Sul Mac emetti il certificato per il **nome MagicDNS del Mac** (non per un IP), con Tailscale:

```bash
tailscale cert "$(tailscale status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,"")))')"
# produce <nome>.crt e <nome>.key; mettili in una cartella 0700 con file 0600
```

4. Avvia il broker con le quattro variabili (IP Tailscale del **Mac**, non del telefono):

```bash
export YSECRET_HOOKS_BIND=100.x.y.z            # IP Tailscale del Mac
export YSECRET_HOOKS_PORT=3201
export YSECRET_HOOKS_TLS_CERT=~/.yano/tls/mac.crt
export YSECRET_HOOKS_TLS_KEY=~/.yano/tls/mac.key
yano up
```

Con il bind attivo certificato e chiave sono **obbligatori**: se mancano, o non si leggono, il broker
**non parte** (fail-closed). Senza bind, gli hook sono disabilitati come prima.

5. Dichiara il servizio e la chiave di firma del gateway (prompt nascosto):

```bash
yano vault mfa BANCA sms --sender +390000000000 --code-pattern '\b(\d{6})\b' --key-stdin
```

6. Nell'app del gateway registra i **due** webhook, entrambi HTTPS e verso il Mac:

```
sms:received        https://<nome-MagicDNS-Mac>:3201/v1/hooks/sms/BANCA
sms:batch:received  https://<nome-MagicDNS-Mac>:3201/v1/hooks/sms/BANCA
```

7. Il certificato scade: rinnovalo con lo stesso comando `tailscale cert` prima della scadenza e
   riavvia il broker (`yano down && yano up`). Scaduto o assente, il login SMS fallisce chiuso.

SMS non riconosciuti, mittente diverso, firma errata, timestamp fuori tolleranza o `messageId` ripetuto
non producono nessun codice: il webhook risponde `200`/`401` senza dettagli e il registro non contiene
il testo dell'SMS.

## 9. Prova reale (la fa chi coordina, con te)

Nell'ordine, e **senza copiare valori** nel diario o nella chat:

1. Dopo il bind, dall'app l'indirizzo **LAN non risponde** più.
2. `curl -s -o /dev/null -w '%{http_code}\n' http://100.x.y.z:8080/mcp` **senza** bearer → `401`
   (dalla tailnet); da fuori tailnet non risponde affatto.
3. Con un ruolo autorizzato, `tools/list` mostra **esattamente due** tool.
4. Un tool estraneo (`android_send_intent`) e un ruolo non autorizzato → `403`.
5. Nessun URL pubblico/tunnel attivo nell'app ARC.
6. Push di prova del servizio: la notifica giusta viene approvata **una volta**; con `--approve-action`
   sbagliato non si preme niente.
7. SMS di prova concordato: il webhook risponde `200`, il codice si usa una volta, il registro non
   contiene il testo.
8. `yano vault deny dev/backend ANDROID_PHONE` → l'accesso si chiude subito.

Nessuna di queste prove è automatica: la suite di yano usa solo upstream finti su `127.0.0.1` e non
parla mai con un telefono vero.

## 10. Disattivare e revocare

1. Ferma ARC sul telefono e spegni il Local Server del gateway.
2. Elimina i webhook registrati nell'app del gateway.
3. Sul Mac:

```bash
yano vault deny dev/backend ANDROID_PHONE    # revoca il permesso del ruolo
yano vault token dev/backend --rotate        # invalida il token del ruolo
yano vault rm ANDROID_PHONE                  # elimina il segreto (e i permessi che lo citavano)
```

4. Se non usi più il telefono per yano, revoca il dispositivo dalla tailnet (operazione tua, dalla
   console Tailscale). Nessuna di queste azioni è automatica.

## 11. Limiti dichiarati

- **L'allowlist non è una sandbox**: chi ha già Accessibilità sul telefono può fare quello che l'app
  consente. Qui gli altri tool sono spenti e non concessi, ma la difesa è a due strati, non a prova di
  root.
- **Notifiche e SMS restano dati sensibili**: il broker non li registra, ma passano dalla memoria del
  processo.
- **Push con ARC 1.13.0**: l'app non dice se l'utente ha premuto *Nega* prima che il broker legga la
  notifica; una notifica sparita vale come timeout (`504`), mai come falso diniego.
- **Il certificato del webhook va rinnovato**: scaduto, il login SMS fallisce chiuso.
- Fuori perimetro: controllo Android generico, altri tool ARC, invio SMS/MMS, cloud del gateway, UI
  web, aggiornamenti automatici delle app.
