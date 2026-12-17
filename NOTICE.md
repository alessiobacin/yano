# Componenti di terzi

Le skill in `teams/*/skills` elencate qui non sono state scritte per questo progetto; restano sotto la loro licenza (testo in `LICENSE` nella cartella, dove presente).

| Skill | Autore e sorgente | Licenza |
|---|---|---|
| impeccable | Paul Bakaus, https://github.com/pbakaus/impeccable | Apache-2.0 |
| design-taste-frontend | Leonxlnx, https://github.com/Leonxlnx/taste-skill | MIT |
| redesign-existing-projects | Leonxlnx, https://github.com/Leonxlnx/taste-skill (versione precedente di `skills/redesign-skill`, modificata) | MIT |
| ponytail, ponytail-review | DietrichGebert | MIT |
| vercel-react-best-practices | Vercel | MIT |
| unslop | Damir Sokolovsky, https://github.com/heydamir/unslop (con regole locali aggiunte) | CC BY 4.0 |

Dipendenze installate da npm (non incluse qui): mqtt, pi-caveman, @dietrichgebert/ponytail, aedes.
pi-bolt, Herdr, Docker, Mosquitto, Tailscale e llmProxy si installano a parte, ciascuno con le sue condizioni.

## Programmi esterni usati via rete (nessun codice incluso)

| Programma | Autore e sorgente | Licenza | Come lo usa yano |
|---|---|---|---|
| Android Remote Control MCP 1.13.0 | danielealbano, https://github.com/danielealbano/android-remote-control-mcp | GPL-3.0-or-later | app sul telefono, raggiunta via MCP HTTP dentro la tailnet; solo `android_notification_list` e `android_notification_action` |
| Android SMS Gateway | capcom6, https://github.com/capcom6/android-sms-gateway | Apache-2.0 | app sul telefono che invia i webhook HTTPS al broker; HMAC verificato lato yano |

Nessuno dei due è distribuito con yano: sono APK installati dall'utente, e yano parla solo il loro
protocollo. Per questo qui non c'è testo di licenza copiato: le condizioni restano quelle dei
rispettivi progetti, da leggere alla sorgente indicata.
