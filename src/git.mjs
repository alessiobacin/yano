import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Il motore cerca git all'avvio: se PATH è ripulito (container, ambiente di check) il nome da solo
// non basta e i controlli muoiono con ENOENT prima ancora di girare. Risolto una volta, qui.
export const GIT = (() => {
  const candidates = [...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, "git")), "/usr/bin/git", "/bin/git", "/usr/local/bin/git"];
  return candidates.find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } }) ?? "git";
})();

// Config git neutralizzata (t171): un .git/config manomesso (core.fsmonitor, pager,
// sshCommand, hooksPath) non deve eseguire codice con l'ambiente di chi lancia git (token).
// GIT_CONFIG_* vince sul file per le chiavi a valore singolo; alias/filter/credential helper
// multipli restano coperti dall'ownership del worktree (EACCES per gli altri uid).
export const NEUTRAL_GIT_CONFIG = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.pager", "cat"],
  ["core.sshCommand", "/bin/false"],
  ["credential.helper", ""],
  ["core.gitProxy", ""],
  ["core.askPass", ""],
  ["core.editor", ""],
  ["sequence.editor", ""],
  ["diff.external", ""],
];
export const neutralGitEnv = () => Object.assign({ GIT_CONFIG_COUNT: String(NEUTRAL_GIT_CONFIG.length) },
  Object.fromEntries(NEUTRAL_GIT_CONFIG.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])));

