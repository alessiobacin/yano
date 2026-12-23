import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(fs.readFileSync(path.join(root, "config", "limits.json"), "utf8"));
const fields = ["contextTokens", "compactions", "stepInferences", "stepTokens", "taskTokens", "planInferences"];
const doc = fs.readFileSync(path.join(root, "docs", "api-contract.md"), "utf8");
const flat = doc.replace(/\s+/g, " ");
const actions = new Set(["resume", "grant", "split", "postpone", "cancel"]);
const ledgerKeys = ["id", "at", "level", "by", "role", "field", "from", "to", "amount", "why", "round"];

// L'adapter reale usa HOME/TMPDIR/config attiva dentro il tmp della suite.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "limits-contract-"));
process.env.HOME = path.join(tmp, "home");
process.env.TMPDIR = process.env.TMP = process.env.TEMP = tmp;
process.env.YANO_HOME = path.join(tmp, "yano-home");
process.env.YANO_WORK = path.join(tmp, "work");
fs.mkdirSync(process.env.HOME, { recursive: true });
for (const field of Object.values(config.fields)) delete process.env[field.env];
const { limits: consumptionLimits, hardStops, taskCapReason } = await import("../src/consumption.mjs");
const { effectiveLimits } = await import("../src/limits.mjs");

function includes(text, label = text) {
  assert.ok(flat.includes(text.replace(/\s+/g, " ")), `contratto incompleto: ${label}`);
}

function section(name) {
  const start = doc.indexOf(`### \`${name}\``);
  assert.notEqual(start, -1, `manca la sezione ${name}`);
  const rest = doc.slice(start);
  const match = /\n### |\n## /.exec(rest.slice(1));
  return (match ? rest.slice(0, match.index + 1) : rest).replace(/\s+/g, " ");
}

function example(id) {
  const marker = `<!-- ${id} -->`;
  const start = doc.indexOf(marker);
  assert.notEqual(start, -1, `manca esempio ${id}`);
  const match = /^```json\n([\s\S]*?)\n```/m.exec(doc.slice(start + marker.length));
  assert.ok(match, `esempio ${id}: blocco JSON mancante`);
  return JSON.parse(match[1]);
}

test("contratto limiti: task.status, step.status e tutte le transizioni sono espliciti", () => {
  for (const text of [
    "**`task.status`**, non nuovi valori di `step.status`",
    "`waiting_decision`: la decisione spetta al manager/CTO (L1)",
    "`waiting_user`: la decisione spetta all'utente (L3)",
    "`step.status = \"blocked\"`",
    "`step.blockedBy.kind = \"limits\"`",
    "| `running` | L0 apre L1/L2 | `waiting_decision` |",
    "| `waiting_decision` | L2 chiede la scelta utente | `waiting_user` |",
    "grant o resume, senza altre attese limits | `running`",
    "split, postpone o cancel | `cancelled`",
    "errore di validazione/consegna | stato e pending invariati",
    "**L0 worker**: `running` → `waiting_decision`",
    "Un nuovo superamento del tetto L1 apre `waiting_decision` con `pending.level = 2`",
    "Un nuovo superamento del tetto L2 apre `waiting_user` con `pending.level = 3`",
    "`notifier.raise`, quindi anche Telegram",
  ]) includes(text);
});

test("contratto limiti: attesa limits esclude retry/owner e riapre solo il passo pending", () => {
  includes("`limits` entra in `HOLD_KINDS`");
  includes("`stuckTick` ha per esso un ramo dedicato che non lo mette in `waiting` e non chiama `decideStuck`");
  includes("`decideHeld` e `decideStuck` lo escludono esplicitamente");
  includes("niente retry automatici, `notifyOrch`, `notifier.raise` owner, timeout dei 120 minuti o logica `extraTokens`");
  includes("notifiche ed escalation appartengono solo alla scala L0→L3, senza doppie Telegram");
  includes("helper engine mirato, non `retry()` globale");
  includes("senza azzerare round/escalations degli altri passi");
  includes("`limitsGrant` e `limitsAnswer` non possono invocare `retry()`");
  includes("Se è ancora oltre risponde `LIMIT_STILL_EXCEEDED`");
  includes("niente loop di domande");
});

