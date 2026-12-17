// Design: scelta del task, marchio scaricato (server finto su una porta effimera), sito di
// riferimento con estrattore finto. Nessuna richiesta vera a github, nessun browser.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { brand, ref, publicUrl, taskDesign, designConfig, extractStyle } from "../src/design.mjs";

const cfg = designConfig("dev");
const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), "yano-design-"));
const DESIGN = "---\ntitle: Apple\n---\n# Design\n";

test("scelta del task: libreria e stile indipendenti, errori chiari", () => {
  const c = taskDesign("dev", cfg, { library: "shadcn", style: "brand", brand: "apple" });
  assert.deepEqual(c.choice, { library: "shadcn", style: "brand", brand: "apple" });
  assert.deepEqual(taskDesign("dev", cfg, {}).choice, { library: null, style: "yano" });
  // Solo stile, senza libreria: shadcn non è obbligatorio.
  assert.deepEqual(taskDesign("dev", cfg, { style: "brand", brand: "apple" }).choice, { library: null, style: "brand", brand: "apple" });
  const bad = (design, re) => assert.throws(() => taskDesign("dev", cfg, design), re);
  bad({ library: "bootstrap" }, /design\.library non valida: usa null o uno tra/);
  bad({ style: "strano" }, /design\.style non valido: usa yano, own, brand o reference/);
  bad({ style: "brand" }, /design\.brand mancante/);
  bad({ style: "brand", brand: "../x" }, /design\.brand non ammesso: \.\.\/x \(yano design list\)/);
  bad({ style: "reference" }, /design\.url mancante/);
  bad({ style: "own", brand: "apple" }, /design\.brand non ammesso con style "own"/);
  assert.throws(() => taskDesign("dev", null, {}), /design non valido: il team dev non ha una mappa di design/);
});

test("marchio: nome validato sulla lista, niente rete quando il nome è sbagliato", async () => {
  const dir = fresh();
  let calls = 0;
  const fetchText = async () => (calls++, DESIGN);
  await assert.rejects(brand({ name: "../x", project: dir, fetchText }), /marchio non valido: \.\.\/x/);
  await assert.rejects(brand({ name: "sconosciuto", project: dir, fetchText }), /marchio non ammesso: sconosciuto/);
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(path.join(dir, "DESIGN.md")), false);
});

test("marchio: un solo file, tetto di dimensione, mai sopra un DESIGN.md esistente", { timeout: 20_000 }, async () => {
  const dir = fresh();
  const repository = cfg.brands.repository;
  const commit = cfg.brands.commit;
  const wanted = `/${repository}/${commit}/design-md/apple/DESIGN.md`;
  const big = `/${repository}/${commit}/design-md/stripe/DESIGN.md`;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === wanted) {
      res.writeHead(200, { "content-length": Buffer.byteLength(DESIGN) });
      return res.end(DESIGN);
    }
    if (req.url === big) {
      res.writeHead(200, { "content-length": 300_000 });
      return res.end(`---\n${"x".repeat(300_000)}`);
    }
    res.writeHead(404);
    res.end("no");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.YANO_DESIGN_RAW = `http://127.0.0.1:${server.address().port}`;
  try {
    const to = await brand({ name: "apple", project: dir });
    assert.equal(to, path.join(dir, "DESIGN.md"));
    assert.equal(fs.readFileSync(to, "utf8"), DESIGN);
    assert.deepEqual(requests, [wanted]);
    // Il file esiste già: errore, impronta invariata, nessuna nuova richiesta.
    const before = fs.readFileSync(to, "utf8");
    await assert.rejects(brand({ name: "apple", project: dir }), /DESIGN\.md esiste già in .*: non lo sovrascrivo/);
    assert.equal(fs.readFileSync(to, "utf8"), before);
    assert.equal(requests.length, 1);
    // Oltre il tetto di team.json: scartato, nessun file.
    const other = fresh();
    await assert.rejects(brand({ name: "stripe", project: other }), /DESIGN\.md troppo grande: \d+ byte \(max 262144\)/);
    assert.equal(fs.existsSync(path.join(other, "DESIGN.md")), false);
  } finally {
    delete process.env.YANO_DESIGN_RAW;
    await new Promise((r) => server.close(r));
  }
});