// Root del worktree dal .git più vicino alla cwd (directory o file di worktree collegato),
// canonicalizzata. Nessun `git rev-parse` per scoprirla: fallirebbe prima dell'eccezione.
// Un GIT_DIR che punta fuori dal worktree viene rifiutato qui, prima di qualunque accesso.
export function gitRootFor(cwd) {
  const start = path.resolve(String(cwd ?? "."));
  for (let dir = start; ; dir = path.dirname(dir)) {
    const dot = path.join(dir, ".git");
    let st;
    try { st = fs.statSync(dot); } catch { st = null; }
    if (st) return fs.realpathSync(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
  }
}

const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

// Eccezione puntuale safe.directory per i runner fresh (t194-3): HOME vuota/filtro
// GIT_CONFIG_* eliminano safe.directory e git muore 128 «dubious ownership». L'helper
// neutralizza le sorgenti di config ereditate (GLOBAL/SYSTEM/NOSYSTEM sempre, anche senza
// repo) e le coppie ostili (safe.directory ereditata, chiavi eseguibili filter/alias/
// include/core.fsmonitor/sshCommand/hooksPath/pager, credential.helper) — le coppie benigne
// complete sono conservate e ricompattate — poi aggiunge la sola safe.directory=<root
// canonica esatta>. Niente antenati generici, wildcard o config globali reali.
// GIT_DIR fuori worktree (realpath, fail-closed): rifiutato (410) prima di qualunque accesso.
const HOSTILE_PAIR = /^(safe\.directory|core\.(fsmonitor|sshcommand|hookspath|pager|gitproxy|askpass|editor|worktree)|credential\..*\.helper|credential\.helper|filter\.|alias\.|include|seq.*\.editor|diff\.external|merge\..*\.(driver|recursive)|diff\..*\.(textconv|command))/;
// Canonicalizza solo se il path esiste: root=/work su un host senza /work non deve lanciare
// prima di docker (t194-15). Il fallback resta la risoluzione letterale, mai improvvisato.
const canonPath = (p) => { const r = path.resolve(String(p)); try { return fs.realpathSync(r); } catch { return r; } };
// Puntatori che git segue dentro un gitdir (t194-26): commondir, objects/info/alternates.
// Un GIT_DIR dentro il worktree che redirige fuori legge repo altrui: rifiuto 410 come symlink.
// Le righe relative/commento sono risolte contro il gitdir; righe fuori worktree → 410.
const redirectOutside = (gitdir, rootCanon) => {
  const check = (file, baseDir) => {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { return false; }
    for (const line of text.split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#"))) {
      let target;
      try { target = fs.realpathSync(path.resolve(baseDir, line)); } catch { return true; }
      if (!inside(target, rootCanon)) return true;
    }
    return false;
  };
  // include.path / includeIf.*.path in config locale (t194-27/t194-31): file incluso
  // fuori root inietta config (eseguibile) altrui. Parser completo per la sintassi che
  // git accetta: `[include] path = ...` same-line, righe separate, e `config.worktree`
  // (letto solo con repositoryformatversion=1 + extensions.worktreeConfig=true nel
  // `config` della stessa dir). Nessun include esterno è eseguito durante il controllo.
  // ENOENT innocuo solo se il percorso, risolto attraverso l'antenato esistente più
  // vicino, resta dentro la root canonica; fuori o via symlink esterno → 410.
  const resolveInsideOrNull = (baseDir, v) => {
    let cur = path.isAbsolute(v) ? v : path.resolve(baseDir, v);
    const suffix = [];
    while (true) {
      try { const real = fs.realpathSync(cur); return inside(path.join(real, ...suffix), rootCanon); }
      catch { const parent = path.dirname(cur); if (parent === cur) return false; suffix.unshift(path.basename(cur)); cur = parent; }
    }
  };
  const checkIncludesIn = (file, baseDir) => {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { return false; }
    const paths = [];
    // Valore gitconfig: commenti inline fuori virgolette spariscono, virgolette/escape
    // processati (t194-35) — `"/tmp/x" # c` resta il path assoluto /tmp/x, non relativo.
    const unquote = (v) => {
      let out = ""; let quoted = false;
      for (let i = 0; i < v.length; i++) {
        const c = v[i];
        if (c === "\\" && i + 1 < v.length && (v[i + 1] === '"' || v[i + 1] === "\\" || v[i + 1] === "n" || v[i + 1] === "t" || v[i + 1] === "b")) { out += v[i + 1] === "n" ? "\n" : v[i + 1] === "t" ? "\t" : v[i + 1] === "b" ? "\b" : v[i + 1]; i++; continue; }
        if (c === '"') { quoted = !quoted; continue; }
        if (!quoted && (c === "#" || c === ";")) break;
        out += c;
      }
      return out.trim();
    };
    const collect = (v) => {
      const val = unquote(v);
      if (!val) return;
      if (val.startsWith("~/")) paths.push(null);
      else paths.push(val);
    };
    let inInclude = false;
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      const sec = /^\[(.+)\](.*)$/.exec(line);
      if (sec) {
        const name = sec[1].trim();
        inInclude = /^include(if\s+".*")?$/i.test(name);
        // same-line: `[include] path = ...` — git accetta la coppia sulla riga della sezione.
        const rest = sec[2] ?? "";
        const m = /^\s*path\s*=\s*(.+)$/i.exec(rest);
        if (inInclude && m) collect(m[1]);
        continue;
      }
      if (!inInclude) continue;
      const m = /^path\s*=\s*(.+)$/i.exec(line);
      if (m) collect(m[1]);
    }
    for (const p of paths) {
      if (p === null || !resolveInsideOrNull(baseDir, p)) return true;
    }
    return false;
  };
  const checkIncludes = (dir) => {
    if (checkIncludesIn(path.join(dir, "config"), dir)) return true;
    // config.worktree: vivo solo se `config` dichiara format v1 + worktreeConfig.
    let cfg = "";
    try { cfg = fs.readFileSync(path.join(dir, "config"), "utf8"); } catch { return false; }
    const v1 = /repositoryformatversion\s*=\s*1/.test(cfg);
    const wc = /worktreeconfig\s*=\s*(true|yes|on|1)/i.test(cfg);
    if (v1 && wc && checkIncludesIn(path.join(dir, "config.worktree"), dir)) return true;
    return false;
  };
  // Symlink nel gitdir (t194-31/t194-35): qualsiasi symlink in gitdir/common dir che
  // risolve fuori root = 410 (objects, packed-refs, HEAD, config, refs in OGNI namespace).
  // Walk completo limitato al nome: file regolari intatti. Symlink dangling: innocuo
  // solo se il target letterale (relativo risolto / assoluto) sta dentro root — git
  // ignora ref rotti, ma un dangling a /etc/... non deve passare.
  const checkSymlinks = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        let real;
        try { real = fs.realpathSync(p); }
        catch {
          // Dangling: innocuo solo se il target letterale, risolto attraverso
          // l'antenato esistente più vicino, resta dentro root (t194-35 ritocco).
          let linkTarget;
          try { linkTarget = fs.readlinkSync(p); } catch { return true; }
          if (!resolveInsideOrNull(path.dirname(p), linkTarget)) return true;
          continue;
        }
        if (!inside(real, rootCanon)) return true;
      } else if (e.isDirectory()) { if (checkSymlinks(p)) return true; }
    }
    return false;
  };
  if (check(path.join(gitdir, "commondir"), gitdir)) return true;
  if (checkIncludes(gitdir)) return true;
  if (checkSymlinks(gitdir)) return true;
  // commondir legittimo (worktree collegato): anche la common dir segue alternates.
  let common = gitdir;
  try { const c = fs.readFileSync(path.join(gitdir, "commondir"), "utf8").split("\n")[0].trim(); if (c) common = fs.realpathSync(path.resolve(gitdir, c)); } catch {}
  if (checkIncludes(common)) return true;
  if (checkSymlinks(common)) return true;
  return check(path.join(common, "objects", "info", "alternates"), path.join(common, "objects"));
};
export function gitEnvWithSafe(env = {}, cwd, { root, allowGitDirOutside = false, keepRealConfig = false } = {}) {
  const out = { ...env };
  if (!keepRealConfig) {
    delete out.GIT_CONFIG_GLOBAL;
    delete out.GIT_CONFIG_SYSTEM;
    delete out.GIT_CONFIG_NOSYSTEM;
  }
  // Env che redirigono object store/common dir/index fuori dal worktree (t194-31,
  // security): nel ramo runner non si propagano mai — GIT_DIR interno + questi
  // puntavano git a un repo altrui leggendo ref/oggetti esterni.
  if (!allowGitDirOutside) {
    for (const k of ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_SHALLOW_FILE", "GIT_NAMESPACE"]) delete out[k];
  }
  // GIT_CONFIG_PARAMETERS (t194-20): git lo onora come config da riga di comando
  // (wildcard safe.directory, core.hooksPath arbitrario) — fuori dal filtro a coppie.
  delete out.GIT_CONFIG_PARAMETERS;
  const base = root ? canonPath(root) : gitRootFor(cwd);
  if (env.GIT_DIR && !allowGitDirOutside) {
    const workRoot = base ?? gitRootFor(cwd);
    let ok = false;
    try {
      let gdReal = fs.realpathSync(path.resolve(cwd ?? process.cwd(), String(env.GIT_DIR)));
      // gitdir-file (t194-20/t194-22): un .git FILE con riga `gitdir: <path>` rinvia —
      // ammesso se il target è dentro il worktree, oppure è il .git proprio del worktree
      // collegato (dirname == root, basename .git) con back-reference <target>/gitdir;
      // repo arbitrari/esterni restano 410 fail-closed.
      const rootCanon = workRoot ? canonPath(workRoot) : null;
      if (fs.statSync(gdReal).isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gdReal, "utf8"));
        if (!m) throw new Error("gitdir-file without a gitdir line");
        const target = fs.realpathSync(path.resolve(path.dirname(gdReal), m[1].trim()));
        const insideTarget = Boolean(rootCanon) && inside(target, rootCanon);
        const own = Boolean(rootCanon) && path.basename(gdReal) === ".git" && path.dirname(gdReal) === rootCanon;
        const backRef = own ? fs.realpathSync(fs.readFileSync(path.join(target, "gitdir"), "utf8").trim()) === gdReal : false;
        if (!insideTarget && !backRef) throw new Error("gitdir-file not registered for this worktree");
        gdReal = target;
        ok = true;
      } else {
        ok = Boolean(workRoot) && inside(gdReal, rootCanon);
      }
      // Anche da dentro: commondir/alternates che puntano fuori non devono far leggere repo altrui.
      // Nel ramo gitdir-file ammesso via back-reference la common dir è fuori per costruzione
      // (worktree collegato): lì la prova è la registrazione stessa, non il puntatore.
      if (ok && rootCanon && !fs.statSync(gdReal).isFile()) {
        const viaBackRef = env.GIT_DIR && (() => { try { const f = fs.realpathSync(path.resolve(cwd ?? process.cwd(), String(env.GIT_DIR))); return fs.statSync(f).isFile() && !inside(gdReal, rootCanon); } catch { return false; } })();
        if (!viaBackRef && redirectOutside(gdReal, rootCanon)) ok = false;
      }
    } catch { ok = false; }
    if (!ok) throw Object.assign(new Error(`GIT_DIR fuori worktree rifiutato: ${env.GIT_DIR}`), { code: 410 });
  }
  // Ricostruisce le coppie complete benigne in slot compatti: incomplete, ostili e VALUE
  // orfani (senza KEY corrispondente) spariscono.
  for (const k of Object.keys(out)) if (/^GIT_CONFIG_VALUE_\d+$/.test(k)) delete out[k];
  const pairs = [];
  for (const k of Object.keys(out)) {
    const m = /^GIT_CONFIG_KEY_(\d+)$/.exec(k);
    if (!m) continue;
    const slot = m[1];
    const valueKey = `GIT_CONFIG_VALUE_${slot}`;
    const key = String(out[k]);
    const value = env[valueKey];
    delete out[k];
    delete out[valueKey];
    if (value === undefined) continue;
    if (HOSTILE_PAIR.test(key.trim().toLowerCase())) continue;
    pairs.push([key, String(value)]);
  }
  delete out.GIT_CONFIG_COUNT;
  pairs.forEach(([key, value], i) => { out[`GIT_CONFIG_KEY_${i}`] = key; out[`GIT_CONFIG_VALUE_${i}`] = value; });
  const target = root ?? base;
  if (!target) { out.GIT_CONFIG_COUNT = String(pairs.length); return out; }
  const canon = root ? canonPath(root) : target;
  out[`GIT_CONFIG_KEY_${pairs.length}`] = "safe.directory";
  out[`GIT_CONFIG_VALUE_${pairs.length}`] = canon;
  out.GIT_CONFIG_COUNT = String(pairs.length + 1);
  return out;
}

