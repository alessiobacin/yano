// Rete di sicurezza per chi lavora su server veri: la classificazione dei comandi sta in
// src/classify.mjs (la applica il broker, che è l'unico che esegue sui server) e qui vale per il
// bash degli agenti sul Mac. Codice deterministico: è una rete contro gli errori, non un isolamento.
import { classify, danger, unquoteShell } from "./classify.mjs";
import { RISKY_CODE } from "./delicate.mjs";

/** Motivo per cui il comando va fermato, oppure null se è manutenzione ordinaria. */
export function dataLoss(command) {
  const { level, why } = classify(command);
  return level === "safe" ? null : why;
}

const HINT = "scrivi il codice in un file del worktree e lancia quello, oppure usa un comando semplice";
// Ciò che arriva da fuori e si esegue senza poterlo leggere: nel container non si chiede, si rifiuta e basta.
const FETCH_AND_RUN = /\|\s*(sudo\s+)?(env\s+)?(\S*\/)?((?:ba|z|k|da|fi|c)?sh|python[0-9.]*|perl|ruby|node|php|lua)\b|\beval\b|\bbase64\s+(-d|--decode|-D)\b|\b(?:source|\.)\s+\S+\s*[<|]/;

/**
 * Cosa fare di un comando bash di un agente: pass, ask (decide l'utente) o refuse (subito, con un'alternativa).
 * Nel container (`boxed`) un comando che non si sa analizzare non vale un'attesa: lo stesso codice in un file
 * partirebbe senza chiedere niente, quindi passa se non contiene operazioni distruttive, altrimenti si rifiuta.
 * L'utente si interpella solo per una vera perdita di dati. Sul Mac resta la regola di sempre: si chiede.
 */
export function localRisk(command, { boxed = false } = {}) {
  const { level, why } = classify(command);
  if (level === "safe") return { action: "pass", why: "" };
  // Cancellare file del proprio worktree (percorsi relativi) si recupera da git.
  const relative = (reason) => reason === "cancella file" && !/\brm\b[^;&|]*\s(\/|~|\$|\.\.)/.test(command);
  if (level === "dangerous") return relative(why) ? { action: "pass", why: "" } : { action: "ask", why };
  const loss = danger(unquoteShell(command), String(command));
  if (loss && !relative(loss)) return { action: "ask", why: loss };
  if (!boxed) return { action: "ask", why };
  if (FETCH_AND_RUN.test(command) || (/\s-{1,2}(c|e|r|eval)\b|<</.test(command) && RISKY_CODE.test(command))) return { action: "refuse", why, hint: HINT };
  return { action: "pass", why: "" };
}

