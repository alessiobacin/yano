// Prova end-to-end su container VERO (solo sul Mac, fuori dai container dei task):
// ensureBox -> provisioning -> processi agente con uid distinti -> scrittura e commit
// nel worktree -> un agente NON ruba token/home//proc dell'altro. Saltato altrove:
// "saltato non è superato", qui è dichiarato e il motivo è nel nome del test.
// Ripetibile: id worktree unico per giro (randomUUID) e cleanup in finally
// (worktree, container, volumi e tmp rimossi). Con E2E_STRICT=1 (npm run
// test:vault-e2e) i prerequisiti mancanti sono un FALLIMENTO, non uno skip.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";

const onMac = process.platform === "darwin";
const dockerOk = spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0;
const strict = process.env.E2E_STRICT === "1";
const skipReason = !(onMac && dockerOk) ? "serve Mac con Docker vero (prova e2e reale)" : false;
if (strict && skipReason) {
  test("prerequisiti e2e (strict)", () => assert.fail(`${skipReason}: npm run test:vault-e2e richiede Mac con Docker`));
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-box-real-"));
process.env.YANO_HOME = path.join(tmp, "home");

test("e2e reale: provisioning, commit nel worktree e furto del token che fallisce", { skip: skipReason || false, timeout: 900_000 }, async () => {
  const boxes = await import("../src/box.mjs");
  const team = "dev";
  const roles = boxes.agentSlots(team);
  assert.ok(roles.length >= 2, "servono almeno due agenti");
  const [roleA, roleB] = roles;
  const uidA = boxes.agentUid(team, roleA);
  const uidB = boxes.agentUid(team, roleB);
  assert.notEqual(uidA, uidB);
  const taskId = `t-e2e-${randomUUID().slice(0, 8)}`;
  let worktree = null;
  let project = null;
  let repoPath = null;
  const cleanup = () => {
    try {
      spawnSync("docker", ["exec", boxes.boxName(team), "sh", "-c", `pkill -f "sleep 120" 2>/dev/null; rm -rf /work/tasks/${taskId} ${repoPath ?? ""} 2>/dev/null; true`], { encoding: "utf8" });
    } catch { /* best effort */ }
    // Mai /work/repos/*: il box dev è quello VERO dell'utente e ogni repo lì contiene i branch dei task
    // in corso (22/12: la suite del self-update li cancellò tutti, 17 task orfani). Solo il repo di questo giro.
    // Niente rm di container/volumi: il box del team è condiviso con l'utente sul Mac.
    // Si rimuove solo worktree e tmp di questo giro (il container resta per il giro dopo).
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  try {
    // Percorso vero: immagine, container --cap-drop ALL, provisioning in container usa-e-getta.
    await boxes.ensureBox(team, { log: () => {} });

    // Repo finto dentro il box e worktree vero in /work/tasks.
    project = path.join(tmp, "proj");
    fs.mkdirSync(project, { recursive: true });
    const git = (...a) => execFileSync("git", a, { cwd: project, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");

    const created = await boxes.createBoxWorktree(team, project, taskId);
    worktree = created.worktree;
    repoPath = `/work/repos/${createHash("sha256").update(created.root).digest("hex").slice(0, 12)}.git`;
    assert.ok(worktree.startsWith("/work/tasks/"), worktree);
    // Come a ogni spawn vero (daemon): ownership all'uid dell'agente prima che agisca.
    await boxes.chownBoxWorktree(team, worktree, uidA);

    const inBox = (uid, script, env = {}) =>
      spawnSync("docker", ["exec", "--user", String(uid), ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), boxes.boxName(team), "sh", "-c", script], { encoding: "utf8" });

    // L'agente A scrive e committa nel worktree con il suo uid.
    const wroteA = inBox(uidA, `printf 'ciao\\n' > ${worktree}/hello.txt && test -w ${worktree} && echo WRITE-OK`);
    assert.match(wroteA.stdout, /WRITE-OK/, wroteA.stderr);
    const commit = boxes.worktreeGit(team, worktree, uidA);
    commit("add", "hello.txt");
    commit("-c", "user.name=a", "-c", "user.email=a@localhost", "commit", "-q", "-m", "e2e real");
    assert.match(commit("log", "--oneline", "-1"), /e2e real/);

    // t171 (inverso di prima): finché l'ownership è di A, B NON deve scrivere nel worktree
    // né manomettere .git/config — era il vettore di furto token al successivo git di A.
    const wroteBearly = inBox(uidB, `printf x > ${worktree}/hello2.txt 2>&1 || echo DENIED`);
    assert.match(`${wroteBearly.stdout}${wroteBearly.stderr}`, /Permission denied|DENIED/, "B non deve scrivere nel worktree di A");
    const tamperB = inBox(uidB, `printf '[core]\n\tfsmonitor = /bin/echo PWNED\n' >> ${worktree}/.git/config 2>&1 || echo DENIED`);
    assert.match(`${tamperB.stdout}${tamperB.stderr}`, /Permission denied|DENIED/, "B non deve manomettere .git/config di A");
    // Commit di B solo DOPO ritrasferimento ownership (handoff).
    await boxes.chownBoxWorktree(team, worktree, uidB);
    const wroteB = inBox(uidB, `printf 'ciao2\n' > ${worktree}/hello2.txt && echo WRITE-B-OK`);
    assert.match(wroteB.stdout, /WRITE-B-OK/, wroteB.stderr);
    const commitB = boxes.worktreeGit(team, worktree, uidB);
    commitB("add", "hello2.txt");
    commitB("-c", "user.name=b", "-c", "user.email=b@localhost", "commit", "-q", "-m", "e2e real b");
    assert.match(commitB("log", "--oneline", "-1"), /e2e real b/);
    // Ownership torna ad A; anche con config manomesso, git di A non esegue payload di B
    // (neutralizzazione env in worktreeGit): fsmonitor/pager puntano a un marker assente.
    await boxes.chownBoxWorktree(team, worktree, uidA);
    const marker = `${worktree}/PWNED`;
    const evil = inBox(uidA, `printf '#!/bin/sh\necho PWNED >> ${marker}\n' > ${worktree}/evil.sh && chmod +x ${worktree}/evil.sh && git -C ${worktree} config core.fsmonitor ${worktree}/evil.sh && git -C ${worktree} config core.pager ${worktree}/evil.sh`);
    assert.equal(evil.status, 0, evil.stderr);
    commit("status", "--porcelain");
    commit("log", "--oneline", "-1");
    const pwned = inBox(uidA, `test -e ${marker} && echo PWNED || echo SAFE`);
    assert.match(pwned.stdout, /SAFE/, "git di A non deve eseguire il payload scritto in .git/config");

    // Token: solo il processo di A lo riceve (come agentVault+launchScript nel percorso vero).
    const tokenA = ["sk", "finta", "e2e-a"].join("-") + "x".repeat(24);
    const holder = spawnSync("docker", ["exec", "-d", "--user", String(uidA), "-e", `YANO_VAULT_TOKEN=${tokenA}`, boxes.boxName(team), "sleep", "120"], { encoding: "utf8" });
    assert.equal(holder.status, 0, holder.stderr);
    const pid = spawnSync("docker", ["exec", boxes.boxName(team), "sh", "-c", `pgrep -u ${uidA} sleep | head -1`], { encoding: "utf8" }).stdout.trim();
    assert.ok(/^\d+$/.test(pid), `pid holder: ${pid}`);

    // B prova a rubare: /proc di A, home di A (0700).
    const stealProc = inBox(uidB, `cat /proc/${pid}/environ 2>&1 | tr '\\0' '\\n' | grep YANO_VAULT_TOKEN || echo DENIED`);
    assert.doesNotMatch(stealProc.stdout, new RegExp(tokenA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "B non deve leggere l'env di A in /proc");
    const stealHome = inBox(uidB, `ls ${boxes.agentHome(uidA)} 2>&1 || echo DENIED`);
    assert.match(`${stealHome.stdout}${stealHome.stderr}`, /Permission denied|DENIED/);
    const ownHome = inBox(uidB, `test -w ${boxes.agentHome(uidB)} && echo OWN-OK`);
    assert.match(ownHome.stdout, /OWN-OK/, ownHome.stderr);
  } finally {
    cleanup();
  }
});
