// Pagina di stato in sola lettura: solo Tailscale (o loopback esplicito) e solo con chiave.
// Nessun `<script>`, nessuna rotta di scrittura, nessun segreto: legge i file e li mostra.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { HOME, ROOT, readJson, writeJson } from "./config.mjs";
import { tailscaleAddress } from "./mcp.mjs";
import { collect, KIND_LABEL } from "./pending.mjs";
import { formatTokens } from "./usage.mjs";

export const PORT = Number(process.env.YANO_PAGE_PORT || 3100);
export const pageFile = (home = HOME) => path.join(home, "page.json");
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_KEYS = 20;

const pageHtml = fs.readFileSync(path.join(ROOT, "src", "statuspage", "page.html"), "utf8");
const pageCss = fs.readFileSync(path.join(ROOT, "src", "statuspage", "page.css"), "utf8");

const hash = (key) => createHash("sha256").update(String(key)).digest();

export const readPage = (home = HOME) => {
  const file = pageFile(home);
  if (!fs.existsSync(file)) return { version: 1, keys: [] };
  return { version: 1, keys: [], ...readJson(file) };
};

const writePage = (home, config) => {
  const file = pageFile(home);
  writeJson(file, config);
  fs.chmodSync(file, 0o600);
};

// Si conserva solo l'impronta: la chiave si vede una volta, quando la crei.
export function addKey(name, home = HOME) {
  if (!/^[a-z0-9-]{1,40}$/.test(name ?? "")) throw new Error("nome chiave: minuscole, numeri e trattini");
  const config = readPage(home);
  if (config.keys.some((k) => k.name === name)) throw new Error(`esiste già una chiave "${name}"`);
  if (config.keys.length >= MAX_KEYS) throw new Error(`massimo ${MAX_KEYS} chiavi: revocane una`);
  const key = `yano_page_${randomBytes(32).toString("base64url")}`;
  config.keys.push({ name, hash: hash(key).toString("hex"), createdAt: new Date().toISOString() });
  writePage(home, config);
  return key;
}

export function removeKey(name, home = HOME) {
  const config = readPage(home);
  if (!config.keys.some((k) => k.name === name)) throw new Error(`nessuna chiave "${name}"`);
  writePage(home, { ...config, keys: config.keys.filter((k) => k.name !== name) });
}

export const findKey = (keys, key) => {
  const wanted = hash(key);
  return keys.find((k) => {
    const known = Buffer.from(String(k.hash ?? ""), "hex");
    return known.length === wanted.length && timingSafeEqual(known, wanted);
  });
};

// Solo IPv4 Tailscale o loopback esplicito: mai 0.0.0.0, mai un indirizzo di LAN.
export function bindHost({ interfaces = os.networkInterfaces(), host } = {}) {
  if (host) {
    if (host !== "127.0.0.1" && host !== "::1") throw new Error(`host non ammesso: ${host} (solo Tailscale o 127.0.0.1)`);
    return host;
  }
  return tailscaleAddress(interfaces);
}

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const duration = (ms) => {
  if (ms == null) return "-";
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
};
const usageLine = (u) => `${formatTokens(u.input)} in / ${formatTokens(u.output)} out · ${u.inferences} chiamate`;

function waitingList(waiting) {
  if (!waiting.length) return `<p class="empty">niente in attesa</p>`;
  return `<ul class="waiting">${waiting.map((w) => `<li class="waiting ${esc(w.kind)}">
        <span class="kind">${esc(KIND_LABEL[w.kind] ?? w.kind)}</span>
        <span class="who">${esc(w.task ?? w.queue)}</span>
        <strong class="title">${esc(w.title)}</strong>
        <span class="where">${esc(w.project ?? "")}</span>
        <span class="why">${esc(w.why ?? "")}</span>
        <code>${esc(w.commands?.[0] ?? "")}</code>
      </li>`).join("")}</ul>`;
}

function queueSection(queue) {
  const blocked = queue.blocked ? `<p class="blocked">coda ferma: ${esc(queue.blocked.reason)}</p>` : "";
  if (!queue.items.length) return `${blocked}<p class="empty">coda vuota</p>`;
  return `${blocked}<ul class="queue">${queue.items.map((i) => `<li>
        <span class="who">${esc(i.id)}</span>
        <span class="status">${esc(i.status ?? "")}</span>
        <strong class="title">${esc(i.title)}</strong>
        <span class="where">${esc(i.project ?? "")}</span>
        <span class="why">${esc(i.reason ?? "")}</span>
      </li>`).join("")}</ul>`;
}

