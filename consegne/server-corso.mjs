// Server statico minimo per la QA visuale del corso: serve solo consegne/corso-yano.html.
// Uso: node consegne/server-corso.mjs --port 3100   (la QA sostituisce {port} con 3100)
// Nessuna rete esterna, nessuna chiave: risponde solo su 127.0.0.1.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(dir, "corso-yano.html"));

const argPort = process.argv.indexOf("--port");
const port = argPort >= 0 ? Number(process.argv[argPort + 1]) : Number(process.env.PORT || 3100);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("porta non valida:", process.argv[argPort + 1] ?? process.env.PORT);
  process.exit(2);
}

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/" || url.pathname === "/corso-yano.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
    return;
  }
  if (url.pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("non trovato\n");
});
server.listen(port, "127.0.0.1", () => console.log(`corso-yano su http://127.0.0.1:${port}/`));
