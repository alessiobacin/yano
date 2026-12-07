// Servizio Celeris finto: parla il protocollo vero (POST /v1/systemone) su una porta effimera.
// Nessuna chiamata di rete vera nella suite (contratto t34, I).
import http from "node:http";

const state = { handler: null, bodies: [], server: null };

export const bodies = () => state.bodies;
export const reset = () => {
  state.bodies.length = 0;
  state.handler = null;
};

// Risposta di default: probabilità alta, prima opzione per choice.
const answer = (questions = {}) =>
  Object.fromEntries(Object.entries(questions).map(([name, q]) =>
    q?.type === "noul" ? [name, { type: "noul", noul: 0.92 }]
      : [name, { type: "choice", choice: q?.options?.[0] ?? "working", probabilities: {}, confidence: 0.91 }]));

// `fn(body, req)` => { status?, body?, delayMs?, headers? }. body può essere stringa (JSON rotto).
export const respond = (fn) => {
  state.handler = fn;
};

export async function start(port = 0) {
  state.server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* corpo non JSON: si registra com'è */ }
      state.bodies.push({ url: req.url, method: req.method, headers: req.headers, raw, body });
      const r = state.handler
        ? state.handler(body, req)
        : { status: 200, body: { model: body?.model ?? "celeris-1.1-decision", answers: answer(body?.questions), usage: { input_tokens: 120, output_tokens: 0 } } };
      if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
      const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {});
      res.writeHead(r.status ?? 200, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(text);
    });
  });
  await new Promise((ok) => state.server.listen(port, "127.0.0.1", ok));
  return state.server;
}

export async function stop() {
  if (state.server) await new Promise((ok) => state.server.close(ok));
  state.server = null;
}
