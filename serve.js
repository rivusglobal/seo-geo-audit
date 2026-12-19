// Local web page + API, no dependencies. Listens on 127.0.0.1 only.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle, NO_STORE, validateAuditUrl } from './src/web.js';
import { createNodeTransport } from './src/node-transport.js';
import { normalizeHost } from './src/net.js';
import { createMemoryRateLimiter, isCrossSiteRequest } from './src/rate-limit.js';

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, { ...NO_STORE, 'content-type': 'application/json; charset=utf-8', ...extra });
  res.end(JSON.stringify(body));
}

export function createLocalServer({
  port = Number(process.env.PORT ?? 8787),
  transport = createNodeTransport({ allowFakeIp: false }),
  maxConcurrent = 2,
  clientLimit = 10,
  targetLimit = 6,
  globalLimit = 30,
  windowMs = 60_000,
  now = Date.now,
} = {}) {
  if (process.env.AUDIT_ALLOW_FAKE_IP === '1') {
    throw new Error('AUDIT_ALLOW_FAKE_IP is not allowed in the web server');
  }
  const clientLimiter = createMemoryRateLimiter({ limit: clientLimit, windowMs, now });
  const targetLimiter = createMemoryRateLimiter({ limit: targetLimit, windowMs, now });
  const globalLimiter = createMemoryRateLimiter({ limit: globalLimit, windowMs, now });
  let active = 0;

  const allowedHosts = (server) => {
    const actualPort = server.address()?.port ?? port;
    const set = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
    if (actualPort === 80) { set.add('127.0.0.1'); set.add('localhost'); }
    return set;
  };

  const server = http.createServer(async (req, res) => {
    const host = req.headers.host?.toLowerCase();
    // Refuse other Host names so a DNS-rebinding web page cannot drive the local server.
    if (!host || !allowedHosts(server).has(host)) return sendJson(res, 403, { error: 'Forbidden host' });
    // Anything a caller can send (TRACE, an odd path) must get a status, never crash the process.
    try {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
      if (isCrossSiteRequest((n) => req.headers[n], `http://${host}`, { allowNavigation: false })) {
        return sendJson(res, 403, { error: 'Cross-site requests are not allowed' });
      }
      if (!req.url || !req.url.startsWith('/') || req.url.startsWith('//')) {
        return sendJson(res, 400, { error: 'Invalid request path' });
      }
      const parsedUrl = new URL(req.url, `http://${host}`);
      const isAudit = parsedUrl.pathname === '/api/audit';
      if (isAudit) {
        if (active >= maxConcurrent) {
          return sendJson(res, 429, { error: 'Too many concurrent audits' }, { 'retry-after': '30' });
        }
        const client = clientLimiter.limit({ key: req.socket.remoteAddress ?? 'local' });
        if (!client.success) {
          return sendJson(res, 429, { error: 'Rate limit exceeded' }, { 'retry-after': String(client.retryAfter) });
        }
        let targetUrl;
        try {
          targetUrl = validateAuditUrl(parsedUrl.searchParams.get('url'), { blockedHosts: [parsedUrl.hostname] });
        } catch (e) {
          return sendJson(res, 400, { error: e.message });
        }
        const target = targetLimiter.limit({ key: normalizeHost(targetUrl.hostname) });
        if (!target.success) {
          return sendJson(res, 429, { error: 'Target rate limit exceeded' }, { 'retry-after': String(target.retryAfter) });
        }
        const global = globalLimiter.limit({ key: 'audit' });
        if (!global.success) {
          return sendJson(res, 429, { error: 'Rate limit exceeded' }, { 'retry-after': String(global.retryAfter) });
        }
        active++;
      }
      try {
        const response = await handle(new Request(parsedUrl), transport);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(await response.text());
      } finally {
        if (isAudit) active--;
      }
    } catch {
      if (!res.headersSent) sendJson(res, 400, { error: 'Bad request' });
      else res.end();
    }
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 40_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  const server = createLocalServer({ port });
  server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`));
}