test("sito di riferimento: solo indirizzi pubblici, poi estrattore con argomenti fissi", async () => {
  const dir = fresh();
  const calls = [];
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const extract = async ({ team, url }) => (calls.push({ team, url }), DESIGN);
  for (const url of ["http://example.com/", "https://127.0.0.1/", "https://10.0.0.5/", "https://192.168.1.2/", "https://[::1]/", "https://user:pw@example.com/", "https://localhost/", "https://example.com:8443/", "non un url"]) {
    await assert.rejects(ref({ url, project: dir, extract, lookup }), /url non (valida|pubblica)/, url);
  }
  assert.deepEqual(calls, [], "l'estrattore non va mai invocato per un indirizzo non pubblico");
  await assert.rejects(ref({ url: "https://example.com/app", project: dir, lookup, extract: async () => { throw new Error("uscita 1"); } }), /estrazione non riuscita: uscita 1/);
  await assert.rejects(ref({ url: "https://example.com/login", project: dir, lookup, extract: async () => null }), /pagina di accesso o pagamento: niente DESIGN\.md/);
  assert.deepEqual((await publicUrl("https://example.com/app", { lookup })).host, "example.com");
  // Estrazione riuscita: un solo file, il DESIGN.md del sito.
  const to = await ref({ url: "https://example.com/app", project: dir, lookup, extract });
  assert.equal(to, path.join(dir, "DESIGN.md"));
  assert.deepEqual(fs.readdirSync(dir), ["DESIGN.md"]);
  assert.deepEqual(calls, [{ team: "dev", url: "https://example.com/app" }]);
  // Mai sovrascrivere.
  await assert.rejects(ref({ url: "https://example.com/app", project: dir, lookup, extract }), /DESIGN\.md esiste già/);
  assert.equal(calls.length, 1);
});

test("estrattore: argomenti fissi, nessun flag di export e niente --stealth", async () => {
  const seen = [];
  const box = { running: () => true, exec: (_team, args) => (seen.push(args.join(" ")), DESIGN) };
  const text = await extractStyle({ team: "dev", url: "https://example.com/app", box });
  assert.equal(text, DESIGN);
  assert.equal(seen.length, 1);
  assert.doesNotMatch(seen[0], /--stealth|--screenshot|--html|--brand-guide|--save-output|--tailwind|--shadcn/);
  assert.match(seen[0], /dembrandt \"\$2\" --design-md/);
  await assert.rejects(extractStyle({ team: "dev", url: "https://example.com/", box: { running: () => false } }), /il team dev non è avviato: yano build dev/);
});

test("DESIGN.md che è un collegamento: rifiutato, niente file fuori dal progetto", async () => {
  const dir = fresh();
  const outside = path.join(fresh(), "vittima.txt");
  // Collegamento pendente: senza il controllo, scriverci dentro crea il file fuori dal progetto.
  fs.symlinkSync(outside, path.join(dir, "DESIGN.md"));
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  await assert.rejects(brand({ name: "apple", project: dir, fetchText: async () => DESIGN }), /DESIGN\.md in .* è un collegamento/);
  await assert.rejects(ref({ url: "https://example.com/app", project: dir, lookup, extract: async () => DESIGN }), /DESIGN\.md in .* è un collegamento/);
  assert.equal(fs.existsSync(outside), false, "nessun file creato fuori dal progetto");
  assert.equal(fs.existsSync(path.join(dir, "DESIGN.md")), false, "il collegamento non diventa un file");
  // Anche un collegamento verso un file esistente non va sovrascritto.
  const vero = path.join(fresh(), "esistente.md");
  fs.writeFileSync(vero, "mio");
  const dir2 = fresh();
  fs.rmSync(path.join(dir2, "DESIGN.md"), { force: true });
  fs.symlinkSync(vero, path.join(dir2, "DESIGN.md"));
  await assert.rejects(brand({ name: "apple", project: dir2, fetchText: async () => DESIGN }), /DESIGN\.md in .* è un collegamento/);
  assert.equal(fs.readFileSync(vero, "utf8"), "mio");
});
