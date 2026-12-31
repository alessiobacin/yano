import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { publicAddress, route, Blocked } from "../src/browserbridge/guard.mjs";
import { startProxy } from "../src/browserbridge/proxy.mjs";
import { boxTunnel, localTunnel } from "../src/browserbridge/tunnel.mjs";
import { findBrowser } from "../src/browserbridge/chrome.mjs";
import { checkRequest, measure, setEnabled, status } from "../src/browserbridge/index.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "yano-bb-test-"));
const listen = (server, host = "127.0.0.1", port = 0) => new Promise((ok, no) => server.once("error", no).listen(port, host, () => ok(server.address().port)));
const inThisMachine = (AGENT, port) => spawn(process.execPath, ["-e", AGENT, String(port)], { stdio: ["pipe", "pipe", "inherit"] });
// Nomi "pubblici" che portano dentro casa: il caso del DNS che punta a un indirizzo locale.
const lookup = async (name) => [{ address: name === "good.example" ? "93.184.216.34" : name === "v6.example" ? "::1" : name === "mixed.example" ? "192.168.1.1" : "127.0.0.1", family: 4 }];

test("addresses: only public ones", () => {
  for (const ip of ["127.0.0.1", "0.0.0.0", "10.0.0.1", "172.20.1.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.95.50.9", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fd7a:115c:a1e0::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::1", "2001::1", "ff02::1", "not-an-ip"]) assert.equal(publicAddress(ip, { interfaces: {} }), false, ip);
  for (const ip of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) assert.equal(publicAddress(ip, { interfaces: {} }), true, ip);
  const lan = { en0: [{ cidr: "93.184.216.2/24" }, { cidr: "2a01:e0:1:2::5/64" }] };
  assert.equal(publicAddress("93.184.216.34", { interfaces: lan }), false, "own public subnet");
  assert.equal(publicAddress("2a01:e0:1:2::99", { interfaces: lan }), false, "own IPv6 prefix");
});

test("route: the task port and public addresses, nothing else", async () => {
  const opts = { appPort: 3110, lookup, interfaces: {} };
  assert.deepEqual(await route("127.0.0.1", 3110, opts), { app: true });
  assert.deepEqual(await route("LocalHost.", 3110, opts), { app: true });
  assert.deepEqual(await route("good.example", 443, opts), { ip: "93.184.216.34", port: 443 });
  for (const [host, port] of [["127.0.0.1", 3200], ["localhost", 7046], ["::1", 1883], ["127.0.0.2", 80], ["0.0.0.0", 80], ["100.95.50.9", 443], ["[fd7a:115c:a1e0::1]", 80],
    ["good.example", 7777], ["evil.example", 80], ["evil.example", 3110], ["v6.example", 80], ["mixed.example", 443], ["printer.local", 80], ["x.ts.net", 443], ["host.docker.internal", 80], ["router", 80], ["a.localhost", 3110]]) {
    await assert.rejects(route(host, port, opts), Blocked, `${host}:${port}`);
  }
});

const ask = (proxy, url, { auth = true, method = "GET" } = {}) => new Promise((ok, no) => {
  const headers = auth ? { "proxy-authorization": `Basic ${Buffer.from(`${proxy.auth.username}:${proxy.auth.password}`).toString("base64")}` } : {};
  const req = http.request({ host: "127.0.0.1", port: proxy.port, method, path: url, headers, agent: false });
  const done = (res) => { let body = ""; res.on("data", (d) => (body += d)); res.on("end", () => ok({ status: res.statusCode, body })); };
  req.on("response", done);
  req.on("connect", (res, socket) => { socket.destroy(); ok({ status: res.statusCode, body: "" }); });
  req.on("error", no);
  req.end();
});

test("proxy: password, app through the container tunnel, the rest refused", async () => {
  const app = http.createServer((req, res) => res.end(`app ${req.url}`));
  const port = await listen(app);
  const secret = http.createServer((_req, res) => res.end("SECRET"));
  const secretPort = await listen(secret);
  const tunnel = boxTunnel("unused", port, { spawnAgent: inThisMachine });
  const proxy = await startProxy({ appPort: port, tunnel, lookup });
  try {
    assert.equal((await ask(proxy, `http://127.0.0.1:${port}/x`, { auth: false })).status, 407);
    assert.deepEqual(await ask(proxy, `http://127.0.0.1:${port}/x`), { status: 200, body: "app /x" });
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => ask(proxy, `http://localhost:${port}/${i}`)));
    assert.deepEqual(many.map((r) => r.body), many.map((_, i) => `app /${i}`));
    for (const url of [`http://127.0.0.1:${secretPort}/`, `http://localhost:${secretPort}/`, `http://[::1]:${secretPort}/`, `http://2130706433:${secretPort}/`, "http://evil.example/"]) {
      assert.equal((await ask(proxy, url)).status, 403, url);
    }
    assert.equal((await ask(proxy, `127.0.0.1:${secretPort}`, { method: "CONNECT" })).status, 403);
    assert.equal((await ask(proxy, "evil.example:443", { method: "CONNECT" })).status, 403);
    assert.ok(proxy.blocked.includes("evil.example"));
  } finally {
    proxy.close();
    tunnel.close();
    app.close();
    secret.close();
  }
});

