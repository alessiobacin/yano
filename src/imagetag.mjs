// L'installazione di yano (dove stanno src/, teams/ e il Dockerfile comune), non il progetto testato:
// il contesto di build e il Dockerfile della suite vengono sempre da qui. Solo stdlib: questo modulo
// lo importa anche chi non ha ssh2 installato.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ENGINE_ROOT = fileURLToPath(new URL("../", import.meta.url));

// L'immagine cambia solo se cambia ciò che ci finisce dentro, e per ogni progetto lo stesso tag.
export function baseTag(engineRoot = ENGINE_ROOT) {
  const h = createHash("sha256");
  for (const f of ["teams/yano-base.Dockerfile", "package.json", "package-lock.json"]) h.update(fs.readFileSync(path.join(engineRoot, f)));
  return `yano-base:${h.digest("hex").slice(0, 12)}`;
}

export const buildArgs = (tag, engineRoot = ENGINE_ROOT, extraTags = []) => [
  "build",
  "-f",
  path.join(engineRoot, "teams", "yano-base.Dockerfile"),
  "-t",
  tag,
  ...extraTags.flatMap((t) => ["-t", t]),
  engineRoot,
];