// Anche i figli di git ricevono le sedi standard quando il launcher ha un PATH limitato.
// git() gira sull'host fidato (repo del motore): NON neutralizzare qui (hooksPath/sshCommand
// spenti romperebbero hook e push legittimi) e ripulire le GIT_CONFIG_* ereditate dall'env
// dell'agente (altrimenti la neutralizzazione rientra dalla finestra). La neutralizzazione
// piena (neutralGitEnv) sta dove gira git con le credenziali dell'agente: agentCommand e
// worktreeGit in container.
// Sul launcher host un GIT_DIR esplicito dell'ambiente (aggiornamento/jail del processo che
// chiama) è la sorgente voluta della lettura: il rifiuto 410 resta solo nei runner fresh.
const gitEnv = (cwd) => { const env = { ...process.env, PATH: [process.env.PATH, "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(path.delimiter) }; for (const k of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) delete env[k]; return gitEnvWithSafe(env, cwd, { allowGitDirOutside: true, keepRealConfig: true }); };

export const git = (cwd, ...args) => execFileSync(GIT, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnv(cwd) }).trim();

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
  if (!base) throw new Error("the project is in detached HEAD: move to a branch");
  git(root, "rev-parse", "--verify", "HEAD");
  const worktree = path.join(root, ".yano", "worktrees", id);
  const exclude = path.resolve(root, git(root, "rev-parse", "--git-path", "info/exclude"));
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  const missing = [".yano/", ".playwright-cli/", "*.tsbuildinfo"].filter((l) => !current.split("\n").includes(l));
  if (missing.length) fs.appendFileSync(exclude, `\n${missing.join("\n")}\n`);
  // --no-checkout + sanitize della common config + checkout: -c col wildcard smudge NON copre
  // i filtri a nome libero (filter.evil.smudge eseguiva come utente host fidato, probe76).
  // Sanifica solo le chiavi eseguibili a nome libero/multivalore; il resto della config resta.
  git(root, "worktree", "add", "--no-checkout", "-b", `yano/${id}`, worktree);
  {
    const common = path.resolve(worktree, git(worktree, "rev-parse", "--git-common-dir"));
    const cfg = path.join(common, "config");
    const EXEC = /^(filter\.|merge\..*\.(driver|recursive)$|diff\..*\.(textconv|command|binary)$|diff\.external$|include\.|includeif\.|alias\.|pager\.|core\.(fsmonitor|pager|sshcommand|gitproxy|askpass|editor)$|sequence\.editor$|credential\.helper$|credential\..*\.helper$)/;
    for (const k of git(worktree, "config", "--file", cfg, "--list", "--name-only").split("\n").filter((x) => EXEC.test(x))) {
      try { git(worktree, "config", "--file", cfg, "--unset-all", k); } catch { /* chiave già assente */ }
    }
  }
  git(worktree, "checkout", "-q", "-f", "HEAD");
  return { root, base, worktree, branch: `yano/${id}` };
}

// Identità dei commit del motore (contratto v33, C): quella configurata nella repo del progetto —
// git dà precedenza al locale sulla globale, quindi se la repo ne ha una vince quella — e il
// ripiego `yano` solo quando non c'è nessuna identità (HOME vuota: container, test).
export function gitIdentity(repo) {
  const read = (key) => {
    try { return git(repo, "config", key) || undefined; } catch { return undefined; }
  };
  return { name: read("user.name") ?? "yano", email: read("user.email") ?? "yano@localhost" };
}

const identity = (repo) => {
  const { name, email } = gitIdentity(repo);
  return ["-c", `user.name=${name}`, "-c", `user.email=${email}`];
};

// Commit solo dei file dichiarati: frontend e backend condividono il worktree.
export function commitFiles(worktree, files, message, wt = (...a) => git(worktree, ...a)) {
  const inside = files.map((f) => path.relative(worktree, path.resolve(worktree, f))).filter((f) => f && !f.startsWith(".."));
  const changed = inside.filter((f) => wt("status", "--porcelain", "--", f));
  if (!changed.length) return false;
  wt("add", "-A", "--", ...changed);
  // Merge in corso con i conflitti risolti: git rifiuta il commit parziale ("cannot do a partial
  // commit during a merge"). Il commit che conclude il merge è senza elenco di file.
  let merging = false;
  try { wt("rev-parse", "-q", "--verify", "MERGE_HEAD"); merging = true; } catch { merging = false; }
  if (merging) wt(...identity(worktree), "commit", "-m", message);
  else wt(...identity(worktree), "commit", "-m", message, "--", ...changed);
  return true;
}

export const removeWorktree = (task) => git(task.root, "worktree", "remove", task.worktree);

// Pacchetto di revisione: il diff può essere grande, il resto di git resta com'è.
const rawGit = (cwd, args) => execFileSync(GIT, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: gitEnv(cwd) });
export const head = (repo) => git(repo, "rev-parse", "HEAD");
// File cambiati fra due commit: serve a capire se un merge ha toccato il motore (v14, A).
export const changedBetween = (repo, from, to) => git(repo, "diff", "--name-only", `${from}..${to}`).split("\n").filter(Boolean);

