import http from 'node:http';

const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>sito di prova</title></head><body>${body}</body></html>`;

function loginForm(action) {
  return page(`
    <h1>Accedi</h1>
    <form method="post" action="${action}">
      <input id="email" name="email" autocomplete="username">
      <input id="password" name="password" type="password" autocomplete="current-password">
      <button id="submit" type="submit">Entra</button>
    </form>`);
}

/**
 * Sito di prova locale per il login: registra ogni richiesta (metodo, url, body)
 * così i test possono verificare che la password non sia mai partita.
 */
export async function startSite({ mode = 'ok', foreignOrigin = null, redirectTo = null } = {}) {
  const requests = [];
  const site = { requests, origin: null, foreignOrigin, redirectTo, lastPassword: null };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body });
      const send = (status, headers, payload = '') => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
        res.end(payload);
      };

      if (req.url === '/login') {
        if (mode === 'redirect' && site.redirectTo) return send(302, { location: `${site.redirectTo}/login` });
        if (mode === 'captcha' || mode === 'captcha-hidden') {
          return send(200, {}, loginForm('/dologin').replace('</body>', '<iframe src="/captcha-frame"></iframe></body>'));
        }
        const action = mode === 'foreign-action' && site.foreignOrigin ? `${site.foreignOrigin}/dologin` : '/dologin';
        return send(200, {}, loginForm(action));
      }
      if (req.url === '/captcha-frame') return send(200, {}, page('captcha'));
      if (req.method === 'POST' && req.url === '/dologin') {
        const m = /(?:^|&)password=([^&]*)/.exec(body);
        site.lastPassword = m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : null;
        if (mode === 'mfa') {
          return send(200, {}, page('<h1>Verifica in due passaggi</h1><input id="otp" name="otp" autocomplete="one-time-code">'));
        }
        if (mode === 'reject') return send(200, {}, loginForm('/dologin').replace('Entra', 'Credenziali errate'));
        return send(302, { location: '/home', 'set-cookie': 'sid=sessione-di-prova-123; Path=/; HttpOnly; SameSite=Lax' });
      }
      if (req.url === '/home') {
        const extra =
          mode === 'reflect' && site.lastPassword
            ? `<script>localStorage.setItem("reflected", ${JSON.stringify(site.lastPassword)});</script>`
            : '';
        return send(
          200,
          {},
          page(`<h1>Area riservata</h1>${extra}<script>localStorage.setItem("session_token","ls-token-di-prova");</script>`),
        );
      }
      return send(404, {}, page('non trovato'));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  site.port = server.address().port;
  site.origin = `http://127.0.0.1:${site.port}`;
  site.posts = () => requests.filter((r) => r.method === 'POST');
  site.close = () => new Promise((r) => server.close(r));
  return site;
}