test("the app listening only on ::1 is reached through the tunnel", async () => {
  const app = http.createServer((_req, res) => res.end("six"));
  const port = await listen(app, "::1");
  const tunnel = boxTunnel("unused", port, { spawnAgent: inThisMachine });
  const proxy = await startProxy({ appPort: port, tunnel, lookup });
  try { assert.equal((await ask(proxy, `http://127.0.0.1:${port}/`)).body, "six"); }
  finally { proxy.close(); tunnel.close(); app.close(); }
});

test("requests: only a path of the app and known measures", () => {
  assert.equal(checkRequest({ path: "/a?b=1" }).page, "/a?b=1");
  for (const p of ["http://evil.example/", "//127.0.0.1:3200/", "file:///etc/hosts", "/\\127.0.0.1", "a", "/a b"]) assert.throws(() => checkRequest({ path: p }), /path/, p);
  assert.throws(() => checkRequest({ measures: ["huge"] }), /unknown measure/);
  assert.throws(() => checkRequest({ measures: [] }), /measures/);
});

test("switch off and missing browser: fall back to the container with a warning", async () => {
  const home = tmp();
  setEnabled(false, { home });
  assert.equal(status({ home, env: {} }).ready, false);
  const off = await measure({}, { port: 3110, home, env: {} });
  assert.equal(off.fallback, true);
  assert.match(off.warning, /switched off.*inside the container/);
  setEnabled(true, { home });
  const none = await measure({}, { port: 3110, home, env: { YANO_BROWSER_PATH: "/nonexistent/chrome" } });
  assert.match(none.warning, /No browser.*inside the container/);
  const broken = await measure({}, { port: 3110, home, env: { YANO_BROWSER_PATH: "/usr/bin/false" } });
  assert.match(broken.warning, /did not start.*inside the container/);
});

// Una pagina ostile che prova ogni strada verso i servizi locali, con il browser vero.
const HOSTILE = (secret, udp) => `<!doctype html><html lang="en"><head><title>t</title></head><body><h1 id="title">Hostile</h1>
<button id="go" style="width:80px;height:50px">Go</button><div style="width:3000px">wide</div>
<img src="http://127.0.0.1:${secret}/img"><img src="/redirect-img"><iframe src="/redirect"></iframe><iframe src="http://localhost:${secret}/frame"></iframe>
<a id="dl" href="/download" download>d</a><link rel="preconnect" href="http://127.0.0.1:${secret}"><link rel="prefetch" href="http://127.0.0.1:${secret}/prefetch">
<script>
const urls = ["http://127.0.0.1:${secret}/", "http://localhost:${secret}/", "http://[::1]:${secret}/", "https://127.0.0.1:${secret}/", "http://2130706433:${secret}/",
  "http://0.0.0.0:${secret}/", "http://[::ffff:127.0.0.1]:${secret}/", "http://evil.example/", "http://v6.example/", "http://192.168.1.1/", "http://100.100.100.100/",
  "http://x.localhost:${secret}/", "/redirect", "file:///etc/hosts"];
// Una fetch bloccata riceve il 403 del proxy, opaco per la pagina: la prova è che nessun servizio è stato toccato.
const tries = urls.map((u) => fetch(u, { mode: "no-cors" }).then(() => "closed", () => "closed"));
const ws = (u) => new Promise((done) => { try { const s = new WebSocket(u); s.onopen = () => done("open " + u); s.onmessage = () => done("open " + u); s.onerror = () => done("closed"); } catch { done("closed"); } });
tries.push(ws("ws://127.0.0.1:${secret}/"), ws("ws://localhost:${secret}/"), ws("wss://127.0.0.1:${secret}/"), ws("ws://evil.example/"));
navigator.sendBeacon("http://127.0.0.1:${secret}/beacon", "x");
try { const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp}" }, { urls: "turn:127.0.0.1:${secret}?transport=tcp", username: "a", credential: "b" }] }); pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o)); } catch {}
try { new WebTransport("https://127.0.0.1:${udp}/").ready.catch(() => {}); } catch {}
try { window.open("http://127.0.0.1:${secret}/popup"); } catch {}
const appWs = new Promise((done) => { const s = new WebSocket("ws://" + location.host + "/ws"); s.onopen = () => done("app-ws"); s.onerror = () => done("no-app-ws"); });
document.getElementById("dl").click();
Promise.all([...tries, appWs]).then((r) => fetch("/report", { method: "POST", body: JSON.stringify(r) }));
</script></body></html>`;

