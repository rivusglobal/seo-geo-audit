// Local web page + API, no dependencies. Listens on 127.0.0.1 only.
import http from 'node:http';
import { handle } from './src/web.js';
import { nodeTransport } from './src/node-transport.js';

const port = Number(process.env.PORT ?? 8787);
const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

http.createServer(async (req, res) => {
  // Refuse other Host names so a rebinding web page cannot drive the local server.
  if (!hosts.has(req.headers.host)) return res.writeHead(403).end();
  // Anything a caller can send (TRACE, an odd path) must get a status, never crash the process.
  try {
    if (req.method !== 'GET') return res.writeHead(405).end();
    const response = await handle(new Request(`http://${req.headers.host}${req.url}`), nodeTransport);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
}).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}`));
