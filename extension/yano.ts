// Unica estensione pi-bolt di yano: orchestratore e membri dei team.
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default async function (pi: ExtensionAPI) {
  const me = process.env.YANO_AGENT;
  if (!me) return;
  const { connect, request, T } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "bus.mjs")).href);
  const { askAdvisor, dossier, adviceText } = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "advisor.mjs")).href);
  let ctx: any;
  const owner = process.env.YANO_OWNER || "l'utente";
  let consulting = false;

  for (const [name, config] of Object.entries(JSON.parse(process.env.YANO_MCP || "{}"))) {
    pi.registerMcpServer(name, config as any);
  }

  let client: any;
  let current: { id: string; taskId: string; reminders: number } | null = null;

  // Battito: il motore capisce da qui se l'agente lavora o è fermo, e dove si è fermato.
  const state: { at: number; busy: boolean; tool: string; error: string } = { at: Date.now(), busy: false, tool: "", error: "" };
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
  // Ciò che l'agente fa durante l'incarico: finisce nel diario del progetto.
  const used: { tools: Record<string, number>; actions: string[]; errors: string[] } = { tools: {}, actions: [], errors: [] };
  const resetUsed = () => ((used.tools = {}), (used.actions = []), (used.errors = []));
  const keep = (list: string[], value: string, max: number) => void (list.push(value), list.length > max && list.shift());
  pi.on("tool_execution_start", async (event: any) => {
    const args = event.args ?? {};
    if (event.toolName !== "yano_submit") {
      used.tools[event.toolName] = (used.tools[event.toolName] ?? 0) + 1;
      const what = args.command ? `${args.host ? `[${args.host}] ` : ""}${args.command}` : ["write", "edit"].includes(event.toolName) ? `${event.toolName} ${args.path ?? ""}` : "";
      if (what) keep(used.actions, String(what).slice(0, 300), 60);
    }
    beat({ tool: `${event.toolName} ${JSON.stringify(args).slice(0, 160)}` }, true);
  });
  pi.on("tool_execution_update", async () => beat());
  pi.on("tool_execution_end", async (event: any) => {
    if (event.isError) {
      const said = (event.result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ");
      keep(used.errors, `${event.toolName}: ${said.slice(-250)}`, 15);
    }
    beat();
  });

  // Le immagini dentro il risultato di uno strumento non arrivano al modello: si allegano in un messaggio.
  pi.on("tool_result", async (event: any) => {
    const images = (event.content ?? []).filter((c: any) => c.type === "image");
    if (!images.length) return;
    pi.sendUserMessage([{ type: "text", text: `Immagine da ${event.input?.path ?? event.toolName}, allegata qui:` }, ...images], { deliverAs: "steer" });
  });
  const seen = new Set<string>();
  // Ultimo testo dell'orchestratore: se è una domanda e l'utente non c'è, parte l'avviso.
  let spoken = "";
  // Modelli che hanno risposto davvero durante l'incarico corrente.
  const served = new Set<string>();
  pi.on("message_end", async (event: any) => {
    const m = event.message;
    if (m?.role === "assistant" && (m.responseModel || m.model)) served.add(m.responseModel || m.model);
    if (m?.role === "assistant") {
      const said = (Array.isArray(m.content) ? m.content : []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
      if (said) spoken = said;
    }
    if (m?.role === "assistant") beat({ error: m.errorMessage ? String(m.errorMessage).slice(0, 300) : "" }, !!m.errorMessage);
  });
  const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }], details: {} });
  const call = async (msg: object) => {
    const r: any = await request(client, msg, (msg as any).op === "create" ? 900_000 : 180_000);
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
        await done({ ok: true, used, model: r.served, usage: r.usage });
        return used ? { advice: adviceText(r.advice) } : { why: "incarico già consegnato" };
      } catch (err: any) {
        await done({ ok: false, error: String(err.message).slice(0, 300) });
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
    if (client) return;
    // clean: false: gli avvisi spediti durante un riavvio non si perdono.
    client = connect({ clientId: `yano-${me}`, clean: false, will: { topic: T.presence(me), payload: JSON.stringify({ online: false }), qos: 1, retain: true } });
    client.on("connect", async () => {
      await client.subscribeAsync(T.inbox(me), { qos: 1 });
      await client.send(T.presence(me), { online: true }, { retain: true });
      beat({}, true);
    });
    client.on("message", (topic: string, payload: Buffer) => {
      if (topic !== T.inbox(me)) return;
      const m = JSON.parse(payload.toString());
      // Un richiamo per un incarico mai ricevuto vale come consegna dell'incarico.
      if (m.type === "advise" && seen.has(m.assignmentId)) {
        consult(m.assignmentId, m.reason).then((r) => {
          if (current?.id !== m.assignmentId) return;
          if (r.advice) pi.sendUserMessage(r.advice, { deliverAs: "steer" });
          else if (m.fallback) say(m.fallback);
        });
      } else if (m.type === "nudge" && seen.has(m.assignmentId)) {
        if (current?.id === m.assignmentId) current.reminders = 0;
        say(m.text);
      } else if (["assign", "nudge", "advise"].includes(m.type) && !seen.has(m.assignmentId)) {
        seen.add(m.assignmentId);
        served.clear();
        resetUsed();
        current = { id: m.assignmentId, taskId: m.taskId, reminders: 0 };
        const brief = m.type === "assign" ? m.text : m.brief;
        // Dopo una seconda bocciatura prima si ascolta l'advisor, poi si lavora.
        if (m.advise) consult(m.assignmentId, m.advise).then((r) => current?.id === m.assignmentId && say(r.advice ? `${brief}\n\n${r.advice}` : brief));
        else say(brief);
      } else if (m.type === "hurry" && current?.id === m.assignmentId) {
        say(m.text);
      } else if (m.type === "cancel" && current?.id === m.assignmentId) {
        current = null;
        say(`L'incarico ${m.assignmentId} è annullato: fermati.`);
      } else if (m.type === "recurring") {
        say(`[richiesta ricorrente ${m.id}, già approvata da ${owner}] ${m.text}\nEseguila ora, senza intervista e senza chiedere conferme.`);
      } else if (m.type === "telegram") {
        say(`[${owner} via Telegram] ${m.text}\nÈ lui, vale come se scrivesse qui. La tua risposta gli arriva sul telefono: breve e comprensibile da sola.`);
      } else if (m.type === "external") {
        say(`[richiesta via MCP dal client "${m.from}"] ${m.text}\nChi scrive legge solo le tue risposte: intervista se serve. Push, deploy, spese, invii e azioni distruttive li approva solo ${owner} di persona.`);
      } else if (m.type === "notify" && m.event === "service_down") {
        say(`[avviso yano] servizio guasto: ${m.reason}\nControlla con yano_health e sistema ciò che puoi. Avvisa ${owner} solo se non riesci.`);
      } else if (m.type === "notify") {
        const todo = m.event === "task_done"
          ? "Leggi yano_status e riferisci a " + owner + " il risultato in poche righe, con il percorso del diario, senza fare domande."
          : m.event === "slow"
          ? "Controlla con yano_status. Se sta avanzando non fare nulla; se gira a vuoto, annullalo o dai indicazioni."
          : m.event === "still_blocked"
          ? "È ancora fermo: leggi yano_status, capisci perché e sbloccalo ora con yano_retry e indicazioni nuove. Se serve una sua decisione, chiedigliela."
          : "Occupatene tu (yano_status, controlli da shell, yano_retry con indicazioni). Interpella " + owner + " solo se serve davvero una sua decisione.";
        const extra = `${m.diary && m.event === "task_done" ? `\nDiario: ${m.diary}` : ""}${m.pending ? `\nComando in attesa di autorizzazione: ${m.pending}\nChiedi a chi ha richiesto il lavoro (spiegando cosa si perderebbe) e registra la sua risposta con yano_approve. Non decidere tu.` : ""}`;
        say(`[avviso yano] task ${m.taskId} "${m.title}": ${m.event}${m.step ? ` (${m.step})` : ""}${m.reason ? `. ${m.reason}` : ""}\n${todo}${extra}`);
      }
    });
  });

  pi.on("session_shutdown", async () => {
    if (!client) return;
    await client.send(T.presence(me), { online: false }, { retain: true }).catch(() => {});
    await client.endAsync();
    client = undefined;
  });

  if (me === "orchestrator") {
    const tell = (msg: object) => client?.connected && call(msg).catch(() => {});
    pi.on("agent_start", async () => void (spoken = ""));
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
    tool("yano_create_task", "Crea un task per un team (worktree e agenti in Herdr). Solo dopo l'intervista e l'ok esplicito di chi chiede: poi il lavoro va avanti da solo fino al merge", Type.Object({ project: Type.Optional(Type.String({ description: "percorso assoluto del repository git; si può omettere se il team ha projectRequired false" })), playbook: Type.Optional(Type.String({ description: "flusso di lavoro del team (vedi yano_teams), se ne ha più di uno" })), title: Type.String(), description: Type.String({ description: "il brief completo concordato" }), team: Type.String(), images: Type.Optional(Type.Array(Type.String({ description: "percorsi assoluti di immagini dell'utente (mockup, screenshot del difetto) che il team deve guardare" }))) }), (p) => call({ op: "create", ...p }));
    tool("yano_health", "Controlla davvero tutti i servizi: herdr, mqtt, llmproxy, modello, MCP, CLI, skill", Type.Object({}), () => call({ op: "health" }));
    tool("yano_status", "Stato di tutti i task, o dettaglio di uno", Type.Object({ taskId: Type.Optional(Type.String()) }), (p) => call({ op: "status", ...p }));
    tool("yano_retry", "Riprende un task bloccato, passando un'indicazione o la decisione dell'utente", Type.Object({ taskId: Type.String(), note: Type.String() }), (p) => call({ op: "retry", ...p }));
    tool("yano_approve", "Registra la risposta di chi ha chiesto il lavoro su un comando che può perdere dati (mai di tua iniziativa)", Type.Object({ taskId: Type.String(), ok: Type.Boolean(), by: Type.String({ description: "chi ha deciso e da dove, es. nome via chat o Telegram" }) }), (p) => call({ op: "approve", ...p }));
    tool("yano_close", "Annulla un task e chiude i suoi agenti", Type.Object({ taskId: Type.String() }), (p) => call({ op: "close", ...p }));
    tool("yano_recurring", "Richieste ricorrenti (quando l'utente chiede di fare qualcosa a cadenza fissa): list, add, edit, remove. `when`: \"HH:MM\" (ogni giorno) o cron a 5 campi in ora locale, es. \"0 9 * * 1\" = lunedì alle 9", Type.Object({ action: Type.String({ description: "list | add | edit | remove" }), id: Type.Optional(Type.String()), when: Type.Optional(Type.String()), text: Type.Optional(Type.String({ description: "la richiesta completa, comprensibile senza questa conversazione" })), enabled: Type.Optional(Type.Boolean()) }), (p) => call({ op: "recurring", ...p }));
    return;
  }

  const [taskId, role] = me.split(".");

  // Team che lavorano su server veri: ssh solo verso la rete Tailscale, comandi rischiosi solo se autorizzati.
  if (process.env.YANO_REMOTE) {
    const guard = await import(pathToFileURL(path.join(process.env.YANO_ROOT!, "src", "guard.mjs")).href);
    const { execFile } = await import("node:child_process");
    const refuse = async (command: string, why: string) => {
      const r: any = await call({ op: "guard", taskId, role, command, why });
      if (r.allowed) return null;
      return r.denied
        ? `Negato: chi ha chiesto il lavoro non autorizza questo comando (${why}). Trova un'altra strada.`
        : `Fermato: ${why}. Serve l'autorizzazione di chi ha chiesto il lavoro. Consegna con verdict "needs_user" spiegando il comando, cosa si perderebbe e l'alternativa.`;
    };
    pi.on("tool_call", async (event: any) => {
      if (event.toolName !== "bash") return;
      const command = String(event.input?.command ?? "");
      const blocked = guard.localBlock(command);
      if (blocked) return { block: true, reason: blocked };
      const why = guard.dataLoss(command);
      // Cancellare file del proprio worktree (percorsi relativi) si recupera da git.
      if (!why || (why === "cancella file" && !/\brm\b[^;&|]*\s(\/|~|\$|\.\.)/.test(command))) return;
      const reason = await refuse(command, why);
      if (reason) return { block: true, reason };
    });
    pi.registerTool({
      name: "yano_hosts",
      label: "yano hosts",
      description: "Elenca i server raggiungibili (nodi della rete Tailscale)",
      parameters: Type.Object({}),
      async execute() {
        return text(guard.tailnet().map((p: any) => `${p.name}  ${p.os}  ${p.online ? "acceso" : "spento"}  ${p.ips[0] ?? ""}`).join("\n"));
      },
    });
    pi.registerTool({
      name: "yano_ssh",
      label: "yano ssh",
      description: "Esegue un comando su un server della rete Tailscale. Un comando per volta, non interattivo (usa sudo -n). I comandi che possono far perdere dati richiedono autorizzazione",
      parameters: Type.Object({
        host: Type.String({ description: "nome Tailscale, IP o alias ssh; anche utente@host" }),
        command: Type.String(),
        timeoutSeconds: Type.Optional(Type.Number({ description: "predefinito 120, massimo 900" })),
      }),
      async execute(_id: string, p: any) {
        const why = guard.dataLoss(p.command);
        if (why) {
          const reason = await refuse(`[${p.host}] ${p.command}`, why);
          if (reason) throw new Error(reason);
        }
        const target = guard.resolveTarget(p.host, undefined, undefined, (process.env.YANO_SSH_USERS ?? "").split(",").filter(Boolean));
        const timeout = Math.min(Math.max(p.timeoutSeconds ?? 120, 5), 900) * 1000;
        const r: any = await new Promise((resolve) => {
          const child = execFile("ssh", [...target.args, "--", p.command], { timeout, maxBuffer: 8 * 1024 * 1024 }, (err: any, stdout, stderr) => resolve({ code: err ? err.code ?? err.signal ?? 1 : 0, stdout, stderr }));
          child.stdin?.end();
        });
        const out = `${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`;
        const shown = out.length > 20_000 ? `${out.slice(0, 5000)}\n…\n${out.slice(-15_000)}` : out;
        if (r.code !== 0) throw new Error(`${target.peer}: uscita ${r.code}\n${shown}`);
        return text(`${target.peer}: ok\n${shown}`);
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
      defects: Type.Optional(Type.Array(Type.Object({ step: Type.String(), text: Type.String() }))),
    }),
    async execute(_id, p) {
      await call({ op: "submit", taskId, role, result: { ...p, models: [...served], tools: used.tools, actions: used.actions, errors: used.errors } });
      if (current?.id === p.assignmentId) current = null;
      return text("Consegna accettata. Fermati: il prossimo incarico arriverà da solo.");
    },
  });

  // Si ferma senza consegnare: due richiami immediati, poi se ne occupa il watchdog del motore.
  pi.on("agent_settled", async () => {
    if (current && current.reminders++ < 2) say(`L'incarico ${current.id} è ancora aperto: completalo e chiama yano_submit.`);
  });
}