function taskSection(task) {
  const steps = task.steps.map((s) => `<li class="${esc(s.status)}"><span class="step">${esc(s.id)}</span> <span class="status">${esc(s.status)}</span>${s.round ? ` <span class="round">giro ${esc(s.round)}</span>` : ""}</li>`).join("");
  return `<article class="task ${esc(task.status)}">
      <header>
        <h3><span class="who">${esc(task.id)}</span> ${esc(task.title)}</h3>
        <p class="meta"><span class="status">${esc(task.status)}</span> · ${esc(task.team ?? "-")} · ${esc(task.project ?? "-")} · ${esc(duration(task.durationMs))}</p>
      </header>
      <p class="usage">${esc(usageLine(task.usage))}${task.manager?.calls ? ` · manager ${esc(task.manager.role ?? "")}: ${esc(task.manager.calls)} interventi` : ""}</p>
      <ul class="steps">${steps}</ul>
      ${task.waiting.length ? waitingList(task.waiting) : ""}
    </article>`;
}

export function render(data) {
  const fill = (html, marker, value) => html.replace(marker, () => value);
  let out = fill(pageHtml, "{{generated}}", esc(new Date(data.generatedAt).toLocaleString("it-IT")));
  out = fill(out, "{{waiting}}", waitingList(data.waiting));
  out = fill(out, "{{queue}}", queueSection(data.queue));
  out = fill(out, "{{tasks}}", data.tasks.length ? data.tasks.map(taskSection).join("") : `<p class="empty">nessun task</p>`);
  return fill(out, "{{totals}}", esc(`${data.totals.tasks} task · ${data.totals.running} in corso · ${data.totals.waiting} in attesa`) + " · " + esc(usageLine(data.totals.usage)));
}

const SECURITY = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'",
};

function handler({ home, sessions, log, open = false, collectData }) {
  return (req, res) => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { ...SECURITY, ...headers });
      res.end(body);
    };
    const fail = (status, error) => send(status, JSON.stringify({ error }), { "content-type": "application/json; charset=utf-8" });
    if (req.method !== "GET") return fail(405, "solo GET");
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    if (!["/", "/api/status", "/page.css"].includes(pathname)) return fail(404, "non trovato");
    if (!open) {
      const { keys } = readPage(home);
      const queried = url.searchParams.get("k");
      // La chiave esce dalla barra degli indirizzi: cookie di sessione, HttpOnly e SameSite=Strict.
      const find = (key) => findKey(keys, key);
      if (pathname === "/" && queried && find(queried)) {
        const now = Date.now();
        for (const [id, s] of sessions) if (s.until <= now) sessions.delete(id); // scadute: non crescono col tempo
        const session = randomBytes(32).toString("base64url");
        // La sessione si lega all'impronta della chiave che l'ha emessa: revocata quella, la sessione muore.
        sessions.set(hash(session).toString("hex"), { until: now + SESSION_MS, key: find(queried).hash });
        return send(303, "", { location: "/", "set-cookie": `yano_page=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200` });
      }
      const cookie = /(?:^|;\s*)yano_page=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
      const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
      const session = cookie ? hash(cookie).toString("hex") : null;
      const stored = session ? sessions.get(session) : null;
      // Scaduta o della chiave revocata: non vale e non resta.
      const sessionOk = stored && stored.until > Date.now() && keys.some((k) => k.hash === stored.key);
      if (session && !sessionOk) sessions.delete(session);
      const ok = sessionOk || (bearer && find(bearer));
      if (!ok) return fail(401, "chiave mancante o non valida");
    }
    if (pathname === "/page.css") return send(200, pageCss, { "content-type": "text/css; charset=utf-8" });
    const data = collectData(home);
    if (pathname === "/api/status") return send(200, JSON.stringify(data), { "content-type": "application/json; charset=utf-8" });
    log(`page: GET /`);
    return send(200, render(data), { "content-type": "text/html; charset=utf-8" });
  };
}

/** Apre la porta e torna il server già in ascolto (per `yano page serve` e per i test). */
export async function listenPage({ port = PORT, host = "127.0.0.1", home = HOME, log = console.log, open = false, data } = {}) {
  // Le sessioni vivono in memoria: un riavvio fa reinserire la chiave una volta.
  const sessions = new Map();
  const server = createServer(handler({ home, sessions, log, open, collectData: data ?? ((h) => collect({ home: h })) }));
  server.sessions = sessions; // per le prove: le sessioni scadute non devono accumularsi
  await new Promise((resolve, reject) => {
    const fail = (err) => reject(err);
    server.once("error", fail);
    server.listen(port, host, () => {
      server.off("error", fail);
      resolve();
    });
  });
  return server;
}

