import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { installPs1, installSh, MARKER } from "../bin/gen-bootstrap.mjs";
import { CATALOG, instructionsFor, systemFor } from "../src/requirements.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const codeLines = (text) => text.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
// show/Show stampano soltanto: i testi del catalogo (script di Homebrew, tailscale) arrivano lì
// come stringhe, non come comandi. Tutto il resto è codice eseguito.
const PRINT_ONLY = /^\s*(show|show_docker|not_applicable|fail|Show|ShowDocker|NotApplicable|Unsupported)\b/;

test("install.sh e install.ps1 sono generati: rigenerarli dà gli stessi byte", () => {
  assert.equal(read("install.sh"), installSh());
  assert.equal(read("install.ps1"), installPs1());
  assert.equal(read("install.sh").split("\n")[1], MARKER);
  assert.equal(read("install.ps1").split("\n")[0], MARKER);
});

test("ogni comando del catalogo compare identico nel bootstrap di quel sistema", () => {
  const sh = read("install.sh");
  for (const [osName, arch] of [["macos", "arm64"], ["debian", "x64"], ["debian", "arm64"], ["ubuntu", "x64"], ["ubuntu", "arm64"]]) {
    const system = systemFor(osName, arch);
    for (const entry of CATALOG) {
      const instr = instructionsFor(system, entry.id);
      if (instr) assert.ok(sh.includes(instr.text), `${system.id}/${entry.id}: ${instr.text}`);
    }
  }
  const ps1 = read("install.ps1");
  for (const entry of CATALOG) {
    const instr = instructionsFor(systemFor("windows", "x64"), entry.id);
    if (instr) assert.ok(ps1.includes(instr.text), `windows/${entry.id}: ${instr.text}`);
  }
});

test("i motivi dei sistemi non supportati sono nel bootstrap, parola per parola", () => {
  const sh = read("install.sh");
  for (const [osName, arch] of [["macos", "x64"], ["debian", "armv7"], ["fedora", "x64"], ["altro", "x64"]]) {
    const { reason } = systemFor(osName, arch);
    assert.ok(sh.includes(reason), `${osName}-${arch}: ${reason}`);
  }
  assert.ok(read("install.ps1").includes(systemFor("windows", "arm64").reason));
});

test("niente comandi nascosti nei due ingressi: solo istruzioni, mai esecuzioni", () => {
  for (const [file, text] of [["install.sh", read("install.sh")], ["install.ps1", read("install.ps1")]]) {
    for (const line of codeLines(text).filter((l) => !PRINT_ONLY.test(l))) {
      assert.doesNotMatch(line, /\|\s*(sh|bash)\b/, `${file}: pipe verso una shell: ${line}`);
      assert.doesNotMatch(line, /\biex\b/, `${file}: iex eseguito: ${line}`);
      assert.doesNotMatch(line, /bash -c|sudo -n|tmux/, `${file}: comando vietato: ${line}`);
    }
  }
});

test("install.ps1: guardia, controllo senza effetti e niente symlink", () => {
  const ps1 = read("install.ps1");
  assert.match(ps1, /param\(\[switch\]\$Check\)/);
  assert.match(ps1, /\$ErrorActionPreference = "Stop"/);
  assert.match(ps1, /PROCESSOR_ARCHITECTURE/);
  assert.match(ps1, /bin\\install\.mjs"\) install/);
  assert.doesNotMatch(ps1, /New-Item -ItemType SymbolicLink/);
  assert.match(ps1, /exit 0/);
});

// Un bin finto: solo i comandi che servono al bootstrap, così i casi si simulano davvero.
function fakePath({ sys = "Linux", machine = "aarch64", node = "v24.0.0", git = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-fakepath-"));
  const write = (name, body, mode = 0o755) => fs.writeFileSync(path.join(dir, name), body, { mode });
  write("uname", `#!/bin/sh\ncase "$1" in\n  -s) echo "${sys}" ;;\n  -m) echo "${machine}" ;;\n  *) echo "${sys}" ;;\nesac\n`);
  write("sw_vers", "#!/bin/sh\necho 14.5\n");
  write("os-release", 'NAME="Debian GNU/Linux"\nVERSION_ID="12"\nID=debian\n', 0o644);
  if (node) write("node", `#!/bin/sh\necho "${node}"\n`);
  if (git) write("git", "#!/bin/sh\necho git version 2.43.0\n");
  for (const tool of ["sed", "tr", "cut"]) {
    if (fs.existsSync(`/usr/bin/${tool}`)) fs.symlinkSync(`/usr/bin/${tool}`, path.join(dir, tool));
  }
  return dir;
}

const runBootstrap = (fake, { check = "--check" } = {}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "yano-boot-"));
  const r = spawnSync("/bin/sh", [path.join(ROOT, "install.sh"), ...(check ? [check] : [])], {
    env: { PATH: fake, HOME: home, YANO_OS_RELEASE: path.join(fake, "os-release") }, encoding: "utf8",
  });
  return { ...r, home };
};

test("bootstrap su Debian/Ubuntu: riepilogo vero, poi --check esce 1 senza node o git", () => {
  const fake = fakePath({ node: null });
  const r = runBootstrap(fake);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /debian-arm64/);
  assert.ok(r.stdout.includes("sudo apt-get install -y docker.io"), "il comando apt c'è");
  assert.match(r.stderr, /Node\.js 22/);
  assert.deepEqual(fs.readdirSync(r.home), [], "il controllo non scrive");
  const noGit = runBootstrap(fakePath({ git: false }));
  assert.equal(noGit.status, 1);
  assert.match(noGit.stderr, /serve git/);
  fs.rmSync(fake, { recursive: true, force: true });
  fs.rmSync(r.home, { recursive: true, force: true });
});

test("bootstrap con node vecchio si ferma: serve la 22", () => {
  const fake = fakePath({ node: "v18.20.4" });
  const r = runBootstrap(fake);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Node\.js 22/);
  fs.rmSync(fake, { recursive: true, force: true });
  fs.rmSync(r.home, { recursive: true, force: true });
});

test("bootstrap su un Mac Intel: sistema non supportato, esce 1 con il motivo", () => {
  const fake = fakePath({ sys: "Darwin", machine: "x86_64" });
  const r = runBootstrap(fake);
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /sistema non supportato/);
  assert.match(r.stdout + r.stderr, /pi-bolt non pubblica un asset darwin-x64/);
  fs.rmSync(fake, { recursive: true, force: true });
  fs.rmSync(r.home, { recursive: true, force: true });
});

test("bootstrap su un'architettura senza asset (armv7): esce 1 con il motivo", () => {
  const fake = fakePath({ machine: "armv7l" });
  const r = runBootstrap(fake);
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /linux-armv7|non hanno un asset linux-armv7/);
  fs.rmSync(fake, { recursive: true, force: true });
  fs.rmSync(r.home, { recursive: true, force: true });
});

test("bootstrap su Windows (Git Bash) rimanda a install.ps1", () => {
  const fake = fakePath({ sys: "MINGW64_NT-10.0", machine: "x86_64" });
  const r = runBootstrap(fake);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /install\.ps1/);
  fs.rmSync(fake, { recursive: true, force: true });
  fs.rmSync(r.home, { recursive: true, force: true });
});
