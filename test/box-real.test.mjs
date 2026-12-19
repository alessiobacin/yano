// Prova end-to-end su container VERO (solo sul Mac, fuori dai container dei task):
// ensureBox -> provisioning -> processi agente con uid distinti -> scrittura e commit
// nel worktree -> un agente NON ruba token/home//proc dell'altro. Saltato altrove:
// "saltato non è superato", qui è dichiarato e il motivo è nel nome del test.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const onMac = process.platform === "darwin";
const dockerOk = spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0;
const skip = !(onMac && dockerOk) && "serve Mac con Docker vero (prova e2e reale)";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-box-real-"));
process.env.YANO_HOME = path.join(tmp, "home");

test("e2e reale: provisioning, commit nel worktree e furto del token che fallisce", { skip, timeout: 900_000 }, async () => {
  const boxes = await import("../src/box.mjs");
  const team = "dev";
  const roles = boxes.agentSlots(team);
  assert.ok(roles.length >= 2, "servono almeno due agenti");
  const [roleA, roleB] = roles;
  const uidA = boxes.agentUid(team, roleA);
  const uidB = boxes.agentUid(team, roleB);
  assert.notEqual(uidA, uidB);

  // Percorso vero: immagine, container --cap-drop ALL, provisioning in container usa-e-getta.
  await boxes.ensureBox(team, { log: () => {} });

  // Repo finto dentro il box e worktree vero in /work/tasks.
  const project = path.join(tmp, "proj");
  fs.mkdirSync(project, { recursive: true });
  const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");

  const worktree = await boxes.createBoxWorktree(team, project, "t-e2e-real");
  assert.ok(worktree.startsWith("/work/tasks/"), worktree);

  const inBox = (uid, script, env = {}) =>
    spawnSync("docker", ["exec", "--user", String(uid), ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), boxes.boxName(team), "sh", "-c", script], { encoding: "utf8" });

  // L'agente A scrive e committa nel worktree con il suo uid.
  const wroteA = inBox(uidA, `printf 'ciao\\n' > ${worktree}/hello.txt && test -w ${worktree} && echo WRITE-OK`);
  assert.match(wroteA.stdout, /WRITE-OK/, wroteA.stderr);
  const commit = boxes.worktreeGit(team, worktree, uidA);
  commit("add", "hello.txt");
  commit("-c", "user.name=a", "-c", "user.email=a@localhost", "commit", "-q", "-m", "e2e real");
  assert.match(commit("log", "--oneline", "-1"), /e2e real/);

  // Token: solo il processo di A lo riceve (come agentVault+launchScript nel percorso vero).
  const tokenA = ["sk", "finta", "e2e-a"].join("-") + "x".repeat(24);
  const holder = spawnSync("docker", ["exec", "-d", "--user", String(uidA), "-e", `YANO_VAULT_TOKEN=${tokenA}`, boxes.boxName(team), "sleep", "120"], { encoding: "utf8" });
  assert.equal(holder.status, 0, holder.stderr);
  // pid del processo holder visto dal container
  const pid = spawnSync("docker", ["exec", boxes.boxName(team), "sh", "-c", `pgrep -u ${uidA} sleep | head -1`], { encoding: "utf8" }).stdout.trim();
  assert.ok(/^\d+$/.test(pid), `pid holder: ${pid}`);

  try {
    // B prova a rubare: /proc di A, home di A (0700), e il proprio token non deve valere per A.
    const stealProc = inBox(uidB, `cat /proc/${pid}/environ 2>&1 | tr '\\0' '\\n' | grep YANO_VAULT_TOKEN || echo DENIED`);
    assert.doesNotMatch(stealProc.stdout, new RegExp(tokenA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "B non deve leggere l'env di A in /proc");
    const stealHome = inBox(uidB, `ls ${boxes.agentHome(uidA)} 2>&1 || echo DENIED`);
    assert.match(`${stealHome.stdout}${stealHome.stderr}`, /Permission denied|DENIED/);
    // .gitconfig condiviso leggibile, home di A no: l'isolamento è sugli uid, non sui volumi.
    const ownHome = inBox(uidB, `test -w ${boxes.agentHome(uidB)} && echo OWN-OK`);
    assert.match(ownHome.stdout, /OWN-OK/, ownHome.stderr);
  } finally {
    spawnSync("docker", ["exec", "--user", String(uidA), "pkill", "-f", "sleep 120"], { encoding: "utf8" });
  }
});
