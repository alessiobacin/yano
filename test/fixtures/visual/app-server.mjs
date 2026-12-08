// App di prova per il comando di avvio dichiarato: legge --port (o PORT), espone /env con il
// sottoinsieme di ambiente che riceve e scrive un marcatore su stdout (che finisce nel log).
import http from "node:http";

const arg = process.argv.indexOf("--port");
const port = Number(arg >= 0 ? process.argv[arg + 1] : process.env.PORT);
const PAGE = `<!doctype html><html lang="it"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>stato</title>
<style>body{margin:0;font-family:sans-serif}</style></head><body><h1>Stato</h1><button style="width:80px;height:30px">Aggiorna</button></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === "/env") {
    const keys = ["PORT", "HOST", "HOME", "YANO_HOME", "YANO_WORK", "TMPDIR", "YANO_TEAM_TOKEN"];
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]))));
  }
  if (req.url === "/" || req.url === "/index.html") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(PAGE);
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, "127.0.0.1", () => process.stdout.write(`MARKER app-server su ${port}\n`));