test("contratto limiti: pending ha domanda e proposte valide, attese multiple incluse", () => {
  const pending = example("limits-pending-example");
  assert.ok(pending.id);
  assert.equal(pending.kind, "limits");
  assert.ok(fields.includes(pending.field));
  assert.ok(pending.question.trim());
  assert.ok(Number.isInteger(pending.level) && pending.level >= 1 && pending.level <= 3);
  assert.ok(pending.proposals.length >= 2);
  assert.equal(new Set(pending.proposals.map((p) => p.id)).size, pending.proposals.length);
  for (const proposal of pending.proposals) {
    assert.ok(proposal.id);
    assert.ok(actions.has(proposal.action));
  }
  const grant = pending.proposals.find((p) => p.action === "grant");
  const split = pending.proposals.find((p) => p.action === "split");
  assert.ok(grant.to > pending.from);
  assert.equal(grant.amount, grant.to - pending.from);
  assert.ok(split.tasks.length >= 2);
  includes("`pending.id` è obbligatorio e univoco dentro il task");
  includes("`task.pending` è la domanda attiva, una alla volta");
  includes("la risposta vale solo per `task.pending.id` e `task.pending.step`");
  includes("gli altri `blockedBy` restano intatti");
  includes("Solo quando non resta alcun `blockedBy.kind = \"limits\"`");
  includes("La vista completa con `question`/`proposals` è quella dell'op `status` del daemon e della notifica");
  includes("`engine.summarize` continua a esporre soltanto `{kind, label}`");
});

test("contratto limiti: tutte le sei soglie e i default legacy sono nel contratto", () => {
  for (const field of fields) {
    assert.ok(config.fields[field]);
    includes(`\`${field}\``, `campo non documentato: ${field}`);
    assert.equal(config.fields[field].rounds["1"], "L1");
  }
  includes("`rounds[\"1\"]` seleziona il livello L1");
  includes("**assoluto** di `levels.L<level>`");
  includes("omesso vale **`taskTokens`**");
  includes("I vecchi `tokens`/`reason` sono alias di `amount`/`why`");
  includes("massimo 10M per volta, mai oltre il doppio del tetto base");
});

test("contratto limiti: ledger, esempio L2 e motivazione sono concreti", () => {
  const request = example("limits-grant-request-example");
  const response = example("limits-grant-response-example");
  for (const key of ["taskId", "role", "level", "field", "to", "why", "closeTask"]) {
    assert.ok(Object.hasOwn(request, key), `grant input: manca ${key}`);
  }
  assert.equal(request.level, 2);
  assert.equal(response.level, 2);
  assert.equal(response.grant.by, "orchestrator");
  for (const key of ledgerKeys) assert.ok(Object.hasOwn(response.grant, key), `ledger: manca ${key}`);
  assert.equal(response.amount, response.to - response.from);
  assert.equal(response.grant.amount, response.grant.to - response.grant.from);
  assert.equal(response.pending, null);
  includes("**`by` non è un input**");
  includes("`role` è il ruolo di destinazione");
  includes("le frasi esatte `serve continuare`");
  includes("`LIMIT_CLOSE_JUSTIFICATION_REQUIRED`");
  includes("con `closeTask === true` basta `why` non vuota");
  includes("senza scrivere alcun grant");
});

test("contratto limiti: grant alimenta davvero hardStops senza doppio conteggio legacy", () => {
  includes("`effectiveLimits` in `src/limits.mjs` resta una funzione pura di configurazione");
  includes("**non** accetta `task`/`grants`");
  includes("L'adapter `consumption.limits` riceve anche `{task}`");
  includes("toglie `task` dalle opzioni prima di chiamare `effectiveLimits`");
  includes("Il grant per-campo ha precedenza su `round/stepExtra`, ruolo/team, livello e env");
  includes("l'ultimo grant valido per campo sostituisce il valore effettivo base, anche quando l'env è più alto");
  includes("`eff[field] = grant.to`");
  includes("`eff.taskTokens = grant.to - legacyExtra`");
  includes("`selectorFor` continua a fornire il round da `stepExtra`, senza ricalcolarlo dal grant");
  includes("`taskSelector` passa il task");
  includes("senza contare due volte la proroga");
  includes("nella scelta del grant vale quindi `grant > env`");
  includes("Un `lim` esplicito passato a `hardStops`, `taskCapReason`, `checkLive` o `checkTasks` riceve comunque i grant del task");
  includes("campi di passo si applicano solo se `grant.role` coincide con il role del selector");
  includes("`taskTokens` è task-wide e si applica anche con un role diverso o assente");
});

