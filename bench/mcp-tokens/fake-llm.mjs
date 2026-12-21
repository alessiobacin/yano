// LLM finto in formato Anthropic messages (streaming): risponde sempre con una riga e registra la richiesta.
import { createServer } from "node:http";
import fs from "node:fs";
// script: risposte in sequenza, una per richiesta: { tool: "codemode", input: {...} } oppure { text }. Finito lo script risponde "ok".
export function startFakeLlm(logFile, { port = 0, script = [] } = {}) {
  let n = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();
    if (req.method === "POST" && req.url.includes("/messages")) {
      fs.appendFileSync(logFile, JSON.stringify({ url: req.url, body: JSON.parse(body || "{}") }) + "\n");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (e, d) => res.write(`event: ${e}\ndata: ${JSON.stringify({ type: e, ...d })}\n\n`);
      const step = script[n++] ?? { text: "ok" };
      ev("message_start", { message: { id: `msg_${n}`, type: "message", role: "assistant", content: [], model: "fake", stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      if (step.tool) {
        ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name: step.tool, input: {} } });
        ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.input ?? {}) } });
      } else {
        ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: step.text } });
      }
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: step.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
      ev("message_stop", {});
      return res.end();
    }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}
