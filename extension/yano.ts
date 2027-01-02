// Unica estensione pi-bolt di yano: orchestratore e membri dei team.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default async function (pi: ExtensionAPI) {
  const me = process.env.YANO_AGENT;
  if (!me) return;
  const { connect, request, T } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "bus.mjs")).href);
  const { askAdvisor, dossier, adviceText } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "advisor.mjs")).href);
  const { emptyUsage, addUsage } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "usage.mjs")).href);
  const { compactionSummary, worktreeFiles } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "summary.mjs")).href);
  const procs = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "procs.mjs")).href);
  const { createToolGuard, timeoutText, wasteReason } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "toolguard.mjs")).href);
  const { cacheSessionId, mustForceCompaction, compactTokens } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "context.mjs")).href);
  const { shorten, saveFull, failedOf } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "toolout.mjs")).href);
  const { createReadGuard, shortenGrep } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "readguard.mjs")).href);
  const readGuard = createReadGuard();
  const readNotes = new Map<string, string>();
  const mcptools = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "mcptools.mjs")).href);
  const mcpPolicy = (() => { try { return process.env.YANO_MCP_POLICY ? JSON.parse(process.env.YANO_MCP_POLICY) : null; } catch { return null; } })();
  const mcpStarted = new Map<string, number>();
  const mcpDenied = new Set<string>();
  const memoryApi = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "memory.mjs")).href);
  // llmProxy ritrova la cache dei prompt solo con una sessione stabile: quella del passo pi.
  // Una volta per richiesta; i tentativi successivi riusano gli stessi header.
  pi.on("before_provider_headers", async (event: any, context: any) => {
    const id = cacheSessionId(context?.sessionManager?.getSessionId());
    if (id) event.headers["x-opencode-session"] = id;
  });
  let ctx: any;
  const owner = process.env.YANO_OWNER || "l'utente";
  let consulting = false;

  const mcpServers: Record<string, any> = JSON.parse(process.env.YANO_MCP || "{}");
  for (const [name, config] of Object.entries(mcpServers)) {
    pi.registerMcpServer(name, config as any);
  }
  // "classic" = schemi nel prompt: nessun risparmio da contare.
  const mcpMode = Object.values(mcpServers).every((c: any) => c.exposure === "direct") && Object.keys(mcpServers).length ? "classic" : "progressive";
  let apiTokens = 0;
  let sessionRecorded = false;

  let client: any;
  let current: { id: string; taskId: string; reminders: number } | null = null;
  // Consumo dell'incarico corrente: lo contano gli eventi di pi, non la memoria dell'agente.
  let usage: any = emptyUsage();
  // Brief e stato del passo, dall'ultimo incarico: sono la materia del riepilogo di compattazione.
  // Restano su disco: dopo un riavvio la sessione è la stessa e il riepilogo deve saperlo ancora.
  let brief = "";
  let stepContext: any = {};
  const contextFile = path.join(process.env.YANO_HOME || path.join(os.homedir(), ".yano"), "run", `${me}.context.json`);
  const rememberBrief = () => {
    try {
      fs.mkdirSync(path.dirname(contextFile), { recursive: true });
      fs.writeFileSync(contextFile, JSON.stringify({ brief: brief.slice(0, 8000), context: stepContext }));
    } catch { /* un riepilogo più povero non deve fermare l'agente */ }
  };
  const recallBrief = () => {
    try {
      const saved = JSON.parse(fs.readFileSync(contextFile, "utf8"));
      brief = saved.brief ?? "";
      stepContext = saved.context ?? {};
    } catch { /* primo incarico: non c'è ancora niente */ }
  };

  // Battito: il motore capisce da qui se l'agente lavora o è fermo, e dove si è fermato.
  const state: { at: number; busy: boolean; tool: string; error: string; toolSince: number; toolName: string; toolCallId: string; usage?: any; ctx?: number; model?: string } = { at: Date.now(), busy: false, tool: "", error: "", toolSince: 0, toolName: "", toolCallId: "" };
  let lastBeat = 0;
  const beat = (patch: Partial<typeof state> = {}, force = false) => {
    Object.assign(state, patch, { at: Date.now() });
    if (!client?.connected || (!force && state.at - lastBeat < 10_000)) return;
    lastBeat = state.at;
    client.send(T.activity(me), state, { retain: true }).catch(() => {});
  };
  pi.on("agent_start", async () => beat({ busy: true, error: "" }, true));
  pi.on("agent_settled", async () => beat({ busy: false }, true));
  pi.on("message_update", async () => beat());

  // Un comando appeso non deve fermare l'incarico: tetto di tempo e chiusura di tutto l'albero.
  const toolguard = createToolGuard({ limitMs: procs.toolTimeoutMs(), kill: () => procs.killTree(process.pid).catch(() => {}) });
  const toolState = () => {
    const c = toolguard.current();
    return { toolSince: c?.since ?? 0, toolName: c?.name ?? "", toolCallId: c?.callId ?? "" };
  };
  // A passo finito non deve restare niente in esecuzione: comando in corso compreso.
  const reapNow = (reason: string) => {
    if (!toolguard.reap(reason)) procs.killTree(process.pid).catch(() => {});
    beat(toolState(), true);
  };
  // pi conta i timeout in secondi e non ne ha uno: senza tetto il comando attende per sempre.
  pi.on("tool_call", async (event: any) => {
    if (event.toolName === "read" && process.env.YANO_READGUARD !== "off") {
      const r = readGuard.beforeRead(event.input ?? {});
      if (r.block) return { block: true, reason: r.reason };
      if (r.note && event.toolCallId) readNotes.set(event.toolCallId, r.note);
      return;
    }
    if (event.toolName !== "bash") return;
    const waste = wasteReason(event.input?.command);
    if (waste) return { block: true, reason: waste };
    event.input.timeout = toolguard.cap(event.input?.timeout, event.input?.command);
  });
  // Ciò che l'agente fa durante l'incarico: finisce nel diario del progetto.
  const used: { tools: Record<string, number>; actions: string[]; errors: string[] } = { tools: {}, actions: [], errors: [] };
  const resetUsed = () => ((used.tools = {}), (used.actions = []), (used.errors = []));
  const keep = (list: string[], value: string, max: number) => void (list.push(value), list.length > max && list.shift());
  pi.on("tool_execution_start", async (event: any) => {
    const args = event.args ?? {};
    if (event.toolName !== "yano_submit") {
      used.tools[event.toolName] = (used.tools[event.toolName] ?? 0) + 1;
      const what = args.command ? `${args.server ? `[${args.server}] ` : ""}${args.command}` : ["write", "edit"].includes(event.toolName) ? `${event.toolName} ${args.path ?? ""}` : "";
      if (what) keep(used.actions, String(what).slice(0, 300), 60);
    }
    toolguard.start(event.toolCallId, event.toolName, args.command);
    beat({ tool: `${event.toolName} ${JSON.stringify(args).slice(0, 160)}`, ...toolState() }, true);
  });
  pi.on("tool_execution_update", async () => beat());
  pi.on("tool_execution_end", async (event: any) => {
    if (event.isError) {
      const said = (event.result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ");
      keep(used.errors, `${event.toolName}: ${said.slice(-250)}`, 15);
    }
    toolguard.end(event.toolCallId);
    beat(toolState(), true);
  });

  // Le immagini dentro il risultato di uno strumento non arrivano al modello: si allegano in un messaggio.
  pi.on("tool_result", async (event: any) => {
    if (String(event.toolName).startsWith("mcp__")) {
      // Metrica (solo misure) e tetto sul risultato. Le chiamate fatte da uno script codemode ricevono il risultato intero.
      const started = mcpStarted.get(event.toolCallId);
      mcpStarted.delete(event.toolCallId);
      const denied = mcpDenied.delete(event.toolCallId);
      const via = event.parentToolCallId ? "code" : "direct";
      if (!denied && client?.connected) {
        const record = mcptools.usageRecord({ agent: me, toolName: event.toolName, ms: started ? Date.now() - started : 0, content: event.content, isError: event.isError, via });
        call({ op: "mcpUsage", record }).catch(() => {});
      }
      if (!event.parentToolCallId) {
        const out = (event.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
        const capped = mcptools.capResult(out, { max: mcptools.maxOutput(), save: (full: string) => saveFull(full, { toolCallId: event.toolCallId })?.file ?? null });
        if (capped !== null) return { content: [...(event.content ?? []).filter((c: any) => c.type !== "text"), { type: "text" as const, text: capped }] };
      }
    }
    if (toolguard.shouldTell(event.toolCallId)) {
      // Il comando è stato chiuso da noi: l'agente deve sapere perché e cosa fare.
      const d = toolguard.detail(event.toolCallId) ?? { limitMs: toolguard.limitMs, command: "" };
      return { content: [...(event.content ?? []), { type: "text" as const, text: timeoutText(d.limitMs, d.command) }], isError: true };
    }
    if (event.toolName === "read" && readNotes.has(event.toolCallId)) {
      const note = readNotes.get(event.toolCallId)!;
      readNotes.delete(event.toolCallId);
      return { content: [...(event.content ?? []), { type: "text" as const, text: note }] };
    }
    if ((event.toolName === "grep" || event.toolName === "find") && process.env.YANO_READGUARD !== "off") {
      const out = (event.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
      const short = shortenGrep(out);
      if (short !== null) return { content: [{ type: "text" as const, text: short }] };
    }
    if (event.toolName === "bash") {
      // Un comando lungo non deve mangiarsi il contesto: il modello legge poco, l'integrale sta su file.
      const out = (event.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
      const failed = failedOf(event.isError, event.details?.exitCode);
      if (shorten(out, { failed }) !== null) {
        const saved = saveFull(out, { toolCallId: event.toolCallId });
        return { content: [{ type: "text" as const, text: shorten(out, { failed, file: saved?.file ?? null }) }] };
      }
    }
    const images = (event.content ?? []).filter((c: any) => c.type === "image");
    if (!images.length) return;
    pi.sendUserMessage([{ type: "text", text: `Immagine da ${event.input?.path ?? event.toolName}, allegata qui:` }, ...images], { deliverAs: "steer" });
  });

  // Compattazione: il riepilogo lo costruisce yano dai fatti (brief, stato del motore, git), senza
  // un'altra inferenza. Perdita dichiarata: la narrazione della conversazione precedente.
  pi.on("session_before_compact", async (event: any) => {
    const prep = event.preparation ?? {};
    // Senza incarico (l'orchestratore): niente inferenza. Il riepilogo di pi falliva ("generation hit the token cap")
    // e il contesto arrivava a 884k token. Si tiene il riepilogo precedente (tagliato) e si rimanda allo stato vero.
    if (!brief) {
      const old = String(prep.previousSummary ?? "").slice(0, 6000);
      const summary = (old ? old + "\n\n" : "") + "## Compattazione automatica\nLa cronologia più vecchia è stata scartata senza riassumerla. Lo stato vero si rilegge con yano_health, la coda con yano queue e i task con yano_status.";
      return { compaction: { summary, firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, details: { auto: true } } };
    }
    const summary = compactionSummary({ title: stepContext.title ?? "", brief, context: stepContext, dirtyFiles: worktreeFiles(process.cwd()), actions: used.actions, previous: prep.previousSummary ?? "" });
    return { compaction: { summary, firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, details: { step: stepContext.step ?? null, round: stepContext.round ?? null } } };
  });
  // Rete di sicurezza: l'orchestratore era a 884k token con la soglia a 80k e pi non compattava.
  // Se il contesto supera di un quarto la soglia, compatta l'estensione; l'esito va in ~/.yano/compaction.log.
  let lastForced = 0;
  const forceCompaction = (_event: any, context: any) => {
    const note = (m: string) => { try { fs.appendFileSync(path.join(process.env.YANO_HOME ?? path.join(os.homedir(), ".yano"), "compaction.log"), `${new Date().toISOString()} ${me} ${m}\n`); } catch {} };
    try {
      const tokens = context?.getContextUsage?.()?.tokens;
      // Soglia dal file attivo: ruolo e team arrivano dall'ambiente, il giro dal passo in corso.
      const selector: any = {};
      if (process.env.YANO_ROLE) selector.role = process.env.YANO_ROLE;
      if (process.env.YANO_TEAM) selector.team = process.env.YANO_TEAM;
      if (Number.isInteger(stepContext?.round)) selector.round = stepContext.round;
      let threshold: number;
      try {
        threshold = compactTokens(undefined, selector);
      } catch (err: any) {
        // Ruolo/team malformati nell'ambiente non devono spegnere la rete di sicurezza in silenzio.
        note(`soglia non calcolata (${err?.message ?? err}): uso la configurazione senza selettore`);
        threshold = compactTokens(undefined, {});
      }
      if (!mustForceCompaction({ tokens, threshold, last: lastForced })) return;
      lastForced = Date.now();
      note(`contesto a ${tokens} token: compattazione forzata`);
      context.compact({ onComplete: () => note("compattazione riuscita"), onError: (e: any) => note(`compattazione fallita: ${e?.message ?? e}`) });
    } catch (err: any) {
      note(`errore rete di sicurezza: ${err?.message ?? err}`);
    }
  };
  pi.on("turn_end", async (event: any, context: any) => forceCompaction(event, context));
  pi.on("agent_settled", async (event: any, context: any) => forceCompaction(event, context));
  // Anche a sessione ripresa: un orchestratore fermo non fa turni e il contesto resterebbe enorme.
  pi.on("session_start", async (event: any, context: any) => { setTimeout(() => forceCompaction(event, context), 5000); });
  pi.on("session_compact", async () => { usage = addUsage(usage, { compactions: 1 }); readGuard.reset(); });
  const seen = new Set<string>();
  // Ultimo testo dell'orchestratore: se è una domanda e l'utente non c'è, parte l'avviso.
  let spoken = "";
  // Modelli che hanno risposto davvero durante l'incarico corrente.
  const served = new Set<string>();
  pi.on("message_end", async (event: any) => {
    const m = event.message;
    if (m?.role === "assistant" && (m.responseModel || m.model)) served.add(m.responseModel || m.model);
    // Una inferenza per risposta, con i token che il provider dichiara (cache compresa).
    if (m?.role === "assistant" && m.usage) usage = addUsage(usage, { ...m.usage, inferences: 1 });
    if (m?.role === "assistant") {
      const said = (Array.isArray(m.content) ? m.content : []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
      if (said) spoken = said;
    }
    // Consumo e contesto attuale nel battito: il controllo dei consumi (src/consumption.mjs) li legge da qui.
    const ctxNow = m?.usage ? (m.usage.totalTokens || (m.usage.input ?? 0) + (m.usage.output ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0)) : 0;
    if (m?.role === "assistant") beat({ error: m.errorMessage ? String(m.errorMessage).slice(0, 300) : "", usage, ctx: ctxNow, model: m.responseModel || m.model || "" }, !!m.errorMessage);
  });
  // Il risultato di uno strumento entra nel contesto: all'orchestratore se ne dà al massimo ORCH_RESULT_CHARS caratteri
  // (una risposta enorme riempiva 70k token in un passo e faceva compattare a ogni avviso).
  const ORCH_RESULT_CHARS = Number(process.env.YANO_ORCH_RESULT_CHARS ?? 12000);
  const clip = (s: string) => (me === "orchestrator" && s.length > ORCH_RESULT_CHARS ? `${s.slice(0, ORCH_RESULT_CHARS)}\n… (troncato: ${s.length - ORCH_RESULT_CHARS} caratteri in più; chiedi un dettaglio più stretto)` : s);
  const text = (v: unknown) => ({ content: [{ type: "text" as const, text: clip(typeof v === "string" ? v : JSON.stringify(v, null, 2)) }], details: {} });
  const call = async (msg: object) => {
    // Una consegna fa girare le prove prima della risposta: con 3 minuti l'agente andava in timeout e ritentava a vuoto.
    const r: any = await request(client, msg, ["create", "submit"].includes((msg as any).op) ? 900_000 : (msg as any).op === "browser" ? 600_000 : 180_000);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  const say = (content: string) => pi.sendUserMessage(content, { deliverAs: "followUp" });

  // Consulenza dell'advisor: il motore decide se è concessa; il codice lo corregge sempre questo agente.
  async function consult(assignmentId: string, reason: string, question = ""): Promise<{ advice?: string; why?: string }> {
    if (consulting) return { why: "consulenza già in corso" };
    consulting = true;
    const pulse = setInterval(() => beat({ busy: true, tool: "advisor in consultazione" }, true), 10_000);
    try {
      const taskId = me!.split(".")[0];
      const role = me!.split(".")[1];
      const grant: any = await call({ op: "consult", taskId, role, assignmentId, reason });
      if (!grant.allowed) return { why: grant.why };
      beat({ busy: true, tool: "advisor in consultazione" }, true);
      const done = (result: object) => call({ op: "consulted", taskId, consultId: grant.consultId, ...result });
      try {
        const material = dossier({ brief: grant.brief, reason: state.error ? `${reason}. Ultimo errore: ${state.error}` : reason, entries: ctx?.sessionManager.getBranch() ?? [], cwd: process.cwd(), question });
        const r = await askAdvisor({ model: grant.model, ...material, agentDir: process.env.PI_CODING_AGENT_DIR });
        // Se nel frattempo l'incarico è stato consegnato, il consiglio non serve più e non conta come aiuto.
        const used = current?.id === assignmentId;
        await done({ ok: true, used, model: r.served, usage: r.usage, advice: r.advice });
        return used ? { advice: adviceText(r.advice) } : { why: "incarico già consegnato" };
      } catch (err: any) {
        await done({ ok: false, error: String(err.message).slice(0, 500) });
        return { why: err.message };
      }
    } catch (err: any) {
      return { why: err.message };
    } finally {
      clearInterval(pulse);
      consulting = false;
      beat({ busy: !(ctx?.isIdle?.() ?? true) }, true);
    }
  }

  pi.on("session_start", async (_event: any, context: any) => {
    ctx = context;
    recallBrief();
    if (client) return;
    // clean: false: gli avvisi spediti durante un riavvio non si perdono.
    client = connect({ clientId: `yano-${me}`, clean: false, will: { topic: T.presence(me), payload: JSON.stringify({ online: false }), qos: 1, retain: true } });
    client.on("connect", async () => {
      // Un processo breve (o un riavvio) può chiudere il collegamento mentre si pubblica:
      // senza catch l'errore non gestito ammazza l'agente.
      try {
        await client.subscribeAsync(T.inbox(me), { qos: 1 });
        await client.send(T.presence(me), { online: true }, { retain: true });
      } catch { /* si ricollegherà */ }
      beat({}, true);
      // Una riga per sessione: quali cataloghi l'agente ha a disposizione senza averli nel prompt (stima del risparmio).
      const servers = mcpMode === "classic" ? [] : Object.keys(mcpServers);
      if (!sessionRecorded && (servers.length || apiTokens)) {
        sessionRecorded = true;
        call({ op: "mcpUsage", record: { via: "session", servers, apiTokens } }).catch(() => {});
      }
    });
    client.on("message", (topic: string, payload: Buffer) => {
      if (topic !== T.inbox(me)) return;
      const m = JSON.parse(payload.toString());
      // Un richiamo per un incarico mai ricevuto vale come consegna dell'incarico.
      if (m.type === "advise" && seen.has(m.assignmentId)) {
        if (m.brief) brief = m.brief;
        if (m.context) stepContext = m.context;
        if (m.brief || m.context) rememberBrief();
        consult(m.assignmentId, m.reason).then((r) => {
          if (current?.id !== m.assignmentId) return;
          if (r.advice) pi.sendUserMessage(r.advice, { deliverAs: "steer" });
          else if (m.fallback) say(m.fallback);
        });
      } else if (m.type === "nudge" && seen.has(m.assignmentId)) {
        if (current?.id === m.assignmentId) current.reminders = 0;
        if (m.brief) brief = m.brief;
        if (m.context) stepContext = m.context;
        if (m.brief || m.context) rememberBrief();
        say(m.text);
      } else if (["assign", "nudge", "advise"].includes(m.type) && !seen.has(m.assignmentId)) {
        seen.add(m.assignmentId);
        served.clear();
        resetUsed();
        readGuard.reset();
        // Avanzi del passo precedente: a incarico nuovo non deve girare niente.
        reapNow("nuovo incarico");
        // Contatori a zero solo per un incarico nuovo: i giri di correzione sommano.
        usage = emptyUsage();
        current = { id: m.assignmentId, taskId: m.taskId, reminders: 0 };
        brief = m.type === "assign" ? m.text : m.brief ?? "";
        stepContext = m.context ?? {};
        rememberBrief();
        const given = brief;
        // Dopo una seconda bocciatura prima si ascolta l'advisor, poi si lavora.
        if (m.advise) consult(m.assignmentId, m.advise).then((r) => current?.id === m.assignmentId && say(r.advice ? `${given}\n\n${r.advice}` : given));
        else say(given);
      } else if (m.type === "progress_request" && current?.id === m.assignmentId) {
        say(m.text);
      } else if (m.type === "hurry" && current?.id === m.assignmentId) {
        say(m.text);
      } else if (m.type === "cancel" && current?.id === m.assignmentId) {
        current = null;
        reapNow(`incarico ${m.assignmentId} annullato`);
        say(`L'incarico ${m.assignmentId} è annullato: fermati.`);
      } else if (m.type === "unstick") {
        // Un messaggio in ritardo non deve uccidere un comando nuovo: conta il toolCallId.
        if (!toolguard.killNow(m.toolCallId, "unstick")) return;
        beat(toolState(), true);
        say(m.text ?? "Il comando è appeso: è stato interrotto. Rilancialo a pezzi, con un timeout esplicito, o in background.");
      } else if (m.type === "reap") {
        reapNow(m.reason ?? "fine passo");
      } else if (m.type === "recurring") {
        say(`[richiesta ricorrente ${m.id}, già approvata da ${owner}] ${m.text}\nEseguila ora, senza intervista e senza chiedere conferme.`);
      } else if (m.type === "telegram") {
        say(`[${owner} via Telegram] ${m.text}\nÈ lui, vale come se scrivesse qui. La tua risposta gli arriva sul telefono: breve e comprensibile da sola.`);
      } else if (m.type === "external") {
        say(`[richiesta via MCP dal client "${m.from}"] ${m.text}\nChi scrive legge solo le tue risposte: intervista se serve. Push, deploy, spese, invii e azioni distruttive li approva solo ${owner} di persona.`);
      } else if (m.type === "notify" && m.event === "service_down") {
        say(`[avviso yano] servizio guasto: ${m.reason}\nControlla con yano_health e sistema ciò che puoi. Avvisa ${owner} solo se non riesci.`);
      } else if (m.type === "notify" && m.event === "queue_idle") {
        say(`[avviso yano] il motore è fermo: aspettano te ${(m.queueIds ?? []).join(", ")}.\nLeggi yano_queue list e riferisci a ${owner} cosa aspetta e perché, con il comando: ${m.command}. Non rilasciare né togliere voci tu: lo decide lui.`);
      } else if (m.type === "notify" && m.event === "queue_stopped") {
        say(`[avviso yano] la voce ${m.queueId} "${m.title}" non parte: ${m.reason}\nLeggi yano_queue list e spiega a ${owner} cosa serve per farla ripartire. Non togliere la voce di tua iniziativa.`);
      } else if (m.type === "notify" && m.event === "supervision") {
        say(`[situazione yano, ogni ora] anomalie che durano e che il motore non sa riparare da solo: ${m.reason}\nPer ognuna: yano_status e yano_retry con indicazioni nuove; interpella ${owner} solo se serve una decisione sua. NON creare task per cause di infrastruttura (permessi, container, immagini, copie duplicate): le ripara il motore, e un task in più è un doppione.`);
      } else if (m.type === "notify" && m.event === "queue_resumed") {
        say(`[avviso yano] la voce ${m.queueId} "${m.title}" è ripartita (${m.status}).`);
      } else if (m.type === "notify" && m.event === "whatsapp_limit") {
        // Solo presentazione: l'orchestratore non approva e non invia (contratto t71, I bis).
        say(`[avviso yano] WhatsApp ${m.project}: tetto di ${m.dailyCap} messaggi al giorno raggiunto, ${m.queued} in coda. I messaggi restano in coda e ripartono domani. Riferisci a ${owner} che per volumi più alti serve il canale ufficiale, e dagli il comando esatto da lanciare: ${m.command}. Non approvare e non inviare tu: lo fa lui dal terminale.`);
      } else if (m.type === "notify") {
        const todo = m.event === "task_done"
          ? "Leggi yano_status e riferisci a " + owner + " il risultato in poche righe, con il percorso del diario, senza fare domande."
          : m.event === "slow"
          ? "Controlla con yano_status. Se sta avanzando non fare nulla; se gira a vuoto, annullalo o dai indicazioni."
          : m.event === "task_stuck"
          ? "Sbloccalo tu ora, senza chiedere a " + owner + ": yano_status per capire; se il lavoro è quasi chiuso yano_extend (motivata) e poi riprendi; se è troppo grande o gira in cerchio dividilo in task più piccoli con yano_create_task (replaces = id dell'originale, tutti i pezzi subito) e chiudi l'originale; altrimenti yano_retry con indicazioni precise. A " + owner + " solo per azioni distruttive su database o dati."
          : m.event === "split"
          ? "Il capo ha deciso di dividere: crea con yano_create_task i task più piccoli indicati nel motivo (uno per voce, stesso progetto, tutti subito, ognuno con replaces = id dell'originale), poi chiudi l'originale con yano_close. Non chiedere a " + owner + "."
          : m.event === "followups"
          ? "Il capo ha chiuso il passo con difetti residui: crea un task di seguito per i difetti elencati in yano_status (followups), in coda dopo il merge. Non bloccare il task."
          : m.event === "still_blocked"
          ? "È ancora fermo: leggi yano_status, capisci perché e sbloccalo ora con yano_retry e indicazioni nuove. Se serve una sua decisione, chiedigliela."
          : "Occupatene tu (yano_status, controlli da shell, yano_retry con indicazioni). Interpella " + owner + " solo se serve davvero una sua decisione.";
        const extra = `${m.diary && m.event === "task_done" ? `\nDiario: ${m.diary}` : ""}${m.pending ? `\nIn attesa di autorizzazione: ${m.pending}\nChiedi a chi ha richiesto il lavoro (spiegando cosa si perderebbe) e registra la sua risposta con yano_approve (con il numero della richiesta). Non decidere tu.` : ""}`;
        say(`[avviso yano] task ${m.taskId} "${m.title}": ${m.event}${m.step ? ` (${m.step})` : ""}${m.reason ? `. ${m.reason}` : ""}\n${todo}${extra}`);
      }
    });
  });

  pi.on("session_shutdown", async () => {
    // L'agente si chiude: quello che ha lasciato aperto non deve restare vivo.
    reapNow("agente chiuso");
    if (!client) return;
    await client.send(T.presence(me), { online: false }, { retain: true }).catch(() => {});
    await client.endAsync();
    client = undefined;
  });

  if (me === "orchestrator") {
    const tell = (msg: object) => client?.connected && call(msg).catch(() => {});
    // Tetto di turni per richiesta: senza questo il modello continua a chiamare yano_status/yano_health a vuoto.
    let runTurns = 0;
    const maxTurns = Number(process.env.YANO_ORCH_TURNS) > 0 ? Number(process.env.YANO_ORCH_TURNS) : 6;
    pi.on("agent_start", async () => { spoken = ""; runTurns = 0; });
    pi.on("turn_end", async (_event: any, context: any) => {
      if (++runTurns <= maxTurns) return;
      try { fs.appendFileSync(path.join(process.env.YANO_HOME ?? path.join(os.homedir(), ".yano"), "compaction.log"), `${new Date().toISOString()} orchestrator fermato dopo ${runTurns} turni in una richiesta\n`); } catch {}
      runTurns = 0;
      try { context.abort(); } catch {}
    });
    pi.on("agent_settled", async () => {
      if (spoken) tell({ op: "said", text: spoken });
      spoken = "";
    });
    pi.on("input", async (event: any) => {
      if (event.source === "interactive") tell({ op: "answered" });
      return { action: "continue" };
    });
    const tool = (name: string, description: string, parameters: any, run: (p: any) => Promise<unknown>) =>
      pi.registerTool({ name, label: name, description, parameters, execute: async (_id, p) => text(await run(p)) });
    tool("yano_teams", "Elenca i team disponibili e la loro competenza", Type.Object({}), () => call({ op: "teams" }));
    tool("yano_create_task", "Crea un task per un team (worktree e agenti in Herdr). Solo dopo l'intervista e l'ok esplicito di chi chiede: poi il lavoro va avanti da solo fino al merge", Type.Object({ project: Type.Optional(Type.String({ description: "percorso assoluto del repository git; si può omettere se il team ha projectRequired false" })), playbook: Type.Optional(Type.String({ description: "flusso di lavoro del team (vedi yano_teams), se ne ha più di uno" })), development: Type.Optional(Type.String({ description: "corsia: veloce | medio | approfondito (vedi il prompt: la scegli tu in base a dimensione e rischio)" })), title: Type.String(), description: Type.String({ description: "il brief completo concordato" }), team: Type.String(), images: Type.Optional(Type.Array(Type.String({ description: "percorsi assoluti di immagini dell'utente (mockup, screenshot del difetto) che il team deve guardare" }))), credentials: Type.Optional(Type.Array(Type.String({ description: "nomi delle credenziali che il task richiede (server della cassaforte o variabili d'ambiente). Mai valori: se manca qualcosa il task non nasce e il messaggio dice il comando da lanciare" }))), replaces: Type.Optional(Type.String({ description: "quando dividi un task in pezzi: id del task originale (t129). La voce di coda da cui veniva resta in corso finché i pezzi non finiscono, e chi la aspettava non si ferma" })),
        design: Type.Optional(Type.Object({ library: Type.Optional(Type.Union([Type.String({ description: "la libreria scelta, es. shadcn" }), Type.Null()], { description: "null o omesso: nessuna libreria imposta" })), style: Type.Optional(Type.String({ description: "yano (decide yano) | own (design mio o già nel progetto) | brand (marchio) | reference (sito dato)" })), brand: Type.Optional(Type.String({ description: "obbligatorio con style brand: un marchio di yano design list" })), url: Type.Optional(Type.String({ description: "obbligatorio con style reference: indirizzo https pubblico" })) })) }), (p) => call({ op: "create", ...p, overflow: "queue" }));
    tool("yano_choice", "Chiede una scelta all'utente con il selettore del terminale; se non c'è, restituisce chosen null e la domanda si fa con i numeri", Type.Object({ question: Type.String(), options: Type.Array(Type.String({ description: "opzioni in ordine: la prima è la proposta" })) }), async (p) => {
      if (!ctx?.hasUI || typeof ctx.ui?.select !== "function") return { chosen: null, why: "nessun selettore" };
      const chosen = await ctx.ui.select(p.question, p.options);
      return { chosen: chosen ?? null };
    });
    tool("yano_health", "Controlla davvero tutti i servizi: herdr, mqtt, llmproxy, modello, MCP, CLI, skill", Type.Object({}), () => call({ op: "health" }));
    tool("yano_status", "Stato di tutti i task, o dettaglio di uno", Type.Object({ taskId: Type.Optional(Type.String()) }), (p) => call({ op: "status", ...p, ...(me === "orchestrator" && !p.taskId ? { compact: true } : {}) }));
    tool("yano_queue", "La coda dei task: cosa è in corso, cosa aspetta e perché (list). `add` quando l'utente chiede di metterlo in coda o quando c'è già un task in corso sullo stesso progetto. `start` e `remove` solo su richiesta esplicita dell'utente, mai di tua iniziativa", Type.Object({ action: Type.String({ description: "list | add | start | remove" }), id: Type.Optional(Type.String({ description: "id della voce (q3): obbligatorio per start e remove" })), project: Type.Optional(Type.String({ description: "add: percorso assoluto del progetto" })), title: Type.Optional(Type.String({ description: "add: titolo breve" })), description: Type.Optional(Type.String({ description: "add: il brief completo concordato" })), team: Type.Optional(Type.String({ description: "add: team scelto" })), playbook: Type.Optional(Type.String({ description: "add: playbook del team, se ne ha più di uno" })), development: Type.Optional(Type.String({ description: "add: corsia: veloce | medio | approfondito (vedi il prompt: la scegli tu in base a dimensione e rischio)" })), after: Type.Optional(Type.Array(Type.String({ description: "add: id di voci da attendere" }))), needsUser: Type.Optional(Type.Boolean({ description: "add: la voce non parte finché l'utente non la rilascia" })), parallel: Type.Optional(Type.Boolean({ description: "add: solo se l'utente chiede due task sullo stesso progetto" })) }), (p) => call({ op: "queue", ...p }));
    tool("yano_queue_add", "Mette in coda un task (usalo invece di yano_queue add): progetto, titolo, brief completo e team sono obbligatori", Type.Object({ project: Type.String({ description: "percorso assoluto del progetto" }), title: Type.String({ description: "titolo breve" }), description: Type.String({ description: "il brief completo concordato" }), team: Type.String({ description: "team scelto" }), development: Type.String({ description: "corsia: veloce | medio | approfondito" }), playbook: Type.Optional(Type.String({ description: "playbook del team, se ne ha più di uno" })), after: Type.Optional(Type.Array(Type.String({ description: "id di voci da attendere" }))), needsUser: Type.Optional(Type.Boolean()), parallel: Type.Optional(Type.Boolean()), replaces: Type.Optional(Type.String({ description: "quando dividi una voce in pezzi più piccoli: id della voce originale (q129). Chi aspettava l'originale aspetterà i pezzi, invece di fermarsi" })) }), (p) => call({ op: "queue", action: "add", ...p }));
    tool("yano_retry", "Riprende un task bloccato, passando un'indicazione o la decisione dell'utente", Type.Object({ taskId: Type.String(), note: Type.String() }), (p) => call({ op: "retry", ...p }));
    tool("yano_app_environments", "Configura gli ambienti obbligatori di un'app (sviluppo, staging, production): chiede prima dove girano staging e production", Type.Object({ name: Type.String({ description: "nome dell'app" }), config: Type.Object({}, { description: "la configurazione degli ambienti (vedi docs/api-contract.md §A). Il target di production e production.live sono obbligatori: nessun default" }) }), (p) => call({ op: "appEnvironments", ...p }));
    tool("yano_approve", "Registra la risposta di chi ha chiesto il lavoro su un comando rischioso o sulle eccezioni alla scansione (mai di tua iniziativa)", Type.Object({ taskId: Type.String(), request: Type.Optional(Type.String({ description: "numero della richiesta, es. r2: serve se sono più di una" })), ok: Type.Boolean(), by: Type.String({ description: "chi ha deciso e da dove, es. nome via chat o Telegram" }) }), (p) => call({ op: "approve", ...p }));
    tool("yano_access", "Chiede all'utente l'accesso di un team a un server della cassaforte. Riceve lui un codice su Telegram: tu non lo vedi e non puoi concederlo", Type.Object({ team: Type.String(), server: Type.String(), taskId: Type.Optional(Type.String()), why: Type.String({ description: "perché serve, in una riga" }) }), (p) => call({ op: "accessRequest", ...p }));
    tool("yano_extend", "Proroga il tetto di token di un task bloccato dal tetto (motivata, al massimo 10M alla volta, mai oltre il doppio del tetto) e riprende i passi fermi", Type.Object({ taskId: Type.String(), tokens: Type.Number({ description: "token da aggiungere, al massimo 10000000" }), reason: Type.String({ description: "perché serve e cosa manca per chiudere" }) }), (p) => call({ op: "orchExtend", ...p }));
    tool("yano_close", "Annulla un task e chiude i suoi agenti", Type.Object({ taskId: Type.String() }), (p) => call({ op: "close", ...p }));
    tool("yano_recurring", "Richieste ricorrenti (quando l'utente chiede di fare qualcosa a cadenza fissa): list, add, edit, remove. `when`: \"HH:MM\" (ogni giorno) o cron a 5 campi in ora locale, es. \"0 9 * * 1\" = lunedì alle 9", Type.Object({ action: Type.String({ description: "list | add | edit | remove" }), id: Type.Optional(Type.String()), when: Type.Optional(Type.String()), text: Type.Optional(Type.String({ description: "la richiesta completa, comprensibile senza questa conversazione" })), enabled: Type.Optional(Type.Boolean()) }), (p) => call({ op: "recurring", ...p }));
    // Letture sul disco: codice deterministico, dentro i progetti registrati (niente shell).
    const disk = async () => import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "projects.mjs")).href);
    tool("yano_projects", "Legge i progetti registrati: list (elenco, o una cartella del progetto con tipo e dimensione), read (solo testo, max 64 KiB), search (ricerca letterale). Segreti ed .git sono sempre esclusi; si resta dentro il progetto", Type.Object({ action: Type.String({ description: "list | read | search" }), project: Type.Optional(Type.String({ description: "nome o percorso del progetto (vedi list senza argomenti)" })), path: Type.Optional(Type.String({ description: "percorso relativo dentro il progetto" })), query: Type.Optional(Type.String({ description: "search: testo letterale da cercare" })), limit: Type.Optional(Type.Number({ description: "search: massimo risultati, 1-200 (default 50)" })) }), async (p) => {
      const api = await disk();
      if (p.action === "list") return api.list(p.project, p.path);
      if (p.action === "read") return api.read(p);
      if (p.action === "search") return api.search(p);
      throw new Error(`azione sconosciuta: ${p.action} (list, read, search)`);
    });
    tool("yano_git", "git in sola lettura su un progetto registrato: status, log, diff, show. Nessuna opzione libera, nessun hook o programma della config del repository", Type.Object({ project: Type.String({ description: "progetto registrato" }), action: Type.String({ description: "status | log | diff | show" }), path: Type.Optional(Type.String({ description: "limita a un percorso relativo del progetto" })), rev: Type.Optional(Type.String({ description: "revisione per diff/show (default HEAD)" })), lines: Type.Optional(Type.Number({ description: "log: quante righe, 1-50" })) }), async (p) => {
      const api = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "gitread.mjs")).href);
      return api.gitRead(p);
    });
    tool("yano_service", "Stato e riavvio dei servizi di yano: broker, vault, gateway, memory, orchestrator, engine", Type.Object({ action: Type.String({ description: "status | restart" }), name: Type.String({ description: "broker | vault | gateway | memory | orchestrator | engine" }) }), (p) => call({ op: "service", ...p }));
    tool("yano_memory_search", "Cerca nella memoria unica (Omni Memory): server e loro indirizzi IP, servizi, dove gira cosa, progetti, decisioni passate. `about`: \"infra\" per server e rete, il nome di un progetto, o niente per tutto. Sola lettura. Usalo prima di dire che non sai una cosa", Type.Object({ query: Type.String({ description: "domanda o parole chiave" }), about: Type.Optional(Type.String({ description: "infra | nome del progetto | vuoto = tutto" })), limit: Type.Optional(Type.Number({ description: "1-20, default 10" })) }), (p) => call({ op: "memorySearch", ...p }));
    tool("yano_logs", "Ultime righe dei log del container di un team di yano (massimo 200)", Type.Object({ team: Type.String(), lines: Type.Optional(Type.Number({ description: "1-200, default 100" })) }), (p) => call({ op: "logs", ...p }));
    tool("yano_design", "Riferimenti di design: list (marchi e tipi ammessi), brand (scrive DESIGN.md del marchio nel progetto), ref (scrive DESIGN.md da un sito pubblico). Mai sovrascrive un DESIGN.md esistente", Type.Object({ action: Type.String({ description: "list | brand | ref" }), project: Type.Optional(Type.String({ description: "cartella del progetto (obbligatoria per brand e ref)" })), name: Type.Optional(Type.String({ description: "brand: nome del marchio" })), url: Type.Optional(Type.String({ description: "ref: indirizzo https pubblico" })), team: Type.Optional(Type.String({ description: "team che ha la mappa di design (default dev)" })) }), (p) => call({ op: "design", ...p }));
    tool("yano_app", "Dichiara il comando di avvio dell'app per la QA visuale, quando in package.json mancano scripts.dev e scripts.start (es. una pagina server-rendered: node bin/yano.mjs page serve --host 127.0.0.1 --port {port}). {port} viene sostituito dalla porta riservata al task. `remove` lo toglie. Dopo la dichiarazione, riprendi con yano_retry", Type.Object({ taskId: Type.String(), argv: Type.Optional(Type.Array(Type.String({ description: "argv senza shell: il primo elemento è un runtime ammesso (node, npm, python3…), niente percorsi assoluti, niente .. né flag di codice (-e, -c)" }))), remove: Type.Optional(Type.Boolean({ description: "toglie il comando dichiarato" })) }), (p) => call({ op: "app", ...p }));
    tool("yano_team_import", "Importa un team o un agente da un file o una cartella, oppure applica a un team già installato le modifiche consegnate dal creator. Prepara il piano e chiede conferma all'utente: senza selettore non importa niente. Solo dopo un sì esplicito. Installa sempre fuori dalla repo di yano", Type.Object({ source: Type.String({ description: "file o cartella da importare" }), names: Type.Optional(Type.Array(Type.String({ description: "quali team, se la sorgente ne ha più di uno" }))), all: Type.Optional(Type.Boolean({ description: "tutti i team della sorgente" })), into: Type.Optional(Type.String({ description: "per un agente: team che lo riceve" })) }), async (p) => {
      const plan: any = await call({ op: "teamPlan", ...p });
      if (!ctx?.hasUI || typeof ctx.ui?.select !== "function") throw new Error("conferma dell'utente mancante: serve il selettore");
      const chosen = await ctx.ui.select(`Importo?\n${plan.plan}`, ["No", "Sì"]);
      if (chosen !== "Sì") return { imported: [], why: "annullato dall'utente" };
      return call({ op: "teamImport", token: plan.token });
    });
    return;
  }

  const [taskId, role] = me.split(".");

  // Memoria degli agenti: sola ricerca, solo i namespace che l'incarico consente. Scrive solo il motore.
  const memorySpaces = String(process.env.YANO_MEMORY_SPACES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  // `null` solo con YANO_MEMORY=off: senza URL (token mancante) o senza spazi il tool c'è lo stesso e
  // risponde con l'errore esplicito, invece di sparire. La regola sta in memory.mjs.
  const exposed = memoryApi.toolSpaces(memorySpaces);
  if (exposed) {
    pi.registerTool({
      name: "yano_memory",
      label: "yano memory",
      description: "Cerca nelle memorie degli agenti: tentativi falliti, lezioni, decisioni. Sono indicazioni che possono essere vecchie: il codice prevale. Non scrive nulla.",
      parameters: Type.Object({
        query: Type.String({ description: "cosa cerchi, in poche parole" }),
        namespace: Type.Optional(Type.String({ description: exposed.length ? `uno tra: ${exposed.join(", ")}` : "nessuno in questo incarico: la ricerca risponderà «namespace non consentito»" })),
        limit: Type.Optional(Type.Number({ description: "1-5, predefinito 3" })),
      }),
      async execute(_id: string, p: any) {
        const query = memoryApi.toolQuery(exposed, p.namespace);
        if (query.error) return text(query.error);
        const limit = Math.min(Math.max(Number(p.limit) || 3, 1), 5);
        const r = await memoryApi.search(query.ns, String(p.query).slice(0, 300), { limit, timeoutMs: 5000 });
        if (!r.ok) return text(`memoria non disponibile: ${String(r.error ?? "").slice(0, 200)}`);
        if (!r.items.length) return text("nessun ricordo trovato");
        return text(r.items.slice(0, limit).map((x: any) => `[${x.kind ?? "?"}${x.meta?.task ? ` · ${x.meta.task}` : ""}] ${String(x.text).replace(/\s+/g, " ").slice(0, 350)}`).join("\n"));
      },
    });
  }

  // Server remoti: solo tramite il broker dei segreti, che applica permessi e conferme. Il token è
  // quello del team: valgono solo i segreti concessi nel playbook di sicurezza del broker.
  const vaultUrl = process.env.YANO_VAULT_URL;
  const vaultToken = process.env.YANO_VAULT_TOKEN;
  if (vaultUrl && vaultToken) {
    const guard = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "guard.mjs")).href);
    const classify = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "classify.mjs")).href);
    const boxed = (await import("node:fs")).existsSync("/.dockerenv");
    // Una richiesta ferma solo questo comando: il resto del lavoro va avanti (analisi del 01/01).
    const waitText = (why: string) => `Fermato: ${why}. La richiesta è registrata. Il resto del lavoro non si ferma: vai avanti con ciò che non dipende da questo comando o trova un'alternativa. Solo se senza non puoi finire, consegna con verdict "needs_user": comando, cosa si perderebbe, alternativa, in 3 righe.`;
    // Credenziale mancante: il task va in pausa, non si chiede nessun valore in chat.
    const missingReason = async (err: any, server: string) => {
      const code = String(err?.code ?? err?.error?.code ?? "");
      // Il server c'è ma a questo agente non è concesso: l'attesa si chiude da sola quando il permesso arriva.
      if (Number(err?.status) === 403 && code === "FORBIDDEN" && /non autorizzato per/.test(String(err?.message ?? ""))) {
        await call({ op: "guard", taskId, role, server, missing: server, access: true, why: String(err?.message ?? "") });
        return `Non hai accesso a ${server}: la richiesta è già partita e il lavoro riprende da solo appena arriva. Non riprovare. Se puoi fare altro senza questo server fallo, poi consegna con verdict "needs_user" in una riga.`;
      }
      if (![404, 424].includes(Number(err?.status))) return null;
      if (!["NOT_FOUND", "SUDO_UNAVAILABLE"].includes(code)) return null;
      await call({ op: "guard", taskId, role, server, missing: server, why: String(err?.message ?? "") });
      return `Manca la credenziale di ${server}: il task è in pausa. Chi ha chiesto il lavoro deve lanciare nel terminale: yano server check ${server}. Password e chiavi non si chiedono in chat. Consegna con verdict "needs_user" indicando quel comando.`;
    };
    // detail: nel motivo del broker c'è anche dove è finito il backup, serve più spazio.
    const refuse = async (server: string, command: string, why: string, detail = false) => {
      const r: any = await call({ op: "guard", taskId, role, server, command, why, detail });
      if (r.allowed) return null;
      return r.denied
        ? `Negato: chi ha chiesto il lavoro non autorizza questo comando (${why}). Trova un'altra strada.`
        : waitText(why);
    };
    // Permessi MCP del profilo dell'agente (anche per le chiamate dentro uno script codemode: passano di qui).
    // L'identità è quella dell'agente avviato dal motore (YANO_AGENT), non un campo del modello.
    pi.on("tool_call", async (event: any) => {
      if (!String(event.toolName).startsWith("mcp__")) return;
      mcpStarted.set(event.toolCallId, Date.now());
      const g = mcptools.gate(mcpPolicy, event);
      if (!g) return;
      if (g.block) {
        mcpDenied.add(event.toolCallId);
        if (client?.connected) call({ op: "mcpUsage", record: mcptools.usageRecord({ agent: me, toolName: event.toolName, content: [], isError: true, via: event.parentToolCallId ? "code" : "direct", decision: "deny" }) }).catch(() => {});
        return { block: true, reason: g.reason };
      }
      const server = g.approve.id.split(".")[0];
      const reason = await refuse(server, `MCP ${g.approve.id} ${g.approve.args}`, g.approve.reason);
      if (reason) { mcpDenied.add(event.toolCallId); return { block: true, reason }; }
    });
    // Il bash locale non deve diventare una scorciatoia: niente ssh diretto, niente gestore segreti.
    pi.on("tool_call", async (event: any) => {
      // Le eccezioni alla scansione le approva l'utente: nessuno strumento le scrive, a nessun percorso.
      if (["write", "edit"].includes(event.toolName) && String(event.input?.path ?? "").includes(".yano-scan-ignore.json")) {
        return { block: true, reason: "le eccezioni alla scansione le approva l'utente: proponile in yano_submit" };
      }
      if (event.toolName !== "bash") return;
      const command = String(event.input?.command ?? "");
      const blocked = guard.localBlock(command);
      if (blocked) return { block: true, reason: blocked };
      const { action, why, hint } = guard.localRisk(command, { boxed });
      if (action === "pass") return;
      if (action === "refuse") return { block: true, reason: `Non eseguito: ${why}. Non serve un'autorizzazione: ${hint}.` };
      const r: any = await call({ op: "guard", taskId, role, server: "locale", command, why });
      if (r.allowed) return;
      return { block: true, reason: r.denied ? `Negato: chi ha chiesto il lavoro non autorizza \`${command}\` (${why}). Trova un'altra strada.` : waitText(why) };
    });
    const api = async (path: string, body?: object) => {
      const res = await fetch(`${vaultUrl}${path}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${vaultToken}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15 * 60_000),
      });
      const text = await res.text();
      if (res.status === 200) return { res, text };
      let payload: any = {};
      try { payload = JSON.parse(text); } catch { /* risposta non JSON */ }
      const err: any = new Error(payload?.error?.message ?? `broker dei segreti: HTTP ${res.status}`);
      err.code = payload?.error?.code;
      err.error = payload?.error;
      err.status = res.status;
      throw err;
    };
    const exec = async (server: string, command: string, timeoutSeconds: number) => {
      // Prima di un'operazione delicata il broker fa il backup: se dura molto si aspetta e si ritenta.
      const deadline = Date.now() + 75 * 60_000;
      let text = "";
      for (;;) {
        try {
          ({ text } = await api("/v1/exec", { secret: server, command, timeoutMs: timeoutSeconds * 1000, taskId }));
          break;
        } catch (err: any) {
          if (err.code !== "BACKUP_RUNNING" || Date.now() > deadline) throw err;
          await new Promise((resolve) => setTimeout(resolve, 30_000));
        }
      }
      let out = "";
      let err = "";
      let code = 0;
      for (const line of text.split("\n").filter(Boolean)) {
        const frame = JSON.parse(line);
        if (frame.type === "stdout") out += frame.data;
        else if (frame.type === "stderr") err += frame.data;
        else if (frame.type === "exit") code = frame.code;
        else if (frame.type === "error") err += `\n${frame.code}: ${frame.message}`;
      }
      return { out, err, code };
    };
    const show = (s: string) => (s.length > 20_000 ? `${s.slice(0, 5000)}\n…\n${s.slice(-15_000)}` : s);

    const destination = (s: any) =>
      s.kind === "ssh" ? `${s.target.user}@${s.target.host}:${s.target.port}`
        : s.kind === "api" ? s.target.origin
          : s.kind === "db" ? `${s.target.engine}://${s.target.host}:${s.target.port}/${s.target.database}`
            : "(custodito)";

    pi.registerTool({
      name: "yano_servers",
      label: "yano servers",
      description: "Elenca i segreti che questo team può usare (server, api, db, programmi) e la loro destinazione",
      parameters: Type.Object({}),
      async execute() {
        const { text: body } = await api("/v1/secrets");
        const { secrets } = JSON.parse(body);
        const usable = secrets.filter((s: any) => s.usable);
        if (!usable.length) return text("Nessun segreto usabile concesso a questo team.");
        return text(usable.map((s: any) => `${s.name}  ${s.kind}  ${destination(s)}`).join("\n"));
      },
    });
    // Un 428 lo decide il broker, non l'agente: si chiede l'autorizzazione e si ritenta una volta.
    const approved = async (pathName: string, secretName: string, body: any, command: string) => {
      try {
        return await api(pathName, body);
      } catch (err: any) {
        if (err.status === 403) { const waiting = await missingReason(err, secretName); if (waiting) throw new Error(waiting); }
        if (err.status === 404) throw new Error(`${secretName}: segreto non in cassaforte o non concesso a questo team (vedi yano_servers).`);
        if (err.status !== 428) throw err;
        const reason = await refuse(secretName, command, err.error?.message ?? "operazione da confermare", true);
        if (reason) throw new Error(reason);
        try {
          return await api(pathName, body);
        } catch (again: any) {
          if (again.status === 403) throw new Error(`Negato: ${again.message}`);
          if (again.status === 428) throw new Error("L'autorizzazione non è ancora arrivata: consegna con verdict \"needs_user\".");
          throw again;
        }
      }
    };

    pi.registerTool({
      name: "yano_http",
      label: "yano http",
      description: "Fa una richiesta HTTP a un servizio registrato: la chiave la inserisce il broker, tu non la vedi. Solo l'origine fissata; le operazioni che possono pagare o cancellare richiedono l'autorizzazione di chi ha chiesto il lavoro",
      parameters: Type.Object({
        secret: Type.String({ description: "nome del segreto api, come lo elenca yano_servers" }),
        path: Type.String({ description: "percorso relativo all'origine del segreto (es. /v1/charges)" }),
        method: Type.Optional(Type.String({ description: "predefinito GET" })),
        query: Type.Optional(Type.String({ description: "parametri in forma a=b&c=d" })),
        body: Type.Optional(Type.String({ description: "corpo della richiesta, se serve" })),
      }),
      async execute(_id: string, p: any) {
        const method = String(p.method ?? "GET").toUpperCase();
        const query: Record<string, string> = {};
        for (const [k, v] of new URLSearchParams(String(p.query ?? ""))) query[k] = v;
        const body: any = { secret: p.secret, taskId, method, path: p.path, query };
        if (p.body !== undefined) body.body = p.body;
        // stesso comando canonico del broker: l'autorizzazione lega corpo, query e header
        const command = classify.httpCommand({ method, path: p.path, query, body: p.body });
        const { text: raw } = await approved("/v1/http", p.secret, body, command);
        return text(show(raw));
      },
    });

    // API come fonte del catalogo: l'agente cerca, descrive e chiama le operazioni di una specifica OpenAPI
    // senza averne gli schemi nel prompt. La chiamata passa dal broker (chiave, origine fissa, approvazioni).
    if (process.env.YANO_API_SPECS) {
      const apitools = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "apitools.mjs")).href);
      const catalog = apitools.loadCatalog(process.env.YANO_API_SPECS);
      if (catalog.ops.length) {
        const classicApi = process.env.YANO_API_MODE === "classic";
        if (!classicApi) apiTokens = mcptools.estimateTokens(catalog.ops.map((o: any) => apitools.describe(o)).join("\n"));
        const usable = async () => {
          const { text: t } = await api("/v1/secrets");
          return new Set(JSON.parse(t).secrets.filter((s: any) => s.usable).map((s: any) => s.name));
        };
        // Indice scritto dall'analisi dell'API: l'agente sa già cosa c'è e spesso chiama senza cercare.
        const granted: any = await usable().catch(() => null);
        const index = classicApi ? "" : apitools.brief(catalog, { allowed: (s: string) => !granted || granted.has(s) });
        const tools = apitools.createApiTools({
          catalog,
          policy: mcpPolicy,
          usable,
          broker: async (secret: string, req: any, command: string) => {
            const { text: raw } = await approved("/v1/http", secret, { secret, taskId, ...req }, command);
            return JSON.parse(raw);
          },
          refuse,
          command: (req: any) => classify.httpCommand(req),
          record: (r: any) => { call({ op: "mcpUsage", record: r }).catch(() => {}); },
          save: (full: string, id: string) => saveFull(full, { toolCallId: id })?.file ?? null,
          max: mcptools.maxOutput(),
        });
        const wrap = (fn: any) => async (id: string, p: any) => text(await fn(p ?? {}, { toolCallId: id }));
        pi.registerTool({
          name: "yano_api_search",
          label: "yano api search",
          description: `Cerca operazioni nelle API registrate (${Object.keys(catalog.bySecret).join(", ")}) per parole chiave. Non ne conosci gli schemi: cerca, poi descrivi, poi chiama${index ? `. Indice (se l'operazione è qui e gli argomenti bastano, chiamala senza cercare):\n${index}` : ""}`,
          parameters: Type.Object({
            query: Type.String({ description: "cosa vuoi fare, in poche parole (es. rimborsa un pagamento)" }),
            secret: Type.Optional(Type.String({ description: "limita a una API" })),
            limit: Type.Optional(Type.Number({ description: "massimo risultati, predefinito 5" })),
          }),
          execute: wrap(tools.search),
        });
        pi.registerTool({
          name: "yano_api_describe",
          label: "yano api describe",
          description: "Descrive un'operazione trovata con yano_api_search: argomenti, corpo e risposte",
          parameters: Type.Object({ id: Type.String({ description: "identificatore segreto.operazione" }) }),
          execute: wrap(tools.describe),
        });
        pi.registerTool({
          name: "yano_api_call",
          label: "yano api call",
          description: "Chiama un'operazione già descritta o presente nell'indice di yano_api_search. args ha i nomi degli argomenti, il corpo sta in args.body. Le operazioni che possono pagare o cancellare richiedono l'autorizzazione di chi ha chiesto il lavoro" + (classicApi ? `\nOperazioni disponibili:\n${catalog.ops.map((o: any) => apitools.line(o)).join("\n")}` : ""),
          parameters: Type.Object({
            id: Type.String({ description: "identificatore segreto.operazione" }),
            args: Type.Optional(Type.Object({}, { additionalProperties: true, description: "oggetto con gli argomenti descritti" })),
          }),
          execute: wrap(tools.call),
        });
      }
    }

    pi.registerTool({
      name: "yano_db",
      label: "yano db",
      description: "Interroga un database registrato: si autentica il broker, tu non vedi le credenziali. In sola lettura salvo diversa scelta dell'utente; le scritture richiedono l'autorizzazione",
      parameters: Type.Object({
        secret: Type.String({ description: "nome del segreto db, come lo elenca yano_servers" }),
        op: Type.String({ description: "query (postgres) | find o command (mongodb)" }),
        sql: Type.Optional(Type.String({ description: "SQL con parametri posizionali ($1…)" })),
        params: Type.Optional(Type.String({ description: "parametri in JSON, es. [7]" })),
        collection: Type.Optional(Type.String()),
        filter: Type.Optional(Type.String({ description: "filtro MongoDB in JSON" })),
        projection: Type.Optional(Type.String({ description: "proiezione MongoDB in JSON" })),
        command: Type.Optional(Type.String({ description: "comando MongoDB in JSON" })),
        limit: Type.Optional(Type.Number()),
      }),
      async execute(_id: string, p: any) {
        const body: any = { secret: p.secret, taskId, op: p.op };
        let command: string;
        if (p.op === "query") {
          body.sql = p.sql;
          if (p.params) body.params = JSON.parse(p.params);
          command = `DB query ${p.sql}`;
        } else if (p.op === "find") {
          body.collection = p.collection;
          if (p.filter) body.filter = JSON.parse(p.filter);
          if (p.projection) body.projection = JSON.parse(p.projection);
          if (p.limit) body.limit = p.limit;
          command = `DB find ${p.collection} ${JSON.stringify(body.filter ?? {})}`;
        } else {
          body.command = JSON.parse(String(p.command ?? "{}"));
          command = `DB command ${JSON.stringify(body.command)}`;
        }
        const { text: raw } = await approved("/v1/db", p.secret, body, command);
        return text(show(raw));
      },
    });

    pi.registerTool({
      name: "yano_run",
      label: "yano run",
      description: "Esegue un programma dichiarato dall'utente con il suo segreto nell'ambiente: il programma parte sul Mac, nel broker. Tu non scegli comando né ambiente e non vedi il valore",
      parameters: Type.Object({
        secret: Type.String({ description: "nome del segreto generic, come lo elenca yano_servers" }),
        args: Type.Optional(Type.String({ description: "argomenti separati da spazio (solo quelli ammessi)" })),
        timeoutSeconds: Type.Optional(Type.Number()),
      }),
      async execute(_id: string, p: any) {
        const args = String(p.args ?? "").split(/\s+/).filter(Boolean);
        const timeoutMs = Math.min(Math.max(p.timeoutSeconds ?? 120, 5), 900) * 1000;
        const { text: raw } = await approved("/v1/program", p.secret, { secret: p.secret, taskId, args, timeoutMs }, `PROGRAM ${p.secret}`);
        let out = "";
        let err = "";
        let code = 0;
        for (const line of raw.split("\n").filter(Boolean)) {
          const frame = JSON.parse(line);
          if (frame.type === "stdout") out += frame.data;
          else if (frame.type === "stderr") err += frame.data;
          else if (frame.type === "exit") code = frame.code;
          else if (frame.type === "error") err += `\n${frame.code}: ${frame.message}`;
        }
        if (code !== 0) throw new Error(`${p.secret}: uscita ${code}\n${show(`${out}${err ? `\n[stderr]\n${err}` : ""}`)}`);
        return text(`${p.secret}: ok\n${show(out)}`);
      },
    });
    pi.registerTool({
      name: "yano_ssh",
      label: "yano ssh",
      description: "Esegue un comando su un server registrato (vedi yano_servers). Sui server in gestione completa sei deploy con sudo senza password: ripara e installa liberamente; prima di cancellazioni, modifiche ai database, riavvii e accessi il sistema fa da solo il backup e chiede conferma all'utente. I comandi che possono perdere dati o chiudere fuori dal server richiedono sempre l'autorizzazione di chi ha chiesto il lavoro",
      parameters: Type.Object({
        server: Type.String({ description: "nome del server, come lo elenca yano_servers" }),
        command: Type.String(),
        timeoutSeconds: Type.Optional(Type.Number({ description: "predefinito 120, massimo 900" })),
      }),
      async execute(_id: string, p: any) {
        const timeout = Math.min(Math.max(p.timeoutSeconds ?? 120, 5), 900);
        let r;
        try {
          r = await exec(p.server, p.command, timeout);
        } catch (err: any) {
          const missing = await missingReason(err, p.server);
          if (missing) throw new Error(missing);
          if (err.status !== 428) throw err;
          const why = err.error?.message ?? "comando da confermare";
          const reason = await refuse(p.server, p.command, why);
          if (reason) throw new Error(reason);
          try {
            r = await exec(p.server, p.command, timeout);
          } catch (again: any) {
            if (again.status === 403) throw new Error(`Negato: ${again.message}`);
            if (again.status === 428) throw new Error("L'autorizzazione non è ancora arrivata: consegna con verdict \"needs_user\".");
            throw again;
          }
        }
        const shown = `${r.out}${r.err ? `\n[stderr]\n${r.err}` : ""}`;
        if (r.code !== 0) throw new Error(`${p.server}: uscita ${r.code}\n${show(shown)}`);
        return text(`${p.server}: ok\n${show(shown)}`);
      },
    });
  }

  pi.registerTool({
    name: "yano_advisor",
    label: "yano advisor",
    description: "Chiede una consulenza a un modello più capace che legge cosa hai fatto e spiega come risolvere (non tocca i file). Costa: usalo solo se sei bloccato, un errore si ripete o stai per cambiare approccio. Poche volte per task.",
    parameters: Type.Object({ question: Type.String({ description: "dove sei bloccato e cosa hai già provato" }) }),
    async execute(_id, p) {
      if (!current) return text("Nessun incarico aperto.");
      const r = await consult(current.id, "richiesta dell'agente", p.question);
      return text(r.advice ?? `Consulenza non disponibile: ${r.why}. Prosegui da solo.`);
    },
  });
  // Solo nei container: le misure le fa il browser del Mac, così qui non serve aprirne uno.
  if (process.env.YANO_TEAM_TOKEN) pi.registerTool({
    name: "yano_browser",
    label: "yano browser",
    description: "Misura una pagina della TUA app (avviata sulla porta riservata del task) con un browser sul Mac: elementi troppo larghi, scorrimento orizzontale, errori in console, aree toccabili piccole, violazioni axe, rettangolo e hit-test di un'etichetta, screenshot (file da leggere con read). Profilo vuoto a ogni misura: niente login. Per cliccare e compilare usa playwright-cli; se risponde fallback, usa playwright-cli anche per misurare.",
    parameters: Type.Object({
      path: Type.String({ description: "percorso nella tua app, es. /login" }),
      measures: Type.Optional(Type.Array(Type.String({ description: "desktop-1280x800 (default), desktop-1440x900, desktop-1920x1080, phone-360x740, phone-390x844, phone-430x932, phone-844x390, tablet-820x1180, tablet-1180x820" }))),
      label: Type.Optional(Type.String({ description: "testo o etichetta di un elemento: rettangolo e cosa c'è al suo centro" })),
      screenshot: Type.Optional(Type.Boolean({ description: "default true" })),
    }),
    async execute(_id: string, p: any) {
      return text(await call({ op: "browser", taskId, path: p.path, measures: p.measures, label: p.label, screenshot: p.screenshot }));
    },
  });
  pi.registerTool({
    name: "yano_progress",
    label: "yano progress",
    description: "Dichiara a che punto sei sull'incarico: percentuale di lavoro fatta e minuti che mancano. Il manager te lo chiede quando l'incarico supera la stima; chiamalo subito, poi riprendi il lavoro.",
    parameters: Type.Object({
      percent: Type.Number({ description: "lavoro fatto, da 0 a 100" }),
      remainingMin: Type.Number({ description: "minuti che ancora servono per consegnare" }),
      note: Type.Optional(Type.String({ description: "una riga: cosa manca, o cosa ti blocca" })),
    }),
    async execute(_id, p) {
      if (!current) return text("Nessun incarico aperto.");
      const r: any = await call({ op: "progress", taskId, role, assignmentId: current.id, percent: p.percent, remainingMin: p.remainingMin, note: p.note ?? "" });
      return text(r?.accepted ? "Avanzamento registrato. Riprendi il lavoro." : `Non registrato: ${r?.why ?? "errore"}.`);
    },
  });
  pi.registerTool({
    name: "yano_submit",
    label: "yano submit",
    description: "Consegna l'incarico corrente al motore yano",
    parameters: Type.Object({
      assignmentId: Type.String(),
      verdict: Type.String({ description: "done | approved | changes_requested | passed | failed | needs_user" }),
      summary: Type.String(),
      files: Type.Optional(Type.Array(Type.String())),
      skip: Type.Optional(Type.Array(Type.String({ description: "solo nel piano: passi che non servono (contract, backend, frontend)" }))),
      frontend: Type.Optional(Type.String({ description: "solo nel piano: tipo del lavoro frontend — app | vetrina | rifacimento | nessuna (altra libreria o non React)" })),
      paths: Type.Optional(Type.Array(Type.String({ description: "solo nel piano: file e cartelle che il task toccherà, relativi al progetto (una cartella finisce con /)" }))),
      tests: Type.Optional(Type.Array(Type.Object({ step: Type.String({ description: "id del passo di lavoro" }), command: Type.String({ description: "un solo comando: node, npm o curl" }), expected: Type.String({ description: "esito atteso, almeno 8 caratteri" }) }), { description: "solo nel piano: prova dichiarata per ogni passo di lavoro non saltato" })),
      defects: Type.Optional(Type.Array(Type.Object({ step: Type.String(), text: Type.String() }))),
      visual: Type.Optional(Type.Array(Type.Object({ id: Type.String({ description: "id del rilievo della QA visuale" }), verdict: Type.String({ description: "true | false" }), reason: Type.String({ description: "perché è vero o falso, mai vuoto" }) }))),
      followups: Type.Optional(Type.Array(Type.String(), { description: "solo nei controlli: rilievi nuovi su codice che il task non ha toccato; non bocciano, diventano lavoro successivo" })),
      findings: Type.Optional(Type.Array(Type.Object({ text: Type.String({ description: "il rilievo, con file e riga" }), blocking: Type.Boolean({ description: "true solo per difetto riprodotto, sicurezza, perdita di dati o criterio di accettazione mancato" }) }, { description: "solo nella review: i rilievi classificati; i ritocchi (blocking false) non rimandano indietro il passo" }))),
      suppressions: Type.Optional(Type.Array(Type.Object({ tool: Type.String(), rule: Type.String(), file: Type.String(), line: Type.Optional(Type.Union([Type.Number(), Type.Null()])), commit: Type.Optional(Type.Union([Type.String(), Type.Null()])), reason: Type.String({ description: "un motivo concreto, senza valori" }) }, { description: "solo nel giudizio della scansione: le eccezioni che proponi, mai scritte da te" }))),
      oldBugs: Type.Optional(Type.Array(Type.Object({ id: Type.String(), title: Type.String(), test: Type.String({ description: "id di un test già nella suite: il bug della vecchia app è un test che fallisce su old" }), observed: Type.String(), expected: Type.String() }), { description: "solo in baseline/stability/rewrite/blockqa: i bug trovati nella vecchia app, con un test già nella suite" })),
    }),
    async execute(_id, p) {
      await call({ op: "submit", taskId, role, result: { ...p, models: [...served], usage, tools: used.tools, actions: used.actions, errors: used.errors } });
      if (current?.id === p.assignmentId) current = null;
      // Passo consegnato: i processi lasciati aperti si chiudono qui.
      reapNow(`fine incarico ${p.assignmentId}`);
      return text("Consegna accettata. Fermati: il prossimo incarico arriverà da solo.");
    },
  });

  // Consegna del piano con i campi obbligatori nello schema: con molti strumenti e contesto lungo i modelli
  // saltano i campi facoltativi (t95: 31 consegne senza tests). Stessa operazione di yano_submit.
  pi.registerTool({
    name: "yano_submit_plan",
    label: "yano submit plan",
    description: "Consegna il PIANO (solo nel passo di piano): riepilogo, file previsti e una prova per ogni passo di lavoro",
    parameters: Type.Object({
      assignmentId: Type.String(),
      summary: Type.String({ description: "il piano completo" }),
      paths: Type.Array(Type.String(), { description: "file che il lavoro toccherà" }),
      tests: Type.Array(Type.Object({ step: Type.String({ description: "id del passo di lavoro" }), command: Type.String({ description: "un solo comando: node, npm o curl" }), expected: Type.String({ description: "esito atteso, almeno 8 caratteri" }) }), { description: "una prova per ogni passo di lavoro non saltato" }),
      frontend: Type.String({ description: "tipo del lavoro frontend: app | vetrina | rifacimento | nessuna" }),
      skip: Type.Optional(Type.Array(Type.String(), { description: "passi da saltare, con il motivo nel summary" })),
    }),
    async execute(_id, p) {
      await call({ op: "submit", taskId, role, result: { ...p, verdict: "done", models: [...served], usage, tools: used.tools, actions: used.actions, errors: used.errors } });
      if (current?.id === p.assignmentId) current = null;
      reapNow(`fine incarico ${p.assignmentId}`);
      return text("Piano consegnato. Fermati: il prossimo incarico arriverà da solo.");
    },
  });

  // Si ferma senza consegnare: due richiami immediati, poi se ne occupa il watchdog del motore.
  pi.on("agent_settled", async () => {
    if (current && current.reminders++ < 2) say(`L'incarico ${current.id} è ancora aperto: completalo e chiama yano_submit.`);
  });
}