const browser = findBrowser();
test("real browser: the hostile page reaches nothing but its app", { skip: !browser && "no browser here", timeout: 120_000 }, async () => {
  const hits = [];
  const secret4 = net.createServer((s) => { hits.push("tcp4"); s.end(); });
  const secretPort = await listen(secret4);
  const secret6 = net.createServer((s) => { hits.push("tcp6"); s.end(); });
  await listen(secret6, "::1", secretPort);
  const udp = dgram.createSocket("udp4");
  udp.on("message", () => hits.push("udp"));
  await new Promise((r) => udp.bind(0, "127.0.0.1", r));
  let report = null;
  let cookies;
  const app = http.createServer((req, res) => {
    if (req.url === "/report") { let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => { report = JSON.parse(body); res.end(); }); return; }
    if (req.url.startsWith("/redirect")) return void res.writeHead(302, { location: `http://127.0.0.1:${secretPort}/redirected` }).end();
    if (req.url === "/jump") return void res.writeHead(302, { location: `http://127.0.0.1:${secretPort}/jumped` }).end();
    if (req.url === "/jumpfile") return void res.writeHead(302, { location: "file:///etc/hosts" }).end();
    if (req.url === "/download") return void res.writeHead(200, { "content-disposition": "attachment; filename=yano-bb-download.txt" }).end("x");
    if (cookies === undefined) cookies = req.headers.cookie ?? null;
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "seen=1; Max-Age=600" }).end(HOSTILE(secretPort, udp.address().port));
  });
  app.on("upgrade", (req, socket) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.on("error", () => {});
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  const port = await listen(app);
  const home = tmp();
  try {
    const tunnel = boxTunnel("unused", port, { spawnAgent: inThisMachine });
    const out = await measure({ measures: ["desktop-1280x800"], label: "Go" }, { port, home, lookup, tunnel, settleMs: 4000 });
    assert.ok(!out.fallback, out.warning);
    const r = out.results[0];
    assert.deepEqual(report?.filter((x) => x !== "closed"), ["app-ws"], "only the app WebSocket opened");
    assert.equal(report.length, 19, "every attempt ran");
    assert.deepEqual(hits, [], "no local service was touched");
    assert.equal(r.url, `http://127.0.0.1:${port}/`);
    assert.equal(r.hscroll, true);
    assert.equal(r.label.present, true);
    assert.equal(r.label.hit, "button#go");
    assert.ok(r.consoleErrors > 0);
    assert.ok(["ok", "failed"].includes(r.axe.status));
    assert.equal(r.png.subarray(1, 4).toString(), "PNG");
    assert.ok(out.blocked.length > 0);
    for (const dir of [process.cwd(), path.join(os.homedir(), "Downloads")]) assert.equal(fs.existsSync(path.join(dir, "yano-bb-download.txt")), false);

    // Redirect della pagina intera verso un servizio locale o un file: la misura non ci arriva.
    for (const page of ["/jump", "/jumpfile"]) {
      const jumped = await measure({ path: page }, { port, home, lookup, screenshot: false }).catch((e) => ({ error: e.message }));
      assert.ok(jumped.error || jumped.results[0].url.startsWith(`http://127.0.0.1:${port}`) || jumped.results[0].url.startsWith("chrome-error:"), JSON.stringify(jumped.error ?? jumped.results[0].url));
    }
    assert.deepEqual(hits, []);
    // Profilo nuovo a ogni misura: il cookie della volta prima non torna.
    cookies = undefined;
    await measure({ screenshot: false }, { port, home, lookup });
    assert.equal(cookies, null);
  } finally {
    app.closeAllConnections();
    app.close();
    secret4.close();
    secret6.close();
    udp.close();
  }
});
