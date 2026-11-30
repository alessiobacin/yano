// Trasporto verso il server Paperclip: lo script del lettore va su stdin (`node -`), i frame tornano
// sullo stdout del canale SSH (già cifrato end-to-end). Qui i frame si contano, non si stampano.
import { readFileSync } from "node:fs";

const READER = new URL("./reader.mjs", import.meta.url);

/** Comando remoto: solo percorsi/opzioni, mai valori. */
export function remoteCommand({ paperclipHome, pgUrl, keyFile, remoteNode = "node" } = {}) {
  const parts = [remoteNode, "-"];
  if (paperclipHome) parts.push(`--home=${paperclipHome}`);
  if (keyFile) parts.push(`--key-file=${keyFile}`);
  if (pgUrl) parts.push(`--pg-url=${pgUrl}`);
  return parts.join(" ");
}

/** NDJSON riga per riga: un frame malformato ferma tutto (nessuna scrittura a valle). */
export function parseFrames(text = "") {
  const frames = [];
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let frame;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      throw Object.assign(new Error("frame non leggibile dalla sorgente Paperclip"), { code: "PC_BAD_FRAME" });
    }
    if (!frame || typeof frame.type !== "string") throw Object.assign(new Error("frame senza tipo"), { code: "PC_BAD_FRAME" });
    frames.push(frame);
  }
  return frames;
}

/**
 * La password di un URL di connessione non deve mai stare in argv (sul Mac, nel comando ssh o sul
 * server): si toglie qui, sul Mac, e viaggia solo sullo stdin già cifrato del canale.
 */
export function splitPgUrl(pgUrl) {
  if (!pgUrl) return { pgUrl: null, password: null };
  try {
    const u = new URL(pgUrl);
    if (!u.password) return { pgUrl, password: null };
    const password = decodeURIComponent(u.password);
    u.password = "";
    return { pgUrl: u.toString(), password };
  } catch {
    return { pgUrl, password: null }; // URL non valido: lo dirà psql, senza valori stampati da noi
  }
}

/** I frame diventano record canonici; un frame di errore blocca (uscita 2, niente scritto). */
export function collect(frames = []) {
  const data = { meta: null, secrets: [], mcp: [], assignments: [], warns: [] };
  for (const frame of frames) {
    if (frame.type === "meta") data.meta = frame;
    else if (frame.type === "secret") data.secrets.push(frame.record);
    else if (frame.type === "mcp") data.mcp.push(frame.record);
    else if (frame.type === "assignment") data.assignments.push(frame.record);
    // solo i campi che servono: mai copiare un frame intero (dentro potrebbe esserci un valore)
    else if (frame.type === "warn") data.warns.push({ code: frame.code, name: frame.name, message: frame.message });
    else if (frame.type === "error") throw Object.assign(new Error(String(frame.message ?? frame.code)), { code: frame.code ?? "PC_ERROR" });
  }
  return data;
}

/**
 * Apre la sessione (il segreto ssh sta in cassaforte, identità `admin`) e legge la sorgente.
 * Il canale si chiude sempre; nessun file scritto né sul Mac né sul remoto.
 */
export async function open({ secret, paperclipHome, pgUrl, keyFile, remoteNode, timeoutMs = 180000, openSession, loadSecret, vaultHome }) {
  // Le dipendenze vere si importano solo quando il comando gira davvero (i test iniettano le finte).
  const [appear, load, home] = openSession && loadSecret
    ? [openSession, loadSecret, vaultHome]
    : await (async () => {
        const [ssh, vault] = await Promise.all([import("../../broker/lib/broker/ssh.mjs"), import("../vault.mjs")]);
        return [ssh.openSession, (name) => vault.secret(name), vault.home];
      })();
  const stored = load(secret);
  if (!stored || stored.kind !== "ssh") throw Object.assign(new Error(`segreto ssh "${secret}" non in cassaforte (yano server add)`), { code: "SSH_SECRET_MISSING" });
  const node = remoteNode || "node";
  // lo stesso timeout vale per l'apertura del canale e per il comando (il lettore è una cosa sola)
  const session = await appear({ secret: stored, home, as: "admin", timeoutMs });
  try {
    const split = splitPgUrl(pgUrl);
    const command = remoteCommand({ paperclipHome, pgUrl: split.pgUrl, keyFile, remoteNode: node });
    // La password entra come prima riga dello script: lo stdin del canale è cifrato e il valore non
    // compare né nel comando ssh né nel figlio psql (che la eredita dall'ambiente).
    const script = readFileSync(READER, "utf8");
    const stdin = split.password ? `process.env.PGPASSWORD = ${JSON.stringify(split.password)};\n${script}` : script;
    const out = await session.run(command, { stdin }).catch((e) => {
      // timeout del canale: bloccante, niente scritto a valle
      if (e?.code === "TIMEOUT") throw Object.assign(new Error(`sorgente Paperclip troppo lenta (${e.message})`), { code: "PC_TIMEOUT" });
      throw e;
    });
    if (out.code !== 0 && /not found|No such file|Cannot find module|SyntaxError|\bERR_/.test(out.stderr ?? "")) {
      throw Object.assign(new Error("node remoto non utilizzabile: passa --remote-node"), { code: "PC_NO_NODE" });
    }
    const frames = parseFrames(out.stdout);
    const data = collect(frames);
    if (!data.meta) throw Object.assign(new Error("la sorgente non ha mandato il frame meta"), { code: "PC_BAD_FRAME" });
    data.meta.host = stored.host;
    data.meta.port = stored.port;
    return { read: async () => data };
  } finally {
    session.close();
  }
}

/** Prova di connessione degli MCP instradati: initialize sul broker, mai un valore. */
export async function handshake(timeoutMs = 20000) {
  const [vault, config, fsMod, path] = await Promise.all([
    import("../vault.mjs"),
    import("../config.mjs"),
    import("node:fs"),
    import("node:path"),
  ]);
  return {
    async handshake(name) {
      const tokensFile = path.join(vault.dir, "agent-tokens.json");
      const token = fsMod.existsSync(tokensFile) ? config.readJson(tokensFile).__host : null;
      if (!token) return { handshake: "not_run", error: "BROKER_DOWN" };
      const started = Date.now();
      try {
        const res = await fetch(`${vault.url()}/v1/mcp/${encodeURIComponent(name)}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "yano-import" } } }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = await res.json().catch(() => null);
        const ms = Date.now() - started;
        if (!res.ok || body?.error) return { handshake: "fail", error: String(body?.error?.code ?? `HTTP ${res.status}`), ms };
        return { handshake: "ok", ms };
      } catch (e) {
        const code = e?.name === "TimeoutError" ? "TIMEOUT" : "BROKER_DOWN";
        return { handshake: "fail", error: code, ms: Date.now() - started };
      }
    },
  };
}