test("contratto limiti: ogni op dichiara input, output completo ed errori", () => {
  const common = ["TASK_NOT_FOUND", "LIMIT_PENDING_MISSING", "LIMIT_LEVEL_EXHAUSTED", "LIMIT_CAP_EXCEEDED", "LIMIT_ROLE_MISMATCH", "LIMIT_INPUT_INVALID"];
  const expectations = {
    limitsGrant: [...common, "LIMIT_CLOSE_JUSTIFICATION_REQUIRED"],
    extend: common,
    orchExtend: [...common, "LIMIT_CLOSE_JUSTIFICATION_REQUIRED"],
    limitsAnswer: [...common, "LIMIT_PROPOSAL_INVALID", "LIMIT_SPLIT_INVALID", "LIMIT_STILL_EXCEEDED"],
  };
  for (const [name, codes] of Object.entries(expectations)) {
    const text = section(name);
    for (const key of ["taskId", "role", "field", "to", "amount", "why", "grant", "pending", "status"]) {
      assert.ok(text.includes(key), `${name}: chiave assente o non esplicita: ${key}`);
    }
    for (const code of codes) assert.ok(text.includes(`\`${code}\``), `${name}: errore assente: ${code}`);
    assert.ok(text.includes("Errori:"), `${name}: esiti di errore non dichiarati nella sezione`);
  }
  for (const key of ledgerKeys) {
    assert.ok(section("extend").includes(key), `extend: output ledger senza ${key}`);
    assert.ok(section("orchExtend").includes(key), `orchExtend: output ledger senza ${key}`);
    assert.ok(section("limitsAnswer").includes(key), `limitsAnswer: output ledger senza ${key}`);
  }
});

test("contratto limiti: identità per livello/canale e azioni finali non ambigue", () => {
  includes("| `limitsGrant` | L2 | orchestrator, op daemon/MCP | `orchestrator` |");
  includes("| `orchExtend` / `yano_extend` | L2 | orchestrator, op daemon/MCP | `orchestrator` |");
  includes("| `extend` | L3 | utente, CLI/MCP | `env.owner()` |");
  includes("utente CLI | `env.owner()` |");
  includes("Nessun percorso Telegram chiama `limitsAnswer`");
  includes("il suffisso \"da Telegram\" NON si scrive mai in `grants[].by`");
  includes("nome in `playbook.escalateTo`");
  includes("`limitsGrant`, `limitsAnswer` e `orchExtend` restano assenti da `TEAM_OPS` e host-only come `extend`");
  includes("il gate team restituisce errore di permesso senza mutazioni");
  includes("`payload.by` viene sempre ignorato/eliminato");
  includes("`by` viene sovrascritto con l'identità canonica del canale prima di chiamare engine/op");
  includes("non sostituisce ignoramento e sovrascrittura host");
  includes("A L2 `limitsAnswer` con `grant` è rifiutato con `LIMIT_ROLE_MISMATCH`");
  includes("`split`, `postpone` e `cancel` non scrivono `task.grants`");
  includes("impediscono qualunque nuovo dispatch dell'origine");
  includes("per `cancel`, `followupIds = []`");
});

test("contratto limiti: split/postpone ereditano contesto e chiudono dopo create", () => {
  includes("ogni `create` riceve `project` assoluto, `team` e identificatore `playbook` dell'origine");
  includes("Non copia `port` né `worktree`");
  includes("riserva una porta e un worktree nuovi per ciascun successore");
  includes("L'ordine è create-prima/cancel-dopo");
  includes("Se una creazione o la transazione fallisce, l'origine resta in attesa");
  includes("successori già creati vengono annullati come compensazione");
});

test("contratto limiti: errori stabili e fallimento senza mutazioni", () => {
  for (const code of [
    "TASK_NOT_FOUND", "LIMIT_PENDING_MISSING", "LIMIT_LEVEL_EXHAUSTED", "LIMIT_CAP_EXCEEDED",
    "LIMIT_CLOSE_JUSTIFICATION_REQUIRED", "LIMIT_ROLE_MISMATCH", "LIMIT_INPUT_INVALID",
    "LIMIT_PROPOSAL_INVALID", "LIMIT_SPLIT_INVALID", "LIMIT_STILL_EXCEEDED",
  ]) includes(`\`${code}\``, `codice errore assente: ${code}`);
  includes("`action` accetta **esattamente** `resume`, `grant`, `split`, `postpone`, `cancel`");
  includes("Gli errori non cancellano il pending, non scrivono grant e non cambiano stato o tetti");
});

test("adapter limiti: il grant alza ciascuno dei sei campi senza doppio extraTokens", () => {
  const base = effectiveLimits({ level: "L0", role: "backend", config, env: {} });
  for (const field of fields) {
    const legacyExtra = field === "taskTokens" ? 5_000_000 : 0;
    const to = base[field] + legacyExtra + 1;
    const task = { extraTokens: legacyExtra, grants: [{ role: "backend", field, to }] };
    const got = consumptionLimits({ task, level: "L0", role: "backend", config, env: {} });
    const expected = field === "taskTokens" ? to - legacyExtra : to;
    assert.equal(got[field], expected, `${field}: grant non applicato`);
    if (field === "contextTokens") assert.equal(got.threshold, to);
    if (field === "taskTokens") assert.equal(got.taskTokens + legacyExtra, to, "extraTokens contato due volte");
  }
});

