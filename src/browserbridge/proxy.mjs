// Proxy a filtro: è l'unica rete che il browser ha. HTTP, CONNECT (https, wss) e WebSocket in chiaro
// passano tutti da route(). Chiede una password casuale: chi non è il nostro browser non lo usa.
import http from "node:http";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { Blocked, route } from "./guard.mjs";

export async function startProxy({ appPort, tunnel, lookup, interfaces, connect = (opts) => net.connect(opts) }) {
  const auth = { username: "yano", password: randomBytes(18).toString("hex") };
  const expected = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
  const blocked = [];
  const sockets = new Set();
  const note = (what) => { if (blocked.length < 20 && !blocked.includes(what)) blocked.push(what); };
  const track = (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); s.on("error", () => s.destroy()); return s; };
  const open = async (host, port) => {
    const to = await route(host, port, { appPort, lookup, interfaces });
    return track(to.app ? tunnel.connect() : connect({ host: to.ip, port: to.port }));
  };
  const refuse = (err, where) => { note(where); return err instanceof Blocked ? 403 : 502; };

  // Solo http://: ogni altro schema non ha ragione di arrivare a un proxy.
  const target = (req) => {
    const url = new URL(req.url);
    if (url.protocol !== "http:" && url.protocol !== "ws:") throw new Blocked(`scheme ${url.protocol}`);
    return { url, port: Number(url.port || 80) };
  };
  const headersFor = (req, url) => {
    const h = { ...req.headers, host: url.host };
    delete h["proxy-authorization"];
    delete h["proxy-connection"];
    return h;
  };

  const server = http.createServer(async (req, res) => {
    if (req.headers["proxy-authorization"] !== expected) {
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="yano"', "content-length": "0" });
      return res.end();
    }
    let url;
    try {
      const t = target(req);
      url = t.url;
      const upstream = await open(url.hostname, t.port);
      const out = http.request({ method: req.method, path: url.pathname + url.search, headers: { ...headersFor(req, url), connection: "close" }, createConnection: () => upstream }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      out.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      req.pipe(out);
    } catch (err) {
      res.writeHead(refuse(err, url?.host ?? "?"), { "content-length": "0" }).end();
    }
  });

  const rawReply = (socket, status, extra = "") => socket.end(`HTTP/1.1 ${status}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
  const raw = (handler) => async (req, socket, head) => {
    track(socket);
    if (req.headers["proxy-authorization"] !== expected) return rawReply(socket, "407 Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="yano"\r\n');
    let where = req.url;
    try { await handler(req, socket, head, (w) => (where = w)); }
    catch (err) { rawReply(socket, refuse(err, where) === 403 ? "403 Forbidden" : "502 Bad Gateway"); }
  };

  server.on("connect", raw(async (req, socket, head, where) => {
    const url = new URL(`http://${req.url}`);
    where(req.url);
    const upstream = await open(url.hostname, Number(url.port || 80));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
    socket.on("close", () => upstream.destroy());
  }));

  server.on("upgrade", raw(async (req, socket, head, where) => {
    const { url, port } = target(req);
    where(url.host);
    const upstream = await open(url.hostname, port);
    const lines = Object.entries(headersFor(req, url)).map(([k, v]) => `${k}: ${v}`).join("\r\n");
    upstream.write(`${req.method} ${url.pathname}${url.search} HTTP/1.1\r\n${lines}\r\n\r\n`);
    if (head.length) upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
    socket.on("close", () => upstream.destroy());
  }));

  server.on("clientError", (_err, socket) => socket.destroy());
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    auth,
    blocked,
    close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      server.close();
    },
  };
}