// Il quoting della shell spezza i nomi (`~/.super"memory"/...`, `'api'-key`, `$''`): si tolgono
// virgolette, apici e backslash prima di guardare, così non c'è modo di nascondere un percorso.
// Oltre a virgolette/apici/backslash si tolgono `$(`, `${` e `+`: la concatenazione dentro un
// interprete (`"~/.super"+"memory"`) non deve nascondere il nome del percorso.
// Risolve le assegnazioni letterali e sostituisce i dereference: un percorso composto a pezzi
// (`D=..;F=sec;G=rets.json;cat $T/$D/$D/$F$G`) torna leggibile prima di essere guardato.
const expand = (text) => {
  const vars = new Map();
  for (const m of String(text).matchAll(/(?:^|[;\s&|(])([A-Za-z_][A-Za-z0-9_]*)=([^;\s&|)]*)/g)) vars.set(m[1], m[2].replace(/^["']|["']$/g, ""));
  let out = String(text);
  for (let i = 0; i < 4; i++) {
    const next = out.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name) => (vars.has(name) ? vars.get(name) : whole));
    if (next === out) break;
    out = next;
  }
  return out;
};

const plain = (text) =>
  String(text)
    .replace(/['"`\\]/g, "")
    .replace(/\$[({]/g, " ")
    .replace(/\+/g, "");

// Nel terminale locale: i server si raggiungono solo con yano_ssh (via broker), e l'agente non si autorizza da solo.
export function localBlock(command) {
  const raw = String(command); // per `$VAR`/`${VAR}`, che `plain` compatta
  const text = plain(expand(raw));
  if (/(^|[;&|(]\s*|\bsudo\s+)(ssh|scp|sftp)\b|\brsync\b[^;&|]*\s[\w.@-]+:/.test(text)) return "per i server remoti usa lo strumento yano_ssh";
  if (/(^|[\s=~/])\.ssh(\/|\b)|\bssh-add\b/.test(text)) return "chiavi e configurazione ssh non si leggono né si toccano";
  // La cartella del vecchio servizio di memoria può contenere ancora una chiave: gli agenti leggono la memoria dal gateway.
  // `supermemory` senza punto adiacente vale solo se nel comando c'è anche `api-key`.
  if (/(^|[\s=~/])\.supermemory(\/|\b)/.test(text) || (/\bsupermemory\b/.test(text) && /api-key/.test(text))) {
    return "memory keys cannot be read: agents use the yano_memory tool";
  }
  // Percorso composto da variabili di shell (`A=.super;B=memory;cat ~/$A$B/...`): assegnazione +
  // dereference + qualcosa che ricompone supermemory/`api-key`. Non è letterale, ma non passa.
  // File dei segreti del motore, per nome: nessun agente ha motivo di leggerli.
  if (/secrets\.json|api-key|\/\.env\b/.test(text)) return "memory keys cannot be read: agents use the yano_memory tool";
  // Traversal: `..` insieme a una variabile di percorso (HOME, YANO_*) o a una cartella di yano.
  const traverse = /\.\.(\/|\s|$)/.test(text);
  const homeish = /\$(\{)?(HOME|YANO_[A-Z_]+)/.test(raw);
  if (traverse && (homeish || /\.yano|\.supermemory/.test(text))) {
    return "memory keys cannot be read: agents use the yano_memory tool";
  }
  const assigns = /\b[A-Z_][A-Z0-9_]*=/.test(raw);
  const deref = /\$\{?[A-Za-z_(]/.test(raw);
  const keyish = /api-key/.test(text) || (/super\b|\.super|\bsupermemory\b/.test(text) && /\bmemory\b/.test(text));
  if (assigns && deref && keyish) return "memory keys cannot be read: agents use the yano_memory tool";
  // Percorso costruito dentro un interprete: se si parla di `api-key` e c'è un interprete, si ferma.
  if (/api-key/.test(text) && /\b(python[0-9.]?|node|deno|bun|perl|ruby|php|sh|bash|zsh|eval)\b/.test(text)) {
    return "memory keys cannot be read: agents use the yano_memory tool";
  }
  // Il servizio si raggiunge solo dal gateway: una connessione diretta alla sua porta non serve a nessuno.
  // Serve un indirizzo vero (IP, localhost, host con punto) o una URL: `echo "12:6767"` non è una
  // connessione. La forma con spazio (`nc 127.0.0.1 6767`) vale solo con uno strumento di rete.
  const net = /\b(curl|wget|nc|ncat|netcat|socat|telnet|openssl|ssh|python[0-9.]?|node|deno|bun|perl|ruby|php|socket|connect|tcp|http|https|fetch)\b/;
  const address = /(?:(?:\d{1,3}\.){3}\d{1,3}|localhost|host\.docker\.internal|[a-z0-9-]+(?:\.[a-z0-9-]+)+):6767\b/i;
  const url = /:\/\/[^\s"'\`;|&]*:6767\b/;
  const spaced = !/:6767\b/.test(text) && /(^|[^\w.])6767([^\w]|$)/.test(text);
  const port = url.test(text) || (net.test(text) && (address.test(text) || spaced));
  if (port) {
    return "la memoria si raggiunge solo dal gateway (yano_memory), non direttamente";
  }
  if (text.includes(".yano-scan-ignore.json")) return "le eccezioni alla scansione le approva l'utente: proponile in yano_submit";
  // Invii e approvazioni WhatsApp sono dell'utente, dal suo terminale (contratto t71, H/N).
  if (/yano(\.mjs)?\s+whatsapp\b/.test(text)) return "invii WhatsApp e approvazioni passano dall'utente";
  if (/yano(\.mjs)?\s+(vault|server|storage|approve|env|secrets?|import|celeris)\b|\.yano\/(\.env|secrets\/|secrets\.json|broker\/|tasks\/)/.test(text)) return "autorizzazioni, segreti e stato di yano non si toccano";
  return null;
}
