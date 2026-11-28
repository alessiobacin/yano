import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function branchExists(cwd, name) {
  try {
    git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`);
    return true;
  } catch {
    return false;
  }
}

export function createWorktree(project, id) {
  const root = git(project, "rev-parse", "--show-toplevel");
  const base = git(root, "branch", "--show-current");
  if (!base) throw new Error("il progetto è in detached HEAD: passa su un branch");
  git(root, "rev-parse", "--verify", "HEAD");
  const worktree = path.join(root, ".yano", "worktrees", id);
  const exclude = path.resolve(root, git(root, "rev-parse", "--git-path", "info/exclude"));
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  const missing = [".yano/", ".playwright-cli/", "*.tsbuildinfo"].filter((l) => !current.split("\n").includes(l));
  if (missing.length) fs.appendFileSync(exclude, `\n${missing.join("\n")}\n`);
  git(root, "worktree", "add", "-b", `yano/${id}`, worktree);
  return { root, base, worktree, branch: `yano/${id}` };
}

// Commit solo dei file dichiarati: frontend e backend condividono il worktree.
export function commitFiles(worktree, files, message, wt = (...a) => git(worktree, ...a)) {
  const inside = files.map((f) => path.relative(worktree, path.resolve(worktree, f))).filter((f) => f && !f.startsWith(".."));
  const changed = inside.filter((f) => wt("status", "--porcelain", "--", f));
  if (!changed.length) return false;
  wt("add", "-A", "--", ...changed);
  wt("commit", "-m", message, "--", ...changed);
  return true;
}

export const removeWorktree = (task) => git(task.root, "worktree", "remove", task.worktree);

// Esito, mai eccezioni per i casi previsti: decide il motore chi se ne occupa.
// box: come si arriva a un worktree che sta in un container.
export function mergeTask(task, cleanups = 0, box = {}) {
  const wt = box.wt ?? ((...a) => git(task.worktree, ...a));
  const dirty = wt("status", "--porcelain");
  // Dopo una pulizia i file non tracciati rimasti sono voluti: nel merge non entrano.
  const pending = dirty.split("\n").filter((l) => l && !(cleanups && l.startsWith("??")));
  if (pending.length) return { ok: false, kind: "dirty", detail: pending.join("\n").slice(0, 1500) };
  const current = git(task.root, "branch", "--show-current");
  if (current !== task.base) return { ok: false, kind: "user", detail: `il progetto è sul branch ${current || "(detached)"} invece di ${task.base}` };
  const output = (e) => String(e.stdout || e.stderr || e.message).slice(0, 600);
  box.sync?.();
  const head = wt("rev-parse", "HEAD");
  // Il progetto è andato avanti (es. un altro task): si integra nel worktree e si ripete il QA.
  try {
    wt("merge", "--no-edit", task.base);
  } catch (e) {
    try { wt("merge", "--abort"); } catch {}
    return { ok: false, kind: "conflict", detail: output(e) };
  }
  if (wt("rev-parse", "HEAD") !== head) return { ok: false, kind: "updated", detail: `integrate le novità di ${task.base}` };
  try {
    box.publish?.();
    git(task.root, ...(box.publish ? ["-c", "core.hooksPath=/dev/null"] : []), "merge", "--no-ff", "-m", `yano: ${task.title}`, task.branch);
  } catch (e) {
    try { git(task.root, "merge", "--abort"); } catch {}
    return { ok: false, kind: "user", detail: `git rifiuta il merge nel progetto: ${output(e)}` };
  }
  return { ok: true };
}
