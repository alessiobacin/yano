// Le dipendenze si reinstallano quando cambia un manifesto, prima della suite (contratto v22, D).
import test from "node:test";
import assert from "node:assert/strict";

const { installCommands, install } = await import("../src/deps.mjs");

const ROOT = "/finto/yano";
// La radice include le devDependencies: subito dopo gira la suite, che ne ha bisogno (aedes).
// Il broker no: non ne ha (comando di install.sh).
const NPM = ["npm", "ci", "--legacy-peer-deps", "--no-audit", "--no-fund"];
const NPM_BROKER = ["npm", "ci", "--omit=dev", "--no-audit", "--no-fund"];

test("nessun manifesto cambiato: nessun comando", () => {
  assert.deepEqual(installCommands([], { root: ROOT }), []);
  assert.deepEqual(installCommands(["src/engine.mjs", "README.md", "broker/lib/broker/server.mjs"], { root: ROOT }), []);
});

test("manifesto della radice, del gestore segreti, o entrambi: comandi e cartelle", () => {
  assert.deepEqual(installCommands(["package-lock.json"], { root: ROOT }), [{ cwd: ROOT, args: NPM }]);
  assert.deepEqual(installCommands(["package.json"], { root: ROOT }), [{ cwd: ROOT, args: NPM }]);
  assert.deepEqual(installCommands(["broker/package.json"], { root: ROOT }), [{ cwd: `${ROOT}/broker`, args: NPM_BROKER }]);
  // Entrambi: prima la radice, poi il broker (l'ordine di install.sh).
  assert.deepEqual(installCommands(["broker/package-lock.json", "package.json"], { root: ROOT }), [
    { cwd: ROOT, args: NPM },
    { cwd: `${ROOT}/broker`, args: NPM_BROKER },
  ]);
  // `src/package.json` non è un manifesto di yano.
  assert.deepEqual(installCommands(["src/package.json"], { root: ROOT }), []);
});

test("install esegue in ordine, con la cartella giusta, e non tocca niente senza manifesti", async () => {
  const seen = [];
  await install(["package.json", "broker/package.json"], { root: ROOT, run: (cmd) => seen.push(cmd) });
  assert.deepEqual(seen, [
    { cwd: ROOT, args: NPM },
    { cwd: `${ROOT}/broker`, args: NPM_BROKER },
  ]);
  const none = [];
  await install(["src/engine.mjs"], { root: ROOT, run: (cmd) => none.push(cmd) });
  assert.deepEqual(none, []);
});

test("install si ferma al primo errore e dice quale comando", async () => {
  const seen = [];
  const run = (cmd) => {
    seen.push(cmd);
    // Il primo comando passa, il secondo no: il terzo non deve partire.
    if (cmd.cwd.endsWith("/broker")) throw new Error("npm ERR! codice 1");
  };
  assert.throws(
    () => install(["package.json", "broker/package.json"], { root: ROOT, run }),
    (err) => {
      assert.match(err.message, /^dipendenze non installate: npm ci/);
      assert.match(err.message, /broker/);
      assert.match(err.message, /npm ERR! codice 1/);
      return true;
    },
  );
  assert.equal(seen.length, 2, "niente dopo il primo errore");
});
