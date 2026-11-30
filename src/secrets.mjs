// Password locali di yano (MQTT e gateway), create al primo uso e leggibili solo dall'utente.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME, readJson, writeJson } from "./config.mjs";

export const secretsFile = path.join(HOME, "secrets.json");
export const readSecrets = () => (fs.existsSync(secretsFile) ? readJson(secretsFile) : null);

export function ensureSecrets(teams = []) {
  const s = readSecrets() ?? {};
  const before = JSON.stringify(s);
  const make = () => randomBytes(24).toString("hex");
  s.host ||= make();
  s.mqtt ??= {};
  s.gateway ??= {};
  // L'orchestratore non riceve la chiave vera di llmProxy: ha una password propria sul gateway.
  s.gateway.orchestrator ||= make();
  for (const t of teams) {
    s.mqtt[t] ||= make();
    s.gateway[t] ||= make();
  }
  if (JSON.stringify(s) !== before) {
    writeJson(secretsFile, s);
    fs.chmodSync(secretsFile, 0o600);
  }
  return s;
}
