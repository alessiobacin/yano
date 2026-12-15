import http from 'node:http';

/**
 * MCP Android finto: espone la forma `tools/list` + `tools/call` che il broker usa con
 * `callMcpHttp()`. Non crea notifiche: le mette in coda il test, come farebbe il servizio.
 */
export async function startFakeMcp({ connected = true, tools = ['get_device_status', 'wait_notification', 'approve_notification'], approval = 'approved', notification = null } = {}) {
  const mcp = { connected, tools: [...tools], approval, notification: notification ?? { notificationId: 'n-1', app: 'com.banca.app', text: 'Conferma accesso a Banca', postedAt: new Date().toISOString() }, calls: [], approvals: [], onApprove: null };

  const reply = (res, body) => {
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sessione-finta' });
    res.end(JSON.stringify(body));
  };
  const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        res.writeHead(400).end();
        return;
      }
      const { method, params, id } = body;
      if (method === 'tools/list') {
        return reply(res, { jsonrpc: '2.0', id, result: { tools: mcp.tools.map((name) => ({ name })) } });
      }
      if (method !== 'tools/call') {
        return reply(res, { jsonrpc: '2.0', id, error: { code: -32601, message: 'metodo sconosciuto' } });
      }
      const name = params?.name;
      const args = params?.arguments ?? {};
      mcp.calls.push({ name, args });
      if (!mcp.tools.includes(name)) return reply(res, { jsonrpc: '2.0', id, error: { code: -32602, message: 'tool sconosciuto' } });
      if (name === 'get_device_status') return reply(res, { jsonrpc: '2.0', id, result: text({ connected: mcp.connected }) });
      if (name === 'wait_notification') {
        const n = mcp.notification;
        const okApp = n && n.app === args.app;
        const okText = n && String(n.text ?? '').includes(String(args.text ?? ''));
        const okTime = n && Date.parse(n.postedAt) >= Date.parse(args.notBefore);
        if (!n || !okApp || !okText || !okTime) return reply(res, { jsonrpc: '2.0', id, result: { ...text({ error: 'nessuna notifica' }), isError: true } });
        mcp.notification = null; // la notifica si consegna una volta sola
        return reply(res, { jsonrpc: '2.0', id, result: text(n) });
      }
      if (name === 'approve_notification') {
        mcp.approvals.push(args.notificationId);
        mcp.onApprove?.(args.notificationId);
        return reply(res, { jsonrpc: '2.0', id, result: text({ result: mcp.approval }) });
      }
      return reply(res, { jsonrpc: '2.0', id, error: { code: -32602, message: 'tool non gestito' } });
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  mcp.port = server.address().port;
  mcp.origin = `http://127.0.0.1:${mcp.port}`;
  mcp.close = () => new Promise((r) => server.close(r));
  return mcp;
}