// Il lavoro in revisione non è ancora committato: oltre al diff rispetto alla base contano i file
// non tracciati, che `git diff` da solo non mostra. Il reviewer deve vedere ciò che sta controllando.
export const changedFiles = (repo, from) => {
  const tracked = rawGit(repo, ["diff", "--name-status", from]).trimEnd();
  const untracked = rawGit(repo, ["ls-files", "--others", "--exclude-standard"]).trimEnd();
  const added = untracked.split("\n").filter(Boolean).map((f) => `??\t${f}`);
  return [tracked, ...added].filter(Boolean).join("\n");
};

// I file che il task ha davvero toccato (contratto v17, C1): dal merge-base con la base, così dopo
// un merge della base nel ramo restano solo i file del task. Contano anche le modifiche non ancora
// committate (in staging o no): chi tocca un file lo ha toccato, il commit non c'entra.
export function changedPaths(repo, base, run = (...a) => git(repo, ...a)) {
  const from = run("merge-base", base, "HEAD");
  const committed = run("diff", "--name-only", `${from}..HEAD`).split("\n").filter(Boolean);
  const worktree = run("diff", "--name-only", from).split("\n").filter(Boolean);
  const untracked = run("ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean);
  return [...new Set([...committed, ...worktree, ...untracked])].sort();
}

// I file del progetto, tracciati e non: il motore li guarda per decidere se c'è un'interfaccia
// (contratto v37, B). Errore di git = errore, mai un ripiego.
export const projectFiles = (repo) => rawGit(repo, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);

export const diffRange = (repo, from) => {
  //Una worktree temporanea può sparire prima del gate: non lanciare git con un cwd inesistente
  //(spawnSync dà ENOENT e il controllo non si esegue affatto).
  if (!fs.existsSync(repo)) return "";
  const untracked = rawGit(repo, ["ls-files", "--others", "--exclude-standard"]).trimEnd().split("\n").filter(Boolean);
  const parts = [rawGit(repo, ["diff", from]).trimEnd()];
  for (const f of untracked) {
    const r = spawnSync(GIT, ["diff", "--no-index", "--", "/dev/null", f], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: gitEnv() });
    if (r.stdout) parts.push(r.stdout.trimEnd());
  }
  return parts.filter(Boolean).join("\n");
}

