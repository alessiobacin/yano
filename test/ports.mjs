// Una porta libera scelta dal sistema: ogni test ha la sua, così la suite può girare in parallelo.
// Serve per i servizi a cui si parla dopo, dove la porta va decisa prima di avviarli (es. il broker
// vault: `src/vault.mjs` la legge all'import e la passa al figlio).
import net from "node:net";

// shortcut: tra la chiusura qui e il bind del processo vero la porta può essere presa da un altro;
// se diventa instabile, far riportare la porta dal processo che la occupa invece di indovinarla.
export const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
