// Le operazioni fisse al posto della shell e la validazione di project/images, viste dal motore.
// Bus MQTT vero, servizi e container finti: nessun docker, nessuna rete esterna.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";

test("motore: service, logs, design, import e argomenti di create/queue", { timeout: 60_000 }, async () => {
  const { Aedes } = await import("aedes");
  const aedes = await Aedes.createBroker();
  const server = createServer(aedes.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-tools-daemon-"));
  process.env.YANO_HOME = path.join(tmp, "home");
  process.env.YANO_WORK = path.join(tmp, "work");
  process.env.YANO_BROKER = `mqtt://127.0.0.1:${server.address().port}`;
  // Home finta dell'utente: i segreti veri non si toccano.
  const USER_HOME = path.join(tmp, "user");
  fs.mkdirSync(path.join(USER_HOME, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(USER_HOME, ".ssh", "foto.png"), "x");
  process.env.HOME = USER_HOME;

  const project = path.join(tmp, "app");
  fs.mkdirSync(project);
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(project, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-m", "init");
  const projectsApi = await import("../src/projects.mjs");
  projectsApi.register(project);

  // Un team in container finto: per `logs` serve un team che dichiari il container.
  const boxDir = path.join(process.env.YANO_WORK, "teams", "scatola");
  fs.mkdirSync(path.join(boxDir, "prompts"), { recursive: true });
  fs.writeFileSync(path.join(boxDir, "team.json"), JSON.stringify({ name: "scatola", description: "team in container", playbook: "feature", container: { cpus: 2, memory: "2g" }, agents: { lead: { prompt: "lead.md" } } }));
  fs.writeFileSync(path.join(boxDir, "prompts", "lead.md"), "Sei il lead.\n");
  // Un team che NON gira in container: per l'errore «non gira in container».
  const plainDir = path.join(process.env.YANO_WORK, "teams", "fuoribox");
  fs.mkdirSync(path.join(plainDir, "prompts"), { recursive: true });
  fs.writeFileSync(path.join(plainDir, "team.json"), JSON.stringify({ name: "fuoribox", description: "team sul Mac", playbook: "feature", agents: { lead: { prompt: "lead.md" } } }));
  fs.writeFileSync(path.join(plainDir, "prompts", "lead.md"), "Sei il lead.\n");

  const { startDaemon } = await import("../src/daemon.mjs");
  const { connect, request } = await import("../src/bus.mjs");
  const real = await import("../src/herdr.mjs");
  const fakeHerdr = { agentCommand: real.agentCommand, launchScript: real.launchScript, openTab: () => ({ tab: "w:1" }), closeTab: () => {}, alert: () => {} };
  const ok = async (name = "x") => ({ name, ok: true, detail: "finto" });
  const health = {
    checkBroker: () => ok("mqtt"), checkLlm: () => ok("llmproxy"), checkTeam: async () => [], checkAll: async () => [], report: () => "",
    startBroker: async () => {}, checkVault: () => ok("segreti"), restartVault: async () => {}, checkGateway: () => ok("gateway"), checkMemory: () => ok("memoria"),
  };
  const dockerCalls = [];
  const boxes = {
    boxName: (team) => `yano-${team}`,
    running: () => true,
    docker: (args) => { dockerCalls.push(args); return "riga di log\n"; },
  };
  const daemon = startDaemon({ tests: { sandbox: false }, boxed: () => false, herdr: fakeHerdr, health, boxes, log: () => {}, graceMs: 0, tickMs: 0, watch: { idleMs: 0, nudgeEveryMs: 0, maxNudges: 0, maxRestarts: 0 } });
  const client = connect();
  await new Promise((r) => client.once("connect", r));
  const call = async (msg) => request(client, msg, 5000);

  try {
    // --- service ---
    const badName = await call({ op: "service", action: "status", name: "stampante" });
    assert.equal(badName.ok, false);
    assert.match(badName.error, /servizio sconosciuto: stampante \(ammessi: broker, vault, gateway, memory, orchestrator, engine\)/);
    const badAction = await call({ op: "service", action: "riavvia", name: "broker" });
    assert.equal(badAction.ok, false);
    assert.match(badAction.error, /azione sconosciuta: riavvia/);
    const engineRestart = await call({ op: "service", action: "restart", name: "engine" });
    assert.equal(engineRestart.ok, false);
    assert.match(engineRestart.error, /yano up/);
    const engineStatus = await call({ op: "service", action: "status", name: "engine" });
    assert.equal(engineStatus.ok, true);
    assert.equal(engineStatus.data.name, "engine");

    // --- logs ---
    const notBoxed = await call({ op: "logs", team: "fuoribox" });
    assert.equal(notBoxed.ok, false);
    assert.match(notBoxed.error, /non gira in container/);
    const tooMany = await call({ op: "logs", team: "scatola", lines: 100000 });
    assert.equal(tooMany.ok, true, tooMany.error);
    assert.deepEqual(dockerCalls.at(-1), ["logs", "--tail", "200", "yano-scatola"], "le righe non sono limitate a 200");
    assert.equal(tooMany.data.container, "yano-scatola");
    // Container spento: errore esplicito, non un finto successo.
    boxes.running = () => false;
    const off = await call({ op: "logs", team: "scatola" });
    assert.equal(off.ok, false);
    assert.match(off.error, /non è avviato/);
    boxes.running = () => true;

    // --- design ---
    const list = await call({ op: "design", action: "list" });
    assert.equal(list.ok, true, list.error);
    assert.ok(Array.isArray(list.data.brands));
    const brand = await call({ op: "design", action: "brand", team: "dev", name: "apple2", project });
    assert.equal(brand.ok, false);
    assert.match(brand.error, /marchio non ammesso/);
    // design non scrive fuori dai progetti registrati: né cartelle esterne, né la repo di yano, né link.
    const outsideDir = path.join(tmp, "fuori-design");
    fs.mkdirSync(outsideDir);
    const unregistered = await call({ op: "design", action: "brand", team: "dev", name: "apple", project: outsideDir });
    assert.equal(unregistered.ok, false);
    assert.match(unregistered.error, /progetto non registrato/);
    assert.equal(fs.existsSync(path.join(outsideDir, "DESIGN.md")), false, "design ha scritto fuori perimetro");
    const yanoSub = await call({ op: "design", action: "brand", team: "dev", name: "apple", project: path.join(process.cwd(), "src") });
    assert.equal(yanoSub.ok, false);
    assert.match(yanoSub.error, /progetto non ammesso|progetto non registrato/);
    const escape = path.join(project, "uscita-design");
    fs.symlinkSync(outsideDir, escape);
    const viaLink = await call({ op: "design", action: "brand", team: "dev", name: "apple", project: escape });
    assert.equal(viaLink.ok, false);
    assert.match(viaLink.error, /progetto non registrato|percorso fuori dal progetto|progetto non ammesso/);
    assert.equal(fs.existsSync(path.join(outsideDir, "DESIGN.md")), false, "design è uscito dal progetto con un link");
    const designAction = await call({ op: "design", action: "copia" });
    assert.equal(designAction.ok, false);
    assert.match(designAction.error, /azione sconosciuta: copia/);

    // --- import: piano senza scritture, token monouso ---
    const source = path.join(tmp, "team-src");
    fs.mkdirSync(path.join(source, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(source, "team.json"), JSON.stringify({ name: "prova", description: "team di prova", playbook: "feature", agents: { lead: { prompt: "lead.md" } } }));
    fs.writeFileSync(path.join(source, "prompts", "lead.md"), "Sei il lead.\n");
    const outside = path.join(process.env.YANO_WORK, "teams", "prova");
    const plan = await call({ op: "teamPlan", source, all: true, outside: true });
    assert.equal(plan.ok, true, plan.error);
    assert.equal(typeof plan.data.token, "string");
    assert.match(plan.data.plan, /team prova/);
    assert.equal(fs.existsSync(outside), false, "teamPlan non deve scrivere niente");

    const noToken = await call({ op: "teamImport", token: "inventato" });
    assert.equal(noToken.ok, false);
    assert.match(noToken.error, /autorizzazione scaduta o diversa: rifai teamPlan/);

    const imported = await call({ op: "teamImport", token: plan.data.token });
    assert.equal(imported.ok, true, imported.error);
    assert.deepEqual(imported.data.imported, ["prova"]);
    assert.ok(fs.existsSync(outside), "teamImport non ha scritto il team");
    const again = await call({ op: "teamImport", token: plan.data.token });
    assert.equal(again.ok, false, "il token deve valere una volta sola");
    assert.match(again.error, /autorizzazione scaduta o diversa/);

    // TOCTOU: se la sorgente cambia fra il piano e il sì, il token non vale più.
    const source2 = path.join(tmp, "team-src2");
    fs.mkdirSync(path.join(source2, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(source2, "team.json"), JSON.stringify({ name: "prova2", description: "team di prova", playbook: "feature", agents: { lead: { prompt: "lead.md" } } }));
    fs.writeFileSync(path.join(source2, "prompts", "lead.md"), "Sei il lead.\n");
    const plan2 = await call({ op: "teamPlan", source: source2, all: true, outside: true });
    assert.equal(plan2.ok, true, plan2.error);
    fs.writeFileSync(path.join(source2, "prompts", "lead.md"), "Sei cambiato dopo il piano.\n");
    const changed = await call({ op: "teamImport", token: plan2.data.token });
    assert.equal(changed.ok, false, "il contenuto non approvato è stato importato");
    assert.match(changed.error, /autorizzazione scaduta o diversa: rifai teamPlan/);
    assert.equal(fs.existsSync(path.join(process.env.YANO_WORK, "teams", "prova2")), false, "niente è stato scritto");

    // --- argomenti di create ---
    const created = async (msg) => call({ op: "create", team: "dev", description: "b", ...msg });
    const sshProject = await created({ project: path.join(USER_HOME, ".ssh"), title: "x", description: "b" });
    assert.equal(sshProject.ok, false);
    assert.match(sshProject.error, /progetto non ammesso/);
    // La radice della repo di yano è ammessa per i task (provata in projects-tools); le sue sottocartelle no.
    const yanoRepo = await created({ project: path.join(process.cwd(), "src"), title: "x", description: "b" });
    assert.equal(yanoRepo.ok, false);
    assert.match(yanoRepo.error, /progetto non ammesso/);
    const idRsa = path.join(tmp, "cartella", "id_rsa.png");
    fs.mkdirSync(path.dirname(idRsa));
    fs.writeFileSync(idRsa, "chiave");
    const keyImage = await created({ project, title: "x", description: "b", images: [idRsa] });
    assert.equal(keyImage.ok, false);
    assert.match(keyImage.error, /immagine non ammessa/);
    const envImage = path.join(tmp, "cartella", ".env.png");
    fs.writeFileSync(envImage, "x");
    const envPng = await created({ project, title: "x", description: "b", images: [envImage] });
    assert.equal(envPng.ok, false);
    assert.match(envPng.error, /immagine non ammessa/);
    const sshImage = await created({ project, title: "x", description: "b", images: [path.join(USER_HOME, ".ssh", "foto.png")] });
    assert.equal(sshImage.ok, false);
    assert.match(sshImage.error, /immagine non ammessa/);
    const missingImage = await created({ project, title: "x", description: "b", images: [path.join(tmp, "manca.png")] });
    assert.equal(missingImage.ok, false);
    // Un'immagine vera (cartella temporanea) continua a funzionare.
    const goodImage = path.join(tmp, "mockup.png");
    fs.writeFileSync(goodImage, "png");
    const made = await created({ project, title: "con immagine", description: "b", images: [goodImage] });
    assert.equal(made.ok, true, made.error);
    const task = daemon.tasks.get(made.data.id);
    assert.equal(task.images.length, 1);
    assert.ok(fs.existsSync(task.images[0]), "la copia dell'immagine non c'è");

    // --- argomenti di queue add ---
    const before = (await call({ op: "queue", action: "list" })).data.items.length;
    for (const msg of [
      { project: path.join(USER_HOME, ".ssh"), title: "x" },
      { project: path.join(process.cwd(), "src"), title: "x" },
      { project, title: "x", images: [idRsa] },
      { project, title: "x", images: [path.join(tmp, "manca.png")] },
    ]) {
      const r = await call({ op: "queue", action: "add", description: "b", ...msg });
      assert.equal(r.ok, false, `accettato: ${JSON.stringify(msg)}`);
    }
    const after = (await call({ op: "queue", action: "list" })).data.items.length;
    assert.equal(after, before, "una voce non valida non deve entrare in coda");
    const queued = await call({ op: "queue", action: "add", project, title: "voce buona", description: "b" });
    assert.equal(queued.ok, true, queued.error);

    // L'import non scrive mai nella repo di yano, nemmeno se lo strumento chiede outside: false.
    const source3 = path.join(tmp, "team-src3");
    fs.mkdirSync(path.join(source3, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(source3, "team.json"), JSON.stringify({ name: "prova3", description: "team di prova", playbook: "feature", agents: { lead: { prompt: "lead.md" } } }));
    fs.writeFileSync(path.join(source3, "prompts", "lead.md"), "Sei il lead.\n");
    const plan3 = await call({ op: "teamPlan", source: source3, all: true, outside: false });
    assert.equal(plan3.ok, true, plan3.error);
    const imp3 = await call({ op: "teamImport", token: plan3.data.token });
    assert.equal(imp3.ok, true, imp3.error);
    assert.ok(fs.existsSync(path.join(process.env.YANO_WORK, "teams", "prova3")), "il team non è finito fuori dalla repo");
    assert.equal(fs.existsSync(path.join(process.cwd(), "teams", "prova3")), false, "l'import ha scritto nella repo di yano");

    // I cloni degli esperimenti dell'analista vivono in ~/.yano/experiments/eN: la coda li accetta.
    const clone = path.join(process.env.YANO_HOME, "experiments", "e1");
    fs.mkdirSync(clone, { recursive: true });
    const experiment = await call({ op: "queue", action: "add", project: clone, title: "esperimento", description: "b" });
    assert.equal(experiment.ok, true, experiment.error);

    // Il registro non si scrive se il task non nasce.
    const fresh = path.join(tmp, "app-nuovo");
    fs.mkdirSync(fresh);
    const g2 = (...a) => execFileSync("git", a, { cwd: fresh, encoding: "utf8" });
    g2("init", "-b", "main");
    g2("config", "user.email", "t@t");
    g2("config", "user.name", "t");
    fs.writeFileSync(path.join(fresh, "a.txt"), "a\n");
    g2("add", "-A");
    g2("commit", "-m", "init");
    const failed = await created({ project: fresh, title: "x", description: "b", design: { library: "bootstrap" } });
    assert.equal(failed.ok, false, "la creazione doveva fallire sulla scelta di design");
    assert.ok(!projectsApi.list().includes(fs.realpathSync(fresh)), "una creazione fallita non deve registrare il progetto");

    // Riavvio: si attende che il servizio risponda, non si guarda subito.
    let brokerCalls = 0;
    health.checkBroker = async () => ({ name: "mqtt", ok: brokerCalls++ >= 3, detail: `prova ${brokerCalls}` });
    const restarted = await call({ op: "service", action: "restart", name: "broker" });
    assert.equal(restarted.ok, true, "il riavvio non ha atteso che il servizio rispondesse");

  } finally {
    client.end(true);
    await daemon.stop();
    aedes.close();
    server.close();
  }
});
