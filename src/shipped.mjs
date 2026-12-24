// Le skill che arrivano con yano (teams/*/skills): un pacchetto può citarle per nome senza portarle,
// così i file grandi o binari delle skill di design non viaggiano.
import fs from "node:fs";
import path from "node:path";
import { ORG_DIR, REPO_TEAMS, readJson } from "./config.mjs";

// Nei container ci sono solo il proprio team e teams/org: l'elenco dei nomi viaggia lì.
const LIST = path.join(ORG_DIR, "shipped-skills.json");
const SKILL = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function shippedDir(name) {
  if (!SKILL.test(name ?? "") || !fs.existsSync(REPO_TEAMS)) return null;
  const teams = fs.readdirSync(REPO_TEAMS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  return teams.map((t) => path.join(REPO_TEAMS, t, "skills", name)).find((dir) => fs.existsSync(path.join(dir, "SKILL.md"))) ?? null;
}

export const isShipped = (name) => Boolean(shippedDir(name)) || (fs.existsSync(LIST) && readJson(LIST).includes(name));

const tree = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  if (e.name === ".DS_Store" || e.isSymbolicLink()) return [];
  return e.isDirectory() ? tree(full, base) : [path.relative(base, full)];
}).sort();

export function sameAsShipped(dir, name) {
  const origin = shippedDir(name);
  if (!origin) return false;
  const files = tree(origin);
  if (files.join("\n") !== tree(dir).join("\n")) return false;
  return files.every((f) => fs.readFileSync(path.join(dir, f)).equals(fs.readFileSync(path.join(origin, f))));
}

/** Toglie da una cartella di team le skill identiche a quelle che yano ha già. */
export function dropShipped(teamRoot) {
  const skills = path.join(teamRoot, "skills");
  if (!fs.existsSync(skills)) return;
  for (const name of fs.readdirSync(skills)) if (sameAsShipped(path.join(skills, name), name)) fs.rmSync(path.join(skills, name), { recursive: true });
}

/** Rimette le skill citate dagli agenti e non portate dal pacchetto. */
export function fillShipped(teamRoot, team) {
  for (const name of new Set(Object.values(team.agents ?? {}).flatMap((a) => a.skills ?? []))) {
    const to = path.join(teamRoot, "skills", name);
    const from = shippedDir(name);
    if (from && !fs.existsSync(path.join(to, "SKILL.md"))) fs.cpSync(from, to, { recursive: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() && path.basename(f) !== ".DS_Store" });
  }
}
