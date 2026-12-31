// La strada fino all'app del task. Senza container: 127.0.0.1:<porta> del Mac. Con container: un solo
// `docker exec -i` che porta tante connessioni su stdin/stdout, così non serve pubblicare porte e
// l'app può restare in ascolto solo sul proprio localhost.
import { spawn } from "node:child_process";
import net from "node:net";
import { Duplex } from "node:stream";

// Cornice: id (4 byte), tipo (1), lunghezza (4), dati. Tipi: 1 apri, 2 dati, 3 fine.
export const OPEN = 1, DATA = 2, END = 3;
export function frame(id, type, data = Buffer.alloc(0)) {
  const head = Buffer.alloc(9);
  head.writeUInt32BE(id, 0);
  head.writeUInt8(type, 4);
  head.writeUInt32BE(data.length, 5);
  return Buffer.concat([head, data]);
}
export function parser(on) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 9) {
      const size = buf.readUInt32BE(5);
      if (buf.length < 9 + size) return;
      on(buf.readUInt32BE(0), buf.readUInt8(4), buf.subarray(9, 9 + size));
      buf = buf.subarray(9 + size);
    }
  };
}

// Il lato dentro il container. Si passa a `node -e`: non dipende dalla versione dell'immagine, e la
// porta è un argomento fisso deciso da yano, mai da ciò che arriva sullo stdin.
export const AGENT = `
const net = require("node:net");
const port = Number(process.argv[1]);
${frame.toString()}
${parser.toString()}
const socks = new Map();
const send = (id, type, data) => process.stdout.write(frame(id, type, data));
const connect = (id, host) => {
  const s = net.connect({ host, port });
  let up = false;
  s.queue = [];
  s.on("connect", () => { up = true; for (const d of s.queue) s.write(d); s.queue = null; if (s.finish) s.end(); });
  s.on("data", (d) => send(id, 2, d));
  s.on("end", () => send(id, 3));
  s.on("error", () => {
    if (!up && host === "127.0.0.1") { const next = connect(id, "::1"); next.queue.push(...s.queue); next.finish = s.finish; return; }
    send(id, 3);
  });
  socks.set(id, s);
  return s;
};
process.stdin.on("data", parser((id, type, data) => {
  if (type === 1) return void connect(id, "127.0.0.1");
  const s = socks.get(id);
  if (!s) return;
  if (type === 2) return void (s.queue ? s.queue.push(Buffer.from(data)) : s.write(Buffer.from(data)));
  if (s.queue) s.finish = true; else s.end();
}));
process.stdin.on("end", () => process.exit(0));
`;

export function localTunnel(port) {
  return {
    connect: () => {
      const s = net.connect({ host: "127.0.0.1", port });
      return s;
    },
    close() {},
  };
}

export function boxTunnel(container, port, { spawnAgent } = {}) {
  const child = spawnAgent ? spawnAgent(AGENT, port) : spawn("docker", ["exec", "-i", container, "node", "-e", AGENT, String(port)], { stdio: ["pipe", "pipe", "ignore"] });
  const streams = new Map();
  let next = 1;
  const drop = () => { for (const s of streams.values()) s.destroy(); streams.clear(); };
  child.on("error", drop);
  child.on("exit", drop);
  child.stdin.on("error", drop);
  child.stdout.on("data", parser((id, type, data) => {
    const s = streams.get(id);
    if (!s) return;
    if (type === DATA) s.push(Buffer.from(data));
    else if (type === END) s.push(null);
  }));
  return {
    connect: () => {
      const id = next++;
      const send = (type, data) => { if (!child.stdin.destroyed) child.stdin.write(frame(id, type, data)); };
      const s = new Duplex({
        read() {},
        write(chunk, _enc, done) { send(DATA, chunk); done(); },
        final(done) { send(END); done(); },
        destroy(err, done) { send(END); streams.delete(id); done(err); },
      });
      // http e il proxy lo trattano come un socket.
      for (const m of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) s[m] = () => s;
      streams.set(id, s);
      send(OPEN);
      return s;
    },
    // Chiudere lo stdin fa uscire il processo nel container: uccidere solo il client docker lo lascerebbe lì.
    close() {
      drop();
      child.stdin.end();
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    },
  };
}
