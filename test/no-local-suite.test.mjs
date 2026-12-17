// Inventario dell'opt-out: ogni volta che un test avvia il motore deve dire esplicitamente
// `tests: { sandbox: false }`, altrimenti quel test rilancerebbe la suite vera in un container.
// Nessuna deduzione per "raggiungibilità presunta": solo l'elenco qui sotto può saltare l'opt-out,
// e sono i file che provano la sandbox con un executor finto.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const testDir = fileURLToPath(new URL(".", import.meta.url));
const repo = path.dirname(testDir);
const OPT_OUT = /tests:\s*\{\s*sandbox:\s*false\s*\}/;

// Solo i file che iniettano un executor finto al posto della suite.
const WHITELIST = new Set(["suite-sandbox.test.mjs", "no-local-suite.test.mjs"]);

// Argomenti di ogni `startDaemon(...)`: si conta fino alla parentesi chiusa, saltando le stringhe.
function callsIn(src, name) {
  const out = [];
  for (let i = src.indexOf(`${name}(`); i >= 0; i = src.indexOf(`${name}(`, i + 1)) {
    let j = i + name.length + 1;
    let depth = 1;
    let quote = null;
    for (; j < src.length && depth > 0; j++) {
      const c = src[j];
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    out.push(src.slice(i, j));
  }
  return out;
}

const files = fs.readdirSync(testDir).filter((f) => f.endsWith(".mjs"));
const sources = new Map(files.map((f) => [f, fs.readFileSync(path.join(testDir, f), "utf8")]));

// t91: il gate dell'aggiornamento non può sostituire `updateDeps.suite` con se stesso
// (`() => updateDeps.suite(dir)`): la guardia rilegge la proprietà e trova la closure heavy.
// La suite grezza va catturata prima in una costante separata.
test("il gate della suite di self-update non sovrascrive la suite iniettata", () => {
  const src = fs.readFileSync(path.join(repo, "src", "daemon.mjs"), "utf8");
  assert.doesNotMatch(src, /\(\) => updateDeps\.suite\(dir\)/);
  assert.match(src, /rawUpdateSuite\(dir\)/);
});

test("ogni startDaemon( dei test dichiara tests: { sandbox: false }", () => {
  const missing = [];
  let found = 0;
  for (const [file, src] of sources) {
    if (WHITELIST.has(file)) continue;
    for (const call of callsIn(src, "startDaemon")) {
      found += 1;
      if (!OPT_OUT.test(call)) missing.push(`${file}: ${call.replace(/\s+/g, " ").slice(0, 120)}`);
    }
  }
  assert.deepEqual(missing, [], `call site senza opt-out esplicito:\n${missing.join("\n")}`);
  assert.ok(found >= 25, `inventario incompleto: ${found} call site`);
});

test("i file in lista bianca provano davvero la sandbox, non la saltano", () => {
  for (const file of WHITELIST) assert.ok(sources.has(file), `file in lista bianca assente: ${file}`);
  const sandbox = sources.get("suite-sandbox.test.mjs");
  assert.match(sandbox, /runIsolated\(/, "la lista bianca vale solo per chi inietta l'executor");
  assert.match(sandbox, /mountsFor\(/);
});

test("la suite si lancia solo da tests.mjs (o dalla sandbox), mai da altri moduli", () => {
  const allowed = new Set(["tests.mjs", "sandbox.mjs"]);
  const offenders = [];
  for (const dir of ["src", "bin"]) {
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name.endsWith(".mjs") && !allowed.has(entry.name)) {
          const src = fs.readFileSync(p, "utf8");
          if (/runSuite\(/.test(src)) offenders.push(path.relative(repo, p));
        }
      }
    };
    walk(path.join(repo, dir));
  }
  assert.deepEqual(offenders, [], `la suite va lanciata da tests.mjs, non da: ${offenders.join(", ")}`);
});

test("il retry del self-update non riusa un rapporto rosso: la suite di default è updateSuite", () => {
  const src = fs.readFileSync(path.join(repo, "src", "daemon.mjs"), "utf8");
  // `main` non cambia commit con un retry: se il motore cablasse qui un `ensureReport` che riusa il
  // rapporto rosso, `yano update retry` tornerebbe a essere un no-op e la coda resterebbe ferma.
  assert.match(src, /suite: update\.suite \?\? selfUpdateApi\.updateSuite/, "il self-update usa la suite che ignora il rosso in cache");
  assert.doesNotMatch(src, /suite: update\.suite \?\? \(\(dir\) => ensureReport/, "nessun ritorno al rapporto riusato");
});

test("il motore non passa la scelta della sandbox ai figli: nessun interruttore d'ambiente per l'opt-out", () => {
  const daemon = sources.has("daemon-tests.test.mjs") ? fs.readFileSync(path.join(testDir, "daemon-tests.test.mjs"), "utf8") : "";
  assert.ok(daemon.length > 0);
  const src = fs.readFileSync(path.join(repo, "src", "daemon.mjs"), "utf8");
  // L'opt-out è un parametro di startDaemon, non una variabile d'ambiente letta dal motore.
  assert.match(src, /tests = \{\}/, "startDaemon riceve `tests`");
  assert.match(src, /sandbox: tests\.sandbox/, "e lo passa a ensureReport");
  assert.doesNotMatch(src, /YANO_TESTS_SANDBOX/, "nel motore non c'è un interruttore d'ambiente per l'opt-out");
});
