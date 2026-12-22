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
fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = yano-test\n\temail = yano-test@localhost\n[safe]\n\tdirectory = *\n");
process.env.HOME = home;
process.env.GIT_CONFIG_GLOBAL = path.join(home, ".gitconfig");
process.env.GIT_CONFIG_SYSTEM = "/dev/null";

process.env.YANO_HOME = path.join(dir, "home-yano");
process.env.YANO_WORK = path.join(dir, "work");

// Il motore esegue la suite con un ambiente minimo che non passa PLAYWRIGHT_BROWSERS_PATH: senza,
// i browser della QA visuale non si trovano e il test fallisce. Se il bundle è dove lo installa yano,
// lo puntiamo qui (per-file, così vale per ogni processo di test).
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync("/opt/ms-playwright")) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = "/opt/ms-playwright";
}

// Senza channel esplicito la CLI sceglie `chrome` (=/opt/google/chrome), assente nei container:
// il bundle installato da yano è chromium. Chi imposta già un browser diverso non viene toccato.
if (!process.env.PLAYWRIGHT_MCP_BROWSER) process.env.PLAYWRIGHT_MCP_BROWSER = "chromium";
