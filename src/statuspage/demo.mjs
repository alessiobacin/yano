// Pagina di stato in modalità demo, per la QA visuale e le prove: dati finti, nessuna chiave,
// solo loopback. Non legge né scrive ~/.yano, non parla col motore, non importa il CLI.
import { bindHost, demoData, listenPage } from "../statuspage.mjs";

// `npm run dev -- --port N` passa gli argomenti: comodo in locale, la QA usa PORT/HOST.
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const port = Number(arg("--port") ?? process.env.PORT ?? 3100);

try {
  const host = bindHost({ host: arg("--host") ?? process.env.HOST ?? "127.0.0.1" }); // rifiuta tutto ciò che non è loopback
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`porta non valida: ${port}`);
  await listenPage({ port, host, open: true, data: () => demoData(), log: (m) => console.log(`demo: ${m}`) });
  // Foreground: la QA lo spegne con un segnale, non c'è nessun daemon dietro.
  console.log(`pagina demo: http://${host}:${port}/ (Ctrl-C per fermarla)`);
} catch (err) {
  console.error(`yano demo pagina: ${err.message}`);
  process.exit(1);
}
