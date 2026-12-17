// Pagina di prova per la QA visuale: overflow, errore console e immagine senza alt (axe).
// Gira in un processo a sé, così playwright-cli può raggiungerla mentre il test è bloccato.
import http from "node:http";

const PORT = Number(process.argv[2] || 0);
const PAGE = `<!doctype html><html lang="it"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>t</title>
<style>body{margin:0} #wide{width:2000px;height:4px} #s{display:block;width:80px;height:30px}</style></head>
<body><div id="wide"></div><img src="/static/nope.png"><button id="s">Salva</button>
<script>console.error("boom")</script></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(PAGE);
  }
  res.writeHead(404);
  res.end();
});
server.listen(PORT, "127.0.0.1", () => process.stdout.write(`READY ${server.address().port}\n`));
