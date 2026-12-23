// Persistenza e servizio di Studio: file generati e regola "fermato a mano resta fermo".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.YANO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "yano-persist-"));
const persist = await import("../src/persist.mjs");
const studio = await import("../src/studio.mjs");

test("sentinella: LaunchAgent e unità systemd lanciano yano watch/boot", () => {
  const plist = persist.watchPlist({ node: "/usr/bin/node", env: { PATH: "/a<b", EMPTY: "" } });
  assert.match(plist, /<string>watch<\/string>/);
  assert.match(plist, /StartInterval/);
  assert.match(plist, /\/a&lt;b/);
  assert.doesNotMatch(plist, /EMPTY/);
  const units = persist.units({ node: "/usr/bin/node", env: {} });
  assert.match(units["yano.service"], /Restart=on-failure/);
  assert.match(units["yano-watch.timer"], /OnUnitActiveSec=60/);
});

test("yano down tiene fermo il motore fino a yano up o a un riavvio", () => {
  assert.equal(persist.stoppedByUser(), false);
  persist.markStopped();
  assert.equal(persist.stoppedByUser(), true);
  // Più vecchio dell'ultimo avvio della macchina: dopo il riavvio si riparte.
  fs.utimesSync(persist.STOPPED, new Date(0), new Date(0));
  assert.equal(persist.stoppedByUser(), false);
  persist.clearStopped();
});

test("studio: fermo di base; serve una build se manca o se i sorgenti sono più nuovi", () => {
  assert.equal(studio.status().running, false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yano-studio-"));
  assert.equal(studio.needsBuild(dir), true);
  fs.mkdirSync(path.join(dir, ".next"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, ".next", "BUILD_ID"), "x");
  assert.equal(studio.needsBuild(dir), false);
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "");
  fs.utimesSync(path.join(dir, "src", "a.ts"), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  assert.equal(studio.needsBuild(dir), true);
});
