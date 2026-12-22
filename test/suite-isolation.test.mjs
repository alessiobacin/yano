// La suite di yano gira in parallelo: ogni file deve avere porte, HOME e cartelle proprie, e nessun
// numero di porta fisso può tornare dentro i test. Qui si controlla il contratto, non i singoli test.
// Se la guardia diventa rossa, il file e la riga dicono dove: basta rendere effimera quella porta.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Autonomia senza preload (t194-3): HOME/YANO_HOME/TMPDIR temporanei sotto /tmp predisposti
// qui, prima di qualunque import del prodotto, così `node --test test/suite-isolation.test.mjs`
// passa anche senza scrub-env. Le asserzioni restano identiche: cambia solo chi li predispone.
const bootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "yano-suite-isolation-"));
if (!process.env.HOME?.startsWith(os.tmpdir() + path.sep)) {
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = bootTmp;
  process.env.HOME = path.join(bootTmp, "home");
  process.env.YANO_HOME = path.join(bootTmp, "home-yano");
  process.env.YANO_WORK = path.join(bootTmp, "work");
  process.env.GIT_CONFIG_GLOBAL = path.join(process.env.HOME, ".gitconfig");
  process.env.GIT_CONFIG_SYSTEM = "/dev/null";
  for (const d of [process.env.HOME, process.env.YANO_HOME, process.env.YANO_WORK]) fs.mkdirSync(d, { recursive: true });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const PRELOAD = path.join(HERE, "scrub-env.mjs");

test("package.json: la suite gira in parallelo, con force-exit e timeout", () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const script = scripts.test;
  const conc = /--test-concurrency=(\d+)/.exec(script);
  assert.ok(conc, `manca --test-concurrency nello script test: ${script}`);
  assert.ok(Number(conc[1]) >= 2, `concorrenza troppo bassa (${conc[1]}): la suite deve girare in parallelo`);
  assert.match(script, /--test-force-exit/);
  assert.match(script, /--test-timeout=\d+/);
});

const probe = () =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--import",
        PRELOAD,
        "--input-type=module",
        "-e",
        "import os from 'node:os'; console.log(JSON.stringify({ tmp: os.tmpdir(), home: process.env.HOME, yanoHome: process.env.YANO_HOME, yanoWork: process.env.YANO_WORK, git: process.env.GIT_CONFIG_GLOBAL }));",
      ],
      { encoding: "utf8" },
    ),
  );

test("ambiente minimo: il browser della QA resta chromium bundled, non chrome", () => {
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? os.tmpdir(), LANG: "C", NO_COLOR: "1" };
  const out = execFileSync(process.execPath, ["--import", PRELOAD, "--input-type=module", "-e", "console.log(JSON.stringify({ mcp: process.env.PLAYWRIGHT_MCP_BROWSER ?? null, browsers: process.env.PLAYWRIGHT_BROWSERS_PATH ?? null }))"], { encoding: "utf8", env });
  const got = JSON.parse(out);
  assert.equal(got.mcp, "chromium", `ambiente minimo senza browser: ${JSON.stringify(got)}`);
  // Il bundle si punta solo dove esiste (nell'immagine base dell'aggiornamento non c'è: lì il test non ha niente da dire).
  if (fs.existsSync("/opt/ms-playwright")) assert.ok(got.browsers, `ambiente minimo senza bundle: ${JSON.stringify(got)}`);
});

test("ogni file di test ha HOME e cartelle proprie, sotto il TMPDIR della suite, mai quelle vere", () => {
  const a = probe();
  const b = probe();
  // Due processi di test (due file) non condividono niente.
  for (const key of ["tmp", "home", "yanoHome", "yanoWork"]) assert.notEqual(a[key], b[key], `${key} condivisa tra due file`);
  for (const p of [a, b]) {
    for (const key of ["home", "yanoHome", "yanoWork", "git"]) {
      assert.ok(p[key].startsWith(p.tmp + path.sep), `${key}=${p[key]} fuori dal TMPDIR ${p.tmp}`);
    }
  }
  // Questo stesso processo (il file guardia) ha il suo sandbox: non la HOME vera.
  assert.ok(process.env.HOME.startsWith(os.tmpdir() + path.sep), `HOME=${process.env.HOME} non è sotto ${os.tmpdir()}`);
  assert.notEqual(a.tmp, os.tmpdir(), "il figlio deve avere un TMPDIR diverso da quello del guard");
  // Niente ~/.ssh o ~/.yano raggiungibili dalla HOME finta.
  assert.equal(fs.existsSync(path.join(process.env.HOME, ".ssh")), false);
  assert.equal(fs.existsSync(path.join(process.env.HOME, ".yano")), false);
});

