// Configurazione del broker quando ci sono team in container: niente anonimi, ogni team nel suo ramo.
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME } from "./config.mjs";
import { ensureSecrets } from "./secrets.mjs";

export const BROKER_DIR = path.join(HOME, "mqtt");

// Formato di mosquitto 2: $7$iterazioni$sale$hash (PBKDF2-SHA512).
export function passwordHash(password, salt = randomBytes(12), iterations = 101) {
  return `$7$${iterations}$${salt.toString("base64")}$${pbkdf2Sync(password, salt, iterations, 64, "sha512").toString("base64")}`;
}

export const acl = (teams) =>
  ["user yano", "topic readwrite yano/#", ...teams.flatMap((t) => ["", `user team-${t}`, `topic readwrite yano/teams/${t}/#`])].join("\n") + "\n";

// Scrive i file e ritorna l'impronta: il broker va ricreato quando cambia.
export function writeBrokerConfig(teams) {
  const secrets = ensureSecrets(teams);
  const users = [["yano", secrets.host], ...teams.map((t) => [`team-${t}`, secrets.mqtt[t]])];
  const config = createHash("sha256").update(JSON.stringify(users)).digest("hex").slice(0, 12);
  fs.mkdirSync(BROKER_DIR, { recursive: true });
  fs.writeFileSync(path.join(BROKER_DIR, "mosquitto.conf"), "listener 1883\nallow_anonymous false\npassword_file /mosquitto/config/passwd\nacl_file /mosquitto/config/acl\npersistence false\n");
  fs.writeFileSync(path.join(BROKER_DIR, "passwd"), users.map(([u, p]) => `${u}:${passwordHash(p)}`).join("\n") + "\n");
  fs.writeFileSync(path.join(BROKER_DIR, "acl"), acl(teams));
  return config;
}
