// Rete di sicurezza per chi lavora su server veri: la classificazione dei comandi sta in
// src/classify.mjs (la applica il broker, che è l'unico che esegue sui server) e qui vale per il
// bash degli agenti sul Mac. Codice deterministico: è una rete contro gli errori, non un isolamento.
import { classify } from "./classify.mjs";

/** Motivo per cui il comando va fermato, oppure null se è manutenzione ordinaria. */
export function dataLoss(command) {
  const { level, why } = classify(command);
  return level === "safe" ? null : why;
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
  // La chiave di supermemory è la master key: gli agenti leggono la memoria dal gateway.
  // `supermemory` senza punto adiacente vale solo se nel comando c'è anche `api-key`.
  if (/(^|[\s=~/])\.supermemory(\/|\b)/.test(text) || (/\bsupermemory\b/.test(text) && /api-key/.test(text))) {
    return "la chiave di supermemory non si legge: la memoria passa dal gateway";
  }
  // Percorso composto da variabili di shell (`A=.super;B=memory;cat ~/$A$B/...`): assegnazione +
  // dereference + qualcosa che ricompone supermemory/`api-key`. Non è letterale, ma non passa.
  // File dei segreti del motore, per nome: nessun agente ha motivo di leggerli.
  if (/secrets\.json|api-key|\/\.env\b/.test(text)) return "la chiave di supermemory non si legge: la memoria passa dal gateway";
  // Traversal: `..` insieme a una variabile di percorso (HOME, YANO_*) o a una cartella di yano.
  const traverse = /\.\.(\/|\s|$)/.test(text);
  const homeish = /\$(\{)?(HOME|YANO_[A-Z_]+)/.test(raw);
  if (traverse && (homeish || /\.yano|\.supermemory/.test(text))) {
    return "la chiave di supermemory non si legge: la memoria passa dal gateway";
  }
  const assigns = /\b[A-Z_][A-Z0-9_]*=/.test(raw);
  const deref = /\$\{?[A-Za-z_(]/.test(raw);
  const keyish = /api-key/.test(text) || (/super\b|\.super|\bsupermemory\b/.test(text) && /\bmemory\b/.test(text));
  if (assigns && deref && keyish) return "la chiave di supermemory non si legge: la memoria passa dal gateway";
  // Percorso costruito dentro un interprete: se si parla di `api-key` e c'è un interprete, si ferma.
  if (/api-key/.test(text) && /\b(python[0-9.]?|node|deno|bun|perl|ruby|php|sh|bash|zsh|eval)\b/.test(text)) {
    return "la chiave di supermemory non si legge: la memoria passa dal gateway";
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
  // Un pty finto (`script -qec`) non è un terminale umano: guardato ovunque nel comando, così
  // `FOO=1 script …`, `env FOO=1 script …` e `nohup script …` non lo nascondono.
  if (/\/usr\/bin\/script\b|\bscript\s+-|\bexpect\s+-c\b|\bunbuffer\b/.test(text)) return "un pty finto non è un terminale umano: l'approvazione WhatsApp non si automatizza";
  // Chiamare il modulo o la CLI rinominata da un interprete salta la conferma umana: fermato qui.
  if (/whatsapp\.mjs/.test(text) && /\b(approve|approv\w*)\b/.test(text) && /\b(node|deno|bun|python[0-9.]?|import|require)\b/.test(text)) {
    return "l'approvazione WhatsApp si dà dal terminale, non da codice";
  }
  if (/\bnode\b[^\n]*\bwhatsapp\b(?!\.test)/.test(text)) return "l'approvazione WhatsApp si dà dal terminale, non da codice";
  // La modalità test (`YANO_TESTS=1`) apre i seam di approve: non si attiva dal bash di un agente.
  if (/\bYANO_TESTS\b/.test(text)) return "la modalità test di yano non si attiva dal bash degli agenti";
  if (/yano(\.mjs)?\s+(vault|server|approve|env|secrets?|import|celeris)\b|\.yano\/(\.env|secrets\/|secrets\.json|broker\/|tasks\/)/.test(text)) return "autorizzazioni, segreti e stato di yano non si toccano";
  return null;
}
