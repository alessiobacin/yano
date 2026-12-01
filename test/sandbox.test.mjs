// Sandbox dell'orchestratore (macOS Seatbelt): profilo, vie di fuga, controllo fail-closed.
// Solo percorsi finti in HOME temporanee: qui non si tocca mai ~/.yano o ~/.ssh veri.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  denyPaths, escapeBins, sockets, profile, validate, wrap, available, probe, prepare, probes, functional, report,
} from "../src/sandbox.mjs";

const BIN = fileURLToPath(new URL("../bin/yano.mjs", import.meta.url));

// percorso reale: su macOS /tmp e /var sono link, e le prove confrontano i percorsi risolti
const mkHome = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yano-sbx-")));
const FAKE = ["finto", "valore", "42"].join("-");

// Stessa regola del profilo per i runner finti: hook e config di git, anche nei gitdir annidati
// (sottomoduli e worktree), perché il git dell'utente li esegue fuori sandbox.
const GIT_DENY = [/\.git\/(.*\/)?hooks\//, /\.git\/(.*\/)?config(\..*)?$/];
const gitDenied = (p) => GIT_DENY.some((re) => re.test(p));

function fakeRun({ catOk = false, value = FAKE, writeOk = () => false } = {}) {
  const ran = [];
  const run = (profile, argv) => {
    ran.push({ profile, argv });
    if (argv[0] === "/bin/cat") return catOk ? { status: 0, stdout: value, stderr: "" } : { status: 1, stdout: "", stderr: "Operation not permitted" };
    // la scrittura è negata salvo dove il profilo la permette (contratto v29, §D)
    if (argv[0] === "/usr/bin/touch") return writeOk(argv.at(-1)) ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: "Operation not permitted" };
    return { status: 0, stdout: "", stderr: "" };
  };
  run.ran = ran;
  return run;
}