// Dati finti per la demo della QA visuale: nessun file, nessun segreto, nessun motore.
export function demoData() {
  const generatedAt = new Date().toISOString();
  const usage = (i, o, n) => ({ inferences: n, input: i, output: o, cacheRead: 0, cacheWrite: 0, maxContext: 60000, compactions: 0 });
  const waiting = [
    { kind: "approval", task: "t7", title: "migrazione del database", project: "gestionale", since: "2026-12-01T09:00:00.000Z", why: "rm -rf vecchio/ può perdere dati", commands: ["yano approve t7", "yano approve t7 --no"] },
    { kind: "credentials", task: "t9", title: "invio email di prova", project: "sito", since: "2026-12-01T10:30:00.000Z", why: "servono credenziali: SMTP_KEY", commands: ["yano env set SMTP_KEY"] },
    { kind: "question", task: "t8", title: "le note non si salvano", project: "app", since: "2026-12-02T08:15:00.000Z", why: "meglio SQLite o un file JSON?", commands: ['yano retry t8 "<risposta>"'] },
    { kind: "blocked", task: "t8", title: "le note non si salvano", project: "app", since: "2026-12-02T08:40:00.000Z", why: "merge rimandato: conflitto su note.mjs", commands: ['yano retry t8 "<indicazione>"'] },
    { kind: "review", task: "t6", title: "pagina di stato", project: "yano", since: "2026-12-02T11:00:00.000Z", why: null, commands: ["yano ok t6", 'yano no t6 "<cosa cambiare>"'] },
    { kind: "queue", task: null, queue: "q3", title: "restyling del sito", project: "sito", since: "2026-12-02T07:00:00.000Z", why: "aspetta te", commands: ["yano queue start q3"] },
  ];
  const tasks = [
    {
      id: "t8", title: "le note non si salvano", team: "dev", project: "app", status: "running", since: "2026-12-02T07:30:00.000Z",
      durationMs: 4 * 3600 * 1000,
      steps: [{ id: "plan", status: "done", round: 0 }, { id: "backend", status: "blocked", round: 1 }, { id: "frontend", status: "working", round: 1 }, { id: "review", status: "pending", round: 0 }],
      usage: usage(184000, 21000, 42), manager: { role: "cto", calls: 3 },
      waiting: waiting.filter((w) => w.task === "t8"),
    },
    {
      id: "t6", title: "pagina di stato", team: "dev", project: "yano", status: "review_pending", since: "2026-12-01T14:00:00.000Z",
      durationMs: 26 * 3600 * 1000,
      steps: [{ id: "plan", status: "done", round: 0 }, { id: "backend", status: "done", round: 2 }, { id: "security", status: "done", round: 1 }],
      usage: usage(920000, 74000, 155), manager: { role: "cto", calls: 11 },
      waiting: waiting.filter((w) => w.task === "t6"),
    },
    {
      id: "t9", title: "invio email di prova", team: "ops", project: "sito", status: "running", since: "2026-12-02T10:00:00.000Z",
      durationMs: 40 * 60 * 1000,
      steps: [{ id: "work", status: "blocked", round: 0 }],
      usage: usage(12000, 900, 4), manager: { role: "ops-lead", calls: 1 },
      waiting: waiting.filter((w) => w.task === "t9"),
    },
  ];
  const queue = {
    max: 2,
    blocked: { at: "2026-12-02T06:00:00.000Z", reason: "docker non risponde" },
    items: [
      { id: "q3", title: "restyling del sito", status: "waiting_user", reason: "aspetta te", project: "sito" },
      { id: "q4", title: "backup settimanale", status: "queued", reason: null, project: "ops" },
      { id: "q5", title: "pulizia log", status: "running", reason: null, project: "yano" },
    ],
  };
  return {
    version: 1,
    generatedAt,
    tasks,
    queue,
    waiting,
    totals: { tasks: tasks.length, running: 2, waiting: waiting.length, usage: usage(1116000, 95900, 201), skipped: 0 },
  };
}

// Nel motore: si apre solo con almeno una chiave e un indirizzo Tailscale (o loopback esplicito).
export function startPage({ log = console.log, port = PORT, host, home = HOME, address = tailscaleAddress, everyMs = 15_000 } = {}) {
  let server = null;
  let bound = "";
  const check = () => {
    const wanted = readPage(home).keys.length ? (host ?? address()) : undefined;
    if (wanted === bound || (!wanted && !server)) return;
    server?.close();
    server = null;
    bound = "";
    if (!wanted) return log("page: chiusa (nessuna chiave o Tailscale assente)");
    listenPage({ port, host: wanted, home, log })
      .then((s) => {
        s.on("error", (err) => {
          log(`page: ${err.message}`);
          if (server === s) (server = null), (bound = "");
        });
        log(`page: in ascolto su http://${wanted}:${port}/`);
        server = s;
        bound = wanted;
      })
      .catch((err) => log(`page: ${err.message}`));
  };
  check();
  const timer = setInterval(check, everyMs);
  return { stop: () => (clearInterval(timer), server?.close()) };
}