// Le forme di porta fissa viste nella suite. La guardia le cerca riga per riga.
const PORT_RULES = [
  { re: /\b(?:const|let)\s+PORT\s*=\s*\d+/, why: "const/let PORT = numero" },
  { re: /\.listen\(\s*([1-9]\d*)\s*[,)]/, why: "listen su porta fissa" },
  { re: /\.start\(\s*([1-9]\d*)\s*\)/, why: "start su porta fissa" },
  { re: /Y[A-Z_]*PORT\s*=\s*["']([1-9]\d*)["']/, why: "porta YANO_* fissa" },
  { re: /startFakeSsh\(\{[^}]*\bport:\s*([1-9]\d*)/, why: "ssh finto su porta fissa" },
  { re: /\.listen\(\$\{PORT\}/, why: "figlio in ascolto su una PORT fissa" },
];
// Solo nelle fixture: un default di porta scritto lì è la stessa trappola.
const FIXTURE_RULES = [
  { re: /\bport\s*=\s*([1-9]\d*)\b/, why: "default di porta fisso" },
  { re: /process\.argv\[\d+\]\s*\|\|\s*([1-9]\d*)/, why: "porta da argv con default fisso" },
];

const isFixture = (file) => file.split(path.sep).includes("fixtures");

// `found(text, file)` => righe con porte fisse. Esportata a mano nel test qui sotto (autotest).
function found(text, file = path.join(HERE, "finto.test.mjs")) {
  const rules = isFixture(file) ? [...PORT_RULES, ...FIXTURE_RULES] : PORT_RULES;
  const hits = [];
  text.split("\n").forEach((line, i) => {
    // Un ascolto su porta fissa e bind all-interfaces dentro una stringa fixture non apre nulla.
    // I commenti possono citare esempi con porte fisse (la regola qui sotto, i campioni
    // dell'autotest): non aprono socket, quindi non vengono segnalati.
    // I commenti e le stringhe con `.listen(` non aprono socket. Un commento multilinea che
    // apre su una riga e chiude dopo resta segnalato: la guardia è conservativa, non nasconde.
    const source = text
      .split("\n")
      .map((l) => l.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/, ""))
      .map((l) => l.replace(/["'](?:[^"']|\\.)*\.listen\([^"']*["'][^\n]*/g, ""))
      .join("\n")
      .split("\n")[i] ?? "";
    for (const r of rules) if (r.re.test(source)) hits.push(`${path.relative(ROOT, file)}:${i + 1}: ${r.why}`);
  });
  return hits;
}

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

test("nessun test tiene una porta fissa: porte effimere (0) e porta letta dal socket", () => {
  const files = walk(HERE).filter((f) => /\.(test|setup)\.mjs$/.test(f) || (isFixture(f) && f.endsWith(".mjs")));
  assert.ok(files.length > 50, `scansione vuota: ${files.length} file`);
  const hits = files.flatMap((f) => found(fs.readFileSync(f, "utf8"), f));
  assert.deepEqual(hits, [], `porte fisse da rendere effimere:\n${hits.join("\n")}`);
});

test("autotest: la guardia riconosce davvero ogni forma di porta fissa", () => {
  // I campioni si compongono a pezzi: così questo file non sembra contenere le forme che cerca.
  const samples = [
    ["const PORT = ", 31, "10"].join(""),
    [".listen(", 31, "10", ', "127.0.0.1")'].join(""),
    [".start(", 31, "10", ")"].join(""),
    ["process.env.YANO_VAULT_PORT = '", 32, "10", "'"].join(""),
    ["process.env.YSECRET_PORT = '", 32, "10", "'"].join(""),
    ["process.env.YANO_TESTS_PORT = '", 33, "10", "'"].join(""),
    ["startFakeSsh({ port: ", 33, "10", " })"].join(""),
    ["/*\n", ".listen(", 33, "10", ", \"127.0.0.1\")", "\n*/"].join(""),
  ];
  samples.forEach((s, i) => assert.ok(found(s).length, `forma ${i} non riconosciuta: ${s}`));
  const fixture = [".start(port = ", 34, "10", ")"].join("");
  assert.ok(found(fixture, path.join(HERE, "fixtures", "finto.mjs")).length, `default di fixture non riconosciuto: ${fixture}`);
  const argv = ["Number(process.argv[2] || ", 35, "10", ")"].join("");
  assert.ok(found(argv, path.join(HERE, "fixtures", "finto.mjs")).length, `default da argv non riconosciuto: ${argv}`);
  // Le porte effimere non sono una segnalazione.
  assert.deepEqual(found(['.listen(0, "127.0.0.1")', ".start(0)", "const PORT = server.address().port"].join("\n")), []);
});

test("README dichiara che la sonda unica ottimizza la suite, non la QA visuale completa", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /sonda unica/);
  assert.match(readme, /QA visuale completa/);
  assert.match(readme, /fuori dall'ottimizzazione/);
});
