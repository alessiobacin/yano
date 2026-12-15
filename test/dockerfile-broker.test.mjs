// L'estensione carica src/toolout.mjs, che importa ../broker/lib/redact.mjs: ogni immagine deve portarlo.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const files = ["teams/dev/Dockerfile", "teams/team-and-agent-builder/Dockerfile", "teams/base.Dockerfile"];

test("ogni Dockerfile che copia src copia anche il redattore del broker", () => {
  for (const f of files) {
    const s = fs.readFileSync(root + f, "utf8");
    assert.match(s, /COPY src \.\/src/, f);
    assert.match(s, /COPY broker\/lib\/redact\.mjs \.\/broker\/lib\/redact\.mjs/, `${f}: manca redact.mjs`);
  }
});

test("il contesto di un team esterno contiene il redattore", async () => {
  const { buildContext } = await import("../src/box.mjs");
  const { context, cleanup } = buildContext("team-and-agent-builder");
  try {
    assert.ok(fs.existsSync(`${context}/broker/lib/redact.mjs`) || context === root.replace(/\/$/, ""), "redact.mjs nel contesto");
  } finally { cleanup(); }
});
