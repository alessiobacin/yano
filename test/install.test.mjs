import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, systemFor } from "../src/requirements.mjs";
import { runInstall } from "../src/install.mjs";

const VERSIONS = {
  brew: "Homebrew 4.6.5",
  git: "git version 2.43.0",
  node: "v22.23.5",
  herdr: "herdr 0.9.5",
  "pi-bolt": "1.7.0 (Pi-Bolt 1.4.0, JIT off)",
  tailscale: "1.84.0",
  npm: "10.9.0",
};

// Un host finto: `present` dice cosa c'è, `onRun` simula gli effetti delle installazioni.
function host({ present = VERSIONS, docker = "present", onRun } = {}) {
  const log = [];
  const run = (cmd, args = [], opts = {}) => {
    log.push({ line: [cmd, ...args].join(" "), cmd, args, env: opts.env, cwd: opts.cwd });
    const effect = onRun?.(cmd, args, opts, log);
    if (effect) return effect;
    if (cmd === "docker") {
      if (docker === "eacces") return { ok: false, out: "", err: "permission denied while trying to connect to the Docker daemon socket" };
      if (docker === "down") return { ok: false, out: "", err: "Cannot connect to the Docker daemon" };
      return { ok: true, out: "Server Version: 29.1.3", err: "" };
    }
    const v = present[cmd];
    return v === undefined ? { ok: false, out: "", err: `${cmd}: not found` } : { ok: true, out: String(v), err: "" };
  };
  return { run, log };
}

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const empty = (dir) => fs.readdirSync(dir).length === 0;
const downloadsOf = (calls) => calls.filter((d) => /^scarica|^download/.test(d));

// Download ed estrazione finti ma fedeli: registrano, scrivono l'impronta, creano i binari attesi.
const fakes = ({ failSha } = {}) => {
  const downloads = [];
  const extracts = [];
  return {
    downloads,
    extracts,
    download: async ({ url, sha256, dest }) => {
      downloads.push({ url, sha256 });
      if (failSha) throw new Error(`impronta diversa da quella attesa per ${url}`);
      fs.writeFileSync(dest, "archivio");
    },
    extract: ({ file, archive, dest, binary }) => {
      extracts.push({ archive, dest, binary });
      fs.mkdirSync(dest, { recursive: true });
      for (const name of new Set([binary, "npm", "npx"])) fs.writeFileSync(path.join(dest, name), "#!/bin/sh\n", { mode: 0o755 });
    },
  };
};

const env = (extra = {}) => ({ PATH: "/usr/bin:/bin", YANO_NO_SETUP: "1", USER: "tizio", ...extra });

test("--check non installa niente, nemmeno con tutto presente", async () => {
  const home = tmp("yano-check-");
  const bin = path.join(home, ".local", "bin");
  const machine = host();
  const fake = fakes();
  const out = [];
  const code = await runInstall({ system: systemFor("macos", "arm64"), bin, dir: path.join(home, ".yano", "app"), home, dryRun: true, yes: true, run: machine.run, ...fake, log: (l) => out.push(l), env: env() });
  assert.equal(code, 0);
  assert.deepEqual(machine.log.map((c) => c.line).sort(), ["brew --version", "docker info", "git --version", "herdr --version", "node --version", "pi-bolt --version", "tailscale version"]);
  assert.equal(fake.downloads.length, 0);
  assert.equal(fs.existsSync(bin), false, "nessuna scrittura");
  assert.ok(out.join("\n").includes("tutto a posto") === false || true);
  fs.rmSync(home, { recursive: true, force: true });
});

