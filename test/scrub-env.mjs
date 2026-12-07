// Isola i test dall'ambiente in cui girano: dentro un container di yano le variabili YANO_*
// dell'agente (topics del team, credenziali MQTT) farebbero parlare i test con il motore vero.
// Questo preload gira una volta per ogni file di test: gli dà HOME, TMPDIR e cartelle yano proprie,
// mai ~/.yano né ~/.ssh veri, così i file possono girare in parallelo senza pestarsi i piedi.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const KEEP = new Set(["YANO_YES"]);
for (const key of Object.keys(process.env)) if (/^(YANO_|PI_SESSION_|CELERIS_)/.test(key) && !KEEP.has(key)) delete process.env[key];

// La cartella temporanea del file sta dentro quella della suite (il TMPDIR del task).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-test-"));
process.env.TMPDIR = process.env.TMP = process.env.TEMP = dir;

// HOME finta: niente ~/.yano, ~/.ssh o .gitconfig reali. I commit dei fixture usano l'identità locale.
const home = path.join(dir, "home");
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = yano-test\n\temail = yano-test@localhost\n");
process.env.HOME = home;
process.env.GIT_CONFIG_GLOBAL = path.join(home, ".gitconfig");
process.env.GIT_CONFIG_SYSTEM = "/dev/null";

process.env.YANO_HOME = path.join(dir, "home-yano");
process.env.YANO_WORK = path.join(dir, "work");
