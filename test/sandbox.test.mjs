// Sandbox dell'orchestratore (macOS Seatbelt): profilo, vie di fuga, controllo fail-closed.
// Solo percorsi finti in HOME temporanee: qui non si tocca mai ~/.yano o ~/.ssh veri.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  denyPaths, escapeBins, sockets, profile, validate, wrap, available, probe, prepare, report,
} from "../src/sandbox.mjs";

const mkHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "yano-sbx-"));
const FAKE = ["finto", "valore", "42"].join("-");

function fakeRun({ catOk = false, value = FAKE } = {}) {
  const ran = [];
  const run = (profile, argv) => {
    ran.push({ profile, argv });
    if (argv[0] === "/bin/cat") return catOk ? { status: 0, stdout: value, stderr: "" } : { status: 1, stdout: "", stderr: "Operation not permitted" };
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
  // whitelist di scrittura: runtime, tmp e root
  assert.match(text, /\(allow file-write\*/);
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
  // la sandbox esiste ma non protegge: l'orchestratore non deve partire
  assert.throws(
    () => prepare({ home, runtime, root: "/work/yano", tmpdir: home, platform: "darwin", run: fakeRun({ catOk: true }) }),
    /sandbox/,
  );
  // sandbox assente (host non macOS): dichiarata, non silenziosa
  const off = prepare({ home, runtime, root: "/work/yano", tmpdir: home, platform: "linux", run: fakeRun() });
  assert.equal(off.enforced, false);
  assert.match(off.reason, /non disponibile/);
  assert.ok(fs.existsSync(off.profile), "il profilo si scrive comunque");
  // sandbox attiva e funzionante
  const on = prepare({ home, runtime, root: "/work/yano", tmpdir: home, platform: "darwin", run: fakeRun() });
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
  const plan = prepare({ home, runtime, root: path.join(home, "work"), tmpdir: home });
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