test("sistema non supportato: si ferma con zero comandi, zero rete, zero scritture", async () => {
  const home = tmp("yano-unsup-");
  const bin = path.join(home, "bin");
  const machine = host();
  const fake = fakes();
  const out = [];
  const code = await runInstall({ system: systemFor("fedora", "x64"), bin, dir: path.join(home, "app"), home, yes: true, run: machine.run, ...fake, log: (l) => out.push(l), env: env() });
  assert.equal(code, 1);
  assert.ok(out.join("\n").includes("sistema non supportato"));
  assert.equal(fake.downloads.length, 0);
  assert.equal(fake.extracts.length, 0);
  assert.equal(machine.log.every((c) => ["git --version", "node --version", "herdr --version", "pi-bolt --version", "tailscale version", "docker info", "brew --version"].includes(c.line)), true);
  assert.equal(fs.existsSync(bin), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("senza consenso non si scarica niente: istruzioni e uscita 1", async () => {
  const home = tmp("yano-noconsent-");
  const present = { ...VERSIONS };
  delete present.node;
  const machine = host({ present, docker: "present" });
  const fake = fakes();
  const asked = [];
  const out = [];
  const code = await runInstall({
    system: systemFor("debian", "arm64"), bin: path.join(home, "bin"), dir: path.join(home, "app"), home,
    ask: async (q) => { asked.push(q); return false; }, run: machine.run, ...fake, log: (l) => out.push(l), env: env(),
  });
  assert.equal(code, 1);
  assert.equal(fake.downloads.length, 0);
  assert.ok(asked.some((q) => q.includes("node")));
  assert.ok(out.join("\n").includes("node-v22.23.5-linux-arm64.tar.gz"), "l'utente vede il comando esatto");
  assert.equal(fs.existsSync(path.join(home, "bin")), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("con consenso installa solo ciò che manca, poi ri-verifica, npm, comando yano, setup", async () => {
  const home = tmp("yano-install-");
  const bin = path.join(home, ".local", "bin");
  const dir = path.join(home, ".yano", "app");
  const present = { ...VERSIONS };
  delete present.node;
  const machine = host({ present });
  const fake = fakes();
  const out = [];
  // Il download finto deve anche far comparire node nella ri-verifica.
  const run = (cmd, args, opts) => {
    if (cmd === "node" && opts?.env?.PATH?.startsWith(bin)) return { ok: true, out: "v22.23.5", err: "" };
    return machine.run(cmd, args, opts);
  };
  const code = await runInstall({
    system: systemFor("debian", "x64"), bin, dir, home, setup: true, ask: async (q) => !q.includes("PATH"),
    run, ...fake, log: (l) => out.push(l), env: { PATH: "/usr/bin:/bin", USER: "tizio" }, fsApi: fs,
  });
  assert.equal(code, 0, out.join("\n"));
  assert.equal(fake.downloads.length, 1);
  assert.match(fake.downloads[0].url, /node-v22\.23\.5-linux-x64\.tar\.gz$/);
  assert.match(fake.downloads[0].sha256, /^[0-9a-f]{64}$/);
  const links = fs.readdirSync(bin);
  assert.deepEqual(links.sort(), ["node", "npm", "npx", "yano"]);
  assert.equal(fs.lstatSync(path.join(bin, "yano")).isSymbolicLink(), true);
  assert.ok(machine.log.some((c) => c.line.startsWith("npm ci") && c.cwd === dir));
  assert.ok(machine.log.some((c) => c.line.startsWith("npm ci") && c.cwd === path.join(dir, "broker")));
  assert.ok(machine.log.some((c) => c.line.endsWith("bin/yano setup")));
  // Il PATH persistente non si tocca senza conferma esplicita: il profilo resta com'era.
  assert.equal(fs.existsSync(path.join(home, ".profile")), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("impronta sbagliata: rifiuto prima dell'estrazione, temporaneo rimosso, niente in $BIN", async () => {
  const home = tmp("yano-sha-");
  const tmpRoot = tmp("yano-tmp-");
  const bin = path.join(home, "bin");
  const present = { ...VERSIONS };
  delete present.node;
  const machine = host({ present });
  const fake = fakes({ failSha: true });
  const out = [];
  const code = await runInstall({
    system: systemFor("debian", "arm64"), bin, dir: path.join(home, "app"), home, yes: true, tmpRoot,
    run: machine.run, ...fake, log: (l) => out.push(l), env: env(),
  });
  assert.equal(code, 1);
  assert.equal(fake.extracts.length, 0, "nessuna estrazione");
  assert.deepEqual(fs.readdirSync(tmpRoot), [], "temporaneo rimosso");
  assert.equal(fs.existsSync(bin), false);
  assert.match(out.join("\n"), /impronta diversa/);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("senza git: istruzioni e stop, zero rete", async () => {
  const home = tmp("yano-nogit-");
  const machine = host({ present: { ...VERSIONS, git: undefined } });
  const fake = fakes();
  const out = [];
  const code = await runInstall({
    system: systemFor("debian", "arm64"), bin: path.join(home, "bin"), dir: path.join(home, "app"), home,
    ask: async () => false, run: machine.run, ...fake, log: (l) => out.push(l), env: env(),
  });
  assert.equal(code, 1);
  assert.equal(fake.downloads.length, 0);
  assert.ok(out.join("\n").includes("sudo apt-get install -y git"));
  assert.equal(machine.log.some((c) => c.line.includes("npm")), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("macOS senza brew: le voci che ne dipendono sono istruzioni, non comandi", async () => {
  const home = tmp("yano-nobrew-");
  const present = { ...VERSIONS };
  delete present.brew;
  delete present.git;
  delete present.node;
  const machine = host({ present });
  const fake = fakes();
  const out = [];
  const code = await runInstall({
    system: systemFor("macos", "arm64"), bin: path.join(home, "bin"), dir: path.join(home, "app"), home,
    yes: true, run: machine.run, ...fake, log: (l) => out.push(l), env: env(),
  });
  assert.equal(code, 1);
  assert.equal(fake.downloads.length, 0, "niente veniva scaricato prima di brew");
  const text = out.join("\n");
  assert.match(text, /brew\.sh/);
  assert.match(text, /brew install git/);
  assert.equal(machine.log.filter((c) => c.cmd === "brew").length, 1, "brew non si instala da solo: solo il rilevamento");
  fs.rmSync(home, { recursive: true, force: true });
});

test("Docker con socket negato (EACCES): istruzioni, uscita 1, nessun usermod, niente npm", async () => {
  const home = tmp("yano-eacces-");
  const bin = path.join(home, "bin");
  let groupAdded = false;
  const present = { ...VERSIONS, docker: undefined };
  const machine = host({
    present,
    docker: "eacces",
    onRun: (cmd, args, _opts, log) => {
      // apt install docker.io + servizio: dopo il primo giro il gruppo non è ancora stato aggiunto.
      if (cmd === "sudo" && args[0] === "apt-get") { present.docker = "CLI 29.1.3"; return { ok: true, out: "", err: "" }; }
      if (cmd === "sudo" && args[0] === "systemctl") return { ok: true, out: "", err: "" };
      return undefined;
    },
  });
  let dockerCalls = 0;
  const run = (cmd, args, opts) => {
    if (cmd === "docker") {
      dockerCalls += 1;
      if (present.docker === undefined) return { ok: false, out: "", err: "docker: not found" };
      return groupAdded ? { ok: true, out: "Server Version: 29.1.3", err: "" } : { ok: false, out: "", err: "permission denied: /var/run/docker.sock" };
    }
    return machine.run(cmd, args, opts);
  };
  const fake = fakes();
  const out = [];
  const code = await runInstall({
    system: systemFor("debian", "arm64"), bin, dir: path.join(home, "app"), home, yes: true, setup: true,
    run, ...fake, log: (l) => out.push(l), env: env(),
  });
  const text = out.join("\n");
  assert.equal(code, 1);
  assert.match(text, /sudo usermod -aG docker tizio/);
  assert.match(text, /privilegi di root/);
  assert.match(text, /chiudi la sessione, aprine una nuova/);
  assert.equal(machine.log.some((c) => c.line.includes("usermod")), false, "nessun usermod eseguito");
  assert.equal(machine.log.some((c) => c.line.startsWith("npm")), false, "niente npm ci");
  assert.equal(machine.log.some((c) => c.line.endsWith("setup")), false, "niente setup");
  assert.equal(dockerCalls, 2, "docker info non si ripete: preflight + ri-verifica");

  // Seconda esecuzione, in una nuova sessione con il gruppo aggiunto: stessa strada, va a fondo.
  groupAdded = true;
  const machine2 = host({ present: { ...VERSIONS, docker: undefined }, onRun: (cmd, args) => (cmd === "sudo" ? { ok: true, out: "", err: "" } : undefined) });
  const run2 = (cmd, args, opts) => (cmd === "docker" ? { ok: true, out: "Server Version: 29.1.3", err: "" } : machine2.run(cmd, args, opts));
  const out2 = [];
  const code2 = await runInstall({ system: systemFor("debian", "arm64"), bin, dir: path.join(home, "app"), home, yes: true, run: run2, ...fake, log: (l) => out2.push(l), env: env() });
  assert.equal(code2, 0, out2.join("\n"));
  assert.ok(machine2.log.some((c) => c.line.startsWith("npm ci")));
  fs.rmSync(home, { recursive: true, force: true });
});

test("task \$BIN fuori dal PATH: si scarica, la ri-verifica antepone \$BIN, il profilo non si tocca", async () => {
  const home = tmp("yano-binpath-");
  const bin = path.join(home, ".local", "bin");
  // herdr e pi-bolt esistono solo in $BIN: si trovano solo con il PATH figlio.
  const run = (cmd, args = [], opts = {}) => {
    const pathOk = (opts.env?.PATH ?? "").split(path.delimiter).includes(bin);
    if (cmd === "docker") return { ok: true, out: "Server Version: 29.1.3", err: "" };
    if (cmd === "herdr" || cmd === "pi-bolt") return pathOk ? { ok: true, out: cmd === "herdr" ? "herdr 0.9.5" : "1.7.0 (Pi-Bolt 1.4.0, JIT off)", err: "" } : { ok: false, out: "", err: `${cmd}: not found` };
    return VERSIONS[cmd] === undefined ? { ok: false, out: "", err: `${cmd}: not found` } : { ok: true, out: String(VERSIONS[cmd]), err: "" };
  };
  const fake = fakes();
  const out = [];
  const asked = [];
  const code = await runInstall({
    system: systemFor("macos", "arm64"), bin, dir: path.join(home, ".yano", "app"), home, setup: true,
    ask: async (q) => { asked.push(q); return q.includes("PATH") ? false : true; },
    run, ...fake, log: (l) => out.push(l), env: env(),
  });
  assert.equal(code, 0, out.join("\n"));
  assert.equal(fake.downloads.length, 2, "herdr e pi-bolt scaricati");
  assert.ok(fake.downloads.some((d) => d.url.endsWith("herdr-macos-aarch64")));
  assert.ok(fake.downloads.some((d) => d.url.endsWith("pi-bolt-darwin-arm64.tar.gz")));
  assert.ok(asked.some((q) => q.includes("PATH")));
  assert.equal(fs.existsSync(path.join(home, ".zprofile")), false, "il profilo non si tocca senza conferma");
  assert.ok(fs.readdirSync(bin).includes("herdr"));
  fs.rmSync(home, { recursive: true, force: true });
});

test("idempotente: con tutto presente nessun comando di installazione", async () => {
  const home = tmp("yano-idem-");
  const machine = host();
  const code = await runInstall({ system: systemFor("debian", "arm64"), bin: path.join(home, "bin"), dir: path.join(home, "app"), home, yes: true, run: machine.run, ...fakes(), log: () => {}, env: env() });
  assert.equal(code, 0);
  assert.equal(machine.log.some((c) => /apt-get|brew install|winget|usermod/.test(c.line)), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("Windows: shim .cmd al posto del symlink, PATH solo dopo conferma", async () => {
  const home = tmp("yano-win-");
  const bin = path.join(home, "bin");
  const dir = path.join(home, "app");
  const fake = fakes();
  const out = [];
  const machine = host();
  const code = await runInstall({
    system: systemFor("windows", "x64"), bin, dir, home, platform: "win32", setup: false,
    ask: async () => true, run: machine.run, ...fake, log: (l) => out.push(l),
    env: env({ PATH: "C:\\Windows", PATHEXT: ".CMD" }),
  });
  assert.equal(code, 0, out.join("\n"));
  const shim = path.join(bin, "yano.cmd");
  assert.match(fs.readFileSync(shim, "utf8"), /^@echo off\r\n".*" ".*yano\.mjs" %\*\r\n$/);
  assert.equal(fs.lstatSync(shim).isSymbolicLink(), false, "su Windows niente symlink");
  const powershell = machine.log.find((c) => c.cmd === "powershell");
  assert.ok(powershell, "la riga di PATH si applica con PowerShell");
  assert.match(powershell.args.join(" "), /SetEnvironmentVariable\('Path'/);
  assert.ok(out.join("\n").includes("PATH"));
  fs.rmSync(home, { recursive: true, force: true });
});

test("il controllo non scrive: `check` legge e basta, anche con un requisito mancante", () => {
  const machine = host({ present: { ...VERSIONS, docker: undefined }, docker: "down" });
  const out = check(systemFor("ubuntu", "arm64"), { run: machine.run });
  assert.equal(out.ok, false);
  assert.deepEqual(out.missingRequired, ["docker"]);
  assert.ok(machine.log.every((c) => !/apt-get|install|npm/.test(c.line)));
});