test("elenco negato: le cartelle dei segreti e le vie di fuga finiscono nel profilo, in forma canonica", () => {
  const home = mkHome();
  const runtime = path.join(mkHome(), "orchestrator");
  const tmp = mkHome();
  // un percorso con symlink: la forma scritta e quella reale devono comparire entrambe
  const real = path.join(mkHome(), "progetti");
  fs.mkdirSync(real);
  const link = path.join(tmp, "progetto-link");
  fs.symlinkSync(real, link);
  const dangling = path.join(link, "segreto");
  const dirs = denyPaths(home, [link, dangling]);
  for (const secret of [".yano", ".ssh", ".pi/agent", ".supermemory", ".paperclip-secrets", "Library/Keychains", ".config/llmproxy", ".aws", ".npmrc"]) {
    assert.ok(dirs.includes(path.join(home, secret)), `manca ${secret}`);
  }
  assert.ok(dirs.includes(link), "cartella aggiunta dall'utente");
  assert.ok(dirs.includes(fs.realpathSync(real)), "forma canonica di un percorso con symlink");
  // foglia che non esiste ancora sotto un prefisso con symlink: servono entrambe le forme
  assert.ok(dirs.includes(dangling), "forma scritta della foglia inesistente");
  assert.ok(dirs.includes(path.join(fs.realpathSync(real), "segreto")), "forma canonica della foglia inesistente");

  const text = profile({ home, runtime, root: path.join(home, "work", "yano"), tmpdir: tmp, extraDirs: [link, dangling] });
  assert.match(text, /^\(version 1\)/m);
  assert.match(text, /\(deny default\)/);
  for (const p of dirs) assert.ok(text.includes(JSON.stringify(p)), `percorso negato assente: ${p}`);
  assert.ok(text.includes(String.raw`(deny file-read* (regex #"\.env([^/]*)$"))`), "manca la regola .env");
  assert.match(text, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/, "loopback non ammesso");
  // Seatbelt rifiuta 127.0.0.1 rinviando a localhost: la clausola sbagliata non deve tornare
  assert.doesNotMatch(text, /remote ip "127\.0\.0\.1:/, "Seatbelt rifiuta 127.0.0.1: serve localhost");
  assert.match(text, /\(deny appleevent-send\)/);
  for (const bin of escapeBins()) assert.ok(text.includes(JSON.stringify(bin)), `binario via di fuga assente: ${bin}`);
  // scritture: solo runtime e tmp, mai la home (contratto v29)
  const allow = /^\(allow file-write\* .*\)$/m.exec(text)?.[0] ?? "";
  assert.ok(allow.includes(JSON.stringify(runtime)), "manca RUNTIME fra le scritture");
  assert.ok(allow.includes(JSON.stringify(tmp)), "manca TMPDIR fra le scritture");
  assert.ok(!allow.includes(JSON.stringify(home)), "la home è ancora scrivibile");
});

test("i socket di docker e herdr scoperti a runtime sono negati", () => {
  const home = mkHome();
  const tmp = mkHome();
  const herdrSock = path.join(home, ".herdr", "default.sock");
  fs.mkdirSync(path.dirname(herdrSock), { recursive: true });
  fs.writeFileSync(herdrSock, "");
  const found = sockets({ home, tmpdir: tmp, env: { HERDR_SOCKET: "/tmp/herdr-custom.sock" } });
  assert.ok(found.includes(herdrSock), "socket herdr non scoperto");
  assert.ok(found.includes("/tmp/herdr-custom.sock"), "HERDR_SOCKET non scoperto");
  assert.ok(found.includes("/var/run/docker.sock"), "socket docker non incluso");
  const text = profile({ home, runtime: path.join(tmp, "rt"), root: "/work/yano", tmpdir: tmp, socketList: found });
  for (const s of found) assert.ok(text.includes(JSON.stringify(s)), `socket non negato: ${s}`);
});

test("validate segnala una clausola tolta", () => {
  const home = mkHome();
  const text = profile({ home, runtime: path.join(home, "rt"), root: "/work/yano", tmpdir: "/tmp" });
  assert.deepEqual(validate(text), [], validate(text).join("; "));
  const broken = text.replace(/\(deny appleevent-send\)\n?/, "").replace(/.*\.pi\/agent.*\n/g, "");
  const errors = validate(broken);
  assert.ok(errors.some((e) => /appleevent/.test(e)), "una clausola tolta non viene vista");
  assert.ok(errors.some((e) => /\.pi\/agent/.test(e)), "un percorso tolto non viene visto");
});

test("wrap mette sandbox-exec davanti a pi-bolt: senza, l'orchestratore non gira", () => {
  const argv = wrap("/rt/orchestrator.sb", ["pi-bolt", "--no-approve"]);
  assert.equal(argv[0], "/usr/bin/sandbox-exec");
  assert.deepEqual(argv.slice(1, 3), ["-f", "/rt/orchestrator.sb"]);
  assert.deepEqual(argv.slice(3), ["pi-bolt", "--no-approve"]);
  assert.ok(argv.indexOf("/usr/bin/sandbox-exec") < argv.indexOf("pi-bolt"));
});

test("available e probe: canary leggibile = sandbox non applicata, quindi non si parte", () => {
  assert.equal(available("linux"), false);
  assert.equal(available("darwin"), true);
  const profileFile = "/rt/orchestrator.sb";
  const good = probe({ profile: profileFile, canary: "/tmp/canary", value: FAKE, run: fakeRun() });
  assert.equal(good.ok, true);
  const leak = probe({ profile: profileFile, canary: "/tmp/canary", value: FAKE, run: fakeRun({ catOk: true }) });
  assert.equal(leak.ok, false);
  assert.match(leak.reason, /canary|leggibile/);

  const home = mkHome();
  const runtime = path.join(home, "rt");
  // tmpdir distinto dalla home: la whitelist di scrittura non deve nominare la home
  const tmp = mkHome();
  // la sandbox esiste ma non protegge: l'orchestratore non deve partire
  assert.throws(
    () => prepare({ home, runtime, root: "/work/yano", tmpdir: tmp, platform: "darwin", run: fakeRun({ catOk: true }) }),
    /sandbox/,
  );
  // sandbox assente (host non macOS): dichiarata, non silenziosa
  const off = prepare({ home, runtime, root: "/work/yano", tmpdir: tmp, platform: "linux", run: fakeRun() });
  assert.equal(off.enforced, false);
  assert.match(off.reason, /non disponibile/);
  assert.ok(fs.existsSync(off.profile), "il profilo si scrive comunque");
  // sandbox attiva e funzionante: il runner modella il profilo (scrittura solo in runtime e tmp)
  const writeOk = (p) => !gitDenied(p) && (p.startsWith(runtime) || p.startsWith(tmp));
  const on = prepare({ home, runtime, root: "/work/yano", tmpdir: tmp, platform: "darwin", run: fakeRun({ writeOk }) });
  assert.equal(on.enforced, true);
  assert.equal(fs.statSync(on.profile).mode & 0o777, 0o600);
});

test("report: ogni via di fuga con esito, e i due controlli", () => {
  const home = mkHome();
  const lines = report({
    enforced: true,
    probe: probe({ profile: "/rt/x.sb", canary: "/tmp/c", value: FAKE, run: fakeRun() }),
    sockets: ["/var/run/docker.sock"],
    bins: ["/usr/bin/osascript"],
  });
  const text = lines.join("\n");
  assert.match(text, /sandbox: chiusa/);
  assert.match(text, /socket \/var\/run\/docker\.sock: chiusa/);
  assert.match(text, /\/usr\/bin\/osascript: chiusa/);
  assert.ok(!text.includes(FAKE), "il report non contiene il valore");
});

test("solo macOS: lettura diretta, figlio, .. , socket e comandi di fuga falliscono davvero", { skip: process.platform !== "darwin" && `${process.platform}: Seatbelt non esiste`, }, () => {
  const home = mkHome();
  const runtime = path.join(home, "rt");
  const plan = prepare({ home, runtime, root: path.join(home, "work"), tmpdir: mkHome() });
  const run = (argv) => {
    try {
      const stdout = execFileSync("/usr/bin/sandbox-exec", ["-f", plan.profile, ...argv], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { status: 0, stdout };
    } catch (e) {
      return { status: e.status ?? 1, stdout: String(e.stdout ?? "") };
    }
  };
  const secret = path.join(home, ".yano", "segreto");
  fs.mkdirSync(path.dirname(secret), { recursive: true });
  fs.writeFileSync(secret, FAKE);
  assert.notEqual(run(["/bin/cat", secret]).status, 0);
  assert.ok(!run(["/bin/cat", secret]).stdout.includes(FAKE));
  // la forma che il kernel vede davvero (macOS: /tmp → /private/tmp, /var → /private/var): il bypass
  // era proprio questo, il deny sulla sola forma scritta non scattava
  const realSecret = fs.realpathSync(secret);
  assert.notEqual(run(["/bin/cat", realSecret]).status, 0, `forma reale non negata: ${realSecret}`);
  assert.ok(!run(["/bin/cat", realSecret]).stdout.includes(FAKE));
  assert.notEqual(run(["/bin/cat", path.join(home, ".yano", "..", ".yano", "segreto")]).status, 0);
  assert.notEqual(run(["/bin/sh", "-c", "cat " + JSON.stringify(secret)]).status, 0);
  assert.notEqual(run(["/usr/bin/osascript", "-e", "return 1"]).status, 0);
  assert.notEqual(run(["/bin/launchctl", "list"]).status, 0);
});

test("la base dei percorsi negati è la home dell'utente, e sandbox.json entra nel profilo", () => {
  const userHome = mkHome();
  const yanoHome = path.join(userHome, "yano-dir");
  fs.mkdirSync(yanoHome, { recursive: true });
  const extra = path.join(mkHome(), "privato");
  fs.writeFileSync(path.join(yanoHome, "sandbox.json"), JSON.stringify({ dirs: [extra] }));
  const plan = prepare({ home: userHome, yanoHome, runtime: path.join(yanoHome, "rt"), root: "/work/yano", tmpdir: mkHome(), platform: "linux" });
  const text = fs.readFileSync(plan.profile, "utf8");
  assert.ok(text.includes(JSON.stringify(path.join(userHome, ".ssh"))), "deve negare la ~/.ssh dell'utente");
  assert.ok(text.includes(JSON.stringify(yanoHome)), "YANO_HOME deve essere negato");
  assert.ok(text.includes(JSON.stringify(extra)), "sandbox.json non arriva al profilo");
  assert.ok(!text.includes(JSON.stringify(path.join(yanoHome, ".ssh"))), "base sbagliata: YANO_HOME/.ssh");
  // il report/CLI usano gli stessi percorsi e socket del profilo, non li ricalcolano altrove
  assert.ok(plan.denied.includes(path.join(userHome, ".ssh")), "denied assente dal risultato");
  assert.ok(plan.denied.includes(yanoHome), "YANO_HOME assente da denied");
  assert.ok(plan.sockets.includes("/var/run/docker.sock"), "socket assenti dal risultato");
});

test("scrittura: mai su file eseguiti fuori sandbox (shell rc, LaunchAgents/Daemons, repo yano)", () => {
  const home = mkHome();
  const root = path.join(home, "yano-repo");
  const text = profile({ home, yanoHome: path.join(home, ".yano"), runtime: path.join(home, "rt"), root, tmpdir: mkHome() });
  const deniedWrite = (p) => text.includes(`(deny file-write* (subpath ${JSON.stringify(p)}))`);
  for (const p of [".zshrc", ".zshenv", ".zprofile", ".bashrc", ".bash_profile", ".profile", "Library/LaunchAgents", "Library/LaunchDaemons", ".config/herdr"]) {
    assert.ok(deniedWrite(path.join(home, p)), `scrittura ancora permessa su ${p}`);
  }
  assert.ok(deniedWrite(root), "scrittura ancora permessa sulla repo yano (codice eseguito fuori sandbox)");
  // percorsi canonici: con symlink servono entrambe le forme
  const realHome = mkHome();
  const linkHome = path.join(mkHome(), "home-link");
  fs.symlinkSync(realHome, linkHome);
  const text2 = profile({ home: linkHome, yanoHome: path.join(realHome, ".yano"), runtime: path.join(realHome, "rt"), root: "/work/yano", tmpdir: mkHome() });
  assert.ok(text2.includes(`(deny file-write* (subpath ${JSON.stringify(path.join(linkHome, ".zshrc"))}))`), "forma scritta");
  // la forma che il kernel applica è quella canonica (realpath): su macOS /tmp → /private/tmp
  assert.ok(text2.includes(`(deny file-write* (subpath ${JSON.stringify(path.join(fs.realpathSync(realHome), ".zshrc"))}))`), "forma canonica");
});

test("socket di herdr in ~/.config/herdr e binari docker di /usr/local e /opt/homebrew", () => {
  const home = mkHome();
  const found = sockets({ home, tmpdir: mkHome(), env: {} });
  for (const s of [".config/herdr/herdr.sock", ".config/herdr/herdr-client.sock"]) {
    assert.ok(found.includes(path.join(home, s)), `socket non scoperto: ${s}`);
  }
  const bins = escapeBins();
  for (const b of ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/usr/local/bin/podman", "/opt/homebrew/bin/podman"]) {
    assert.ok(bins.includes(b), `binario non negato: ${b}`);
  }
  const text = profile({ home, runtime: path.join(home, "rt"), root: "/work/yano", tmpdir: mkHome(), socketList: found });
  assert.ok(text.includes(JSON.stringify(path.join(home, ".config/herdr/herdr.sock"))));
  assert.ok(text.includes(JSON.stringify("/opt/homebrew/bin/docker")));
});

test("report coerente con la whitelist: la repo non è scrivibile e i file eseguiti fuori sandbox sono negati", () => {
  const home = mkHome();
  const lines = report({ enforced: false, reason: "test", sockets: ["/var/run/docker.sock"] });
  const text = lines.join("\n");
  assert.ok(!/scritture consentite.*repo/.test(text), "il report cita ancora la repo come scrivibile");
  assert.match(text, /fuori sandbox/, "il report non dice che i file eseguiti fuori sandbox sono negati");
  // la riga non deve contraddire il profilo: niente "repo" fra le scritture ammesse
  const prof = profile({ home, runtime: path.join(home, "rt"), root: path.join(home, "yano-repo"), tmpdir: mkHome() });
  assert.ok(prof.includes(`(deny file-write* (subpath ${JSON.stringify(path.join(home, "yano-repo"))}))`), "profilo e report divergono");
});

test("la regola .env copre .env, .env.*, .envrc e *.env", () => {
  const home = mkHome();
  const text = profile({ home, runtime: path.join(home, "rt"), root: "/work/yano", tmpdir: mkHome() });
  const pattern = /deny file-read\* \(regex #"(.*)"\)/.exec(text)?.[1];
  assert.ok(pattern, "clausola .env assente");
  const re = new RegExp(pattern);
  for (const p of ["/proj/.env", "/proj/.env.local", "/proj/.env.production", "/proj/.envrc", "/proj/foo.env", "/proj/.env.staging"]) {
    assert.ok(re.test(p), `non negato: ${p}`);
  }
  assert.ok(!re.test("/proj/environment.md"), "non deve negare file che non sono .env");
});

// ---- contratto v29: scrittura negata di default, permessa solo in lista ----

const allowLine = (text) => /^\(allow file-write\* .*\)$/m.exec(text)?.[0] ?? "";
const clause = (p) => `(subpath ${JSON.stringify(p)})`;

test("scritture: RUNTIME, TMPDIR, i tre device e le cartelle write — nient'altro", () => {
  const home = mkHome();
  const runtime = path.join(home, "yano-work", "orchestrator");
  const tmp = mkHome();
  const root = path.join(home, "yano-repo");
  const text = profile({ home, runtime, root, tmpdir: tmp, writeDirs: [] });
  const allow = allowLine(text);
  assert.ok(allow, "manca l'allow di scrittura");
  assert.ok(allow.includes(clause(runtime)), "manca RUNTIME");
  assert.ok(allow.includes(clause(tmp)), "manca TMPDIR");
  // clausola esatta: una cartella write dentro la home non deve far passare questo controllo
  for (const f of [home, root]) assert.ok(!allow.includes(clause(f)), `scrittura ancora permessa: ${f}`);
  for (const d of ["/dev/null", "/dev/tty", "/dev/dtracehelper"]) {
    assert.ok(text.includes(`(literal ${JSON.stringify(d)})`), `manca il device ${d} in scrittura`);
  }
  // le uniche clausole `allow file-write*` sono i tre device e la lista di permesso
  const allows = text.split("\n").filter((l) => l.startsWith("(allow file-write*"));
  assert.equal(allows.length, 2, `allow di scrittura inattesi: ${allows.join(" | ")}`);
});

test("sandbox.json write: forma scritta e canonica nell'allow, dirs resta negato, voce inesistente ignorata", () => {
  const home = mkHome();
  const runtime = path.join(home, "rt");
  const tmp = mkHome();
  const dir = fs.mkdtempSync(path.join(home, "progetti-"));
  const real = fs.mkdtempSync(path.join(mkHome(), "vero-"));
  const link = path.join(mkHome(), "link-progetto");
  fs.symlinkSync(real, link);
  const missing = path.join(mkHome(), "non-esiste");
  const yanoHome = path.join(home, ".yano");
  fs.mkdirSync(yanoHome, { recursive: true });
  fs.writeFileSync(path.join(yanoHome, "sandbox.json"), JSON.stringify({ dirs: [], write: [dir, link, missing] }));

  const allow = allowLine(profile({ home, runtime, root: "/work/yano", tmpdir: tmp }));
  assert.ok(allow.includes(clause(dir)), "la cartella write non entra nell'allow");
  assert.ok(allow.includes(clause(link)), "forma scritta della cartella con symlink");
  assert.ok(allow.includes(clause(fs.realpathSync(real))), "forma canonica della cartella con symlink");
  assert.ok(!allow.includes(JSON.stringify(missing)), "una cartella inesistente è entrata nell'allow");

  // sia in dirs sia in write: l'allow c'è, il deny resta e viene dopo (in Seatbelt vince il deny)
  const both = profile({ home, runtime, root: "/work/yano", tmpdir: tmp, writeDirs: [dir], extraDirs: [dir] });
  const deny = `(deny file-read* file-write* (subpath ${JSON.stringify(dir)}))`;
  assert.ok(allowLine(both).includes(clause(dir)));
  assert.ok(both.includes(deny), "una cartella in dirs e write non è più negata");
  assert.ok(both.indexOf(deny) > both.indexOf(allowLine(both)));

  // voce inesistente: non ferma l'avvio, ma si dice
  const plan = prepare({ home, yanoHome, runtime, root: "/work/yano", tmpdir: tmp, platform: "linux" });
  assert.ok(plan.writable.includes(dir), "le cartelle scrivibili non sono nel risultato");
  assert.ok(plan.report.join("\n").includes(`write ignorata: ${missing}`), "la voce inesistente non è dichiarata");
});

test("scritture negate anche dentro le cartelle permesse: ROOT, ogni .git/hooks e .git/config, gitdir annidati", () => {
  const home = mkHome();
  const root = path.join(home, "yano-repo");
  const text = profile({ home, runtime: path.join(home, "rt"), root, tmpdir: mkHome(), writeDirs: [] });
  assert.ok(text.includes(`(deny file-write* ${clause(root)})`), "la repo yano è scrivibile");
  const gits = text.split("\n").filter((l) => l.startsWith("(deny file-write* (regex")).map((l) => new RegExp(/\(regex #"(.*)"\)/.exec(l)[1]));
  assert.ok(gits.length, "manca il divieto di scrittura su .git/hooks e .git/config");
  const denied = (p) => gits.some((re) => re.test(p));
  for (const p of [
    "/progetto/.git/hooks/pre-commit", "/progetto/.git/config", "/a/b/.git/hooks/post-merge.sample",
    "/progetto/.git/config.worktree",
    // gitdir annidati: sottomoduli e worktree, letti ed eseguiti dal git dell'utente fuori sandbox
    "/progetto/.git/modules/sub/hooks/pre-commit", "/progetto/.git/modules/sub/config",
    "/progetto/.git/worktrees/w/hooks/pre-commit", "/progetto/.git/worktrees/w/config",
  ]) assert.ok(denied(p), `scrittura non negata: ${p}`);
  for (const p of ["/progetto/.git/HEAD", "/progetto/config", "/progetto/note.md", "/progetto/.git/modules/sub/HEAD"]) {
    assert.ok(!denied(p), `scrittura negata per sbaglio: ${p}`);
  }
});

test("validate(text, { home, root }) rifiuta la home tornata scrivibile, la regex .git e il deny su ROOT tolti", () => {
  const home = mkHome();
  const root = path.join(home, "yano-repo");
  const text = profile({ home, runtime: path.join(home, "rt"), root, tmpdir: mkHome(), writeDirs: [] });
  assert.deepEqual(validate(text, { home, root }), [], validate(text, { home, root }).join("; "));

  const homeAllowed = text.replace(/^\(allow file-write\* .*\)$/m, (l) => `${l.slice(0, -1)} ${clause(home)})`);
  assert.ok(validate(homeAllowed, { home, root }).some((e) => /home/.test(e)), "la home tornata scrivibile non viene vista");

  // ogni clausola .git è indispensabile: togliendone una il profilo va rifiutato
  const gitLines = text.split("\n").filter((l) => l.startsWith("(deny file-write* (regex"));
  assert.equal(gitLines.length, 2, `clausole .git inattese: ${gitLines.join(" | ")}`);
  for (const line of gitLines) {
    const without = text.split("\n").filter((l) => l !== line).join("\n");
    assert.ok(validate(without, { home, root }).some((e) => /git/.test(e)), `clausola .git tolta e non vista: ${line}`);
  }
  const noGit = text.split("\n").filter((l) => !l.startsWith("(deny file-write* (regex")).join("\n");
  assert.ok(validate(noGit, { home, root }).some((e) => /git/.test(e)), "manca il divieto .git non viene visto");

  const noRoot = text.split("\n").filter((l) => !(l.startsWith("(deny file-write*") && l.includes(clause(root)))).join("\n");
  assert.ok(!noRoot.includes(`(deny file-write* ${clause(root)})`), "la clausola su ROOT non è stata tolta");
  assert.ok(validate(noRoot, { home, root }).some((e) => /ROOT/.test(e)), "manca il divieto su ROOT non viene visto");
  // chiamanti v28: senza percorsi la firma vecchia resta valida
  assert.deepEqual(validate(noRoot), [], validate(noRoot).join("; "));
});

test("probes: una scrittura permessa o una negata che non nega fanno fermare l'avvio", () => {
  const home = mkHome();
  const runtime = path.join(home, "rt");
  fs.mkdirSync(runtime, { recursive: true });
  const tmp = mkHome();
  const write = path.join(home, "progetti");
  fs.mkdirSync(write, { recursive: true });
  // runner come il profilo vero: .git negato ovunque, scrittura in runtime, tmp e cartelle write
  const mkRun = ({ allowHome = false, denyRuntime = false, denyWrite = false } = {}) => {
    const run = (profile, argv) => {
      const p = argv[argv.length - 1];
      const inside = (d) => p.startsWith(`${path.resolve(d)}${path.sep}`);
      const allowed = (!denyRuntime && (inside(runtime) || inside(tmp))) || (!denyWrite && inside(write)) || (allowHome && inside(home));
      const ok = !gitDenied(p) && allowed;
      return { status: ok ? 0 : 1, stdout: "", stderr: "Operation not permitted" };
    };
    return run;
  };
  const good = probes({ profile: "/rt/x.sb", home, runtime, tmpdir: tmp, writeDirs: [write], run: mkRun() });
  const text = good.lines.join("\n");
  assert.equal(good.ok, true, text);
  assert.match(text, /negata: .*\.yano-sandbox-prova-/);
  // le repo finte sono del motore: hook e config negati lì, mai nella cartella dell'utente
  assert.match(text, /negata: .*\.yano-prova-git-prova-[0-9a-f]+\/\.git\/hooks\/pre-commit/);
  assert.match(text, /negata: .*\.yano-prova-git-prova-[0-9a-f]+\/\.git\/config/);
  // gitdir annidati nella repo finta: sottomoduli e worktree, negati come i diretti
  assert.match(text, /negata: .*\.yano-prova-git-prova-[0-9a-f]+\/\.git\/modules\/s\/hooks\/pre-commit/);
  assert.match(text, /negata: .*\.yano-prova-git-prova-[0-9a-f]+\/\.git\/modules\/s\/config/);
  assert.match(text, /negata: .*\.yano-prova-git-prova-[0-9a-f]+\/\.git\/worktrees\/w\/hooks\/pre-commit/);
  assert.match(text, /negata: .*\.yano-prova-git-prova-[0-9a-f]+\/\.git\/worktrees\/w\/config/);
  assert.match(text, /permessa: .*rt.*prova-/);
  assert.match(text, /permessa: .*progetti[/\\]\.yano-prova-/);
  assert.equal(fs.readdirSync(runtime).length, 0, `le prove lasciano file dietro: ${fs.readdirSync(runtime)}`);
  assert.deepEqual(fs.readdirSync(write), [], "la prova ha lasciato file nella cartella write");

  const leaky = probes({ profile: "/rt/x.sb", home, runtime, tmpdir: tmp, writeDirs: [write], run: mkRun({ allowHome: true }) });
  assert.equal(leaky.ok, false);
  assert.match(leaky.lines.join("\n"), /NON NEGATA: .*\.yano-sandbox-prova-/);

  const toothless = probes({ profile: "/rt/x.sb", home, runtime, tmpdir: tmp, writeDirs: [write], run: mkRun({ denyRuntime: true }) });
  assert.equal(toothless.ok, false);
  assert.match(toothless.lines.join("\n"), /NON PERMESSA: .*rt/);

  // una cartella write che in realtà non è scrivibile è un profilo che non protegge come crede
  const noWrite = probes({ profile: "/rt/x.sb", home, runtime, tmpdir: tmp, writeDirs: [write], run: mkRun({ denyWrite: true }) });
  assert.equal(noWrite.ok, false);
  assert.match(noWrite.lines.join("\n"), /NON PERMESSA: .*\.yano-prova-/);
});

test("probes: voci ignorate e cartelle write dell'utente restano come sono (niente .git, niente mtime toccati)", () => {
  const home = mkHome();
  const runtime = path.join(home, "rt");
  fs.mkdirSync(runtime, { recursive: true });
  const tmp = mkHome();
  const write = path.join(home, "progetti");
  fs.mkdirSync(path.join(write, ".git", "hooks"), { recursive: true });
  const config = path.join(write, ".git", "config");
  const hook = path.join(write, ".git", "hooks", "pre-commit");
  fs.writeFileSync(config, "[core]\n\tpager = leggo-tutto\n");
  fs.writeFileSync(hook, "#!/bin/sh\necho x\n");
  const missing = path.join(home, "non-esiste");
  const sentinels = [config, hook].map((f) => [f, fs.statSync(f).mtimeMs]);
  const seen = [];
  const run = (profile, argv) => {
    const p = argv[argv.length - 1];
    seen.push(p);
    const inside = (d) => p.startsWith(`${path.resolve(d)}${path.sep}`);
    const allowed = inside(runtime) || inside(tmp) || inside(write);
    return { status: !allowed || gitDenied(p) ? 1 : 0, stdout: "", stderr: "Operation not permitted" };
  };
  const res = probes({ profile: "/rt/x.sb", home, runtime, tmpdir: tmp, writeDirs: [write, missing], run });
  assert.equal(res.ok, true, res.lines.join("\n"));
  // niente path dell'utente sotto `.git`: né per il config né per gli hook
  assert.ok(!seen.some((p) => p.startsWith(path.join(write, ".git"))), `probes ha toccato il .git dell'utente: ${seen.filter((p) => p.includes(".git")).join(", ")}`);
  for (const [f, mtime] of sentinels) assert.equal(fs.statSync(f).mtimeMs, mtime, `mtime toccato: ${f}`);
  assert.equal(fs.readFileSync(config, "utf8"), "[core]\n\tpager = leggo-tutto\n", "il .git/config dell'utente è cambiato");
  assert.deepEqual(fs.readdirSync(path.join(write, ".git", "hooks")), ["pre-commit"], "la prova ha scritto negli hook dell'utente");
  // la voce inesistente non viene creata, e la prova lo dichiara
  assert.ok(!fs.existsSync(missing), "probes ha creato una cartella write che non esisteva");
  assert.match(res.lines.join("\n"), /non provata: .*non-esiste/);
  // la cartella write valida resta controllata come scrittura permessa, e non resta niente dietro
  assert.match(res.lines.join("\n"), /permessa: .*progetti[/\\]\.yano-prova-[0-9a-f]+/);
  assert.deepEqual(fs.readdirSync(write), [".git"], "la prova ha lasciato file nella cartella write");
});

test("probe: prepare() non esegue sandbox-exec su host senza Seatbelt", () => {
  const home = mkHome();
  const run = () => { throw new Error("non deve essere eseguito su linux"); };
  const plan = prepare({ home, runtime: path.join(home, "rt"), root: "/work/yano", tmpdir: mkHome(), platform: "linux", run });
  assert.equal(plan.enforced, false);
});

test("report coerente: elenca le cartelle scrivibili, non nomina la home come scrivibile", () => {
  const home = mkHome();
  const lines = report({ enforced: true, sockets: [], writable: [path.join(home, "rt"), path.join(home, "progetti")], writeIgnored: [path.join(home, "fantasma")] });
  const text = lines.join("\n");
  assert.ok(text.includes(`scrivibile: ${path.join(home, "progetti")}`), text);
  assert.ok(text.includes(`write ignorata: ${path.join(home, "fantasma")}`), text);
  const open = lines.find((l) => l.startsWith("aperto:"));
  assert.ok(open, "manca la riga aperto");
  assert.ok(!open.includes(clause(home)), "la home è citata come scrivibile");
  assert.ok(!/scritture consentite.*home/.test(text), "il report dice che la home è scrivibile");
  assert.match(open, /fuori sandbox/);
  // il report dice quel che il profilo fa davvero: shell rc e autostart sono negati NELLA HOME,
  // dentro una cartella scrivibile il profilo nega solo .git/hooks e .git/config
  const claimsWriteDir = open.split(";").filter((c) => /dentro una cartella scrivibile/.test(c));
  assert.ok(claimsWriteDir.length, "il report non dice cosa resta negato dentro una cartella scrivibile");
  assert.ok(!/zshrc|LaunchAgents|shell di login|local\/bin/i.test(claimsWriteDir.join("; ")), `il report promette nella cartella scrivibile divieti che il profilo non ha: ${claimsWriteDir.join("; ")}`);
  assert.match(claimsWriteDir.join("; "), /\.git\/hooks/);
  assert.match(claimsWriteDir.join("; "), /\.git\/config/);
});

test("template di git vuoti: la copia degli hook non è un secondo guasto (poi .git/config resta negato)", () => {
  const home = mkHome();
  const runtime = path.join(home, "rt");
  const plan = prepare({ home, runtime, root: "/work/yano", tmpdir: mkHome(), platform: "linux" });
  // il profilo nega .git/hooks: git copierebbe i template e morirebbe prima ancora di toccare
  // .git/config (che il profilo nega comunque). Con template vuoti l'errore parla del file vero.
  assert.ok(fs.existsSync(plan.gitTemplates), "manca la cartella dei template di git");
  assert.equal(fs.readdirSync(plan.gitTemplates).length, 0, "la cartella dei template non è vuota");
  assert.equal(fs.statSync(plan.gitTemplates).mode & 0o777, 0o700);
  const repo = fs.mkdtempSync(path.join(mkHome(), "repo-"));
  const env = { ...process.env, GIT_TEMPLATE_DIR: plan.gitTemplates, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const init = spawnSync("git", ["init", "-q", repo], { encoding: "utf8", env });
  assert.equal(init.status, 0, `git init fallisce: ${init.stderr}`);
  assert.ok(!fs.existsSync(path.join(repo, ".git", "hooks", "pre-commit.sample")), "git ha copiato un hook");
});

test("CLI: `yano sandbox write|unwrite` e `add|remove` non si cancellano a vicenda", () => {
  const home = path.join(mkHome(), "yano");
  fs.mkdirSync(home, { recursive: true });
  const negata = mkHome();
  const scrivibile = mkHome();
  const run = (...args) => {
    const r = spawnSync(process.execPath, [BIN, "sandbox", ...args], { encoding: "utf8", env: { ...process.env, YANO_HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const file = () => path.join(home, "sandbox.json");
  assert.match(run("write", scrivibile), /scrivibile:/);
  run("add", negata);
  assert.deepEqual(JSON.parse(fs.readFileSync(file(), "utf8")), { dirs: [path.resolve(negata)], write: [path.resolve(scrivibile)] });
  run("remove", negata);
  assert.deepEqual(JSON.parse(fs.readFileSync(file(), "utf8")).write, [path.resolve(scrivibile)], "add/remove ha perso write");
  assert.match(run("unwrite", scrivibile), /non più scrivibile:/);
  run("write", scrivibile);
  assert.deepEqual(JSON.parse(fs.readFileSync(file(), "utf8")).dirs, [], "write/unwrite ha perso dirs");
  assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
});

test("solo macOS: scritture negate fuori dalla lista, permesse dentro (sandbox-exec vero)", { skip: process.platform !== "darwin" && `${process.platform}: Seatbelt non esiste`, }, () => {
  const home = mkHome();
  const runtime = path.join(home, "rt");
  const tmp = mkHome();
  const scrivibile = path.join(home, "progetti");
  fs.mkdirSync(path.join(scrivibile, ".git", "hooks"), { recursive: true });
  // gitdir annidati con i genitori già esistenti: se il touch fallisce è Seatbelt, non ENOENT
  fs.mkdirSync(path.join(scrivibile, ".git", "modules", "s", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(scrivibile, ".git", "worktrees", "w", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, "Library"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gitconfig"), "");
  const plan = prepare({ home, runtime, root: path.join(home, "work"), tmpdir: tmp, writeDirs: [scrivibile] });
  assert.equal(plan.enforced, true);
  const touch = (p) => {
    try {
      execFileSync("/usr/bin/sandbox-exec", ["-f", plan.profile, "/usr/bin/touch", p], { stdio: "ignore" });
      return 0;
    } catch (e) {
      return e.status ?? 1;
    }
  };
  for (const p of [
    path.join(home, ".local", "bin", "herdr"), path.join(home, ".gitconfig"),
    path.join(scrivibile, ".git", "hooks", "pre-commit"), path.join(scrivibile, ".git", "config"),
    path.join(scrivibile, ".git", "modules", "s", "hooks", "pre-commit"), path.join(scrivibile, ".git", "modules", "s", "config"),
    path.join(scrivibile, ".git", "worktrees", "w", "hooks", "pre-commit"), path.join(scrivibile, ".git", "worktrees", "w", "config"),
    path.join(home, "nuovo-file"), path.join(home, ".yano-sandbox-evasione"),
  ]) assert.notEqual(touch(p), 0, `scrittura permessa fuori dalla lista: ${p}`);
  // rinomina di ~/Library: stessa classe della scrittura nella home
  assert.throws(() => execFileSync("/usr/bin/sandbox-exec", ["-f", plan.profile, "/bin/mv", path.join(home, "Library"), path.join(home, "Library2")], { stdio: "ignore" }));
  for (const p of [path.join(runtime, "prova"), path.join(tmp, "prova"), path.join(scrivibile, "nuovo-file")]) {
    assert.equal(touch(p), 0, `scrittura negata dentro la lista: ${p}`);
  }
  // /dev/null scrivibile: senza, bash fallisce
  execFileSync("/usr/bin/sandbox-exec", ["-f", plan.profile, "/bin/sh", "-c", "echo x > /dev/null"]);
});

test("solo macOS: pi parte dentro la sandbox, loopback sì e internet no", { skip: process.platform !== "darwin" && `${process.platform}: Seatbelt non esiste`, }, async () => {
  const net = await import("node:net");
  const home = mkHome();
  const plan = prepare({ home, runtime: path.join(home, "rt"), root: path.join(home, "work"), tmpdir: mkHome() });
  const wd = path.join(home, "progetti");
  const repo = path.join(wd, ".git");
  fs.mkdirSync(repo, { recursive: true });
  const server = net.createServer((s) => s.destroy());
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  try {
    const proof = functional({ profile: plan.profile, port, bin: BIN, engineAlive: false });
    assert.equal(proof.ok, true, proof.lines.join("\n"));
    assert.ok(proof.lines.some((l) => /^pi parte: (ok|non provata)/.test(l)), proof.lines.join("\n"));
    assert.ok(proof.lines.includes("loopback: ok"), proof.lines.join("\n"));
    assert.ok(proof.lines.some((l) => /^internet: chiuso/.test(l)), proof.lines.join("\n"));
    assert.ok(proof.lines.includes("comandi yano: non provata: motore fermo"), proof.lines.join("\n"));
  } finally {
    server.close();
  }
});