test("adapter limiti: hardStops usa il grant stepTokens persistito", () => {
  const stepTask = {
    id: "t-grant-step", status: "running",
    assignments: { backend: { step: "backend" } }, steps: {},
    grants: [{ role: "backend", field: "stepTokens", to: 16_000_000 }],
  };
  const beat = ["t-grant-step.backend", { busy: true, usage: { input: 13_000_000, output: 0, inferences: 1 } }];
  assert.deepEqual(hardStops([beat], [stepTask]), []);
  assert.match(hardStops([beat], [{ ...stepTask, grants: [] }])[0].why, /13 000 000 token in un passo/);
});

test("adapter limiti: taskCapReason usa il grant taskTokens persistito", () => {
  const task = {
    id: "t-grant-task", status: "running",
    steps: { backend: { usage: { input: 40_000_000, output: 0 } } },
    grants: [{ role: "backend", field: "taskTokens", to: 60_000_000 }],
  };
  assert.equal(taskCapReason(task), null);
  assert.match(taskCapReason({ ...task, grants: [] }), /40 000 000 tokens in the whole task \(cap 30 000 000\)/);
});

test("adapter limiti: taskCapReason non conta due volte extraTokens", () => {
  const task = {
    id: "t-grant-extra", status: "running", extraTokens: 5_000_000,
    steps: { backend: { usage: { input: 62_000_000, output: 0 } } },
    grants: [{ role: "backend", field: "taskTokens", to: 60_000_000 }],
  };
  assert.match(taskCapReason(task), /62 000 000 tokens in the whole task \(cap 60 000 000\)/);
  const within = { ...task, steps: { backend: { usage: { input: 40_000_000, output: 0 } } } };
  assert.equal(taskCapReason(within), null);
});

test("adapter limiti: grant batte round/env anche se più basso o altro ruolo", () => {
  const env = { YANO_LIMIT_STEP_TOKENS: "14000000" };
  const task = {
    stepExtra: { backend: 1 },
    grants: [{ role: "backend", field: "stepTokens", to: 16_000_000 }],
  };
  assert.equal(consumptionLimits({ task, role: "backend", config, env }).stepTokens, 16_000_000);
  const higherEnv = { YANO_LIMIT_STEP_TOKENS: "20000000" };
  assert.equal(consumptionLimits({ task, role: "backend", config, env: higherEnv }).stepTokens, 16_000_000);
  const lower = { ...task, grants: [{ role: "backend", field: "stepTokens", to: 10_000_000 }] };
  assert.equal(consumptionLimits({ task: lower, role: "backend", config, env }).stepTokens, 10_000_000);
  const wrongRole = { ...task, grants: [{ role: "frontend", field: "stepTokens", to: 20_000_000 }] };
  assert.equal(consumptionLimits({ task: wrongRole, role: "backend", config, env }).stepTokens, 14_000_000);
});

test("adapter limiti: lim esplicito riceve comunque i grant del task", () => {
  const lim = consumptionLimits({ level: "L0", role: "backend", config, env: {} });
  const stepTask = {
    id: "t-lim-step", status: "running",
    assignments: { backend: { step: "backend" } }, steps: {},
    grants: [{ role: "backend", field: "stepTokens", to: 16_000_000 }],
  };
  const beat = ["t-lim-step.backend", { busy: true, usage: { input: 13_000_000, output: 0, inferences: 1 } }];
  assert.equal(hardStops([beat], [{ ...stepTask, grants: [] }], lim).length, 1);
  assert.deepEqual(hardStops([beat], [stepTask], lim), []);
  const capTask = {
    id: "t-lim-cap", status: "running",
    steps: { backend: { usage: { input: 40_000_000, output: 0 } } },
    grants: [{ role: "backend", field: "taskTokens", to: 60_000_000 }],
  };
  assert.match(taskCapReason({ ...capTask, grants: [] }, lim), /40 000 000 tokens in the whole task \(cap 30 000 000\)/);
  assert.equal(taskCapReason(capTask, lim), null);
});

test("adapter limiti: selector senza role ignora i grant di passo, taskTokens resta task-wide", () => {
  const stepOnly = { grants: [{ role: "backend", field: "stepTokens", to: 20_000_000 }] };
  assert.equal(consumptionLimits({ task: stepOnly, config, env: {} }).stepTokens, 8_000_000);
  const taskWide = { grants: [{ role: "frontend", field: "taskTokens", to: 60_000_000 }] };
  assert.equal(consumptionLimits({ task: taskWide, role: "backend", config, env: {} }).taskTokens, 60_000_000);
});