// Esito, mai eccezioni per i casi previsti: decide il motore chi se ne occupa.
// box: come si arriva a un worktree che sta in un container.
export async function mergeTask(task, cleanups = 0, box = {}) {
  const wt = box.wt ?? ((...a) => git(task.worktree, ...a));
  const dirty = wt("status", "--porcelain");
  // Dopo una pulizia i file non tracciati rimasti sono voluti: nel merge non entrano.
  const pending = dirty.split("\n").filter((l) => l && !(cleanups && l.startsWith("??")));
  if (pending.length) return { ok: false, kind: "dirty", detail: pending.join("\n").slice(0, 1500) };
  const current = git(task.root, "branch", "--show-current");
  if (current !== task.base) return { ok: false, kind: "user", detail: `the project is on branch ${current || "(detached)"} instead of ${task.base}` };
  // yano committa subito quello che scrive in main (v14, E): una main sporca è una modifica dell'utente,
  // e il merge si rifiuta prima di toccare git, mai annullato a metà.
  // Le cartelle che yano scrive nel progetto (registri, prove) non sono modifiche dell'utente.
  const dirtyBase = git(task.root, "status", "--porcelain").split("\n").filter((l) => l && !/^\?\? (\.yano|\.playwright-cli)\/$/.test(l)).join("\n");
  if (dirtyBase) {
    const files = dirtyBase.split("\n").slice(0, 20).map((l) => `  ${l.slice(2).trim()}`).join("\n");
    return { ok: false, kind: "user", detail: `branch ${task.base} has uncommitted changes:\n${files}\n\nyano does not touch them: commit or set them aside, then \`yano retry ${task.id}\`` };
  }
  const output = (e) => String(e.stdout || e.stderr || e.message).slice(0, 600);
  await box.sync?.();
  const head = wt("rev-parse", "HEAD");
  // Il progetto è andato avanti (es. un altro task): si integra nel worktree e si ripete il QA.
  try {
    wt(...identity(task.worktree), "merge", "--no-edit", task.base);
  } catch (e) {
    try { wt("merge", "--abort"); } catch {}
    return { ok: false, kind: "conflict", detail: output(e) };
  }
  if (wt("rev-parse", "HEAD") !== head) return { ok: false, kind: "updated", detail: `bring in the changes of ${task.base}` };
  try {
    await box.publish?.();
    git(task.root, ...(box.publish ? ["-c", "core.hooksPath=/dev/null"] : []), ...identity(task.root), "merge", "--no-ff", "-m", `yano: ${task.title}`, task.branch);
  } catch (e) {
    try { git(task.root, "merge", "--abort"); } catch {}
    return { ok: false, kind: "user", detail: `git refuses the merge into the project: ${output(e)}` };
  }
  return { ok: true };
}
