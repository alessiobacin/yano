import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  CATALOG, check, detectSystem, pathInstructions, report, systemFor, windowsShim, withBin,
} from "../src/requirements.mjs";
import { requirementChecks, vitalNames } from "../src/health.mjs";

// Un host finto: le risposte sono per comando, tutto ciò che non è elencato manca.
const host = (versions = {}) => {
  const seen = [];
  const run = (cmd, args = []) => {
    seen.push([cmd, ...args].join(" "));
    const v = versions[cmd];
    const out = typeof v === "function" ? v(args) : v;
    return out === undefined ? { ok: false, out: "", err: `${cmd}: not found` } : { ok: true, out: String(out), err: "" };
  };
  return { run, seen };
};

const PRESENT = {
  brew: "Homebrew 4.6.5",
  git: "git version 2.43.0",
  node: "v22.23.5",
  docker: "Server Version: 29.1.3",
  herdr: "herdr 0.9.5",
  "pi-bolt": "1.7.0 (Pi-Bolt 1.4.0, darwin-arm64, JIT off)",
  tailscale: "1.84.0",
};

test("il catalogo è un elenco solo, coerente, senza comandi nascosti", () => {
  const ids = CATALOG.map((r) => r.id);
  assert.deepEqual(ids, [...new Set(ids)]);
  for (const r of CATALOG) {
    assert.ok(r.name && typeof r.required === "boolean", `${r.id}: nome e obbligatorietà`);
    assert.ok(r.detect && (r.detect.cmd || r.detect.how), `${r.id}: come si rileva`);
    for (const [osName, how] of Object.entries(r.install)) {
      assert.ok(how.text, `${r.id}/${osName}: testo del comando`);
      assert.ok(["none", "sudo", "uac", "script-manuale"].includes(how.privileged), `${r.id}/${osName}: privilegi`);
      for (const step of how.steps ?? []) {
        const line = step.join(" ");
        assert.doesNotMatch(line, /\|\s*(sh|bash)\b|iex|bash -c|sudo -n|tmux/, `${r.id}/${osName}: comando nascosto: ${line}`);
        if (line.includes("sudo")) assert.equal(how.privileged, "sudo", `${r.id}/${osName}: sudo senza privilegio dichiarato`);
      }
      if (how.download) {
        assert.match(how.download.sha256, /^[0-9a-f]{64}$/, `${r.id}/${osName}: impronta fissata`);
        assert.match(how.download.url, /^https:\/\//, `${r.id}/${osName}: indirizzo https`);
      }
    }
  }
});

test("macOS Apple Silicon: tutto presente, versione e architettura del sistema", () => {
  const { run, seen } = host({ sw_vers: "14.5", ...PRESENT });
  const system = detectSystem({ platform: "darwin", arch: "arm64", run });
  const out = check(system, { run });
  assert.deepEqual([system.os, system.arch, system.version, system.id, system.supported], ["macos", "arm64", "14.5", "darwin-arm64", true]);
  assert.equal(out.ok, true);
  assert.deepEqual(out.missingRequired, []);
  assert.equal(seen[0], "sw_vers -productVersion");
  // solo lettura: nessun comando che installi o scriva
  assert.deepEqual(seen.sort(), ["brew --version", "docker info", "git --version", "herdr --version", "node --version", "pi-bolt --version", "sw_vers -productVersion", "tailscale version"]);
});

test("Ubuntu senza docker e node: cosa manca e il comando esatto per quel sistema", () => {
  const run = host({ sw_vers: "14.5", ...PRESENT, node: undefined, docker: undefined }).run;
  const out = check(systemFor("ubuntu", "x64"), { run });
  assert.deepEqual([out.system.version, out.system.id, out.system.supported], ["24.04", "ubuntu-x64", true]);
  assert.deepEqual(out.missingRequired, ["node", "docker"]);
  assert.equal(out.ok, false);
  const node = out.requirements.find((r) => r.id === "node");
  const docker = out.requirements.find((r) => r.id === "docker");
  assert.match(node.install.text, /node-v22\.23\.5-linux-x64\.tar\.gz/);
  assert.equal(node.install.how, "download");
  assert.equal(docker.install.text, "sudo apt-get install -y docker.io && sudo systemctl enable --now docker");
  assert.equal(docker.privileged, "sudo");
  // brew non esiste su Ubuntu: non applicabile, non rosso
  const brew = out.requirements.find((r) => r.id === "brew");
  assert.deepEqual([brew.ok, brew.detail], [true, "not applicable"]);
});

test("Windows senza pi-bolt: istruzioni winget, versione del sistema, herdr solo x64", () => {
  const { run } = host({ ...PRESENT, "pi-bolt": undefined });
  const out = check(systemFor("windows", "x64"), { run });
  assert.deepEqual([out.system.version, out.system.id, out.system.supported], ["11", "windows-x64", true]);
  assert.deepEqual(out.missingRequired, ["pi-bolt"]);
  const pi = out.requirements.find((r) => r.id === "pi-bolt");
  assert.equal(pi.install.how, "download");
  assert.match(pi.install.text, /pi-bolt-win32-x64\.zip/);
  const git = out.requirements.find((r) => r.id === "git");
  assert.equal(git.install.text, "winget install --id Git.Git -e");
  assert.equal(git.privileged, "uac");
  const winArm = systemFor("windows", "arm64");
  assert.deepEqual([winArm.supported, /herdr/.test(winArm.reason)], [false, true]);
});

test("sistemi non supportati: motivo chiaro, nessun comando inventato", () => {
  for (const [osName, arch] of [["fedora", "x64"], ["macos", "x64"], ["debian", "armv7"], ["altro", "x64"]]) {
    const system = systemFor(osName, arch);
    assert.equal(system.supported, false, `${osName}-${arch}`);
    assert.ok(system.reason.length > 10, `${osName}-${arch}: motivo`);
    const out = check(system, { run: host(PRESENT).run });
    assert.equal(out.ok, false);
    assert.ok(out.requirements.every((r) => !r.install || r.install.how === "none"), `${osName}-${arch}: nessuna installazione`);
    assert.match(report(out), new RegExp(system.reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.equal(systemFor("macos", "x64").reason.includes("pi-bolt"), true);
  // Gli id sono quelli che calcola anche install.sh: un errore qui rende i bracci del bootstrap morti.
  assert.deepEqual([systemFor("fedora", "x64").id, systemFor("altro", "x64").id, systemFor("debian", "armv7").id, systemFor("macos", "x64").id], ["fedora-x64", "altro-x64", "linux-armv7", "darwin-x64"]);
});

test("il rilevamento vero usa il PATH che gli si dà, non uno di ripiego", () => {
  // Regressione: run() riceve { env } come opzioni; se finisce dritto in execFileSync il PATH si perde
  // e i binari fuori da /usr/bin (node, pi-bolt in /usr/local/bin) risultano "non installati".
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-path-"));
  const fake = (name, out) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${out}"\n`, { mode: 0o755 });
  fake("git", "git version 2.43.0");
  fake("node", "v22.23.5");
  fake("pi-bolt", "1.7.0 (Pi-Bolt 1.4.0, linux-arm64, JIT off)");
  const out = check(systemFor("debian", "arm64"), { env: { PATH: dir } });
  const by = (id) => out.requirements.find((r) => r.id === id);
  assert.deepEqual([by("git").ok, by("node").ok, by("pi-bolt").ok], [true, true, true], "tutti trovati nel PATH dato");
  assert.equal(by("node").version, "22.23.5");
  // docker non c'è: manca davvero, non è un falso positivo
  assert.equal(by("docker").ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("--os fedora è un sistema riconosciuto, non un errore di argomenti", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-t56-home-"));
  const r = spawnSync(process.execPath, ["bin/install.mjs", "requirements", "--os", "fedora", "--arch", "x64", "--json"], { env: { ...process.env, HOME: home, YANO_HOME: path.join(home, ".yano") }, encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.system.os, out.system.supported], ["fedora", false]);
  assert.ok(out.system.reason.length > 10);
  assert.equal(out.ok, false);
  assert.deepEqual(fs.readdirSync(home), [], "il controllo non scrive nulla");
  const bad = spawnSync(process.execPath, ["bin/install.mjs", "requirements", "--os", "freebsd"], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^yano: /);
  fs.rmSync(home, { recursive: true, force: true });
});

test("i requisiti mancanti distinguono «non installato», «demone spento» e «socket negato»", () => {
  const run = (cmd) => {
    if (cmd === "docker") return { ok: false, out: "", err: "permission denied while trying to connect to the Docker daemon socket" };
    if (cmd === "git") return { ok: false, out: "", err: "git: command not found" };
    return { ok: true, out: "1.0.0", err: "" };
  };
  const out = check(systemFor("debian", "arm64"), { run });
  const docker = out.requirements.find((r) => r.id === "docker");
  const git = out.requirements.find((r) => r.id === "git");
  assert.equal(docker.problem, "eacces");
  assert.match(docker.detail, /EACCES/);
  assert.equal(git.problem, "missing");
  // versione minima: un node vecchio non basta
  const old = check(systemFor("debian", "arm64"), { run: host({ ...PRESENT, node: "v20.11.1", docker: "29.1.3" }).run });
  const node = old.requirements.find((r) => r.id === "node");
  assert.equal(node.ok, false);
  assert.match(node.detail, /22/);
  assert.deepEqual(old.missingRequired, ["node"]);
});

test("il riepilogo si legge in un colpo: una riga per requisito, poi il sistema", () => {
  const out = check(systemFor("debian", "arm64"), { run: host({ ...PRESENT, docker: "29.1.3" }).run });
  const text = report(out);
  for (const r of out.requirements) assert.ok(text.includes(r.id), `riga ${r.id}`);
  assert.match(text, /Debian GNU\/Linux 12/);
  assert.match(text, /arm64/);
  assert.doesNotMatch(text, /non applicabile[\s\S]*✗ brew/);
});

test("Windows: shim e PATH senza symlink, ambiente figlio con $BIN anteposto", () => {
  const shim = windowsShim({ node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\Users\\me\\.yano\\app\\bin\\yano.mjs" });
  assert.equal(shim, '@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\.yano\\app\\bin\\yano.mjs" %*\r\n');
  const line = pathInstructions(systemFor("windows", "x64"), "C:\\Users\\me\\.local\\bin");
  assert.match(line, /^\[Environment\]::SetEnvironmentVariable\('Path', "C:\\Users\\me\\\.local\\bin;/);
  assert.match(line, /'User'\)$/);
  assert.match(pathInstructions(systemFor("macos", "arm64"), "/Users/me/.local/bin"), /\.zprofile/);
  assert.match(pathInstructions(systemFor("debian", "arm64"), "/home/me/.local/bin"), /\.profile/);
  const env = withBin("/home/me/.local/bin", { PATH: "/usr/bin:/bin" });
  assert.equal(env.PATH, `/home/me/.local/bin${path.delimiter}/usr/bin:/bin`);
});

test("plan --json: dati di download verificati, senza duplicarli", () => {
  const r = spawnSync(process.execPath, ["bin/install.mjs", "plan", "--json", "--os", "windows", "--arch", "x64"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.deepEqual(plan.map((p) => p.id), ["herdr", "pi-bolt"]);
  for (const p of plan) {
    assert.match(p.url, /^https:\/\//);
    assert.match(p.sha256, /^[0-9a-f]{64}$/);
  }
});

test("yano health: una voce per requisito, mai vitale, facoltativo mancante verde", async () => {
  const { run } = host({ ...PRESENT, docker: "29.1.3", tailscale: undefined });
  const checks = requirementChecks({ system: systemFor("debian", "arm64"), run });
  assert.deepEqual(checks.map((c) => c.name), CATALOG.map((r) => `requirement ${r.id}`));
  assert.ok(checks.every((c) => c.ok), "tailscale facoltativo mancante non è rosso");
  const missing = requirementChecks({ system: systemFor("debian", "arm64"), run: host({ ...PRESENT, git: undefined }).run });
  assert.equal(missing.find((c) => c.name === "requirement git").ok, false);
  assert.ok(vitalNames().every((n) => !n.startsWith("requirement ")));
});
