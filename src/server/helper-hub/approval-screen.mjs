// The phone approval page's own listener (127.0.0.1, its own port, its own origin). Relay's Tailscale Serve maps an https
// port to it. Routes: GET / (page), GET /app.js, /app.css, GET /api/state, POST /api/challenge, /api/approve, /api/cancel,
// /api/register/challenge, /api/register. Everything but the page files answers JSON.
//
// No login: the page shows dialog text only to the tailnet, and nothing it can do works without Luke's passkey (a
// press) or the registration code made on the M2 (a new passkey). A write must come from this page's own origin.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILES = { '/': ['approve.html', 'text/html; charset=utf-8'], '/app.js': ['approve.js', 'text/javascript; charset=utf-8'], '/app.css': ['approve.css', 'text/css; charset=utf-8'] };
const MAX_BODY = 16 * 1024;
const HEADERS = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Starts the listener. `broker` is an ApprovalBroker. `origin` is the page's public origin (what the browser shows). Returns { server, port, close }. */
export async function listenApprovalScreen({ broker, origin, port = 0, host = '127.0.0.1' }) {
  const publicHost = new URL(origin).host;
  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { ...HEADERS, 'content-type': type });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    (async () => {
      const url = new URL(req.url, 'http://x');
      // A request must be addressed to this page's own host. (A DNS-rebinding page would carry another host name.)
      const reqHost = (req.headers['x-forwarded-host'] ?? req.headers.host ?? '').toString();
      const okHost = reqHost === publicHost || reqHost === `127.0.0.1:${server.address().port}` || reqHost === `localhost:${server.address().port}`;
      if (!okHost) return send(res, 421, { error: 'bad_host' });
      if (req.method === 'GET' && FILES[url.pathname]) {
        const [file, type] = FILES[url.pathname];
        return send(res, 200, fs.readFileSync(path.join(HERE, 'screen', file), 'utf8'), type);
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204, HEADERS); return res.end(); }
      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, broker.state());
      if (req.method !== 'POST' || !url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not_found' });
      // A write: this page's own origin, JSON only, small.
      if (req.headers.origin !== origin) return send(res, 403, { error: 'bad_origin' });
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'bad_type' });
      let size = 0; const chunks = [];
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(res, 413, { error: 'too_big' }); chunks.push(c); }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'bad_json' }); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'bad_json' });
      const device = String(req.headers['user-agent'] ?? '').includes('iPhone') ? 'iPhone' : 'phone';
      const route = {
        '/api/challenge': () => broker.issue(body), '/api/approve': () => broker.complete(body, device), '/api/cancel': () => broker.cancel(body),
        '/api/register/challenge': () => broker.registerChallenge(body), '/api/register': () => broker.register(body),
      }[url.pathname];
      if (!route) return send(res, 404, { error: 'not_found' });
      const [code, out] = route();
      return send(res, code, out);
    })().catch((e) => { try { send(res, 500, { error: 'internal' }); } catch {} broker._event?.('approval_screen_error', { error: String(e?.message || e).slice(0, 200) }); });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { server, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}
